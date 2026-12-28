import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { connectionOptions, driverEnvironmentKeys, driverOptions } from "../connection-options.mjs";
import { createAzureEntraCredentials } from "../credentials/azure/index.mjs";
import { CACHE_FILE } from "../credentials/azure/windows-cache.mjs";
import { SIGN_IN_REQUIRED, WRONG_ACCOUNT } from "../credentials/azure/cli-token-source.mjs";
import { CACHE_ERROR, isManagedAzureProfile, MANAGED_PROFILE, managedAzureProfileRoot, REPAIR_COMMAND } from "../credentials/azure/profile.mjs";
import { coordinationRuntime } from "../credentials/azure/launch-gate.mjs";

export const ACCOUNT = "AGENT_RELAY_AZURE_ACCOUNT";
export const TENANT = "AGENT_RELAY_AZURE_TENANT";
export const PROFILE = "AZURE_CONFIG_DIR";
export const CONNECTION = ["AGENT_RELAY_PG_HOST", "AGENT_RELAY_PG_USER", "AGENT_RELAY_PG_DB"];

export function isQualifiedPath(path, platform = process.platform) {
  return platform === "win32"
    ? /^(?:[a-z]:[\\/]|[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/i.test(path)
    : isAbsolute(path);
}

export function assertSavedConnection(supplied, shell) {
  const keys = [...CONNECTION, "AGENT_RELAY_PG_PORT", "AGENT_RELAY_PG_SSL", "AGENT_RELAY_PG_PASSWORD", ...driverEnvironmentKeys];
  const overrides = keys.filter(key => Object.hasOwn(shell, key) && shell[key] !== supplied[key]);
  if (overrides.length) {
    throw new Error(`Guided setup verifies the saved database settings. Unset these temporary shell overrides first: ${overrides.join(", ")}.`);
  }
}

export function configText(file) {
  try { return readFileSync(file, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; return ""; }
}

export function rememberedIdentity(profile) {
  if (!profile) return null;
  const contents = configText(join(profile, "azureProfile.json"));
  if (!contents) return null;
  let record;
  try { record = JSON.parse(contents.replace(/^\uFEFF/, "")); }
  catch { throw new Error("Azure CLI account metadata is unreadable. Enter the account and tenant used to provision the database."); }
  const defaults = Array.isArray(record?.subscriptions) ? record.subscriptions.filter(entry => entry?.isDefault) : [];
  if (defaults.length !== 1 || defaults[0].user?.type !== "user") return null;
  return { account: defaults[0].user.name, tenant: defaults[0].tenantId };
}

export function assertExpectedLogin(profile, account, tenant) {
  const saved = rememberedIdentity(profile);
  if (saved?.account?.toLowerCase() !== account.toLowerCase() || saved?.tenant?.toLowerCase() !== tenant.toLowerCase()) {
    throw new Error("Azure CLI did not save the expected account and tenant. No relay settings were changed.");
  }
  if (process.platform === "win32" && (statSync(join(profile, CACHE_FILE), { throwIfNoEntry: false })?.size ?? 0) === 0) {
    throw new Error("Azure CLI did not write a usable encrypted sign-in cache. No relay settings were changed.");
  }
}

export function setConfig(text, values) {
  const before = parseEnv(text);
  const keys = new Set(Object.keys(values));
  const normalize = key => process.platform === "win32" ? key?.toUpperCase() : key;
  const remaining = text.split(/\r?\n/).filter(line => !keys.has(normalize(/^\s*(?:export\s+)?(\w+)\s*=/.exec(line)?.[1])));
  while (remaining.at(-1) === "") remaining.pop();
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== "string" || /[\r\n]/.test(value)) throw new Error(`Invalid value for ${key}.`);
    const quote = ["'", '"', "`"].find(candidate => !value.includes(candidate) &&
      parseEnv(`${key}=${candidate}${value}${candidate}`)[key] === value);
    if (!quote) throw new Error(`Could not safely save ${key}.`);
    remaining.push(`${key}=${quote}${value}${quote}`);
  }
  const updated = remaining.join("\n") + "\n";
  const parsed = parseEnv(updated);
  for (const [key, value] of Object.entries(values)) {
    if (parsed[key] !== value) throw new Error(`Could not safely save ${key}.`);
  }
  for (const [key, value] of Object.entries(before)) {
    if (!keys.has(normalize(key)) && parsed[key] !== value) throw new Error(`Could not safely preserve ${key}.`);
  }
  return updated;
}

export function validateConnection(env) {
  const missing = CONNECTION.filter(key => !env[key]?.trim());
  if (missing.length) throw new Error(`Missing database settings: ${missing.join(", ")}. Run install to configure this machine.`);
  const options = connectionOptions(env);
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error("AGENT_RELAY_PG_PORT must be a valid TCP port.");
  }
  if (env.PGSSLNEGOTIATION && !["postgres", "direct"].includes(env.PGSSLNEGOTIATION)) {
    throw new Error("PGSSLNEGOTIATION must be postgres or direct.");
  }
  if (env.PGSSLNEGOTIATION === "direct" && !options.ssl) throw new Error("Direct PostgreSQL TLS negotiation requires TLS.");
  if (!env.AGENT_RELAY_PG_PASSWORD && !options.ssl) throw new Error("Azure Relay authentication requires TLS.");
  return options;
}

