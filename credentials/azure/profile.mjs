import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const REPAIR_COMMAND = "node scripts/agent-relay-pg.mjs repair (from the installed agent-relay-pg directory)";
export const MANAGED_PROFILE = "AGENT_RELAY_AZURE_MANAGED_PROFILE";
export const CACHE_ERROR = "AGENT_RELAY_AUTH_CACHE";
const MARKER = ".agent-relay-azure-profile";
const VERSION = "agent-relay-pg profile v1\n";

export function cacheError() {
  return Object.assign(new Error(`The Agent Relay Azure sign-in cache is missing or unreadable. In a terminal run: ${REPAIR_COMMAND}`), {
    code: CACHE_ERROR,
    retryable: false,
  });
}

export function markManagedAzureProfile(profile) {
  writeFileSync(join(profile, MARKER), VERSION, { flag: "wx", mode: 0o600 });
}

export function managedAzureProfileRoot(env = process.env) {
  return join(env.COPILOT_HOME || join(homedir(), ".copilot"), "agent-relay-pg-auth");
}

export function isManagedAzureProfile(profile, recordedProfile, platform = process.platform, root = managedAzureProfileRoot()) {
  if (!profile) return false;
  const canonical = path => {
    const absolute = resolve(path);
    let resolved;
    try { resolved = realpathSync.native(absolute); }
    catch { resolved = absolute; }
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const actual = canonical(profile);
  if (recordedProfile && actual === canonical(recordedProfile)) return true;
  if (dirname(actual) === canonical(root) && /^profile-[a-z0-9]{6}$/i.test(basename(actual))) return true;
  // Recognize profiles created by the earlier repair command as well.
  try { return readFileSync(join(resolve(profile), MARKER), "utf8") === VERSION; }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
    throw cacheError();
  }
}
