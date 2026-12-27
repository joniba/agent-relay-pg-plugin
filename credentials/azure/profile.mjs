import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPAIR_COMMAND = "npx --yes github:joniba/agent-relay-pg-plugin#main repair";
export const MANAGED_PROFILE = "AGENT_RELAY_AZURE_MANAGED_PROFILE";
const MARKER = ".agent-relay-azure-profile";
const VERSION = "agent-relay-pg profile v1\n";

export function markManagedAzureProfile(profile) {
  writeFileSync(join(profile, MARKER), VERSION, { flag: "wx", mode: 0o600 });
}

export function isManagedAzureProfile(profile, recordedProfile, platform = process.platform) {
  if (!profile) return false;
  const canonical = path => platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  if (recordedProfile && canonical(profile) === canonical(recordedProfile)) return true;
  // Recognize profiles created by the earlier repair command as well.
  try { return readFileSync(join(resolve(profile), MARKER), "utf8") === VERSION; }
  catch (error) { if (error.code !== "ENOENT") throw error; return false; }
}