export async function checkConnection(env, {
  getCredentials = createAzureEntraCredentials, connect, signal, progress = (_label, action) => action(),
} = {}) {
  signal?.throwIfAborted();
  const options = validateConnection(env);
  if (!env.AGENT_RELAY_PG_PASSWORD &&
      isManagedAzureProfile(env[PROFILE], env[MANAGED_PROFILE], process.platform, managedAzureProfileRoot(env))) {
    await coordinationRuntime();
  }
  const credentials = env.AGENT_RELAY_PG_PASSWORD ? null :
    getCredentials({ env, tenantId: env[TENANT] });
  let password = env.AGENT_RELAY_PG_PASSWORD;
  if (credentials) {
    const stopAuthorization = () => { void credentials.close().catch(() => {}); };
    signal?.addEventListener("abort", stopAuthorization, { once: true });
    try {
      password = await progress("Requesting a PostgreSQL token from Azure CLI", () => credentials.get());
    }
    catch (error) {
      if (error.code === CACHE_ERROR || error.code === SIGN_IN_REQUIRED) {
        throw new Error(`Azure sign-in is missing, expired, or unreadable. In a terminal run: ${REPAIR_COMMAND}`, { cause: error });
      }
      if (error.code === WRONG_ACCOUNT) throw new Error(`Azure rejected the account or tenant. In a terminal run: ${REPAIR_COMMAND}`, { cause: error });
      throw error;
    } finally {
      signal?.removeEventListener("abort", stopAuthorization);
      await credentials.close();
    }
  }
  const pg = connect ? null : (await import("pg")).default;
  const makeClient = connect ?? (params => new pg.Client(params));
  signal?.throwIfAborted();
  const client = makeClient({ ...driverOptions(env), ...options, password, connectionTimeoutMillis: 15_000, query_timeout: 10_000 });
  let socketFailure;
  let failed = false;
  let connected = false;
  let closing;
  const end = () => closing ??= (async () => {
    const timer = new AbortController();
    try {
      const ended = Promise.resolve().then(() => client.end()).then(() => true);
      const finished = await Promise.race([ended, delay(2_000, false, { signal: timer.signal })]);
      if (!finished) {
        // pg waits for the peer to close its socket, even after SELECT 1 returned.
        client.connection?.stream?.destroy();
        throw new Error("PostgreSQL verification could not close its test connection.");
      }
    } finally { timer.abort(); }
  })();
  const stopConnection = () => { if (connected) void end().catch(() => {}); };
  signal?.addEventListener("abort", stopConnection, { once: true });
  client.on("error", error => { socketFailure ??= error; });
  try {
    await progress("Connecting to PostgreSQL and checking database access", async () => {
      await client.connect();
      connected = true;
      signal?.throwIfAborted();
      await client.query("SELECT 1");
      if (socketFailure) throw socketFailure;
    });
  } catch (error) {
    failed = true;
    signal?.throwIfAborted();
    const code = /^[A-Z0-9_]+$/.test(error?.code ?? "") ? error.code : null;
    if (code?.startsWith("28")) {
      const detail = credentials ? "Check the database role and Azure account." : "Check the database role and configured password.";
      throw new Error(`PostgreSQL rejected the credentials. ${detail}`);
    }
    throw new Error(`PostgreSQL verification failed${code ? ` (${code})` : ""}. Check the host, port, database, and network access.`);
  } finally {
    signal?.removeEventListener("abort", stopConnection);
    try { await end(); }
    catch { if (!failed) throw new Error("PostgreSQL verification could not close its test connection."); }
  }
}
