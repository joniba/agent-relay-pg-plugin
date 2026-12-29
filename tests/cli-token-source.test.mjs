import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAzureCliTokenSource, resolveAzureCli, WRONG_ACCOUNT } from "../credentials/azure/cli-token-source.mjs";
import { CACHE_FILE } from "../credentials/azure/windows-cache.mjs";
import { CACHE_ERROR, isManagedAzureProfile, MANAGED_PROFILE, managedAzureProfileRoot, markManagedAzureProfile } from "../credentials/azure/profile.mjs";

function harness(options = {}) {
  const child = new EventEmitter();
  child.pid = 12345;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = child.stderr.setEncoding = () => {};
  const kills = [];
  let announceKill;
  const killed = new Promise(resolve => { announceKill = resolve; });
  child.kill = signal => { kills.push(signal); announceKill(); return true; };
  const launches = [];
  const lines = [];
  const source = createAzureCliTokenSource({
    env: {}, timeoutMs: 5000,
    launcher: () => ({ command: String.raw`C:\Azure\python.exe`, prefix: ["-IBm", "azure.cli"], installer: true }),
    spawnProcess: (...args) => { launches.push(args); return child; },
    log: line => lines.push(line),
    ...options,
  });
  return { source, child, launches, lines, kills, killed };
}

test("runs the authorization program without a shell and parses authoritative expiry", async () => {
  const h = harness({ tenantId: "test-tenant" });
  const result = h.source.getToken("https://example.invalid/.default");
  const [command, args, options] = h.launches[0];
  assert.equal(command, String.raw`C:\Azure\python.exe`);
  assert.equal(options.shell, false);
  assert.equal(options.env.AZ_INSTALLER, "MSI");
  assert.deepEqual(args.slice(-4), ["--resource", "https://example.invalid", "--tenant", "test-tenant"]);
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  h.child.stdout.emit("data", JSON.stringify({ accessToken: "private-test-token", expires_on: expiry }));
  h.child.emit("close", 0);
  assert.deepEqual(await result, { token: "private-test-token", expiresOnTimestamp: expiry * 1000 });
  assert.ok(h.lines.every(line => !line.includes("private-test-token")));
});

test("timeout stops the exact program and prevents another request until it exits", async () => {
  const h = harness({ timeoutMs: 10 });
  const pending = h.source.getToken("https://example.invalid/.default");
  const rejected = assert.rejects(
    pending,
    { code: "AGENT_RELAY_AUTH_TIMEOUT", retryable: false, retryOnDemand: true, recoveryKind: "authorization-timeout" },
  );
  await h.killed;
  assert.deepEqual(h.kills, ["SIGTERM"]);
  await assert.rejects(h.source.getToken("https://example.invalid/.default"), /already running/);
  assert.equal(h.launches.length, 1);
  h.child.emit("close", null);
  await rejected;
});

test("a failed exit before delayed pipe closure preserves terminal sign-in guidance", async () => {
  const h = harness({ timeoutMs: 25 });
  h.child.stdout.destroy = () => {};
  h.child.stderr.destroy = () => h.child.emit("close", 1);
  const pending = h.source.getToken("https://example.invalid/.default");
  h.child.stderr.emit("data", "AADSTS50076: az login required");
  h.child.emit("exit", 1, null);
  await assert.rejects(pending, error =>
    error.retryable === false && !error.retryOnDemand && /repair/.test(error.message));
  assert.deepEqual(h.kills, []);
});

test("terminal sign-in evidence survives a stalled helper without early ownership release", async () => {
  const h = harness({ timeoutMs: 15 });
  const pending = h.source.getToken("https://example.invalid/.default");
  h.child.stderr.emit("data", "AADSTS50020");
  await h.killed;
  await assert.rejects(h.source.getToken("https://example.invalid/.default"), /already running/);
  h.child.emit("close", null);
  await assert.rejects(pending, error => !error.retryOnDemand && /repair/.test(error.message));
});

test("repair evidence survives stderr rollover and a deadline between diagnostic chunks", async () => {
  for (const split of [true, false]) {
    const h = harness({ timeoutMs: 10 });
    const pending = h.source.getToken("https://example.invalid/.default");
    h.child.stderr.emit("data", split ? "AADSTS50" : "AADSTS50020 " + "x".repeat(70_000));
    await h.killed;
    if (split) h.child.stderr.emit("data", "020");
    h.child.emit("close", null);
    await assert.rejects(pending, error => !error.retryOnDemand && /repair/.test(error.message));
  }
});

