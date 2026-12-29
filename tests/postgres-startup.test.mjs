import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createPostgresTransport } from "../transport/postgres.mjs";
import createPgPlugin from "../index.mjs";

test("authorization finishes before a pool is created and the initial password is consumed once", async () => {
  let announce;
  let release;
  const pending = new Promise(resolve => { announce = resolve; });
  const authorized = new Promise(resolve => { release = resolve; });
  const options = [];
  const replacement = mock.module("pg", {
    defaultExport: {
      Pool: class {
        constructor(config) { options.push(config); }
        on() {}
        async connect() {
          await options[0].password();
          return {
            query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
            release() {},
          };
        }
        async end() {}
      },
    },
  });
  try {
    let calls = 0;
    const transport = createPostgresTransport({ host: "test.invalid", user: "test", database: "test" });
    const boot = transport.init({
      self: { id: "test", name: "test" },
      credentials: { get: async () => { calls++; announce(); await authorized; return "test-token"; } },
    });
    await pending;
    assert.equal(options.length, 0);
    release();
    await boot;
    assert.equal(calls, 1);
    assert.equal(await options[0].password(), "test-token");
    assert.equal(calls, 2);
    await transport.stop();
  } finally {
    replacement.restore();
  }
});

test("explicit recovery makes a single attempt even when the database name still cannot resolve", async () => {
  let attempts = 0;
  const replacement = mock.module("pg", { defaultExport: { Pool: class {
    on() {}
    async connect() {
      attempts++;
      throw Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" });
    }
    async end() {}
  } } });
  const plugin = createPgPlugin({ env: {
    AGENT_RELAY_PG_HOST: "test.invalid", AGENT_RELAY_PG_USER: "test", AGENT_RELAY_PG_DB: "test",
  } });
  const transport = plugin.transport.create({ recovery: true });
  try {
    await assert.rejects(transport.init({
      self: { id: "test", name: "test" }, credentials: { get: async () => "test-token" },
    }), { code: "ENOTFOUND" });
    assert.equal(attempts, 1);
  } finally {
    await transport.stop();
    replacement.restore();
  }
});

function recoveryFixture({ busyLock, timeout, checkoutError, connectionTimeoutMillis = 1234 } = {}) {
  const releases = [];
  const queries = [];
  let checkouts = 0;
  let destroyed = false;
  const client = new EventEmitter();
  client.connection = { stream: { destroy() { destroyed = true; } } };
  client.release = discard => releases.push(Boolean(discard));
  client.query = async ({ text, query_timeout }) => {
    assert.equal(query_timeout, connectionTimeoutMillis || 30_000);
    queries.push(text);
    if (text.includes("pg_try_advisory_xact_lock")) {
      const n = queries.filter(q => q.includes("pg_try_advisory_xact_lock")).length;
      if (timeout === n) throw new Error("Query read timeout");
      return { rows: [{ acquired: n !== busyLock }] };
    }
    return { rows: [{ key: "schema_version", value: "2" }] };
  };
  class Pool {
    constructor(options) { assert.equal(options.connectionTimeoutMillis, connectionTimeoutMillis || 30_000); }
    on() {}
    async connect() {
      checkouts++;
      if (checkoutError) throw checkoutError;
      return client;
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", database: "test", user: "test", recovery: true, connectionTimeoutMillis,
    loadPg: async () => ({ default: { Pool } }),
  });
  const self = { id: "fixture", name: "fixture" };
  return {
    transport, queries, releases, self, checkouts: () => checkouts, destroyed: () => destroyed,
    init: () => transport.init({ self, credentials: { get: async () => "fixture" } }),
  };
}

test("recovery holds one checkout through registration, or discards it on stop", async () => {
  for (const register of [true, false]) {
    const f = recoveryFixture({ connectionTimeoutMillis: register ? 0 : 1234 });
    try {
      await f.init();
      assert.deepEqual(f.releases, []);
      if (register) await f.transport.register(f.self);
      assert.equal(f.checkouts(), 1);
    } finally { await f.transport.stop(); }
    assert.deepEqual(f.releases, [!register]);
  }
});

test("recovery defers on either busy advisory lock without registering or replacing the client", async () => {
  for (const busyLock of [1, 2]) {
    const f = recoveryFixture({ busyLock });
    try {
      await assert.rejects(async () => {
        await f.init();
        await f.transport.register(f.self);
      }, { retryOnDemand: true, message: /holds the lock/, recoveryKind: "service-busy", retryAfterMs: 2000 });
      assert.equal(f.queries.at(-1), "ROLLBACK");
      assert.ok(!f.queries.some(q => q.includes("INSERT INTO agents")));
      assert.equal(f.checkouts(), 1);
      assert.deepEqual(f.releases, [true]);
    } finally { await f.transport.stop(); }
  }
});

