import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAzureEntraCredentials } from "../credentials/azure/credentials.mjs";
import { createAzureCliTokenSource } from "../credentials/azure/cli-token-source.mjs";
import { markManagedAzureProfile } from "../credentials/azure/profile.mjs";
import { createPostgresTransport } from "../transport/postgres.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "relay-gate-"));
  markManagedAzureProfile(dir);
  t.after(() => rmSync(dir, { recursive: true, maxRetries: 4 }));
  return { dataDir: dir, env: { AZURE_CONFIG_DIR: dir, AGENT_RELAY_AZURE_ACCOUNT: "fixture@example.invalid" } };
}

function provider(t, options, getToken) {
  const p = createAzureEntraCredentials({ ...options, credential: { getToken } });
  t.after(() => p.close());
  return p;
}

const timeout = () => Object.assign(new Error("Azure authorization exceeded the deadline"), {
  retryable: false, retryOnDemand: true, code: "AGENT_RELAY_AUTH_TIMEOUT",
});

test("same-profile sessions serialize launches; each gets its own result and a local cache hit", async t => {
  const options = fixture(t);
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  let launches = 0;
  const a = provider(t, options, async () => {
    launches++;
    first.resolve();
    await release.promise;
    return { token: "first", expiresOnTimestamp: Date.now() + 3_600_000 };
  });
  const b = provider(t, options, async () => {
    launches++;
    return { token: "second", expiresOnTimestamp: Date.now() + 3_600_000 };
  });
  const left = Promise.all([a.get(), a.get()]);
  await first.promise;
  const right = Promise.all([b.get(), b.get()]);
  const other = provider(t, { ...options, tenantId: "other" }, async () => ({ token: "other" }));
  assert.equal(await other.get(), "other");
  assert.equal(launches, 1);
  release.resolve();
  assert.deepEqual(await left, ["first", "first"]);
  assert.deepEqual(await right, ["second", "second"]);
  assert.equal(await b.get(), "second");
  assert.equal(launches, 2);
});

test("a stalled owner does not prevent cancellation or bounded waiting", async t => {
  const options = fixture(t);
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  const owner = provider(t, options, async () => { first.resolve(); return release.promise; });
  const pending = owner.get();
  await first.promise;
  try {
    const waiter = provider(t, options, () => assert.fail("cancelled waiter launched"));
    const rejected = assert.rejects(waiter.get(), /cancelled|closed/);
    await new Promise(resolve => setImmediate(resolve));
    await waiter.close();
    await rejected;
    const limited = provider(t, { ...options, timeoutMs: 25 }, () => assert.fail("timed out waiter launched"));
    await assert.rejects(limited.get(), { code: "AGENT_RELAY_AUTH_DEFERRED" });
  } finally {
    release.resolve({ token: "owner" });
    await pending;
  }
});

test("a missing executable cannot back off a different session with a valid launcher", async t => {
  const options = fixture(t);
  const missing = createAzureEntraCredentials({
    ...options, credential: createAzureCliTokenSource({ env: { ...options.env, PATH: "" } }),
  });
  t.after(() => missing.close());
  await assert.rejects(missing.get(), { localFailure: true, retryable: false });
  const healthy = provider(t, { ...options, timeoutMs: 15_000 }, async () => ({ token: "own-result" }));
  assert.equal(await healthy.get(), "own-result");
});

test("an unavailable runtime data directory never silently starts uncoordinated helpers", async t => {
  const options = fixture(t);
  const session = provider(t, { ...options, dataDir: null }, () => assert.fail("coordination bypassed"));
  await assert.rejects(session.get(), { code: "AGENT_RELAY_AUTH_COORDINATION", retryable: false });
  const probe = provider(t, { env: options.env }, async () => ({ token: "verified" }));
  assert.equal(await probe.get(), "verified");
});

test("one timeout suppresses retries from tools and peers, then a successful roster clears the delay", async t => {
  let now = 1_000_000;
  const options = { ...fixture(t), clock: () => now };
  let launches = 0;
  let failing = false;
  const source = async () => {
    launches++;
    if (failing) throw timeout();
    return { token: "fixture", expiresOnTimestamp: now + 600_000 };
  };
  const peers = [provider(t, options, source), provider(t, options, source)];
  const transports = peers.map(() => {
    class Pool {
      constructor(config) { this.password = config.password; }
      on() {}
      get totalCount() { return 0; }
      get idleCount() { return 0; }
      async connect() {
        await this.password();
        return {
          query: async () => ({ rows: [{ key: "schema_version", value: "2" }] }),
          release() {},
        };
      }
      async query(sql) {
        assert.match(sql, /SELECT id, name, device_name/);
        assert.equal(await this.password(), "fixture");
        return { rows: [{ id: "peer-id", name: "peer", device_name: "fixture" }] };
      }
      async end() {}
    }
    const transport = createPostgresTransport({
      host: "fixture.invalid", user: "test", database: "test",
      loadPg: async () => ({ default: { Pool } }),
    });
    t.after(() => transport.stop());
    return transport;
  });
  for (const [i, transport] of transports.entries()) {
    await transport.init({ self: { id: `s${i}`, name: `session${i}` }, credentials: peers[i] });
  }
  assert.equal(launches, 2);
  now += 310_000;
  failing = true;
  for (const cooldown of [30, 60, 120, 240, 300, 300]) {
    const before = launches;
    const results = await Promise.allSettled(transports.flatMap(p => [p.listAgents(), p.listAgents()]));
    assert.ok(results.every(r => r.status === "rejected"));
    assert.equal(launches, before + 1);
    now += cooldown * 1000 - 1;
    await assert.rejects(peers[0].get(), { code: "AGENT_RELAY_AUTH_DEFERRED", retryAfterMs: 1 });
    now++;
  }
  failing = false;
  const roster = await transports[1].listAgents();
  assert.deepEqual(roster, [{ id: "peer-id", name: "peer", attributes: { machine: "fixture" } }]);
  assert.equal(launches, 9);
  assert.equal(await peers[1].get(), "fixture");
  assert.equal(launches, 9);
  failing = true;
  await assert.rejects(peers[0].get(), { code: "AGENT_RELAY_AUTH_TIMEOUT", retryAfterMs: 30_000 });
  await assert.rejects(peers[0].get(), { retryAfterMs: 30_000 });
});

