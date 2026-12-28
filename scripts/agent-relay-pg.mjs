#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import { pathToFileURL } from "node:url";
import { resolveAzureCli } from "../credentials/azure/cli-token-source.mjs";
import { checkManagedRuntime } from "../credentials/azure/index.mjs";
import { isManagedAzureProfile, MANAGED_PROFILE, managedAzureProfileRoot, markManagedAzureProfile } from "../credentials/azure/profile.mjs";
import { replaceFile } from "../replace-file.mjs";
import { normalizePluginEnv, resolvePluginConfig } from "../env-file.mjs";
import { withProgress } from "./progress.mjs";
import { ACCOUNT, TENANT, PROFILE, CONNECTION, assertExpectedLogin, assertSavedConnection, checkConnection, configText, isQualifiedPath, rememberedIdentity, setConfig, validateConnection } from "./setup.mjs";

const REPO = "github:joniba/agent-relay-pg-plugin";
const guid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function run(command, args, env, signal) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { env, stdio: "inherit", shell: false, signal });
    let error;
    proc.once("error", failure => { error = failure; });
    proc.once("close", code => {
      if (signal?.aborted) reject(new Error("Operation cancelled; no new relay settings saved."));
      else if (error || code !== 0) reject(new Error(`Command failed (${error?.code ?? code ?? "interrupted"}).`));
      else resolve();
    });
  });
}