test("a recovery query timeout destroys the connection without issuing further queries", async () => {
  const f = recoveryFixture({ timeout: 2 });
  try {
    await f.init();
    await assert.rejects(f.transport.register(f.self), { retryOnDemand: true, message: /query timed out/ });
    assert.equal(f.destroyed(), true);
    assert.match(f.queries.at(-1), /pg_try_advisory_xact_lock/);
    assert.deepEqual(f.releases, [true]);
  } finally { await f.transport.stop(); }
});

test("a driver connection deadline without a code is eligible for later recovery", async () => {
  const f = recoveryFixture({ checkoutError: new Error("Connection terminated due to connection timeout") });
  try {
    await assert.rejects(f.init(), { retryOnDemand: true });
    assert.equal(f.checkouts(), 1);
  } finally { await f.transport.stop(); }
});

test("checked-out connection loss is contained and retryable during migration and registration", async () => {
  for (const recovery of [false, true]) {
    for (const stage of ["migration", "registration"]) {
      const client = new EventEmitter();
      const releases = [];
      let transaction = 0;
      client.release = discard => releases.push(Boolean(discard));
      client.query = async statement => {
        const sql = statement.text ?? statement;
        if (sql === "BEGIN" && ++transaction === (stage === "migration" ? 1 : 2)) {
          assert.ok(client.listenerCount("error") > 0);
          const failure = new Error("Connection terminated unexpectedly");
          client.emit("error", failure);
          throw failure;
        }
        return { rows: sql.includes("pg_try_advisory") ? [{ acquired: true }] : [{ key: "schema_version", value: "2" }] };
      };
      class Pool {
        on() {}
        async connect() { return client; }
        async end() {}
      }
      const transport = createPostgresTransport({
        host: "test.invalid", user: "test", database: "test", connectMaxAttempts: 1, recovery,
        loadPg: async () => ({ default: { Pool } }),
      });
      const self = { id: "s", name: "s" };
      try {
        await assert.rejects(async () => {
          await transport.init({ self, credentials: { get: async () => "fixture" } });
          await transport.register(self);
        }, { retryOnDemand: true, recoveryKind: "network" });
        assert.equal(releases.at(-1), true);
        assert.equal(client.listenerCount("error"), 0);
      } finally { await transport.stop(); }
    }
  }
});

test("failed or stalled startup pool teardown prevents another connection generation", async () => {
  for (const stalled of [false, true]) {
    let count = 0;
    class Pool {
      on() {}
      async connect() { count++; throw Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" }); }
      async end() {
        if (stalled) await new Promise(() => {});
        throw new Error("failed to close pool");
      }
    }
    const t = createPostgresTransport({ host: "test.invalid", user: "test", database: "test",
      stopTimeoutMs: 10, sleep: async () => {}, loadPg: async () => ({ default: { Pool } }) });
    await assert.rejects(t.init({ self: { id: "s", name: "s" }, credentials: { get: async () => "fixture" } }),
      { code: "ENOTFOUND" });
    assert.equal(count, 1);
    assert.equal(await t.stop(), false);
    assert.equal(await t.stop(), false);
  }
});

test("stop observes a failed startup pool already being retired by init", async () => {
  const ending = Promise.withResolvers();
  const outcome = Promise.withResolvers();
  class Pool {
    on() {}
    async connect() { throw new Error("offline"); }
    end() { ending.resolve(); return outcome.promise; }
  }
  const t = createPostgresTransport({ host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool } }) });
  const boot = assert.rejects(t.init({ self: { id: "s", name: "s" }, credentials: { get: async () => "fixture" } }), /offline/);
  await ending.promise;
  const stopped = t.stop();
  await new Promise(resolve => setImmediate(resolve));
  outcome.resolve(false);
  await boot;
  assert.equal(await stopped, false);
  assert.equal(await t.stop(), false);
});

test("a socket error before checkout resumes cannot escape or start a query", async () => {
  const client = new EventEmitter();
  let discarded = false;
  client.release = discard => { discarded = discard; };
  client.query = () => assert.fail("query submitted to failed client");
  class Pool extends EventEmitter {
    async connect() {
      this.emit("connect", client);
      this.emit("acquire", client);
      client.emit("error", new Error("Connection terminated unexpectedly"));
      return client;
    }
    async end() { client.emit("end"); }
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test", recovery: true,
    loadPg: async () => ({ default: { Pool } }),
  });
  try {
    await assert.rejects(transport.init({
      self: { id: "fixture", name: "fixture" }, credentials: { get: async () => "fixture" },
    }), { retryOnDemand: true, recoveryKind: "network" });
    assert.equal(discarded, true);
    assert.equal(client.listenerCount("error"), 0);
  } finally { await transport.stop(); }
});