test("frozen provider failures keep their explicit retry policy and cause during cooldown", async t => {
  const error = Object.freeze(Object.assign(timeout(), { recoveryKind: "authorization-timeout" }));
  const p = provider(t, fixture(t), async () => { throw error; });
  await assert.rejects(p.get(), failure =>
    failure.cause === error && failure.code === error.code && failure.retryable === false &&
    failure.retryOnDemand === true && failure.recoveryKind === error.recoveryKind && failure.retryAfterMs === 30_000);
});

test("a managed renewal needing repair is announced once, without another helper per peer", async t => {
  const options = fixture(t);
  let calls = 0;
  const terminal = [];
  const p = provider(t, { ...options, log: (line, opts) => { if (opts?.terminal) terminal.push(line); } }, async () => {
    if (++calls === 1) return { token: "fixture" };
    throw Object.assign(new Error("synthetic private detail"), { code: "AGENT_RELAY_AUTH_SIGN_IN", retryable: false });
  });

  await p.get();
  await assert.rejects(p.get(), /synthetic/);
  await assert.rejects(p.get(), /synthetic/);
  const other = provider(t, options, () => assert.fail("known broken login launched a new helper"));
  await assert.rejects(other.get(), /repair/);
  assert.equal(calls, 2);
  assert.equal(terminal.length, 1);
  assert.match(terminal[0], /repair/);
  assert.doesNotMatch(terminal[0], /private|fixture/);
});

test("a busy helper defers a renewal without waiting for the owner to finish", { timeout: 20_000 }, async t => {
  const options = fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const owner = provider(t, options, () => { entered.resolve(); return release.promise; });
  let launches = 0;
  const peer = provider(t, options, async () => ({ token: `peer-${++launches}` }));
  assert.equal(await peer.get(), "peer-1");
  const active = owner.get();
  await entered.promise;
  try {
    const retry = provider(t, { ...options, recovery: true }, () => assert.fail("recovery bypassed the busy owner"));
    await assert.rejects(retry.get(), { authorizationDeferred: true, retryAfterMs: 6000 });
    await assert.rejects(peer.get(), { code: "AGENT_RELAY_AUTH_DEFERRED" });
    assert.equal(launches, 1);
  } finally {
    release.resolve({ token: "owner" });
    await active;
  }
  assert.equal(await peer.get(), "peer-2");
});

test("a private cache failure cannot latch a peer, and an expired response cannot clear its cooldown", async t => {
  let now = 0;
  const options = { ...fixture(t), clock: () => now };
  const bad = provider(t, options, () => {
    throw Object.assign(new Error("staged copy failed"), { code: "AGENT_RELAY_AUTH_CACHE", retryable: false });
  });
  let launches = 0;
  const good = provider(t, options, async () => {
    if (++launches === 2) return { token: "expired", expiresOnTimestamp: now - 1 };
    return { token: "valid" };
  });
  await good.get();
  await assert.rejects(bad.get(), { code: "AGENT_RELAY_AUTH_CACHE" });
  await assert.rejects(good.get(), { code: "AGENT_RELAY_AUTH_DEFERRED", retryAfterMs: 30_000 });
  now += 30_000;
  await assert.rejects(good.get(), /expired/);
  await assert.rejects(good.get(), { code: "AGENT_RELAY_AUTH_DEFERRED", retryAfterMs: 60_000 });
  now += 60_000;
  assert.equal(await good.get(), "valid");
  assert.equal(launches, 3);
});

test("separate Node processes contend for one managed-profile launch and a crash releases it", { timeout: 60_000 }, async t => {
  const { dataDir, env } = fixture(t);
  const worker = new URL("./fixtures/authorization-worker.mjs", import.meta.url);
  const children = [];
  const start = () => {
    const child = fork(worker, [dataDir], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 30_000 });
    const exit = once(child, "exit");
    children.push({ child, exit });
    const ready = Promise.race([once(child, "message").then(([value]) => value), exit.then(() => "exited")]);
    return { child, exit, ready };
  };
  try {
    const a = start();
    assert.equal(await a.ready, "acquired");
    const b = start();
    const deadline = provider(t, { dataDir, env, timeoutMs: 50 }, () => assert.fail("lock bypassed"));
    await assert.rejects(deadline.get(), { code: "AGENT_RELAY_AUTH_DEFERRED" });
    a.child.send("exit");
    assert.equal((await a.exit)[0], 0);
    assert.equal(await b.ready, "acquired");
    b.child.send("finish");
    assert.equal((await b.exit)[0], 0);
  } finally {
    for (const { child } of children) if (child.connected) child.send("finish");
    await Promise.all(children.map(({ exit }) => exit));
  }
});
