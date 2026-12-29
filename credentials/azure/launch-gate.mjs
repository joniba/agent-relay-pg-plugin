import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SIGN_IN_REQUIRED, WRONG_ACCOUNT } from "./cli-token-source.mjs";
import { CACHE_ERROR, REPAIR_COMMAND } from "./profile.mjs";

const MAX_PAUSE_MS = 300_000;
const SHARED_REPAIR_CODES = [SIGN_IN_REQUIRED, WRONG_ACCOUNT];

export function needsSignIn(error) {
  return error?.code === CACHE_ERROR || SHARED_REPAIR_CODES.includes(error?.code);
}

export async function coordinationRuntime() {
  try {
    return await import("node:sqlite");
  } catch (error) {
    if (error.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
    throw Object.assign(new Error("Managed relay authorization needs node:sqlite. Use Node 22.13 or later with SQLite enabled."), {
      code: "AGENT_RELAY_AUTH_COORDINATION", retryable: false,
    });
  }
}

function deferred(message, remainingMs) {
  return Object.assign(new Error(message), {
    code: "AGENT_RELAY_AUTH_DEFERRED", authorizationDeferred: true, retryAfterMs: remainingMs,
  });
}

// The coordination database stores only retry metadata, never a token or
// subprocess output. The OS releases the writer lock on process exit.
export function createLaunchGate({ dataDir, profile, account, tenantId, scope, timeoutMs, clock = Date.now }) {
  let retryAt = 0;
  let path;

  async function open() {
    if (!dataDir || !isAbsolute(dataDir)) throw new Error("Relay state directory is unavailable");
    const { DatabaseSync } = await coordinationRuntime();
    if (!path) {
      let canonical;
      try { canonical = await realpath(profile); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        canonical = profile;
      }
      const identity = [process.platform === "win32" ? canonical.toLowerCase() : canonical,
        account?.toLowerCase() ?? "", tenantId?.toLowerCase() ?? "", scope];
      const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
      const directory = join(dataDir, "authorization");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      path = join(directory, `${key}.db`);
    }
    return new DatabaseSync(path);
  }

  function cooldownMs() {
    const left = retryAt - clock();
    return left > 0 && left <= MAX_PAUSE_MS ? left : 0;
  }

  return async function run(acquire, signal, startup) {
    signal.throwIfAborted();
    const until = performance.now() + timeoutMs;
    let db;
    let sourceFailure;
    const checkDeadline = () => {
      if (performance.now() >= until) {
        throw Object.assign(deferred("Timed out waiting for relay authorization. Retry after the other sessions connect.", 6000),
          { recoveryKind: "authorization-wait" });
      }
    };
    try {
      let pause = 250;
      for (;;) {
        signal.throwIfAborted();
        const wait = cooldownMs();
        if (wait) {
          if (!startup || wait > until - performance.now()) {
            throw deferred(`Relay authorization is paused after a failed request. Retry in ${Math.ceil(wait / 1000)} seconds.`, wait);
          }
          await sleep(wait, undefined, { signal });
          retryAt = 0;
        }
        db ??= await open();
        signal.throwIfAborted();
        checkDeadline();
        try {
          // Acquire the complete lock before starting a helper. An existing
          // reader must not prevent committing its result after it exits.
          db.exec("BEGIN EXCLUSIVE");
        } catch (error) {
          if (error.errcode !== 5) throw error; // SQLITE_BUSY
          if (!startup) throw deferred("Another session is authorizing. Retry this relay request shortly.", 6000);
          checkDeadline();
          const left = until - performance.now();
          await sleep(Math.min(left, pause * (0.8 + Math.random() * 0.2)), undefined, { signal });
          pause = Math.min(5000, pause * 2);
          continue;
        }
        db.exec(`CREATE TABLE IF NOT EXISTS cooldown (
          id INTEGER PRIMARY KEY CHECK(id = 1), failures INTEGER, retry_at INTEGER, repair_code TEXT
        )`);
        const row = db.prepare("SELECT failures, retry_at, repair_code FROM cooldown WHERE id = 1").get();
        retryAt = row?.retry_at ?? 0;
        if (cooldownMs()) {
          db.exec("ROLLBACK");
          if (SHARED_REPAIR_CODES.includes(row.repair_code)) {
            throw Object.assign(new Error(`Relay authorization requires attention. In a terminal run: ${REPAIR_COMMAND}`),
              { code: row.repair_code, retryable: false });
          }
          continue;
        }
        signal.throwIfAborted();
        checkDeadline();
        let result;
        try {
          result = await acquire();
        } catch (error) {
          sourceFailure = error;
          if (!signal.aborted && !error?.localFailure) {
            const failures = Math.min(5, (row?.failures ?? 0) + 1);
            // A session's private staging directory can be the source of a
            // cache error. Never transfer that session's repair latch to peers.
            const repairCode = SHARED_REPAIR_CODES.includes(error?.code) ? error.code : null;
            const delay = repairCode ? MAX_PAUSE_MS : Math.min(MAX_PAUSE_MS, 30_000 * 2 ** (failures - 1));
            retryAt = clock() + delay;
            db.prepare("INSERT OR REPLACE INTO cooldown VALUES (1, ?, ?, ?)").run(failures, retryAt, repairCode);
            db.exec("COMMIT");
            if (error?.retryOnDemand === true) {
              sourceFailure = Object.assign(new Error(error.message, { cause: error }), {
                code: error.code, retryable: error.retryable, retryOnDemand: true,
                recoveryKind: error.recoveryKind, retryAfterMs: delay,
              });
            }
          }
          throw sourceFailure;
        }
        if (row) db.exec("DELETE FROM cooldown");
        db.exec("COMMIT");
        retryAt = 0;
        return result;
      }
    } catch (error) {
      if (signal.aborted) throw new Error("Azure authorization was cancelled");
      if (error?.code === "AGENT_RELAY_AUTH_DEFERRED" || sourceFailure === error || needsSignIn(error)) throw error;
      if (error?.code === "AGENT_RELAY_AUTH_COORDINATION") throw error;
      throw Object.assign(new Error("Relay could not coordinate Azure authorization. Check access to the local Relay data directory."), {
        code: "AGENT_RELAY_AUTH_COORDINATION", retryable: false,
      });
    } finally {
      db?.close();
    }
  };
}
