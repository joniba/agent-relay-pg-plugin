import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createPostgresTransport } from "../transport/postgres.mjs";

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
