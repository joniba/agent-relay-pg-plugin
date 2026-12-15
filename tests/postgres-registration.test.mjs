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

test("frozen fixed-alias identity registers cleanly without throwing after COMMIT", async (t) => {
  const seen = [];
  const h = harness(t, (identity) => seen.push(identity.name));
  await h.init();
  const frozen = Object.freeze({ id: "session-frozen", name: "fixed-alias" });
  await assert.doesNotReject(h.transport.register(frozen));
  assert.equal(h.state.committed, "fixed-alias");
  assert.deepEqual(seen, ["fixed-alias"]);
});

test("stop() before COMMIT rolls back registration and stop() during COMMIT marks offline on the active client", async (t) => {
  // Case 1: stop() arrives while INSERT is in flight (before COMMIT) -> ROLLBACK, never commits.
  const queries1 = [];
  const insertStarted = Promise.withResolvers();
  const finishInsert = Promise.withResolvers();
  class Pool1 {
    on() {}
    async connect() {
      return {
        query: async (sql) => {
          queries1.push(sql);
          if (sql.includes("SELECT key, value")) return { rows: [{ key: "schema_version", value: "2" }] };
          if (sql.includes("INSERT INTO agents")) {
            insertStarted.resolve();
            await finishInsert.promise;
          }
          return { rows: [], rowCount: 1 };
        },
        release() {},
      };
    }
    async end() {}
  }
  const t1 = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: Pool1 } }),
  });
  await t1.init({ self: { id: "s1", name: "rick" }, credentials: { get: async () => null } });
  queries1.length = 0;
  const reg1 = t1.register({ id: "s1", name: "rick" });
  await insertStarted.promise;
  const stop1 = t1.stop();
  finishInsert.resolve();
  await assert.rejects(reg1, /stopped during registration/);
  await stop1;
  assert.ok(queries1.includes("ROLLBACK"));
  assert.ok(!queries1.includes("COMMIT"));

  // Case 2: stop() arrives during COMMIT -> marks online = false on the still-open client before releasing.
  const queries2 = [];
  const commitStarted = Promise.withResolvers();
  const finishCommit = Promise.withResolvers();
  let inRegister = false;
  let released = false;
  let offlineBeforeRelease = false;
  class Pool2 {
    on() {}
    async connect() {
      return {
        query: async (sql) => {
          queries2.push(sql);
          if (sql.includes("SELECT key, value")) return { rows: [{ key: "schema_version", value: "2" }] };
          if (sql === "COMMIT" && inRegister) {
            commitStarted.resolve();
            await finishCommit.promise;
          }
          if (sql.includes("UPDATE agents SET online = false")) {
            offlineBeforeRelease = !released;
          }
          return { rows: [], rowCount: 1 };
        },
        release() { if (inRegister) released = true; },
      };
    }
    async end() {}
  }
  const t2 = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: Pool2 } }),
  });
  await t2.init({ self: { id: "s2", name: "rick" }, credentials: { get: async () => null } });
  queries2.length = 0;
  inRegister = true;
  const reg2 = t2.register({ id: "s2", name: "rick" });
  await commitStarted.promise;
  const stop2 = t2.stop();
  finishCommit.resolve();
  await assert.rejects(reg2, /stopped during registration/);
  await stop2;
  assert.equal(offlineBeforeRelease, true);
  assert.ok(!queries2.includes("ROLLBACK"));
});

test("concurrent deregister() during in-flight register() rolls back and never resurrects online", async () => {
  const queries = [];
  const insertStarted = Promise.withResolvers();
  const finishInsert = Promise.withResolvers();
  class Pool {
    on() {}
    async connect() {
      return {
        query: async (sql) => {
          queries.push(sql);
          if (sql.includes("SELECT key, value")) return { rows: [{ key: "schema_version", value: "2" }] };
          if (sql.includes("INSERT INTO agents")) {
            insertStarted.resolve();
            await finishInsert.promise;
          }
          return { rows: [], rowCount: 1 };
        },
        release() {},
      };
    }
    async query(sql) {
      queries.push(sql);
      return { rows: [], rowCount: 1 };
    }
    async end() {}
  }
  const t = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool } }),
  });
  await t.init({ self: { id: "s3", name: "rick" }, credentials: { get: async () => null } });
  queries.length = 0;
  const reg = t.register({ id: "s3", name: "rick" });
  await insertStarted.promise;
  await t.deregister({ id: "s3", name: "rick" });
  finishInsert.resolve();
  await assert.rejects(reg, /stopped during registration/);
  assert.ok(queries.includes("ROLLBACK"));
  assert.ok(!queries.includes("COMMIT"));
  await t.stop();
});