test("repair priority is independent of chunk boundaries, rollover and final close", async () => {
  for (const [last, expected] of [["AADSTS50020", WRONG_ACCOUNT], ["PersistenceDecryptionError", CACHE_ERROR]]) {
    const prefix = `az login required AADSTS50076 ${"x".repeat(66_000)} `;
    const outputs = [];
    for (const chunks of [[prefix + last], [prefix, last], [prefix, last.slice(0, 5), last.slice(5)]]) {
      const h = harness();
      const pending = h.source.getToken("https://example.invalid/.default");
      for (const chunk of chunks) h.child.stderr.emit("data", chunk);
      h.child.emit("close", 1);
      await assert.rejects(pending, error => {
        outputs.push(error.message);
        return error.code === expected && error.retryable === false && !error.retryOnDemand;
      });
    }
    assert.equal(new Set(outputs).size, 1);
  }
});

test("an unknown long authorization code is not mistaken for a network deadline", async () => {
  const h = harness();
  const pending = h.source.getToken("https://example.invalid/.default");
  h.child.stderr.emit("data", "AADSTS1234567890123 ReadTimeoutError");
  h.child.emit("close", 1);
  await assert.rejects(pending, error => !error.retryOnDemand && !error.message.includes("1234567890123"));
});

test("partial diagnostic codes cannot become terminal at an artificial boundary", async () => {
  const h = harness({ timeoutMs: 10 });
  const pending = h.source.getToken("https://example.invalid/.default");
  h.child.stderr.emit("data", "AADSTS50020");
  h.child.stderr.emit("data", "1 " + "x".repeat(70_000));
  await h.killed;
  h.child.emit("close", null);
  await assert.rejects(pending, { code: "AGENT_RELAY_AUTH_TIMEOUT", retryOnDemand: true });
});

test("a termination error does not hide terminal evidence after another diagnostic", async () => {
  const h = harness({ timeoutMs: 10 });
  const pending = h.source.getToken("https://example.invalid/.default");
  h.child.stderr.emit("data", "AADSTS12345 AADSTS50020 " + "x".repeat(70_000));
  await h.killed;
  h.child.emit("error", new Error("termination failed"));
  h.child.emit("close", null);
  await assert.rejects(pending, error => !error.retryOnDemand && /AADSTS50020.*repair/.test(error.message));
});

test("closing a provider during timeout cleanup cannot request another launch", async () => {
  const h = harness({ timeoutMs: 10 });
  const pending = h.source.getToken("https://example.invalid/.default");
  await h.killed;
  const closing = h.source.close();
  h.child.emit("close", null);
  await assert.rejects(pending, error => !error.retryOnDemand && /cancelled/.test(error.message));
  await closing;
});

test("cancellation wins even when the program exits after the original deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness({ timeoutMs: 15 });
  const pending = h.source.getToken("https://example.invalid/.default");
  const closing = h.source.close();
  t.mock.timers.tick(30);
  h.child.emit("close", null);
  await assert.rejects(pending, error => !error.retryOnDemand && /cancelled/.test(error.message));
  await closing;
});

test("CLI request deadlines are distinct from generic network failures", async () => {
  const h = harness();
  const pending = h.source.getToken("https://example.invalid/.default");
  h.child.stderr.emit("data", "ConnectTimeoutError");
  h.child.emit("close", 1);
  await assert.rejects(pending, { retryOnDemand: true, recoveryKind: "authorization-timeout" });
});

test("closing during acquisition stops the program and reports cancellation", async () => {
  const h = harness();
  const pending = h.source.getToken("https://example.invalid/.default");
  const rejected = assert.rejects(pending, /cancelled/);
  const closing = h.source.close();
  assert.deepEqual(h.kills, ["SIGTERM"]);
  h.child.emit("close", null);
  await closing;
  await rejected;
  await assert.rejects(h.source.getToken("https://example.invalid/.default"), /closed/);
});

test("overflow bounds retained output while later chunks are drained", async () => {
  const h = harness();
  const pending = h.source.getToken("https://example.invalid/.default");
  const rejected = assert.rejects(pending, /more output than allowed/);
  const limit = 1_048_576;
  h.child.stdout.emit("data", "x".repeat(limit));
  h.child.stdout.emit("data", "overflow");
  for (let i = 0; i < 8; i++) h.child.stdout.emit("data", "x".repeat(65_536));
  assert.deepEqual(h.kills, ["SIGTERM"]);
  h.child.emit("close", null);
  await rejected;
  assert.ok(h.lines.includes(`authorization output limit exceeded retained_chars=${limit}`));
});

