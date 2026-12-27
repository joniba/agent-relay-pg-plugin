import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const REPAIR_COMMAND = "npx --yes github:joniba/agent-relay-pg-plugin#main repair";
const MARKER = ".agent-relay-azure-profile";
const VERSION = "agent-relay-pg profile v1\n";

export function markManagedAzureProfile(profile) {
  writeFileSync(join(profile, MARKER), VERSION, { flag: "wx", mode: 0o600 });
}

export function isManagedAzureProfile(profile) {
  if (!profile || !isAbsolute(profile)) return false;
  try { return readFileSync(join(profile, MARKER), "utf8") === VERSION; }
  catch (error) { if (error.code !== "ENOENT") throw error; return false; }
}