test("temporary server failures permit explicit recovery but cancellation and access denial do not", async () => {
  for (const [code, message, kind] of [
    ["08006", "connection failure", "network"],
    ["55P03", "lock unavailable", "service-busy"],
    ["40P01", "deadlock", "service-busy"],
    ["25P03", "idle in transaction", "query-timeout"],
    ["25P04", "transaction timeout", "query-timeout"],
    ["57P05", "idle session", "query-timeout"],
    ["57014", "canceling statement due to statement timeout", "query-timeout"],
    ["57014", "canceling statement due to user request", undefined],
    ["42501", "access denied", undefined],
  ]) {
    const f = recoveryFixture({ checkoutError: Object.assign(new Error(message), { code }) });
    try {
      await assert.rejects(f.init(), error => {
        assert.equal(error.retryOnDemand, kind ? true : undefined);
        assert.equal(error.recoveryKind, kind);
        return true;
      });
    } finally { await f.transport.stop(); }
  }
});

test("a socket lost on insert checkout rejects the send before submission", async () => {
  let inserts = 0;
  class Pool extends EventEmitter {
    async query() { return { rows: [{ id: "peer" }] }; }
    async connect() {
      const client = new EventEmitter();
      client.release = () => client.emit("end");
      client.query = async sql => {
        if (sql.includes("INSERT INTO messages")) inserts++;
        return { rows: [{ key: "schema_version", value: "2" }] };
      };
      this.emit("connect", client);
      if (this.migrated) client.emit("error", new Error("socket lost"));
      this.migrated = true;
      return client;
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test", loadPg: async () => ({ default: { Pool } }),
  });
  try {
    await transport.init({ self: { id: "s", name: "s" }, credentials: { get: async () => "fixture" } });
    const result = await transport.send({ id: "m", from: "s", to: "peer", body: "test" });
    assert.equal(result.accepted, false);
    assert.match(result.error, /before message submission/);
    assert.equal(inserts, 0);
  } finally { await transport.stop(); }
});

test("send failures before and after submission are distinguishable and never replayed", async () => {
  const { DatabaseError } = (await import("pg")).default;
  let lookups = 0;
  let inserts = 0;
  let rejection;
  class Pool {
    on() {}
    async query() {
      if (++lookups === 1) throw new Error("lookup failed");
      return { rows: [{ id: "peer" }] };
    }
    async connect() {
      return {
        async query(sql) {
          if (sql.includes("INSERT INTO messages")) {
            inserts++;
            if (rejection) throw rejection;
            throw new Error("connection lost");
          }
          return { rows: [{ key: "schema_version", value: "2" }] };
        },
        release() {},
      };
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", database: "test", user: "test", loadPg: async () => ({ default: { Pool, DatabaseError } }),
  });
  try {
    await transport.init({ self: { id: "s", name: "s" }, credentials: { get: async () => "fixture" } });
    const message = { id: "m", from: "s", to: "peer", body: "fixture" };
    await assert.rejects(transport.send(message), { deliveryUncertain: false, message: "lookup failed" });
    const unsafe = { get message() { throw new Error("getter failed"); } };
    await assert.rejects(transport.send({ ...message, meta: { toJSON() { throw unsafe; } } }),
      { deliveryUncertain: false, message: "Message preparation failed" });
    assert.equal(inserts, 0);
    await assert.rejects(transport.send(message), error => error.deliveryUncertain !== false && error.message === "connection lost");
    assert.equal(inserts, 1);
    for (const code of ["42501", "40001", "55P03", "57014", "P0001"]) {
      const text = code === "57014" ? "canceling statement due to user request" : "rejected";
      rejection = Object.assign(new DatabaseError(text, 0, "error"), { severity: "FEHLER", code });
      const rejected = await transport.send({ ...message, id: `rejected-${code}` });
      assert.equal(rejected.accepted, false);
      assert.ok(rejected.error.includes(code));
    }
    assert.equal(inserts, 6);
  } finally { await transport.stop(); }
});

