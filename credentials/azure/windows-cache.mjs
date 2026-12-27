import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPAIR_COMMAND } from "./profile.mjs";
import { replaceFile } from "../../replace-file.mjs";

export const CACHE_FILE = "msal_token_cache.bin";
export const CACHE_ERROR = "AGENT_RELAY_AUTH_CACHE";

export function cacheError() {
  return Object.assign(new Error(`The Agent Relay Azure sign-in cache is missing or unreadable. In a terminal run: ${REPAIR_COMMAND}`), {
    code: CACHE_ERROR,
    retryable: false,
  });
}

export function assertNotEmptyWindowsCache(profile) {
  const info = statSync(join(resolve(profile), CACHE_FILE), { throwIfNoEntry: false });
  if (info?.size === 0) throw cacheError();
}

function readOptional(path) {
  try { return readFileSync(path); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

// Azure CLI truncates its Windows cache before rewriting it. Never let a
// subprocess we might terminate write to the working encrypted cache.
export function stageWindowsCache(profile) {
  profile = resolve(profile);
  const target = join(profile, CACHE_FILE);
  let original;
  try { original = readOptional(target); }
  catch (error) {
    if (!["ENOTDIR", "EISDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
    throw cacheError();
  }
  if (!original?.length) throw cacheError();
  const dir = mkdtempSync(join(profile, ".relay-auth-"));
  const staged = join(dir, CACHE_FILE);
  const close = () => rmSync(dir, { recursive: true, maxRetries: 3, retryDelay: 40 });
  try {
    for (const file of ["config", "azureProfile.json", "clouds.config", "msal_http_cache.bin", "commandIndex.json"]) {
      try { copyFileSync(join(profile, file), join(dir, file)); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    writeFileSync(staged, original, { flag: "wx", mode: 0o600 });
  } catch (error) {
    try { close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Cache staging and cleanup failed"); }
    throw error;
  }
  return {
    dir,
    commit() {
      const next = readOptional(staged);
      if (!next?.length) throw cacheError();
      if (next.equals(original)) return;
      // Preserve an intervening replacement when it is visible. Each
      // publishing process replaces the file atomically rather than truncating it.
      if (readOptional(target)?.equals(original)) replaceFile(target, next);
    },
    close,
  };
}