test("invalid output and authorization errors never expose returned token or identity data", async () => {
  for (const code of [0, 1]) {
    const h = harness();
    const pending = h.source.getToken("https://example.invalid/.default");
    const rejected = assert.rejects(pending, error =>
      !error.message.includes("private-test-token") && !error.message.includes("private-user"));
    h.child.stdout.emit("data", '{"accessToken":"private-test-token"');
    h.child.stderr.emit("data", "AADSTS70043 private-user must run az login");
    h.child.emit("close", code);
    await rejected;
    assert.ok(h.lines.every(line => !/private-test-token|private-user/.test(line)));
  }
});

test("network errors allow explicit recovery without exposing stderr or overriding sign-in failures", async () => {
  for (const login of [false, true]) {
    const h = harness();
    const pending = h.source.getToken("https://example.invalid/.default");
    const rejected = assert.rejects(pending, error => {
      assert.doesNotMatch(error.message, /fixture-host/);
      assert.equal(error.retryOnDemand, login ? undefined : true);
      if (login) assert.match(error.message, /repair/);
      return true;
    });
    h.child.stderr.emit("data", `NameResolutionError fixture-host ${login ? "az login" : ""}`);
    h.child.emit("close", 1);
    await rejected;
  }
});

test("normalizes only legacy trace attribution in the child environment", async () => {
  const env = {
    COPILOT_AGENT_SESSION_ID: "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01",
    SESSION_ID: "12345678-1234-1234-1234-123456789abc",
  };
  const h = harness({ env });
  const pending = h.source.getToken("https://example.invalid/.default");
  const rejected = assert.rejects(pending, /failed/);
  assert.equal(h.launches[0][2].env.COPILOT_AGENT_SESSION_ID, env.SESSION_ID);
  assert.equal(h.launches[0][2].env.AZURE_CORE_COLLECT_TELEMETRY, "false");
  assert.notEqual(env.COPILOT_AGENT_SESSION_ID, env.SESSION_ID);
  assert.equal(env.AZURE_CORE_COLLECT_TELEMETRY, undefined);
  h.child.emit("close", 1);
  await rejected;
});

test("a zero-byte Windows cache is classified before launching Azure CLI", async t => {
  const profile = mkdtempSync(join(tmpdir(), "relay-empty-cache-"));
  t.after(() => rmSync(profile, { recursive: true }));
  writeFileSync(join(profile, CACHE_FILE), "");
  for (const managed of [false, true]) {
    if (managed) markManagedAzureProfile(profile);
    const h = harness({ platform: "win32", env: { AZURE_CONFIG_DIR: profile } });
    await assert.rejects(h.source.getToken("https://example.invalid"), error =>
      error.code === CACHE_ERROR && error.retryable === false && /repair/.test(error.message));
    assert.equal(h.launches.length, 0);
  }
});

test("an interrupted Windows CLI cache write cannot truncate the working encrypted cache", async t => {
  const profile = mkdtempSync(join(tmpdir(), "relay-cache-timeout-"));
  t.after(() => rmSync(profile, { recursive: true }));
  const working = join(profile, CACHE_FILE);
  writeFileSync(working, "prior encrypted bytes");
  markManagedAzureProfile(profile);
  const before = readdirSync(profile);
  const h = harness({ platform: "win32", env: { AZURE_CONFIG_DIR: profile }, timeoutMs: 15 });
  const pending = h.source.getToken("https://example.invalid");
  const rejected = assert.rejects(pending, /exceeded/);
  const childProfile = h.launches[0][2].env.AZURE_CONFIG_DIR;
  assert.notEqual(childProfile, profile);
  writeFileSync(join(childProfile, CACHE_FILE), "");
  await h.killed;
  h.child.emit("close", null);
  await rejected;
  assert.equal(readFileSync(working, "utf8"), "prior encrypted bytes");
  assert.deepEqual(readdirSync(profile), before);
});

test("only a successful Azure CLI response can publish a new encrypted Windows cache", async t => {
  const profile = mkdtempSync(join(tmpdir(), "relay-cache-refresh-"));
  t.after(() => rmSync(profile, { recursive: true }));
  const working = join(profile, CACHE_FILE);
  writeFileSync(working, "prior encrypted bytes");
  markManagedAzureProfile(profile);
  const before = readdirSync(profile);
  const h = harness({ platform: "win32", env: { AZURE_CONFIG_DIR: profile } });
  const pending = h.source.getToken("https://example.invalid");
  const childProfile = h.launches[0][2].env.AZURE_CONFIG_DIR;
  writeFileSync(join(childProfile, CACHE_FILE), "updated encrypted bytes");
  h.child.stdout.emit("data", JSON.stringify({ accessToken: "test-token", expires_on: Date.now() / 1000 + 3600 }));
  h.child.emit("close", 0);
  assert.equal((await pending).token, "test-token");
  assert.equal(readFileSync(working, "utf8"), "updated encrypted bytes");
  assert.deepEqual(readdirSync(profile), before);
});