test("non-retryable authorization failure is terminal without provider-specific error codes", async () => {
  let calls = 0;
  let sleeps = 0;
  const replacement = mock.module("pg", { defaultExport: { Pool: class {
    constructor() { throw new Error("must not construct a pool"); }
  } } });
  try {
    const transport = createPostgresTransport({
      host: "test.invalid", user: "test", database: "test", sleep: async () => { sleeps++; },
    });

    await assert.rejects(transport.init({
      self: { id: "test", name: "test" },
      credentials: {
        get: async () => {
          calls++;
          const error = new Error("authorization timed out");
          error.retryable = false;
          throw error;
        },
      },
    }), /authorization timed out/);
    assert.equal(calls, 1);
    assert.equal(sleeps, 0);
    await transport.stop();
  } finally {
    replacement.restore();
  }
});

for (const [attempts, expectedLevels] of [
  [["deferred", "deferred", "deferred"], ["debug"]],
  [["deferred", "database", "deferred"], ["debug", "warning", "debug"]],
  [["deferred", "database", "database"], ["debug", "warning", "error"]],
]) {
  test(`startup preserves the final error and reports each failure sequence: ${attempts.join(", ")}`, async () => {
    const errors = attempts.map((kind, i) => kind === "deferred"
      ? Object.assign(new Error(`Another session is authorizing. Retry in ${i + 1} seconds.`), { authorizationDeferred: true })
      : new Error(`Database operation deferred by server ${i}`));
    const diagnostics = [];
    const sleeps = [];
    let calls = 0;
    const transport = createPostgresTransport({
      host: "test.invalid", user: "test", database: "test",
      loadPg: async () => ({ default: { Pool: class {
        on() {}
        async connect() { throw errors[calls - 1]; }
        async end() {}
      } } }),
      sleep: async ms => sleeps.push(ms),
      log: (message, opts) => {
        if (/deferred|connect failed/.test(message) || ["debug", "warning", "error"].includes(opts?.level)) {
          diagnostics.push({ level: opts?.level, message });
        }
      },
    });
    try {
      await assert.rejects(transport.init({
        self: { id: "s", name: "fixture" },
        credentials: { get: async () => {
          const i = calls++;
          if (attempts[i] === "deferred") throw errors[i];
          return "test-token";
        } },
      }), thrown => thrown === errors.at(-1));
      assert.equal(calls, attempts.length);
      assert.deepEqual(sleeps, [2000, 4000]);
      assert.deepEqual(diagnostics.map(line => line.level), expectedLevels);
      for (const { level, message } of diagnostics) {
        if (level === "debug") assert.match(message, /authorization deferred/);
        if (level === "warning") assert.match(message, /connect failed.*retrying/);
        if (level === "error") assert.match(message, /connect failed.*giving up/);
      }
    } finally { await transport.stop(); }
  });
}

test("poll failures are logged, delay later attempts, recover, and stop cleanly", async (t) => {
  let failing = true;
  let polls = 0;
  const lines = [];
  const replacement = mock.module("pg", {
    defaultExport: {
      Pool: class {
        on() {}
        async connect() {
          return {
            query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
            release() {},
          };
        }
        async query() {
          polls++;
          if (failing) throw new Error("private-user private-database");
          return { rowCount: 1, rows: [] };
        }
        async end() {}
      },
    },
  });
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test", pollIntervalMs: 10,
    log: line => lines.push(line),
  });
  try {
    await transport.init({ self: { id: "test", name: "test" }, credentials: { get: async () => "test-token" } });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    transport.startReceiving(async () => {});
    t.mock.timers.tick(10);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, 1);
    assert.ok(lines.some(line => /poll failed.*next_retry_ms=20.*database operation failed/.test(line)));
    assert.ok(lines.every(line => !/private-user|private-database/.test(line)));
    t.mock.timers.tick(19);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, 1);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(lines.some(line => /poll failed.*next_retry_ms=40/.test(line)));
    failing = false;
    t.mock.timers.tick(40);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(lines.some(line => /poll recovered after 2/.test(line)));
    await transport.stop();
    const before = polls;
    t.mock.timers.tick(100);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, before);
  } finally {
    await transport.stop();
    replacement.restore();
  }
});