async function installedDriver(plugin) {
  try {
    const installedPackage = join(plugin, "package.json");
    const pkg = JSON.parse(configText(installedPackage));
    if (pkg.name !== "agent-relay-pg") return null;
    const entry = pkg.agentRelay?.entry || pkg.main || "index.mjs";
    if (typeof entry !== "string" || isAbsolute(entry) ||
        relative(join(plugin, "index.mjs"), resolve(plugin, entry)) !== "" ||
        !statSync(join(plugin, entry)).isFile()) return null;
    const require = createRequire(installedPackage);
    const driverPackage = require.resolve("pg/package.json");
    const driverRoot = join(realpathSync(plugin), "node_modules", "pg");
    if (relative(driverRoot, dirname(driverPackage)) !== "") return null;
    const driverManifest = JSON.parse(configText(driverPackage));
    const entrypoints = driverManifest.exports?.["."];
    const driverFile = typeof entrypoints === "string" ? entrypoints : entrypoints?.import ?? entrypoints?.default ?? driverManifest.main;
    if (typeof driverFile !== "string" || isAbsolute(driverFile) || driverFile.split(/[\\/]/).includes("..")) return null;
    const { default: driver } = await import(pathToFileURL(join(driverRoot, driverFile)).href);
    const { Client, Pool } = driver ?? {};
    return typeof Client === "function" && typeof Pool === "function" ? options => new Client(options) : null;
  } catch (error) {
    if (["ENOENT", "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

function installFiles(ref, env) {
  const npm = env.npm_execpath;
  if (!npm || !isAbsolute(npm) || basename(npm) !== "npm-cli.js") {
    throw new Error("Run the installer through npx so it can invoke the supported Agent Relay installer.");
  }
  return run(process.execPath, [npm, "exec", "--yes", "--package=github:joniba/agent-relay#main",
    "--", "agent-relay", "--add-plugin", REPO, "--ref", ref, "--no-statusline"], env);
}

function assertRetainedConfig(plugin, file) {
  const pairs = [[plugin, file]];
  if (existsSync(plugin) && existsSync(file)) pairs.push([realpathSync(plugin), realpathSync(file)]);
  for (const [root, path] of pairs) {
    const rel = relative(root, path);
    if (!rel || isAbsolute(rel) || rel.split(/[\\/]/)[0] === "..") continue;
    if (dirname(rel) !== "." || !/^\.env(?:\.|$)/.test(rel)) {
      throw new Error("The core installer would remove this custom settings file. Use .env, .env.<name>, or a file outside the installed plugin directory.");
    }
  }
}

async function login(values, home, env, ask, reserve, signal) {
  await checkManagedRuntime();
  signal.throwIfAborted();
  console.log(`Azure sign-in: choose ${values[ACCOUNT]} in tenant ${values[TENANT]}.`);
  console.log("Azure CLI will print a URL and a one-time device code. Open the URL and select that account.");
  if ((await ask("Press Enter to start, or type cancel: ")).trim() !== "") throw new Error("Sign-in cancelled; no relay settings changed.");
  console.log("Preparing a separate Azure sign-in profile...");
  const root = managedAzureProfileRoot({ COPILOT_HOME: home });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const profile = mkdtempSync(join(root, "profile-"));
  reserve(profile);
  const cliEnv = { ...env };
  for (const key of Object.keys(cliEnv)) {
    if (["AZURE_CONFIG_DIR", "AZURE_CORE_COLLECT_TELEMETRY", "AZURE_CORE_ENABLE_BROKER_ON_WINDOWS",
      "AZURE_CORE_LOGIN_EXPERIENCE_V2", "AZURE_CORE_ENCRYPT_TOKEN_CACHE"].includes(key.toUpperCase())) delete cliEnv[key];
  }
  cliEnv[PROFILE] = profile;
  cliEnv.AZURE_CORE_COLLECT_TELEMETRY = "false";
  // Device-code sign-in is visible and works from a terminal without a desktop.
  const config = "[core]\nenable_broker_on_windows = false\nlogin_experience_v2 = off\n" +
    (process.platform === "win32" ? "encrypt_token_cache = true\n" : "");
  writeFileSync(join(profile, "config"), config, { flag: "wx", mode: 0o600 });
  const launch = resolveAzureCli(cliEnv);
  if (launch.installer) cliEnv.AZ_INSTALLER = "MSI";
  await withProgress("Azure sign-in (waiting for the device code, browser approval, or Azure CLI to finish)", () =>
    run(launch.command, [...launch.prefix, "login", "--use-device-code", "--tenant", values[TENANT],
      "--allow-no-subscriptions", "--output", "none"], cliEnv, signal), { signal });
  assertExpectedLogin(profile, values[ACCOUNT], values[TENANT]);
  markManagedAzureProfile(profile);
  console.log("Azure sign-in complete. The expected account and tenant were verified.");
  return profile;
}

async function main() {
  const [action = "help", ...args] = process.argv.slice(2);
  if (action === "--help" || action === "help") {
    console.log("Usage: agent-relay-pg install [--ref <plugin-branch>] | doctor | repair\nUse npx to run a GitHub branch. Install adds the plugin and verifies its database connection. Repair replaces the saved Azure sign-in only after verification.");
    return;
  }
  if (!["install", "doctor", "repair"].includes(action) ||
      (args.length && !(action === "install" && args.length === 2 && args[0] === "--ref" && /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(args[1])))) {
    throw new Error("Unknown command or arguments. Run help for usage.");
  }
  const home = process.env.COPILOT_HOME || join(homedir(), ".copilot");
  if (!isQualifiedPath(home)) throw new Error("COPILOT_HOME must be a fully qualified path.");
  const plugin = join(home, "extensions", "agent-relay", "plugins", "agent-relay-pg");
  const shell = normalizePluginEnv();
  const pluginsDir = dirname(plugin);
  if (shell.AGENT_RELAY_PLUGINS?.trim() || (shell.AGENT_RELAY_PLUGIN_DIR &&
      (!isQualifiedPath(shell.AGENT_RELAY_PLUGIN_DIR) || relative(pluginsDir, resolve(shell.AGENT_RELAY_PLUGIN_DIR)) !== ""))) {
    throw new Error("This command manages the default Agent Relay plugin directory. Manage the selected custom installation separately.");
  }
  if (shell.AGENT_RELAY_ENV_FILE && !isQualifiedPath(shell.AGENT_RELAY_ENV_FILE)) {
    throw new Error("Set AGENT_RELAY_ENV_FILE to a fully qualified path so the terminal and Copilot use the same file.");
  }
  const readSettings = () => resolvePluginConfig({ env: shell, baseDir: plugin, strict: true });
  const { file: found, effective: env } = readSettings();
  const file = found?.path || shell.AGENT_RELAY_ENV_FILE || join(plugin, ".env");
  const text = found?.text ?? "";
  const saved = found?.values ?? {};
  const assertSettingsUnchanged = () => {
    const current = readSettings().file;
    if (current?.path !== found?.path || current?.text !== found?.text || (!found && existsSync(file))) {
      throw new Error("Relay settings changed during setup. No new settings were saved.");
    }
  };
  if (action === "install") assertRetainedConfig(plugin, file);
  const connect = action === "install" ? undefined : await installedDriver(plugin);
  if (action !== "install" && !connect) throw new Error("The PostgreSQL plugin is missing or incomplete. Run install.");
  if (action === "doctor") {
    await checkConnection(env, { connect, progress: withProgress });
    console.log("Relay PostgreSQL connection verified. No settings changed.");
    return;
  }
  assertSavedConnection(saved, shell);
  if (!env.AGENT_RELAY_PG_PASSWORD && [PROFILE, ACCOUNT, TENANT, MANAGED_PROFILE].some(key => Object.hasOwn(shell, key))) {
    throw new Error("Unset the shell's Azure profile, account, and tenant overrides before configuring Relay's dedicated sign-in.");
  }
  if (action === "install" && CONNECTION.every(key => env[key]) &&
      (env.AGENT_RELAY_PG_PASSWORD || saved[ACCOUNT] && saved[TENANT] &&
        isManagedAzureProfile(env[PROFILE], env[MANAGED_PROFILE], process.platform, managedAzureProfileRoot({ COPILOT_HOME: home })))) {
    // A configured installation can be upgraded without an interactive prompt.
    await checkConnection(env, { progress: withProgress });
    console.log("PostgreSQL connection verified.");
    await withProgress("Installing the PostgreSQL plugin", () => installFiles(args[1] ?? "main", process.env));
    assertSettingsUnchanged();
    console.log("Plugin installation complete. Reload extensions in a running session, or open Copilot.");
    return;
  }
  if (action === "repair") {
    validateConnection(env);
    if (env.AGENT_RELAY_PG_PASSWORD) throw new Error("This installation uses a database password, not Azure sign-in. Correct the password and run doctor.");
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Run this command in an interactive terminal to configure or repair the Azure sign-in.");
  }
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  let candidate;
  let savedProfile = false;
  const input = createInterface({ input: process.stdin, output: process.stdout });
  input.once("SIGINT", cancel);
  input.once("close", cancel);
  const ask = async question => {
    try { return await input.question(question, { signal: abort.signal }); }
    catch (error) {
      if (abort.signal.aborted) throw new Error("Setup cancelled; no new relay settings saved.");
      throw error;
    }
  };
  try {
    const values = {};
    if (action === "install") {
      for (const [i, label] of ["PostgreSQL hostname", "PostgreSQL role (may differ from the Azure sign-in email)", "Database name"].entries()) {
        const key = CONNECTION[i];
        if (!env[key]) values[key] = (await ask(`${label}: `)).trim();
      }
    }
    const proposed = { ...saved, ...values };
    assertSavedConnection(proposed, shell);
    validateConnection({ ...proposed, ...shell });
    if (!env.AGENT_RELAY_PG_PASSWORD) {
      let old;
      if (!saved[ACCOUNT] || !saved[TENANT]) {
        try { old = rememberedIdentity(saved[PROFILE]); }
        catch { console.log("The previous Azure account metadata could not be read. Enter the account and tenant manually."); }
      }
      values[ACCOUNT] = saved[ACCOUNT] || old?.account || (await ask("Azure sign-in email: ")).trim();
      values[TENANT] = saved[TENANT] || old?.tenant || (await ask("Azure tenant ID: ")).trim();
      if (!/^[^\s@"`]+@[^\s@"`]+$/.test(values[ACCOUNT]) || !guid.test(values[TENANT])) {
        throw new Error("Enter a valid Azure sign-in email and tenant ID.");
      }
      values[PROFILE] = await login(values, home, env, async prompt => {
        const reply = await ask(prompt);
        input.off("close", cancel);
        input.close();
        return reply;
      }, profile => { candidate = profile; }, abort.signal);
      values[MANAGED_PROFILE] = values[PROFILE];
    }
    const updated = setConfig(text, values);
    const progress = (label, action) => withProgress(label, action, { signal: abort.signal });
    await checkConnection({ ...normalizePluginEnv(parseEnv(updated)), ...shell }, { connect, signal: abort.signal, progress });
    abort.signal.throwIfAborted();
    console.log("PostgreSQL connection verified.");
    if (action === "install") {
      await withProgress("Installing the PostgreSQL plugin", () => installFiles(args[1] ?? "main", process.env), {
        signal: abort.signal,
        cancelMessage: "Cancellation requested. Waiting for the installer to finish before exiting; no new settings will be saved.",
      });
    }
    abort.signal.throwIfAborted();
    assertSettingsUnchanged();
    replaceFile(file, updated);
    savedProfile = true;
    console.log("Relay settings saved. Reload extensions in any affected session, one session at a time.");
  } finally {
    process.off("SIGINT", cancel);
    input.close();
    if (candidate && !savedProfile) {
      try { rmSync(candidate, { recursive: true, maxRetries: 3, retryDelay: 50 }); }
      catch { console.error("Could not clean up the unused Azure sign-in profile. The previous relay profile was not removed."); }
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
