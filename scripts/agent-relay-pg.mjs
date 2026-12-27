#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { resolveAzureCli } from "../credentials/azure/cli-token-source.mjs";
import { isManagedAzureProfile, MANAGED_PROFILE, markManagedAzureProfile } from "../credentials/azure/profile.mjs";
import { replaceFile } from "../replace-file.mjs";
import { resolvePluginConfig } from "../env-file.mjs";
import { withProgress } from "./progress.mjs";
import { ACCOUNT, TENANT, PROFILE, CONNECTION, assertExpectedLogin, checkConnection, configText, rememberedIdentity, setConfig, validateConnection } from "./setup.mjs";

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

function installed(plugin) {
  try {
    const installedPackage = join(plugin, "package.json");
    const pkg = JSON.parse(configText(installedPackage));
    if (pkg.name !== "agent-relay-pg" || !statSync(join(plugin, "index.mjs")).isFile()) return false;
    const driver = createRequire(installedPackage).resolve("pg");
    const local = relative(join(plugin, "node_modules", "pg"), driver);
    return !isAbsolute(local) && local.split(/[\\/]/)[0] !== "..";
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "MODULE_NOT_FOUND" || error instanceof SyntaxError) return false;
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
  console.log(`Azure sign-in: choose ${values[ACCOUNT]} in tenant ${values[TENANT]}.`);
  console.log("Azure CLI will print a URL and a one-time device code. Open the URL and select that account.");
  if ((await ask("Press Enter to start, or type cancel: ")).trim() !== "") throw new Error("Sign-in cancelled; no relay settings changed.");
  const root = join(home, "agent-relay-pg-auth");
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
      "--allow-no-subscriptions", "--output", "none"], cliEnv, signal));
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
  if (!isAbsolute(home)) throw new Error("COPILOT_HOME must be an absolute path.");
  const plugin = join(home, "extensions", "agent-relay", "plugins", "agent-relay-pg");
  const { file: found, effective: env, shell } = resolvePluginConfig({ baseDir: plugin });
  if (shell.AGENT_RELAY_PLUGIN_DIR || shell.AGENT_RELAY_PLUGINS) {
    throw new Error("This command manages the default Agent Relay installation. Unset AGENT_RELAY_PLUGIN_DIR and AGENT_RELAY_PLUGINS, or manage your custom installation separately.");
  }
  const file = resolve(found?.path || shell.AGENT_RELAY_ENV_FILE || join(plugin, ".env"));
  const text = found?.text ?? configText(file);
  const saved = found?.values ?? {};
  if (action === "install") assertRetainedConfig(plugin, file);
  if (action === "doctor") {
    if (!installed(plugin)) throw new Error("The PostgreSQL plugin is missing or incomplete. Run install.");
    await checkConnection(env, { progress: withProgress });
    console.log("Relay PostgreSQL connection verified. No settings changed.");
    return;
  }
  if (action === "repair" && !installed(plugin)) throw new Error("The PostgreSQL plugin is missing or incomplete. Run install.");
  if (action === "install" && CONNECTION.every(key => env[key]) &&
      (env.AGENT_RELAY_PG_PASSWORD || saved[ACCOUNT] && saved[TENANT] && isManagedAzureProfile(env[PROFILE], env[MANAGED_PROFILE]))) {
    // A configured installation can be upgraded without an interactive prompt.
    await checkConnection(env, { progress: withProgress });
    await withProgress("Installing the PostgreSQL plugin", () => installFiles(args[1] ?? "main", process.env));
    console.log("Relay PostgreSQL connection verified. Reload extensions in a running session, or open Copilot.");
    return;
  }
  if (action === "repair") {
    validateConnection(env);
    if (env.AGENT_RELAY_PG_PASSWORD) throw new Error("This installation uses a database password, not Azure sign-in. Correct the password and run doctor.");
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Run this command in an interactive terminal to configure or repair the Azure sign-in.");
  }
  if (action === "install" && CONNECTION.some(key => Object.hasOwn(shell, key) && !shell[key].trim())) {
    throw new Error("Unset empty shell overrides for the Relay database host, role or name before setup.");
  }
  if (!env.AGENT_RELAY_PG_PASSWORD && [PROFILE, ACCOUNT, TENANT, MANAGED_PROFILE].some(key => Object.hasOwn(shell, key))) {
    throw new Error("Unset the shell's Azure profile, account, and tenant overrides before configuring Relay's dedicated sign-in.");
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
    validateConnection({ ...env, ...values });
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
    await checkConnection({ ...env, ...values }, { signal: abort.signal, progress: withProgress });
    abort.signal.throwIfAborted();
    if (action === "install") {
      console.log("Installing the verified plugin. Let this file-copy step finish before closing the terminal.");
      await withProgress("Installing the PostgreSQL plugin", () => installFiles(args[1] ?? "main", process.env));
    }
    abort.signal.throwIfAborted();
    if (configText(file) !== text) throw new Error("Relay settings changed during setup. The new sign-in was not applied.");
    replaceFile(file, updated);
    savedProfile = true;
    console.log("Relay PostgreSQL connection verified and settings saved. Reload extensions in any affected session, one session at a time.");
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