test("a helper cooldown never holds back a heartbeat on a newly idle connection", async t => {
  let idle = 0;
  let calls = 0;
  let heartbeats = 0;
  const lines = [];
  class Pool {
    get totalCount() { return 1; }
    get idleCount() { return idle; }
    on() {}
    async connect() {
      return { query: async () => ({ rows: [{ key: "schema_version", value: "2" }] }), release() {} };
    }
    async query(sql) {
      // pg-pool checks out the idle client on the next tick, not in a microtask.
      await new Promise(resolve => process.nextTick(resolve));
      if (sql.includes("last_heartbeat")) heartbeats++;
      return { rows: [], rowCount: 1 };
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test", heartbeatIntervalMs: 0,
    log: line => lines.push(line),
    loadPg: async () => ({ default: { Pool } }),
  });
  await transport.init({
    self: { id: "session", name: "fixture" },
    credentials: { get: async () => {
      if (++calls === 1) return "initial";
      throw Object.assign(new Error("deferred"), { authorizationDeferred: true, retryAfterMs: 300_000 });
    } },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    transport.startReceiving(async () => {});
    for (const interval of [3000, 6000, 12000, 20000]) {
      t.mock.timers.tick(interval);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(calls, 5);
    assert.equal(lines.filter(line => line.includes("reason=authorization deferred")).length, 1);
    assert.ok(!lines.some(line => line.includes("database operation failed")));
    idle = 1;
    t.mock.timers.tick(20000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(heartbeats, 1);
    assert.equal(calls, 5);
  } finally { await transport.stop(); }
});

async function withDeferredRoster(t, stopOnRelease) {
  const { Pool } = (await import("pg")).default;
  const delivery = Promise.withResolvers();
  let connections = 0;
  let authorizations = 0;
  let claims = 0;
  let heartbeats = 0;
  const recovery = [];
  let deliveries = 0;
  class Client extends EventEmitter {
    _queryable = true;
    constructor(options) {
      super();
      this.password = options.password;
    }
    connect(done) {
      connections++;
      this.password().then(() => done(), done);
    }
    query(sql, params, done) {
      if (!done) return Promise.resolve({ rows: [{ key: "schema_version", value: "2" }] });
      let rows = [];
      if (sql.startsWith("SELECT id, name")) rows = [{ id: "peer", name: "peer" }];
      if (sql.startsWith("UPDATE agents SET last_heartbeat") && ++heartbeats === 1) {
        recovery.push("stale");
        return done(null, { rows, rowCount: 0 });
      }
      if (sql.includes("FOR UPDATE SKIP LOCKED") && ++claims === 1) {
        recovery.push("claim");
        rows = [{ id: "message" }];
      }
      done(null, { rows, rowCount: 1 });
    }
    end(done) { this.emit("end"); done?.(); }
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool, Client } }),
  });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    await transport.init({
      self: { id: "session", name: "fixture" },
      onRegistered: () => recovery.push("registered"),
      credentials: { get: async () => {
        authorizations++;
        if (authorizations === 1 || authorizations > 5) return "fixture";
        throw Object.assign(new Error("Another session is authorizing"), { authorizationDeferred: true });
      } },
    });
    await tick(30_000); // Evict the initial migration client before starting the receive clock.
    transport.startReceiving(async () => { deliveries++; await delivery.promise; });
    for (const interval of [3000, 6000, 12000, 24000]) await tick(interval);
    assert.equal(authorizations, 5);
    await tick(1000); // At 46s the next receive retry is still due at 93s.
    assert.deepEqual(await transport.listAgents(), [{ id: "peer", name: "peer" }]);
    if (stopOnRelease) {
      await transport.stop();
      await tick(60_000);
      assert.equal(claims, 0);
      assert.equal(authorizations, 6);
      return;
    }
    await tick(0);
    assert.deepEqual(recovery, ["stale", "registered", "claim"]);
    assert.equal(deliveries, 1);
    await transport.listAgents();
    await tick(10_000);
    assert.equal(claims, 1, "no concurrent drain during delivery");
    delivery.resolve();
    await tick(0);
    for (let i = 1; i <= 12; i++) {
      await tick(2999);
      assert.equal(claims, i);
      await tick(1);
      assert.equal(claims, i + 1);
    }
    await tick(1000);
    assert.equal(claims, 13, "superseded retry did not fire at 93s");
    assert.equal(connections, 2, "only migration and roster opened connections");
    assert.equal(authorizations, 6, "receive reused the roster client without authorization");
    await transport.stop();
    await tick(60_000);
    assert.equal(claims, 13);
    assert.equal(authorizations, 6);
  } finally {
    delivery.resolve();
    await transport.stop();
  }
}

test("an empty-pool deferral reuses a roster connection before pg evicts it", t => withDeferredRoster(t, false));
test("stop cancels a pending roster release during receive backoff", t => withDeferredRoster(t, true));