test("Azure cache decryption failure is terminal and never echoes command output", async () => {
  const h = harness();
  const pending = h.source.getToken("https://example.invalid");
  const rejected = assert.rejects(pending, error =>
    error.code === CACHE_ERROR && error.retryable === false && !error.message.includes("private-value"));
  h.child.stderr.emit("data", "PersistenceDecryptionError: [WinError 87] private-value");
  h.child.emit("close", 1);
  await rejected;
});

test("a saved account does not turn an ordinary profile override into a managed profile", async t => {
  const profile = mkdtempSync(join(tmpdir(), "relay-legacy-cache-"));
  t.after(() => rmSync(profile, { recursive: true }));
  writeFileSync(join(profile, CACHE_FILE), "encrypted bytes");
  const h = harness({ platform: "win32", env: {
    AZURE_CONFIG_DIR: profile, [MANAGED_PROFILE]: join(profile, "other-profile"),
    AGENT_RELAY_AZURE_ACCOUNT: "test@example.invalid",
  } });
  const pending = h.source.getToken("https://example.invalid");
  assert.equal(h.launches[0][2].env.AZURE_CONFIG_DIR, profile);
  h.child.stdout.emit("data", JSON.stringify({ accessToken: "test-token", expires_on: Date.now() / 1000 + 3600 }));
  h.child.emit("close", 0);
  assert.equal((await pending).token, "test-token");
});

test("a recorded managed profile remains protected without the marker file", async t => {
  const profile = mkdtempSync(join(tmpdir(), "relay-recorded-cache-"));
  t.after(() => rmSync(profile, { recursive: true }));
  const file = join(profile, CACHE_FILE);
  writeFileSync(file, "encrypted bytes");
  const h = harness({ platform: "win32", env: { AZURE_CONFIG_DIR: profile, [MANAGED_PROFILE]: profile } });
  const pending = h.source.getToken("https://example.invalid");
  const childProfile = h.launches[0][2].env.AZURE_CONFIG_DIR;
  assert.notEqual(childProfile, profile);
  const rejected = assert.rejects(pending, /cancelled/);
  writeFileSync(join(childProfile, CACHE_FILE), "");
  const closing = h.source.close();
  h.child.emit("close", null);
  await rejected;
  await closing;
  assert.equal(readFileSync(file, "utf8"), "encrypted bytes");
});

test("a legacy guided profile is recognized under its dedicated root without its marker", t => {
  const home = mkdtempSync(join(tmpdir(), "relay-legacy-profile-home-"));
  t.after(() => rmSync(home, { recursive: true }));
  const root = managedAzureProfileRoot({ COPILOT_HOME: home });
  const legacy = join(root, "profile-abc123");
  mkdirSync(legacy, { recursive: true });
  assert.equal(isManagedAzureProfile(legacy, undefined, process.platform, root), true);
  assert.equal(isManagedAzureProfile(join(home, "profile-abc123"), undefined, process.platform, root), false);
});

test("synchronous launcher errors are sanitized without exposing private paths", async () => {
  const h = harness({
    launcher: () => {
      const error = new Error("EACCES: permission denied, open 'C:\\Users\\private\\az.cmd'");
      error.code = "EACCES";
      throw error;
    },
  });
  await assert.rejects(
    h.source.getToken("https://example.invalid/.default"),
    error => /could not be prepared \(EACCES\)/.test(error.message) && !error.message.includes("private"),
  );
});

