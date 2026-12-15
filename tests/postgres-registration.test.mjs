import { test } from "node:test";
import assert from "node:assert/strict";

import { createPostgresTransport } from "../transport/postgres.mjs";
import { createAzureEntraCredentials } from "../credentials/azure/credentials.mjs";

function harness(t, onRegistered, credentials = { get: async () => null }) {
  const state = { taken: [], committed: null, failCommit: false, stale: false, pools: 0 };
  let pending;
  const query = async (sql, params) => {
    if (sql.includes("SELECT key, value")) {
      return { rows: [{ key: "schema_version", value: "2" }] };
    }
    if (sql.includes("SELECT name FROM agents")) {
      return { rows: state.taken.map((name) => ({ name })) };
    }
    if (sql.includes("INSERT INTO agents")) pending = params[1];
    if (sql === "COMMIT" && pending !== undefined) {
      if (state.failCommit) throw new Error("commit failed");
      state.committed = pending;
      pending = undefined;
    }
    if (sql === "ROLLBACK") pending = undefined;
    if (sql.includes("UPDATE agents SET last_heartbeat")) {
      const rowCount = state.stale ? 0 : 1;
      state.stale = false;
      return { rows: [], rowCount };
    }
    return { rows: [], rowCount: 0 };
  };
  class Pool {
    constructor(options) { this.options = options; state.pools++; }
    on() {}
    async connect() {
      await this.options.password();
      return { query, release() {} };
    }
    query = query;
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool } }),
    pollIntervalMs: 10, heartbeatIntervalMs: 0,
  });
  t.after(() => transport.stop());
  const self = { id: "session-1", name: "rick", candidates: ["rick", "liam"] };
  const init = () => transport.init({
    self, credentials,
    onRegistered: (identity) => onRegistered(identity, state),
  });
  return { transport, self, state, init };
}

test("deferred authorization and cached reconnects preserve committed alias notifications", async (t) => {
  const requested = Promise.withResolvers();
  const authorized = Promise.withResolvers();
  let requests = 0;
  const credentials = createAzureEntraCredentials({
    credential: {
      getToken: async () => {
        requests++;
        requested.resolve();
        return authorized.promise;
      },
    },
  });
  const seen = [];
  const h = harness(t, (identity, state) => {
    seen.push({ name: identity.name, committed: state.committed });
  }, credentials);
  const boot = h.init();
  await requested.promise;
  assert.equal(h.state.pools, 0);
  assert.deepEqual(seen, []);
  authorized.resolve({ token: "test-token", expiresOnTimestamp: Date.now() + 3_600_000 });
  await boot;
  h.state.taken = ["rick"];
  await h.transport.register(h.self);
  h.state.taken = [];
  await h.transport.register(h.self);
  assert.deepEqual(seen, [
    { name: "liam", committed: "liam" },
    { name: "rick", committed: "rick" },
  ]);
  assert.equal(requests, 1);
});

test("registration notifies with the committed alias, including heartbeat re-registration", {
  timeout: 2000,
}, async (t) => {
  const seen = [];
  const resumed = Promise.withResolvers();
  const h = harness(t, (identity, state) => {
    seen.push({ name: identity.name, committed: state.committed });
    if (seen.length === 2) resumed.resolve();
  });
  await h.init();
  await h.transport.register(h.self);
  h.state.taken = ["rick"];
  h.state.stale = true;
  h.transport.startReceiving(async () => {});
  await resumed.promise;
  assert.deepEqual(seen, [
    { name: "rick", committed: "rick" },
    { name: "liam", committed: "liam" },
  ]);
});

test("a failed re-registration neither changes nor announces the last committed alias", async (t) => {
  const seen = [];
  const h = harness(t, (identity) => seen.push(identity.name));
  await h.init();
  await h.transport.register(h.self);
  h.state.taken = ["rick"];
  h.state.failCommit = true;
  await assert.rejects(h.transport.register(h.self), /commit failed/);
  assert.equal(h.self.name, "rick");
  assert.deepEqual(seen, ["rick"]);
});

test("async onRegistered rejection is contained and never causes an unhandled rejection", async (t) => {
  const h = harness(t, async () => {
    throw new Error("async statusline error");
  });
  await h.init();
  await assert.doesNotReject(h.transport.register(h.self));
  await new Promise((r) => setImmediate(r));
  assert.equal(h.self.name, "rick");
});