test("mid-session renewal pre-acquires credentials outside pg's timer only when the pool has no idle client", async () => {
  const order = [];
  const poolOptions = [];
  const state = { idleCount: 1, totalCount: 1 };
  let calls = 0;
  class FakePool {
    constructor(opts) { poolOptions.push(opts); }
    get idleCount() { return state.idleCount; }
    get totalCount() { return state.totalCount; }
    on() {}
    async connect() {
      await poolOptions[0].password();
      return {
        query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
        release() {},
      };
    }
    async query() {
      order.push("pool.query");
      if (state.idleCount === 0) {
        await poolOptions[0].password();
        state.idleCount = 1;
        state.totalCount = 1;
      }
      return { rows: [] };
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: FakePool } }),
  });
  await transport.init({
    self: { id: "test", name: "test" },
    credentials: {
      get: async () => {
        calls++;
        order.push(`cred:${calls}`);
        return `tok-${calls}`;
      },
    },
  });
  assert.ok(poolOptions[0].maxLifetimeSeconds >= 2400 && poolOptions[0].maxLifetimeSeconds < 3000);
  // Idle client available -> skips credential prefetch completely.
  await transport.listAgents();
  assert.equal(calls, 1);
  // Connection recycled -> idleCount=0, totalCount=0 -> prefetches BEFORE pool.query, consumed once.
  state.idleCount = 0;
  state.totalCount = 0;
  await transport.listAgents();
  assert.equal(calls, 2);
  assert.deepEqual(order, ["cred:1", "pool.query", "cred:2", "pool.query"]);
  await transport.stop();
});

test("stop() still ends the pool when credential cleanup rejects and coalesces concurrent stops", async () => {
  let poolEnded = 0;
  let closeCalls = 0;
  class FakePool {
    on() {}
    async connect() {
      return {
        query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
        release() {},
      };
    }
    async end() { poolEnded++; }
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: FakePool } }),
  });
  await transport.init({
    self: { id: "test", name: "test" },
    credentials: {
      get: async () => "tok",
      close: async () => {
        closeCalls++;
        throw new Error("credential cleanup failed");
      },
    },
  });
  const results = await Promise.allSettled([transport.stop(), transport.stop()]);
  assert.ok(results.every(r => r.status === "rejected"));
  assert.equal(closeCalls, 1);
  assert.equal(poolEnded, 1);
});

test("overlapping queries reserve the single idle client and prefetch outside pg's timer for the second", async () => {
  const order = [];
  const poolOptions = [];
  const state = { idleCount: 1, totalCount: 1, waitingCount: 0 };
  let calls = 0;
  class FakePool {
    constructor(opts) { poolOptions.push(opts); }
    get idleCount() { return state.idleCount; }
    get totalCount() { return state.totalCount; }
    get waitingCount() { return state.waitingCount; }
    on() {}
    async connect() {
      await poolOptions[0].password();
      return {
        query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
        release() {},
      };
    }
    query() {
      order.push("pool.query");
      // Mirror pg-pool: idleCount is NOT decremented synchronously on query().
      return new Promise((resolve) => {
        process.nextTick(async () => {
          if (state.idleCount > 0) {
            state.idleCount--;
          } else {
            state.totalCount++;
            await poolOptions[0].password();
          }
          resolve({ rows: [] });
        });
      });
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: FakePool } }),
  });
  await transport.init({
    self: { id: "test", name: "test" },
    credentials: {
      get: async () => {
        calls++;
        order.push(`cred:${calls}`);
        return `tok-${calls}`;
      },
    },
  });
  await Promise.all([transport.listAgents(), transport.listAgents()]);
  // Query 1 used the idle client; Query 2 saw idle reserved and prefetched BEFORE calling pool.query!
  assert.equal(calls, 2);
  assert.deepEqual(order, ["cred:1", "pool.query", "cred:2", "pool.query"]);
  await transport.stop();
});

test("two overlapping queries with two idle clients and pg-pool waitingCount do not prefetch unnecessarily", async () => {
  const state = { idleCount: 2, totalCount: 2, waitingCount: 0 };
  let calls = 0;
  class RealStylePool {
    get idleCount() { return state.idleCount; }
    get totalCount() { return state.totalCount; }
    get waitingCount() { return state.waitingCount; }
    on() {}
    async connect() {
      return {
        query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
        release() {},
      };
    }
    query() {
      // Mirrors real pg-pool: increments waitingCount synchronously before nextTick pulse.
      state.waitingCount++;
      return new Promise((resolve) => {
        process.nextTick(() => {
          state.waitingCount--;
          resolve({ rows: [] });
        });
      });
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: RealStylePool } }),
  });
  await transport.init({
    self: { id: "test", name: "test" },
    credentials: { get: async () => `tok-${++calls}` },
  });
  await Promise.all([transport.listAgents(), transport.listAgents()]);
  assert.equal(calls, 1, "both queries must use existing idle clients without calling credentials.get()");
  await transport.stop();
});