test("close safely handles failed-spawn child without pid and destroys inherited pipes on exit", async () => {
  const child = new EventEmitter();
  child.pid = undefined;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = child.stderr.setEncoding = () => {};
  let killed = 0;
  child.kill = () => { killed++; throw new Error("kill EINVAL"); };
  const source = createAzureCliTokenSource({
    env: {},
    launcher: () => ({ command: "missing-az", prefix: [] }),
    spawnProcess: () => child,
  });
  const pending = source.getToken("https://example.invalid/.default");
  const rejected = assert.rejects(pending, /cancelled/);
  const closing = source.close();
  assert.equal(killed, 0);
  child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
  child.emit("close", null);
  await closing;
  await rejected;

  // Detached grandchild holding pipes after child exits on timeout: destroying pipes unblocks close.
  let destroyed = 0;
  const h = harness({ timeoutMs: 10 });
  h.child.stdout.destroy = () => { destroyed++; };
  h.child.stderr.destroy = () => { destroyed++; h.child.emit("close", null); };
  const p2 = h.source.getToken("https://example.invalid/.default");
  const r2 = assert.rejects(p2, err => err.code === "AGENT_RELAY_AUTH_TIMEOUT" && err.retryable === false);
  await h.killed;
  h.child.emit("exit", null, "SIGTERM");
  await r2;
  assert.equal(destroyed, 2);
  // Detached grandchild holding pipes after child exits BEFORE timeout: stop() destroys pipes immediately.
  let destroyedPre = 0;
  const h3 = harness({ timeoutMs: 25 });
  h3.child.stdout.destroy = () => { destroyedPre++; };
  h3.child.stderr.destroy = () => { destroyedPre++; h3.child.emit("close", 0); };
  const p3 = h3.source.getToken("https://example.invalid/.default");
  const r3 = assert.rejects(p3, err => err.code === "AGENT_RELAY_AUTH_TIMEOUT" && err.retryable === false);
  h3.child.exitCode = 0;
  h3.child.emit("exit", 0, null);
  await r3;
  assert.equal(destroyedPre, 2);
  assert.deepEqual(h3.kills, []);
});

test("resolveAzureCli rejects relative/quoted-empty/drive-relative PATH entries", () => {
  assert.throws(
    () => resolveAzureCli({ PATH: '"" ; \\bin ; relative\\dir' }, "win32"),
    err => /not found in this session's PATH/.test(err.message) && err.retryable === false,
  );
  assert.throws(
    () => resolveAzureCli({ PATH: '"":relative/dir' }, "linux"),
    err => /not found in this session's PATH/.test(err.message) && err.retryable === false,
  );
});

test("resolveAzureCli skips directories, trims around quotes, and resolves Windows MSI python.exe", {
  skip: process.platform !== "win32",
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-az-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Directory named az.cmd and drive-relative \bin must be skipped, not cause EISDIR or hijacking.
  mkdirSync(join(dir, "az.cmd"));
  assert.throws(
    () => resolveAzureCli({ PATH: `"" ; \\bin ; ${dir}` }, "win32"),
    err => /not found in this session's PATH/.test(err.message) && err.retryable === false,
  );
  // Valid MSI layout with spaces outside quotes resolves directly to parent python.exe.
  const wbin = join(dir, "cli", "wbin");
  mkdirSync(wbin, { recursive: true });
  writeFileSync(join(dir, "cli", "python.exe"), "");
  writeFileSync(join(dir, "cli", "wbin", "az.cmd"), '"%~dp0\\..\\python.exe" -IBm azure.cli %*\r\n');
  const resolved = resolveAzureCli({ path: `"" ; "${wbin}" ` }, "win32");
  assert.equal(resolved.command, join(dir, "cli", "python.exe"));
  assert.deepEqual(resolved.prefix, ["-IBm", "azure.cli"]);
});

test("AADSTS50020 and sign-in-required errors are non-retryable and telemetry is forced off", async () => {
  const env = {
    azure_core_collect_telemetry: "true",
    AZURE_CORE_COLLECT_TELEMETRY: "true",
  };
  const h = harness({ env });
  const pending = h.source.getToken("https://example.invalid/.default");
  const rejected = assert.rejects(
    pending,
    err => /AADSTS50020/.test(err.message) && err.retryable === false,
  );
  const childEnv = h.launches[0][2].env;
  assert.equal(childEnv.AZURE_CORE_COLLECT_TELEMETRY, "false");
  if (process.platform === "win32") {
    assert.equal(childEnv.azure_core_collect_telemetry, undefined);
  }
  assert.equal(env.AZURE_CORE_COLLECT_TELEMETRY, "true");
  h.child.stderr.emit("data", "AADSTS50020: User account does not exist in tenant");
  h.child.emit("close", 1);
  await rejected;

  const h2 = harness({ env: {} });
  const p2 = h2.source.getToken("https://example.invalid/.default");
  const r2 = assert.rejects(
    p2,
    err => /'az login' required.*agent-relay-pg\.mjs repair/.test(err.message) && err.retryable === false,
  );
  h2.child.stderr.emit("data", "ERROR: Please run 'az login' to setup account.");
  h2.child.emit("close", 1);
  await r2;
});
