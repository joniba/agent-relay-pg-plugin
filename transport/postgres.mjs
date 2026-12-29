// `pg` is loaded LAZILY inside init() (see below), NOT at module top — so this
// plugin's `node_modules` is touched only when a session actually opts into the
// cross-machine Postgres transport.
//
// This module is SELF-CONTAINED: it depends only on `pg` and the (duck-typed)
// Credentials seam passed via ctx.credentials. It imports NOTHING from agent-relay
// core — the seam contracts referenced in JSDoc below are documentation only.

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The driver does not supply a network code on these connection failures.
const connectionFailures = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
  "Connection terminated unexpectedly",
  "timeout expired",
]);

function statementTimeout(error) {
  return error.code === "57014" && /statement timeout/i.test(error.message);
}

function startupFailure(error) {
  if (!(error instanceof Error) || error.retryable === false || error.retryOnDemand !== undefined) return error;
  let recoveryKind;
  if (!error.code && connectionFailures.has(error.message)) {
    recoveryKind = error.message === "Connection terminated unexpectedly" ? "network" : "connection-timeout";
  } else if (["08000", "08001", "08003", "08006"].includes(error.code)) {
    recoveryKind = "network";
  } else if (["57P01", "57P02", "57P03", "53300", "55P03", "40P01", "40001"].includes(error.code)) {
    recoveryKind = "service-busy";
  } else if (["25P03", "25P04", "57P05"].includes(error.code) || statementTimeout(error)) {
    recoveryKind = "query-timeout";
  } else {
    return error;
  }
  return Object.assign(new Error(error.message, { cause: error }), {
    code: error.code, retryOnDemand: true, recoveryKind,
  });
}

// The pool emits connect before removing its idle listener, but a client can
// emit an error before the checkout promise resumes. Keep only the first fault.
const clientFailures = new WeakMap();
function rememberFailure(error) {
  if (!clientFailures.has(this)) clientFailures.set(this, error);
}

function checkedOutClient(raw, timeoutMs, abort) {
  const temporary = !raw.listeners?.("error").includes(rememberFailure);
  if (temporary) raw.on?.("error", rememberFailure);
  return {
    raw,
    async query(text, values) {
      const failure = clientFailures.get(raw);
      if (failure) throw failure;
      if (!timeoutMs) return raw.query(text, values);
      try {
        return await raw.query({ text, values, query_timeout: timeoutMs });
      } catch (error) {
        if (error?.message === "Query read timeout") {
          // A read timeout alone does not cancel the statement on the server.
          const timeout = Object.assign(new Error("Database recovery query timed out."), {
            retryOnDemand: true, recoveryKind: "query-timeout",
          });
          clientFailures.set(raw, timeout);
          abort(raw);
          throw timeout;
        }
        throw error;
      }
    },
    release(discard) {
      if (temporary) raw.off?.("error", rememberFailure);
      raw.release(discard || clientFailures.has(raw) || undefined);
    },
  };
}

async function acquireStartupLock(client, key, recovery) {
  if (!recovery) {
    await client.query("SELECT pg_advisory_xact_lock($1)", [key]);
    return;
  }
  const result = await client.query("SELECT pg_try_advisory_xact_lock($1) AS acquired", [key]);
  if (result.rows[0]?.acquired !== true) {
    throw Object.assign(new Error("Another database startup holds the lock. Retry when it finishes."), {
      retryOnDemand: true, recoveryKind: "service-busy", retryAfterMs: 2000,
    });
  }
}

function databaseFailureReason(error) {
  const code = error?.code;
  if (error?.authorizationDeferred === true) return "authorization deferred";
  if (["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"].includes(code)) {
    return code;
  }
  if (error instanceof SchemaTooNewError) return "database schema is not readable by this version";
  if (error?.retryable === false && /timeout|timed out|exceeded/i.test(String(error?.message ?? ""))) {
    return "authorization deadline exceeded";
  }
  if (typeof code === "string" && /^\d[0-9A-Z]{4}$/.test(code)) return `SQLSTATE ${code}`;
  if (/timeout|timed out/i.test(String(error?.message ?? ""))) return "database connection timed out";
  return "database operation failed";
}

/**
 * Coerce an attributes bag to something `||` can merge.
 *
 * `setAttributes` validates its input; `register` took `identity.attributes` on
 * trust, and this transport is duck-typed and self-contained, so it cannot assume
 * core checked. Postgres treats a non-object operand of `||` as a single-element
 * array, which turns the column into a jsonb ARRAY — after which merges append
 * instead of merging, key removal silently does nothing, and there is no path back
 * through any exposed operation.
 *
 * Checked on the SERIALISED form, because that is what actually reaches the database:
 * an object carrying a `toJSON` returning an array passes every structural test here
 * and still stringifies to `[…]`.
 */