test("stop() during migrate() rejects init() instead of resolving with a null pool", async () => {
  const migrating = Promise.withResolvers();
  const finishMigrate = Promise.withResolvers();
  class FakePool {
    on() {}
    async connect() {
      return {
        query: async () => {
          migrating.resolve();
          await finishMigrate.promise;
          return { rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] };
        },
        release() {},
      };
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: FakePool } }),
  });
  const boot = transport.init({
    self: { id: "test", name: "test" },
    credentials: { get: async () => "tok" },
  });
  await migrating.promise;
  const stopping = transport.stop();
  finishMigrate.resolve();
  await stopping;
  await assert.rejects(boot, /stopped during initialization/);
});

test("stop() aborts stalled migrate() client stream immediately and bounds stalled pool.end()", async () => {
  const locked = Promise.withResolvers();
  let abortQuery;
  let destroyed = 0;
  let releasedWithErr = null;
  let endCalled = 0;
  class HangingPool {
    on() {}
    async connect() {
      const client = {
        connection: {
          stream: {
            destroy(err) {
              destroyed++;
              abortQuery?.(err);
            },
          },
        },
        query: (sql) => {
          if (sql.includes("pg_advisory_xact_lock")) {
            locked.resolve();
            return new Promise((_resolve, reject) => { abortQuery = reject; });
          }
          return Promise.resolve({ rows: [] });
        },
        release(err) { releasedWithErr = err; },
      };
      return client;
    }
    end() {
      endCalled++;
      return new Promise(() => {}); // simulates stalled pool.end()
    }
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    stopTimeoutMs: 20,
    loadPg: async () => ({ default: { Pool: HangingPool } }),
  });
  const boot = transport.init({
    self: { id: "test", name: "test" },
    credentials: { get: async () => "tok" },
  });
  const bootRejected = assert.rejects(boot, /postgres transport stopped/);
  await locked.promise;
  await transport.stop();
  await bootRejected;
  assert.ok(destroyed >= 1);
  assert.ok(releasedWithErr);
  assert.equal(endCalled, 1);
});

test("at-capacity pool still pre-acquires credentials outside pg's timer when retiring an expired client", async () => {
  const order = [];
  const poolOptions = [];
  const state = { idleCount: 0, totalCount: 4, waitingCount: 0 };
  let calls = 0;
  class FullPool {
    constructor(opts) { poolOptions.push(opts); }
    get idleCount() { return state.idleCount; }
    get totalCount() { return state.totalCount; }
    get waitingCount() { return state.waitingCount; }
    on() {}
    async connect() {
      await poolOptions[0].password();
      return {
        query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
        release() {},
      };
    }
    async query() {
      order.push("pool.query");
      // Simulates an expired busy client retiring and opening a replacement inside pg's timer.
      await poolOptions[0].password();
      return { rows: [] };
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: FullPool } }),
  });
  await transport.init({
    self: { id: "test", name: "test" },
    credentials: {
      get: async () => {
        calls++;
        order.push(`cred:${calls}`);
        return `tok-${calls}`;
      },
    },
  });
  await transport.listAgents();
  assert.equal(calls, 2);
  assert.deepEqual(order, ["cred:1", "cred:2", "pool.query"]);
  await transport.stop();
});

test("stop() unblocks init() when a conforming credential provider omits close() and get() hangs", async () => {
  const started = Promise.withResolvers();
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: class { constructor() { throw new Error("unexpected pool"); } } } }),
  });
  const boot = transport.init({
    self: { id: "test", name: "test" },
    credentials: {
      get: () => {
        started.resolve();
        return new Promise(() => {});
      },
    },
  });
  const bootRejected = assert.rejects(boot, /stopped during authorization/);
  await started.promise;
  await transport.stop();
  await bootRejected;
});

test("at-capacity pool still reuses returning healthy connection when credential prefetch fails", async () => {
  let calls = 0;
  let queries = 0;
  class BusyHealthyPool {
    get idleCount() { return 0; }
    get totalCount() { return 4; }
    get waitingCount() { return 0; }
    on() {}
    async connect() {
      return {
        query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
        release() {},
      };
    }
    async query() {
      queries++;
      return { rows: [] };
    }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: BusyHealthyPool } }),
  });
  await transport.init({
    self: { id: "test", name: "test" },
    credentials: {
      get: async () => {
        if (++calls === 1) return "initial-tok";
        throw new Error("az login required");
      },
    },
  });
  const agents = await transport.listAgents();
  assert.deepEqual(agents, []);
  assert.equal(queries, 1);
  assert.equal(calls, 2);
  await transport.stop();
});