function plainObject(value) {
  try {
    const parsed = JSON.parse(JSON.stringify(value ?? {}));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Keys this transport asserts itself, which a session therefore may not publish. */
const RESERVED_KEYS = new Set(["machine"]);

/**
 * The attributes column as a *mergeable* expression.
 *
 * Mirrors core's guard on the local transport, and for the same reason: the read path
 * tolerates a bad column value, so the write path must too, or the two disagree about
 * whether one is survivable. `NOT NULL DEFAULT '{}'` makes NULL unreachable, but the
 * jsonb TYPE is unconstrained — a foreign writer, or a direct UPDATE, can leave an
 * array or a scalar there, and every subsequent operation would report success while
 * making it worse.
 */
const VALID_ATTRIBUTES_OF = (table) => {
  const col = table ? `${table}.attributes` : "attributes";
  return `CASE WHEN jsonb_typeof(${col}) = 'object' THEN ${col} ELSE '{}'::jsonb END`;
};
const VALID_ATTRIBUTES = VALID_ATTRIBUTES_OF();

/**
 * Cross-machine Transport: a shared PostgreSQL store + interval poll. The
 * cross-machine analogue of `sqlite-poll.mjs` — same two-table model (an `agents`
 * registry + a `messages` inbox), same contract, so the core is unchanged. Only
 * the substrate moved across the machine boundary; the wake stays in-process.
 *
 * VENDOR-NEUTRAL: this module depends only on `pg` and the Credentials seam. It
 * works against ANY PostgreSQL (local Docker, Azure, RDS, self-hosted). The
 * Azure-specific credential is supplied via `ctx.credentials` (see the `azure/`
 * lib); nothing Azure appears here.
 *
 * Honors {@link Transport}:
 *   - `register` resolves alias collisions **atomically across machines** under a
 *     Postgres advisory lock (the cross-machine analogue of SQLite's
 *     `BEGIN IMMEDIATE`), and marks the row `online`.
 *   - `deregister` marks the row offline (does NOT delete) so an exact-id send to
 *     a momentarily-away session is still durable.
 *   - `startReceiving` claims pending rows with `FOR UPDATE SKIP LOCKED` + a
 *     short lease (no overlapping/duplicate wake), wakes via `onMessage`, and
 *     DELETEs on success / dead-letters after `maxAttempts`. The heartbeat is
 *     non-resurrecting: a session that went stale re-registers before going live.
 *   - `meta` is round-tripped as `jsonb` (opaque).
 *
 * @param {object} opts
 * @param {string} opts.host
 * @param {string} opts.user
 * @param {string} opts.database
 * @param {number} [opts.port]                 Default 5432.
 * @param {number} [opts.connectionTimeoutMillis] Per-connection acquire timeout so a
 *   blocked/slow connect fails fast instead of hanging boot (default 30000).
 * @param {number} [opts.connectMaxAttempts]    How many times init() retries the
 *   initial connect before giving up (default 3). A deterministic schema-version
 *   error is never retried.
 * @param {boolean} [opts.recovery] Explicit reconnect: use one client through initial registration.
 * @param {number[]} [opts.connectBackoffsMs]   Backoff before each retry (default
 *   [2000, 4000]); index i is the wait after attempt i+1.
 * @param {(ms: number) => Promise<void>} [opts.sleep]   Backoff sleep (injectable for tests).
 * @param {boolean|object} [opts.ssl]          `pg` ssl option. Default
 *   `{ rejectUnauthorized: true }`; pass `false` for a local Docker server.
 * @param {number} [opts.pollIntervalMs]       Poll cadence (default 3000).
 * @param {number} [opts.heartbeatIntervalMs]  Heartbeat cadence (default 9000;
 *   decoupled from poll to cut write amplification).
 * @param {number} [opts.staleMs]              Liveness window (default 45000).
 * @param {number} [opts.leaseMs]              In-flight claim lease (default 30000).
 * @param {number} [opts.maxAttempts]          Redelivery cap before dead-letter (default 5).
 * @param {number} [opts.maxPerPoll]           Messages handled per cycle (default 10).
 * @param {number} [opts.sweepIntervalMs]      Base cleanup cadence (default 1_200_000 =
 *   20 min; each run is jittered to ~15–30 min so concurrent sessions rarely contend).
 * @param {number} [opts.messageTtlMs]         Delete messages older than this, any status
 *   (default 86_400_000 = 24 h).
 * @param {number} [opts.agentRetentionMs]     Drop agent rows not heartbeating within this
 *   window (default 604_800_000 = 7 d; LONGER than the message TTL so durable exact-id
 *   delivery to an away machine isn't cut short).
 * @param {string} [opts.machine]   This session's machine/host label. The PLUGIN
 *   provides it (core is machine-agnostic); it is stored as the agent's
 *   `device_name` and surfaced on `listAgents` entries as `attributes.machine`.
 * @param {Logger} [opts.log]   Optional diagnostic logger.
 * @param {() => Promise<object>} [opts.loadPg] Lazy module loader, injectable for tests.
 * @returns {Transport}
 */
export function createPostgresTransport({
  host,
  user,
  database,
  machine,
  port = 5432,
  connectionTimeoutMillis = 30000,
  connectMaxAttempts = 3,
  recovery = false,
  connectBackoffsMs = [2000, 4000],
  maxLifetimeSeconds = 2400 + Math.floor(Math.random() * 600),
  sleep = defaultSleep,
  ssl = { rejectUnauthorized: true },
  driverOptions = {},
  pollIntervalMs = 3000,
  heartbeatIntervalMs = 9000,
  staleMs = 45000,
  leaseMs = 30000,
  maxAttempts = 5,
  maxPerPoll = 10,
  sweepIntervalMs = 1_200_000,
  messageTtlMs = 86_400_000,
  agentRetentionMs = 604_800_000,
  log = () => {},
  loadPg = () => import("pg"),
  stopTimeoutMs = 5_000,
  debug = false,
} = {}) {
  if (!host) throw new Error("postgres transport requires a host");
  if (!user) throw new Error("postgres transport requires a user");
  if (!database) throw new Error("postgres transport requires a database");

  const POOL_MAX = 4;
  if (recovery && (!Number.isFinite(connectionTimeoutMillis) || connectionTimeoutMillis <= 0)) {
    connectionTimeoutMillis = 30_000;
  }
  const pooledRetryLimitMs = 20_000;
  const prefetchTtlMs = Math.min(Math.max(connectionTimeoutMillis, 15_000), 60_000);
  const staleSecs = staleMs / 1000;
  const leaseSecs = leaseMs / 1000;
  const messageTtlSecs = messageTtlMs / 1000;
  const agentRetentionSecs = agentRetentionMs / 1000;

  /** @type {import('pg').Pool} */
  let pool;
  /** Lazily-imported `pg` module namespace (loaded once in init). */
  let pg;
  /** @type {AgentIdentity} */
  let self;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let releaseCheck = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let sweepTimer = null;
  let draining = false;
  let drainPromise = null;
  let migrating = false;
  let stopped = false;
  let stopping = null;
  let deregistered = false;
  let lastHeartbeat = 0;
  let credentials = null;
  let prefetchedPasswords = [];
  let reservedIdle = 0;
  let failedPolls = 0;
  let authorizationDeferred = false;
  let onRegistered;
  const activeClients = new Set();
  let migrateClient = null;
  let registrationClient = null;
  let retirementConfirmed = true;
  let retiringPool = null;
  const stopWaiters = new Set();
  const STOP_SENTINEL = Symbol("stopped");

  function notifyStopped() {
    for (const wake of stopWaiters) wake();
    stopWaiters.clear();
  }

  function abortClient(client) {
    try {
      // Checked-out / connecting pg clients have no pool idle error listener; attach a
      // no-op listener before teardown so an asynchronous socket error cannot crash Node.
      if (
        typeof client?.listenerCount === "function" &&
        client.listenerCount("error") === 0 &&
        typeof client.on === "function"
      ) {
        client.on("error", () => {});
      }
      const stream = client?.connection?.stream;
      if (client?._connecting && stream && typeof stream.destroy === "function") {
        // While connecting, client.end() sets _ending=true which suppresses pg's
        // _connectionCallback(error), leaving pool.connect() hung until timeout.
        if (!stream.destroyed) stream.destroy();
        return;
      }
      if (typeof client?.end === "function") {
        Promise.resolve(client.end()).catch(() => {});
      }
      if (stream && typeof stream.destroy === "function" && !stream.destroyed) {
        // Destroy without an Error argument once client.end() has marked the client
        // ending so pg rejects active queries cleanly without emitting 'error'.
        stream.destroy();
      }
    } catch {
      /* best-effort teardown */
    }
  }

  function abortActiveClients() {
    const targets = new Set(activeClients);
    if (migrateClient) targets.add(migrateClient);
    for (const client of targets) abortClient(client);
  }

  function abortConnectingClients() {
    for (const client of activeClients) {
      if (client?._connecting) abortClient(client);
    }
  }

  function computeStopDeadline() {
    if (stopTimeoutMs == null || stopTimeoutMs === Infinity || stopTimeoutMs < 0) return Infinity;
    return Date.now() + (Number.isFinite(stopTimeoutMs) ? stopTimeoutMs : 0);
  }

  async function awaitWithDeadline(promise, deadline) {
    const settled = Promise.resolve(promise).then(value => value !== false, () => false);
    if (deadline === Infinity) return settled;
    let t;
    try {
      return await Promise.race([
        settled,
        new Promise((resolve) => {
          // Keep referenced while awaited (cleared in finally) so a stalled promise
          // with no other handles cannot let Node exit before teardown advances.
          t = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(t);
    }
  }

  async function endPoolBounded(targetPool, deadline) {
    if (!targetPool) return;
    const ended = await awaitWithDeadline(Promise.resolve().then(() => targetPool.end()), deadline);
    if (!ended) {
      retirementConfirmed = false;
      abortActiveClients();
    } else {
      for (const client of activeClients) {
        if (!client?._ended && client?.connection?.stream && !client.connection.stream.destroyed) {
          abortClient(client);
        }
      }
    }
    activeClients.clear();
  }

  async function acquireCredentials() {
    if (stopped) throw new Error("postgres transport stopped during authorization");
    const pending = Promise.resolve().then(() => {
      if (stopped) throw new Error("postgres transport stopped during authorization");
      return credentials.get();
    });
    let onStop;
    const stoppedEarly = new Promise((resolve) => {
      onStop = () => resolve(STOP_SENTINEL);
      stopWaiters.add(onStop);
    });
    try {
      const result = await Promise.race([pending, stoppedEarly]);
      if (result === STOP_SENTINEL || stopped) {
        pending.catch(() => {});
        throw new Error("postgres transport stopped during authorization");
      }
      return result;
    } finally {
      stopWaiters.delete(onStop);
    }
  }

  const pollDelayMs = () => {
    // Give a returning pooled connection a chance before its 30s idle timeout.
    // This does not shorten the credential provider's launch cooldown.
    const limit = authorizationDeferred && pool?.totalCount > 0 ? pooledRetryLimitMs : 60_000;
    return Math.min(limit, pollIntervalMs * 2 ** Math.min(failedPolls, 5));
  };

  function prunePrefetchedPasswords(now = Date.now()) {
    while (prefetchedPasswords.length > 0 && now > prefetchedPasswords[0].expiresAt) {
      prefetchedPasswords.shift();
    }
  }

  function consumePrefetchedPassword() {
    const now = Date.now();
    prunePrefetchedPasswords(now);
    if (prefetchedPasswords.length === 0) return { hit: false, value: undefined };
    return { hit: true, value: prefetchedPasswords.pop().value };
  }

  function hasAvailableIdleClient() {
    if (typeof pool?.idleCount !== "number" || typeof pool?.totalCount !== "number") return null;
    const waiting = typeof pool.waitingCount === "number" ? pool.waitingCount : 0;
    return pool.idleCount - waiting - reservedIdle > 0;
  }

  function releaseIdleReservation() {
    process.nextTick(() => {
      if (reservedIdle > 0) reservedIdle--;
    });
  }

  // Pre-acquire credentials outside pg's connectionTimeoutMillis whenever the pool
  // has no unreserved idle client, including at capacity where a retired busy client
  // may be replaced for a queued request. When already at POOL_MAX, a prefetch error
  // does not block reusing a returning healthy client; if pg actually opens a new
  // connection, the pool password callback surfaces the error there.
  async function preparePoolCredentials() {
    if (stopped || !credentials || !pool) return false;
    const available = hasAvailableIdleClient();
    if (available !== false) return false;
    let value;
    try {
      value = (await acquireCredentials()) ?? undefined;
    } catch (err) {
      if (!stopped && pool) {
        if (pool.totalCount >= POOL_MAX) return false;
        if (hasAvailableIdleClient() === true) {
          // Reserve synchronously in catch so concurrent failing waiters cannot
          // both claim the same returning idle client before run() executes.
          reservedIdle++;
          return true;
        }
      }
      throw err;
    }
    if (stopped) throw new Error("postgres transport stopped during authorization");
    const now = Date.now();
    prunePrefetchedPasswords(now);
    while (prefetchedPasswords.length >= POOL_MAX) prefetchedPasswords.shift();
    prefetchedPasswords.push({ value, expiresAt: now + prefetchTtlMs });
    return false;
  }

  function runWithIdleReservation(run, preReserved = false) {
    const waitingBefore = typeof pool.waitingCount === "number" ? pool.waitingCount : null;
    let promise;
    try {
      promise = run();
    } catch (err) {
      if (preReserved && reservedIdle > 0) reservedIdle--;
      throw err;
    }
    // Real pg-pool increments waitingCount synchronously when queueing on an idle
    // client; only keep the local reservation when waitingCount did not advance.
    const poolTracked = waitingBefore !== null && pool.waitingCount > waitingBefore;
    if (preReserved) {
      if (poolTracked) {
        if (reservedIdle > 0) reservedIdle--;
      } else {
        releaseIdleReservation();
      }
    } else if (!poolTracked) {
      reservedIdle++;
      releaseIdleReservation();
    }
    return promise;
  }

  async function withPoolCredentials(run) {
    if (stopped || !pool) throw new Error("postgres transport stopped");
    const available = hasAvailableIdleClient();
    if (available === true) return runWithIdleReservation(run);
    let reuseIdle = false;
    if (available === false) reuseIdle = await preparePoolCredentials();
    if (stopped || !pool) {
      if (reuseIdle && reservedIdle > 0) reservedIdle--;
      throw new Error("postgres transport stopped");
    }
    if (reuseIdle) return runWithIdleReservation(run, true);
    return run();
  }

  const poolQuery = (sql, params) => withPoolCredentials(() => pool.query(sql, params));
  const poolConnect = async () => checkedOutClient(await withPoolCredentials(() => pool.connect()));

  // ── alias collision resolution (advisory-locked, cross-machine atomic) ──────
  async function register(identity) {
    self = identity;
    deregistered = false; // coming online (clears a prior intentional offline)
    const candidates =
      Array.isArray(identity.candidates) && identity.candidates.length ? identity.candidates : null;
    const recovering = registrationClient !== null;
    const client = registrationClient ?? await poolConnect().catch(error => { throw startupFailure(error); });
    registrationClient = null;
    let inTransaction = false;
    let committed = false;
    let failed = false;
    try {
      if (stopped || deregistered) throw new Error("postgres transport stopped during registration");
      await client.query("BEGIN");
      inTransaction = true;
      // Serialize alias acquisition across ALL machines (released at COMMIT).
      await acquireStartupLock(client, ALIAS_LOCK_KEY, recovering);
      let name = identity.name;
      if (candidates) {
        const taken = new Set(
          (
            await client.query(
              `SELECT name FROM agents
               WHERE id <> $1 AND online AND last_heartbeat >= now() - make_interval(secs => $2)`,
              [identity.id, staleSecs],
            )
          ).rows.map((r) => r.name),
        );
        name = candidates.find((c) => !taken.has(c)) ?? candidates[0];
      }
      await client.query(
        `INSERT INTO agents (id, name, device_name, online, registered_at, last_heartbeat, attributes)
         VALUES ($1, $2, $3, true, now(), now(), $4::jsonb)
         ON CONFLICT (id) DO UPDATE
           SET name = excluded.name, device_name = excluded.device_name,
               online = true, last_heartbeat = now(),
               -- MERGE, never replace. A resuming session supplies no attributes —
               -- they live here, not in its configuration — so replacing would erase
               -- everything it had published before anything could notice.
               attributes = ${VALID_ATTRIBUTES_OF("agents")} || excluded.attributes`,
        [identity.id, name, machine ?? null, JSON.stringify(plainObject(identity.attributes))],
      );
      if (stopped || deregistered) throw new Error("postgres transport stopped during registration");
      await client.query("COMMIT");
      committed = true;
      if (stopped || deregistered) {
        deregistered = true;
        await client
          .query("UPDATE agents SET online = false WHERE id = $1", [identity.id])
          .catch(() => {});
        throw new Error("postgres transport stopped during registration");
      }
      if (identity.name !== name) identity.name = name; // publish only the committed identity
    } catch (err) {
      failed = true;
      if (inTransaction && !committed) await client.query("ROLLBACK").catch(() => {});
      throw startupFailure(err);
    } finally {
      client.release(failed || undefined);
    }
    if (!stopped && !deregistered) {
      try {
        const res = onRegistered?.(identity);
        if (res && typeof res.then === "function") {
          res.catch(() => {
            log("postgres: registration notification callback failed", { level: "warning" });
          });
        }
      } catch {
        log("postgres: registration notification callback failed", { level: "warning" });
      }
    }
  }

  function toMessage(row) {
    /** @type {Message} */
    const message = {
      id: row.id,
      from: row.from_name,
      to: row.to_target,
      body: row.body,
      ts: row.ts instanceof Date ? row.ts.toISOString() : String(row.ts),
      meta: row.meta ?? {},
    };
    if (row.in_reply_to) message.inReplyTo = row.in_reply_to;
    return message;
  }

  // ── session-owned cleanup (jittered; only ONE session sweeps per window) ─────
  // Every live session schedules a sweep, but `pg_try_advisory_xact_lock` makes
  // all-but-one a cheap no-op per window. No always-on infra (RD-CM: cleanup
  // waits for the next live session if none is up — acceptable at single-user
  // scale). Exposed on the transport so the integration suite can drive it.
  async function sweep() {
    const client = await poolConnect();
    try {
      await client.query("BEGIN");
      // Try-lock (non-blocking): if another session already holds it this window,
      // we no-op. Released automatically at COMMIT/ROLLBACK (xact-scoped).
      const got = (
        await client.query("SELECT pg_try_advisory_xact_lock($1) AS ok", [SWEEP_LOCK_KEY])
      ).rows[0].ok;
      if (!got) {
        await client.query("ROLLBACK");
        return { swept: false, skipped: true };
      }
      // Messages older than the TTL go (any status — pending/dead alike). `ts` is
      // the sender's timestamp; at a 24 h window cross-machine skew is immaterial.
      const msgs = await client.query(
        "DELETE FROM messages WHERE ts < now() - make_interval(secs => $1)",
        [messageTtlSecs],
      );
      // Known recipients are retained LONGER than messages so durable exact-id
      // delivery to an away machine isn't cut short; drop only long-stale rows.
      const agents = await client.query(
        "DELETE FROM agents WHERE last_heartbeat < now() - make_interval(secs => $1)",
        [agentRetentionSecs],
      );
      await client.query("COMMIT");
      // Routine cleanup is background noise in the session timeline, so it's
      // silent by default. Enable `debug` (AGENT_RELAY_DEBUG) to trace EVERY
      // sweep — including no-ops — when diagnosing whether cleanup is running.
      // Sweep ERRORS (below) are NOT gated: a failing sweep is a real fault.
      if (debug) {
        log(`postgres sweep: removed ${msgs.rowCount} message(s), ${agents.rowCount} stale agent(s)`);
      }
      return { swept: true, messages: msgs.rowCount, agents: agents.rowCount };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      log(`postgres sweep error: ${databaseFailureReason(err)}`);
      return { swept: false, error: err.message };
    } finally {
      client.release();
    }
  }

  function scheduleSweep() {
    if (stopped) return;
    // Long, randomized interval (~15–30 min for the 20 min base) so concurrent
    // sessions rarely contend; the try-lock makes the loser a cheap no-op.
    const delay = sweepIntervalMs * (0.75 + Math.random() * 0.75);
    sweepTimer = setTimeout(async () => {
      if (stopped) return;
      try {
        await sweep();
      } catch {
        // sweep() logs its own errors; cleanup must never crash the loop.
      }
      scheduleSweep();
    }, delay);
    if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  }

  return {
    async init(ctx) {
      if (stopped) throw new Error("postgres transport stopped before initialization");
      self = ctx.self;
      credentials = ctx.credentials;
      onRegistered = ctx.onRegistered;
      // Load `pg` on demand. If it isn't installed, this is the cross-machine
      // opt-in path without its dependency — surface a clear, actionable error
      // (the entry then surfaces the failure and the relay goes inactive).
      if (!pg) {
        try {
          pg = (await loadPg()).default;
        } catch (err) {
          throw new Error(
            "the 'postgres' transport requires the 'pg' package — run `npm install` " +
              `in the agent-relay-pg plugin folder (original: ${err.message})`,
          );
        }
      }
      if (stopped) throw new Error("postgres transport stopped before initialization");

      // Connect-retry lives HERE: the transport owns its own connect resilience
      // (the entry no longer retries). A transient/slow initial connect is retried
      // a few times — each attempt bounded by the pool's connectionTimeoutMillis
      // fast-fail — with a bounded backoff. A DETERMINISTIC schema failure
      // (SchemaTooNewError) can't heal, so it is NOT retried. On terminal
      // failure the error propagates so the entry marks the relay inactive.
      const attempts = recovery ? 1 : Math.max(1, connectMaxAttempts);
      let startupDeferred = false;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (stopped) throw new Error("postgres transport stopped during initialization");
        try {
          const authorizationStarted = Date.now();
          log(`postgres: acquiring authorization before connection attempt=${attempt}`);
          const initialValue = (await acquireCredentials()) ?? undefined;
          if (stopped) throw new Error("postgres transport stopped during authorization");
          prefetchedPasswords.push({ value: initialValue, expiresAt: Date.now() + prefetchTtlMs });
          log(`postgres: authorization ready elapsed_ms=${Date.now() - authorizationStarted}; starting database timer`);
          const TrackedClient =
            typeof pg.Client === "function"
              ? class extends pg.Client {
                  constructor(cfg) {
                    super(cfg);
                    activeClients.add(this);
                    this.once("end", () => activeClients.delete(this));
                  }
                }
              : undefined;
          pool = new pg.Pool({
            ...driverOptions,
            host,
            user,
            database,
            port,
            ssl,
            ...(TrackedClient ? { Client: TrackedClient } : {}),
            password: async () => {
              const prefetched = consumePrefetchedPassword();
              if (prefetched.hit) return prefetched.value;
              return (await acquireCredentials()) ?? undefined;
            },
            max: POOL_MAX,
            maxLifetimeSeconds, // jittered 40–50 min so concurrent sessions don't renew together
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis,
          });
          pool.on("error", (err) => log(`pg pool error: ${databaseFailureReason(err)}`));
          pool.on("connect", (client) => {
            activeClients.add(client);
            client.on("error", rememberFailure);
            client.once("end", () => client.off("error", rememberFailure));
          });
          pool.on("remove", (client) => activeClients.delete(client));
          const connectionStarted = Date.now();
          migrating = true;
          try {
            const retained = recovery ? checkedOutClient(await pool.connect(), connectionTimeoutMillis, abortClient) : null;
            await migrate(pool, log, {
              retained,
              onClient: (client) => { migrateClient = client; },
              isStopped: () => stopped,
            });
            if (stopped) retained?.release(true);
            else registrationClient = retained;
          } finally {
            migrating = false;
          }
          if (stopped) throw new Error("postgres transport stopped during initialization");
          log(`postgres: database connection ready elapsed_ms=${Date.now() - connectionStarted}`);
          return; // connected + schema ready
        } catch (err) {
          prefetchedPasswords.length = 0;
          // This attempt failed (unreachable host, bad creds, refuse-newer schema,
          // …) — release the pool so a leaked idle client can't keep the process
          // alive, then decide whether to retry.
          const failedPool = pool;
          pool = null;
          if (failedPool) {
            retiringPool = endPoolBounded(failedPool, computeStopDeadline());
            try { await retiringPool; }
            finally { retiringPool = null; }
            if (!retirementConfirmed) throw err;
          }
          // Deterministic by TYPE or generic non-retryable seam flag, not by
          // provider-specific error codes or message text.
          const deterministic = err instanceof SchemaTooNewError ||
            err?.retryable === false || stopped;
          const isFinal = attempt === attempts;
          if (err?.authorizationDeferred === true) {
            // Core reports the final failure to the user. Waiting for another
            // session is not a failed database connection.
            if (!startupDeferred) log("postgres: startup authorization deferred", { level: "debug" });
            startupDeferred = true;
            if (deterministic || isFinal) throw err;
          } else if (deterministic || isFinal) {
            if (isFinal && !deterministic && attempts > 1) {
              log(
                `postgres: connect failed after ${attempts} attempts — giving up (${databaseFailureReason(err)})`,
                { level: "error" },
              );
            }
            throw deterministic ? err : startupFailure(err);
          } else {
            startupDeferred = false;
            log(
              `postgres: connect failed (attempt ${attempt}/${attempts}) — retrying (${databaseFailureReason(err)})`,
              { level: "warning" },
            );
          }
          const backoff = connectBackoffsMs[attempt - 1] ?? 0;
          if (backoff > 0) await sleep(backoff);
        }
      }
    },

    register,

    async deregister(identity) {
      // Mark offline, do NOT delete: the row stays a known recipient so an
      // exact-id send to an away session is still durable. `deregistered` stops
      // the heartbeat from re-registering (resurrecting) the ended session.
      // Deliberately uses pool.query directly without pre-fetching a fresh token
      // so terminal shutdown never waits up to 180s for authorization; teardown
      // bounds deregistration and aborts stalled sockets on stop(), letting
      // staleMs age out the row automatically if the update cannot complete.
      deregistered = true;
      if (stopped || !pool) return;
      await pool.query("UPDATE agents SET online = false WHERE id = $1", [identity.id]);
    },

    async listAgents() {
      const rows = (
        await poolQuery(
          `SELECT id, name, device_name, ${VALID_ATTRIBUTES} AS attributes FROM agents
           WHERE online AND last_heartbeat >= now() - make_interval(secs => $1)
           ORDER BY name`,
          [staleSecs],
        )
      ).rows;
      return rows.map((r) => {
        // Session-published facts first, then the transport-derived ones — so a
        // session cannot displace `machine`, which this transport asserts from its
        // own column rather than taking anyone's word for.
        const attributes = {
          ...(r.attributes ?? {}),
          ...(r.device_name ? { machine: r.device_name } : {}),
        };
        return {
          id: r.id,
          name: r.name,
          ...(Object.keys(attributes).length ? { attributes } : {}),
        };
      });
    },

    /**
     * PATCH one agent's attributes. Keys present are set, keys ABSENT are left alone,
     * and a key whose value is NULL is removed.
     *
     * The merge is done **in Postgres** (`||` for the set, `- key` for the removals)
     * rather than as a read-modify-write here, so two sessions patching different keys
     * of the same row concurrently cannot clobber one another.
     */
    async setAttributes({ id, attributes, force = false } = {}) {
      const target = id ?? self.id;
      if (attributes == null || typeof attributes !== "object" || Array.isArray(attributes)) {
        return { ok: false, error: "'attributes' must be an object" };
      }
      // Writing another session's row changes the state of something running that
      // will not be told. Possible — this is a trusted mesh — but asked for, not default.
      if (target !== self.id && !force) {
        return {
          ok: false,
          error: `refusing to write attributes on another session (${target}) without force`,
        };
      }
      // `machine` is asserted by this transport from its own column, so a session's
      // write to it would persist, be echoed back as though it had taken effect, and
      // then be invisible to every peer — including a `null` removal reporting that a
      // key was cleared while everyone still sees it. That is the same "told a key was
      // cleared when it was not" failure the undefined rule below exists to prevent,
      // so it is refused rather than quietly overlaid.
      const reserved = Object.keys(attributes).filter((k) => RESERVED_KEYS.has(k));
      if (reserved.length) {
        return {
          ok: false,
          error:
            `'${reserved.join("', '")}' is reserved by the Postgres transport, which derives ` +
            `it rather than taking a session's word for it. Publish under a different key.`,
        };
      }
      // `undefined` is a removal too. It is not a value jsonb can hold, and
      // JSON.stringify silently drops it — so treating it as a set produced an empty
      // patch that still reported ok, telling a caller a key was cleared when it was
      // not. A patch built from a lookup that missed is exactly how one arrives here.
      const removals = Object.keys(attributes).filter((k) => attributes[k] == null);
      const sets = Object.fromEntries(Object.entries(attributes).filter(([, v]) => v != null));
      const res = await poolQuery(
        `UPDATE agents
            SET attributes = (${VALID_ATTRIBUTES} || $2::jsonb) - $3::text[]
          WHERE id = $1
        RETURNING attributes`,
        [target, JSON.stringify(sets), removals],
      );
      if (res.rowCount === 0) return { ok: false, error: `no such agent: ${target}` };
      const stored = res.rows[0].attributes ?? {};
      // Keep the in-memory identity in step with the row.
      //
      // The heartbeat re-registers when its UPDATE matches no row — a laptop waking,
      // or a stall past staleMs — and `register` merges `identity.attributes` back in.
      // Left stale, that object still holds keys this call has just DELETED, so they
      // return unannounced. The merge is right; the stale source was the bug. Note the
      // asymmetry that hides it: additions survive re-registration either way, so only
      // removals are undone.
      if (target === self.id) self.attributes = stored;
      return { ok: true, attributes: stored };
    },

    async send(message) {
      let client;
      let values;
      try {
        // Exact IDs include away sessions; names resolve only to a live agent.
        let recipient = (
          await poolQuery("SELECT id, device_name FROM agents WHERE id = $1", [message.to])
        ).rows[0];
        if (!recipient) {
          recipient = (
            await poolQuery(
              `SELECT id, device_name FROM agents
               WHERE name = $1 AND online AND last_heartbeat >= now() - make_interval(secs => $2)
               ORDER BY last_heartbeat DESC LIMIT 1`,
              [message.to, staleSecs],
            )
          ).rows[0];
        }
        if (!recipient) {
          log(`postgres: send rejected — no live recipient for "${message.to}"`);
          return { accepted: false, error: `no such agent: ${message.to}` };
        }
        values = [
          message.id, message.from, message.to, recipient.id, message.body,
          message.ts, message.inReplyTo ?? null, JSON.stringify(message.meta ?? {}),
        ];
        client = await poolConnect();
      } catch (error) {
        let reason;
        try { reason = error?.message; } catch { /* a serializer may throw an arbitrary object */ }
        const message = typeof reason === "string" && reason ? reason : "Message preparation failed";
        throw Object.assign(new Error(message, { cause: error }), {
          deliveryUncertain: false,
        });
      }

      // After submission a disconnect can hide a committed INSERT.
      let failed = false;
      try {
        if (clientFailures.has(client.raw)) {
          return { accepted: false, error: "Connection failed before message submission" };
        }
        await client.query(
          `INSERT INTO messages (id, from_name, to_target, recipient_id, body, ts, in_reply_to, meta, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')`,
          values,
        );
        return { accepted: true, id: message.id };
      } catch (error) {
        failed = true;
        // Explicit server rejections of the statement, not a lost acknowledgement.
        if (pg.DatabaseError && error instanceof pg.DatabaseError &&
            /^(?:(?:22|23|42)[0-9A-Z]{3}|40001|40P01|25006|55P03|57014|P0001)$/.test(error.code)) {
          return { accepted: false, error: `Database rejected the message (SQLSTATE ${error.code})` };
        }
        throw error;
      } finally {
        client.release(failed || undefined);
      }
    },

    startReceiving(onMessage) {
      if (stopped || timer) return;
      let waitingForIdle = false;
      const schedule = () => {
        if (stopped) return;
        const delay = pollDelayMs();
        waitingForIdle = authorizationDeferred && delay > pooledRetryLimitMs;
        timer = setTimeout(() => void drain(), delay);
        timer.unref?.();
      };
      const drain = () => {
        if (draining || stopped) return;
        waitingForIdle = false;
        draining = true;
        drainPromise = (async () => {
          try {
            if (stopped) return;

          // Heartbeat on its own (slower) cadence, WITHOUT resurrecting a stale
          // row: if we already aged out (e.g. the machine slept and our alias may
          // have been reassigned), re-register to re-acquire an alias.
          const now = Date.now();
          if (now - lastHeartbeat >= heartbeatIntervalMs) {
            const hb = await poolQuery(
              `UPDATE agents SET last_heartbeat = now()
               WHERE id = $1 AND online AND last_heartbeat >= now() - make_interval(secs => $2)`,
              [self.id, staleSecs],
            );
            if (hb.rowCount === 0 && !stopped && !deregistered) await register(self);
            // A deferred attempt must not suppress the heartbeat on early recovery.
            lastHeartbeat = now;
          }
          if (stopped) return;

          // Claim pending rows atomically (no overlapping/cross-machine double
          // wake) with a short lease, then wake outside the claiming statement.
          const claimed = (
            await poolQuery(
              `UPDATE messages SET lease_until = now() + make_interval(secs => $3)
               WHERE id IN (
                 SELECT id FROM messages
                 WHERE recipient_id = $1 AND status = 'pending'
                   AND (lease_until IS NULL OR lease_until < now())
                 ORDER BY seq LIMIT $2
                 FOR UPDATE SKIP LOCKED
               )
               RETURNING *`,
              [self.id, maxPerPoll, leaseSecs],
            )
          ).rows;

          for (const row of claimed) {
            if (stopped) break;
            let handled = false;
            try {
              await onMessage(toMessage(row));
              handled = true;
            } catch {
              handled = false; // wake failed → bounded retry below
            }
            if (stopped) break;
            try {
              if (handled) {
                await poolQuery("DELETE FROM messages WHERE id = $1", [row.id]);
              } else {
                const attempts = row.attempts + 1;
                if (attempts >= maxAttempts) {
                  await poolQuery(
                    "UPDATE messages SET status = 'dead', attempts = $1, lease_until = NULL WHERE id = $2",
                    [attempts, row.id],
                  );
                  log(`postgres: message ${row.id} dead-lettered after ${attempts} attempt(s)`);
                } else {
                  await poolQuery(
                    "UPDATE messages SET attempts = $1, lease_until = NULL WHERE id = $2",
                    [attempts, row.id],
                  );
                }
              }
            } catch {
              // DB hiccup — leave the row (lease expires → retried). At-least-once.
            }
          }
          if (failedPolls) log(`postgres poll recovered after ${failedPolls} failed attempt(s)`);
          failedPolls = 0;
          authorizationDeferred = false;
        } catch (error) {
          if (stopped) return;
          failedPolls++;
          const wasDeferred = authorizationDeferred;
          authorizationDeferred = error?.authorizationDeferred === true;
          if (authorizationDeferred && wasDeferred) return;
          log(`postgres poll failed attempt=${failedPolls} next_retry_ms=${pollDelayMs()} reason=${databaseFailureReason(error)}`, {
            level: authorizationDeferred ? "debug" : "warning",
          });
        } finally {
          draining = false;
          drainPromise = null;
          schedule();
        }
        })();
      };

      pool.on("release", error => {
        if (error || stopped || !waitingForIdle || releaseCheck) return;
        // pg emits release before it discards, reassigns or idles the client.
        // Let queued work take priority, then consume only the pending retry.
        const pending = timer;
        releaseCheck = setImmediate(() => {
          releaseCheck = null;
          if (stopped || !waitingForIdle || timer !== pending || !hasAvailableIdleClient()) return;
          clearTimeout(timer);
          drain();
        });
      });
      schedule();
      scheduleSweep();
    },

    sweep,

    async stop() {
      if (stopping) return stopping;
      stopping = (async () => {
        stopped = true;
        prefetchedPasswords.length = 0;
        if (releaseCheck) {
          clearImmediate(releaseCheck);
          releaseCheck = null;
        }
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (sweepTimer) {
          clearTimeout(sweepTimer);
          sweepTimer = null;
        }
        const deadline = computeStopDeadline();

        // Start credential teardown synchronously so subprocess cancellation signals
        // fire immediately, then unblock any credential waiters and abort any active
        // migration or pre-handshake connecting clients without waiting on close().
        let closePromise;
        let credentialError = null;
        try {
          closePromise = Promise.resolve(credentials?.close?.());
        } catch (err) {
          credentialError = err;
          closePromise = Promise.resolve();
        }
        closePromise.catch((err) => { credentialError = err; });
        notifyStopped();
        // Claim pool ownership before aborting clients so init()'s catch does not
        // race to run pool teardown ahead of stop().
        const currentPool = pool;
        pool = null;
        registrationClient?.release(true);
        registrationClient = null;
        if (migrating) {
          abortActiveClients();
        } else {
          if (migrateClient) abortClient(migrateClient);
          abortConnectingClients();
          // If init()'s catch already claimed the failed pool, abort any lingering sockets.
          if (!currentPool && activeClients.size > 0) abortActiveClients();
        }

        const drainAndEndPool = async () => {
          // Wait for an in-flight delivery cycle within the shared stopTimeoutMs budget;
          // if a query or handler stalls past teardown grace, abort active sockets so
          // shutdown cannot hang indefinitely.
          if (drainPromise) {
            const drained = await awaitWithDeadline(drainPromise, deadline);
            if (!drained) {
              retirementConfirmed = false;
              abortActiveClients();
            }
          }
          if (retiringPool && !await awaitWithDeadline(retiringPool, deadline)) retirementConfirmed = false;
          await endPoolBounded(currentPool, deadline);
        };

        const [closed] = await Promise.all([awaitWithDeadline(closePromise, deadline), drainAndEndPool()]);
        if (credentialError) throw credentialError;
        if (!closed || !retirementConfirmed) return false;
      })();
      return stopping;
    },
  };
}

// Advisory-lock keys (arbitrary, stable constants; distinct per concern).
const MIGRATE_LOCK_KEY = 498061001;
const ALIAS_LOCK_KEY = 498061002;
const SWEEP_LOCK_KEY = 498061003;

/**
 * Thrown when the database declares it needs a newer build than this one.
 *
 * A distinct type rather than a message: connect-retry has to tell a deterministic
 * failure from a transient one, and matching thrown prose means any reword silently
 * turns an un-healable error back into one that gets retried several times.
 */
export class SchemaTooNewError extends Error {
  constructor(message) {
    super(message);
    this.name = "SchemaTooNewError";
  }
}

/** The schema version this transport build expects. */
export const TARGET_SCHEMA = 2;

/**
 * The oldest build that can still read the schema this build writes.
 *
 * Two numbers rather than one, because "the database is newer than me" and "the
 * database is newer than me in a way I cannot cope with" are different questions, and
 * only the second is a reason to refuse.
 *
 * Every migration so far has been ADDITIVE — a column older builds never select — so
 * an older build reads an upgraded database perfectly well. Refusing on
 * `schema_version` alone locked those builds out anyway, which on a multi-machine mesh
 * means upgrading one machine stops fresh sessions on every other one until they are
 * upgraded too. A flag day, to protect against nothing.
 *
 * Raise this ONLY in a migration that genuinely breaks older readers: dropping or
 * renaming a column they select, changing a type under them, or altering the meaning
 * of existing data. Then the refusal is real, and says so.
 */
export const MIN_READER_SCHEMA = 1;

/**
 * Idempotent schema migration, serialized across machines with an advisory lock.
 * Creates the schema on a fresh DB, upgrades an older one, and REFUSES to operate
 * on a newer schema than this build supports (the entry then falls back).
 *
 * @param {import('pg').Pool} pool
 * @param {Logger} log
 */
export async function migrate(pool, log = () => {}, { onClient, isStopped, retained } = {}) {
  const client = retained ?? checkedOutClient(await pool.connect());
  onClient?.(client.raw);
  let inTransaction = false;
  let failed = false;
  try {
    if (isStopped?.()) throw new Error("postgres transport stopped during initialization");
    await client.query("BEGIN");
    inTransaction = true;
    await acquireStartupLock(client, MIGRATE_LOCK_KEY, Boolean(retained));
    await client.query(
      `CREATE TABLE IF NOT EXISTS agent_relay_meta (key text PRIMARY KEY, value text NOT NULL)`,
    );
    const res = await client.query(
      "SELECT key, value FROM agent_relay_meta WHERE key IN ('schema_version', 'min_reader_version')",
    );
    const meta = Object.fromEntries(res.rows.map((r) => [r.key, r.value]));
    const current = meta.schema_version ? parseInt(meta.schema_version, 10) : 0;
    // Absent on a database written before this key existed. Those schemas were all
    // additive, so 1 is the truthful answer rather than a lenient guess.
    const minReader = meta.min_reader_version ? parseInt(meta.min_reader_version, 10) : 1;

    // Refuse only when the database says THIS build cannot read it — not merely
    // because it is newer. An additive migration leaves min_reader_version alone, so
    // an older build keeps working and a staggered upgrade is not a flag day.
    if (current > TARGET_SCHEMA && minReader > TARGET_SCHEMA) {
      throw new SchemaTooNewError(
        `agent-relay: database schema_version ${current} requires a build supporting at least ` +
          `${minReader}, and this one supports ${TARGET_SCHEMA}. Upgrade the extension; ` +
          `refusing to run on a schema this build cannot read.`,
      );
    }
    if (current > TARGET_SCHEMA) {
      // Newer, but declared readable. Do not migrate — a build cannot apply migrations
      // it does not have — just use it.
      log(
        `postgres: database schema_version ${current} is newer than this build (${TARGET_SCHEMA}), ` +
          `but readable by builds >= ${minReader} — continuing without migrating`,
      );
      await client.query("COMMIT");
      return;
    }

    if (current < 1) {
      log("postgres: applying schema migration 1 (initial)");
      await client.query(`
        CREATE TABLE IF NOT EXISTS agents (
          id             text PRIMARY KEY,
          name           text NOT NULL,
          device_name    text,
          online         boolean NOT NULL DEFAULT true,
          registered_at  timestamptz NOT NULL DEFAULT now(),
          last_heartbeat timestamptz NOT NULL DEFAULT now()
        )`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_agents_live ON agents (last_heartbeat)`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS messages (
          id            text PRIMARY KEY,
          from_name     text NOT NULL,
          to_target     text NOT NULL,
          recipient_id  text NOT NULL,
          body          text NOT NULL,
          ts            timestamptz NOT NULL DEFAULT now(),
          seq           bigserial,
          in_reply_to   text,
          meta          jsonb NOT NULL DEFAULT '{}',
          status        text NOT NULL DEFAULT 'pending',
          attempts      int  NOT NULL DEFAULT 0,
          lease_until   timestamptz
        )`);
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_inbox ON messages (recipient_id, status, seq)`,
      );
    }

    if (current < 2) {
      log("postgres: applying schema migration 2 (session attributes)");
      // Deliberately ADDITIVE: a nullable column with a default. An older build
      // selects explicit columns and never mentions this one, so it keeps working
      // against an upgraded database — only a FRESH older start refuses, via the
      // schema_version guard above. That is what makes a staggered upgrade across
      // machines safe rather than a flag day.
      await client.query(
        `ALTER TABLE agents ADD COLUMN IF NOT EXISTS attributes jsonb NOT NULL DEFAULT '{}'`,
      );
    }

    await client.query(
      `INSERT INTO agent_relay_meta (key, value) VALUES ('schema_version', $1)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [String(TARGET_SCHEMA)],
    );
    // Only ever RAISED, never lowered: a newer build that reads this row must not
    // relax a restriction an older one recorded, since the data it was protecting is
    // still there.
    await client.query(
      `INSERT INTO agent_relay_meta (key, value) VALUES ('min_reader_version', $1)
       ON CONFLICT (key) DO UPDATE SET value = GREATEST(agent_relay_meta.value::int, excluded.value::int)::text`,
      [String(MIN_READER_SCHEMA)],
    );
    await client.query("COMMIT");
  } catch (err) {
    failed = true;
    if (inTransaction && !isStopped?.()) await client.query("ROLLBACK").catch(() => {});
    if (isStopped?.()) throw new Error("postgres transport stopped during initialization");
    throw err;
  } finally {
    onClient?.(null);
    if (!retained || failed) client.release(failed || undefined);
  }
}