test("failing prefetch propagates error when busy connections retired below POOL_MAX during wait", async () => {
  const state = { idleCount: 0, totalCount: 4, waitingCount: 0 };
  let calls = 0;
  let queries = 0;
  class RetiringPool {
    get idleCount() { return state.idleCount; }
    get totalCount() { return state.totalCount; }
    get waitingCount() { return state.waitingCount; }
    on() {}
    async connect() {
      return {
        query: async () => ({ rows: [{ key: "schema_version", value: "999" }, { key: "min_reader_version", value: "1" }] }),
        release() {},
      };
    }
    async query() { queries++; return { rows: [] }; }
    async end() {}
  }
  const transport = createPostgresTransport({
    host: "test.invalid", user: "test", database: "test",
    loadPg: async () => ({ default: { Pool: RetiringPool } }),
  });
  await transport.init({
    self: { id: "test", name: "test" },
    credentials: {
      get: async () => {
        if (++calls === 1) return "initial-tok";
        state.totalCount = 2; // connections retired while auth was running
        throw new Error("az login required");
      },
    },
  });
  await assert.rejects(transport.listAgents(), /az login required/);
  assert.equal(queries, 0);
  assert.equal(calls, 2);
  await transport.stop();
});

test("real pg driver: stop() aborts pre-handshake stall and checked-out stalled migration without uncaught error", async (t) => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));

  // Case A: TCP server accepts and stalls before PostgreSQL startup handshake completes.
  const acceptedA = Promise.withResolvers();
  const socketsA = new Set();
  const srvA = createServer((sock) => {
    socketsA.add(sock);
    sock.on("close", () => socketsA.delete(sock));
    acceptedA.resolve();
  });
  await new Promise((r) => srvA.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const s of socketsA) s.destroy();
    srvA.close();
  });

  const tA = createPostgresTransport({
    host: "127.0.0.1", port: srvA.address().port, user: "test", database: "test",
    ssl: false, connectionTimeoutMillis: 15_000, stopTimeoutMs: 500, connectMaxAttempts: 1,
  });
  const bootA = tA.init({ self: { id: "a", name: "a" }, credentials: { get: async () => "pw" } });
  const bootARejected = assert.rejects(bootA, /stopped|terminated/i);
  await acceptedA.promise;
  await tA.stop();
  await bootARejected;

  // Case B: Minimal PG wire stub completes AuthOk + BEGIN, then stalls on pg_advisory_xact_lock.
  const lockedB = Promise.withResolvers();
  const socketsB = new Set();
  const authOkAndReady = Buffer.from([
    0x52, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, // AuthOk
    0x5a, 0x00, 0x00, 0x00, 0x05, 0x49,                   // ReadyForQuery ('I')
  ]);
  const beginComplete = Buffer.concat([
    Buffer.from([0x43, 0x00, 0x00, 0x00, 0x0a]), Buffer.from("BEGIN\0"),
    Buffer.from([0x5a, 0x00, 0x00, 0x00, 0x05, 0x54]),    // ReadyForQuery ('T')
  ]);
  const srvB = createServer((sock) => {
    socketsB.add(sock);
    sock.on("close", () => socketsB.delete(sock));
    let started = false;
    sock.on("data", (chunk) => {
      if (!started) {
        started = true;
        sock.write(authOkAndReady);
        return;
      }
      const text = chunk.toString("utf8");
      if (text.includes("BEGIN")) {
        sock.write(beginComplete);
      } else if (text.includes("pg_advisory_xact_lock")) {
        lockedB.resolve(); // hold lock forever until client aborts
      }
    });
  });
  await new Promise((r) => srvB.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const s of socketsB) s.destroy();
    srvB.close();
  });

  const tB = createPostgresTransport({
    host: "127.0.0.1", port: srvB.address().port, user: "test", database: "test",
    ssl: false, connectionTimeoutMillis: 15_000, stopTimeoutMs: 500, connectMaxAttempts: 1,
  });
  const bootB = tB.init({ self: { id: "b", name: "b" }, credentials: { get: async () => "pw" } });
  const bootBRejected = assert.rejects(bootB, /stopped during initialization/);
  await lockedB.promise;
  await tB.stop();
  await bootBRejected;
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(uncaught, []);
});
