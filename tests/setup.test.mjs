import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { assertExpectedLogin, assertSavedConnection, checkConnection, isQualifiedPath, setConfig } from "../scripts/setup.mjs";
import { CACHE_FILE } from "../credentials/azure/windows-cache.mjs";

test("saving setup preserves unrelated settings and quotes the guest database role", () => {
  const original = "# retained\nUNRELATED=\"a#b\"\nAZURE_CONFIG_DIR=\"old\"\n";
  const after = setConfig(original, { AZURE_CONFIG_DIR: String.raw`C:\new profile`, AGENT_RELAY_PG_USER: "test#EXT#@example.invalid" });
  assert.deepEqual(parseEnv(after), {
    UNRELATED: "a#b", AZURE_CONFIG_DIR: String.raw`C:\new profile`, AGENT_RELAY_PG_USER: "test#EXT#@example.invalid",
  });

  test("guided verification rejects temporary database targets and empty overrides without printing their values", () => {
    const saved = { AGENT_RELAY_PG_HOST: "saved.example.invalid", AGENT_RELAY_PG_PASSWORD: "saved-fixture-password" };
    assert.throws(() => assertSavedConnection(saved, { AGENT_RELAY_PG_HOST: "" }), /AGENT_RELAY_PG_HOST/);
    assert.throws(() => assertSavedConnection(saved, { AGENT_RELAY_PG_PASSWORD: "secret-fixture-override" }), error =>
      /AGENT_RELAY_PG_PASSWORD/.test(error.message) && !error.message.includes("secret-fixture-override"));
    assert.doesNotThrow(() => assertSavedConnection(saved, { AGENT_RELAY_PG_HOST: saved.AGENT_RELAY_PG_HOST }));
  });
  assert.match(after, /# retained/);
  assert.equal(after.match(/^AZURE_CONFIG_DIR=/gm).length, 1);
});

test("setup refuses the wrong account or tenant and only accepts the expected saved login", t => {
  const profile = mkdtempSync(join(tmpdir(), "relay-verify-login-"));
  t.after(() => rmSync(profile, { recursive: true }));
  const account = "personal@example.invalid";
  const tenant = "00000000-0000-4000-8000-000000000001";
  const save = (name, tenantId) => writeFileSync(join(profile, "azureProfile.json"),
    "\uFEFF" + JSON.stringify({ subscriptions: [{ isDefault: true, user: { type: "user", name }, tenantId }] }));
  assert.throws(() => assertExpectedLogin(profile, account, tenant), /expected account and tenant/);
  save("wrong@example.invalid", tenant);
  assert.throws(() => assertExpectedLogin(profile, account, tenant), /expected account and tenant/);
  save(account, "different-tenant");
  assert.throws(() => assertExpectedLogin(profile, account, tenant), /expected account and tenant/);
  save(account, tenant);
  if (process.platform === "win32") assert.throws(() => assertExpectedLogin(profile, account, tenant), /encrypted sign-in cache/);
  writeFileSync(join(profile, CACHE_FILE), "test encrypted bytes");
  assert.doesNotThrow(() => assertExpectedLogin(profile, account, tenant));
});

test("Windows setup accepts drive and UNC paths, not paths tied to the current drive", () => {
  assert.equal(isQualifiedPath(String.raw`C:\fixture\relay.env`, "win32"), true);
  assert.equal(isQualifiedPath(String.raw`\\fixture\share\relay.env`, "win32"), true);
  assert.equal(isQualifiedPath(String.raw`\fixture\relay.env`, "win32"), false);
  assert.equal(isQualifiedPath(String.raw`C:relay.env`, "win32"), false);
  assert.equal(isQualifiedPath(String.raw`\\.\pipe\fixture`, "win32"), false);
});

test("doctor gives the repair command for a cache failure without touching PostgreSQL", async () => {
  const error = Object.assign(new Error("bad cache"), { code: "AGENT_RELAY_AUTH_CACHE" });
  await assert.rejects(checkConnection({
    AGENT_RELAY_PG_HOST: "db.example.invalid", AGENT_RELAY_PG_USER: "relay", AGENT_RELAY_PG_DB: "db",
  }, {
    getCredentials: () => ({ async get() { throw error; }, async close() {} }),
    connect: () => assert.fail("PostgreSQL must not be contacted when authorization failed"),
  }), /agent-relay-pg\.mjs repair/);
});

test("cancelling during runtime validation does not launch authorization", async () => {
  const abort = new AbortController();
  const pending = checkConnection({
    AGENT_RELAY_PG_HOST: "db.example.invalid", AGENT_RELAY_PG_USER: "relay", AGENT_RELAY_PG_DB: "db",
  }, { signal: abort.signal, getCredentials: () => assert.fail("cancelled check launched credentials") });
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("doctor uses the credential first and verifies with a read-only SQL query", async () => {
  const calls = [];
  await checkConnection({ AGENT_RELAY_PG_HOST: "db.example.invalid", AGENT_RELAY_PG_USER: "relay",
    AGENT_RELAY_PG_DB: "db", AGENT_RELAY_AZURE_TENANT: "example-tenant", PGOPTIONS: "-c statement_timeout=8000" }, {
    getCredentials({ tenantId }) {
      assert.equal(tenantId, "example-tenant");
      return { async get() { calls.push("authorize"); return "fixture-token"; }, async close() { calls.push("close credentials"); } };
    },
    connect(options) {
      assert.equal(options.password, "fixture-token");
      assert.equal(options.options, "-c statement_timeout=8000");
      assert.deepEqual(options.ssl, { rejectUnauthorized: true });
      return {
        on() {},
        async connect() { calls.push("connect"); },
        async query(sql) { calls.push(sql); },
        async end() { calls.push("disconnect"); },
      };
    },
  });
  assert.deepEqual(calls, ["authorize", "close credentials", "connect", "SELECT 1", "disconnect"]);
});

test("doctor sanitizes a socket error emitted during verification and closes the client", async () => {
  const client = new EventEmitter();
  let closed = false;
  client.connect = async () => {};
  client.query = async () => {
    const error = Object.assign(new Error("private server diagnostic"), { code: "ECONNRESET" });
    client.emit("error", error);
    throw error;
  };
  client.end = async () => { closed = true; };
  await assert.rejects(checkConnection({
    AGENT_RELAY_PG_HOST: "db.example.invalid", AGENT_RELAY_PG_USER: "relay",
    AGENT_RELAY_PG_DB: "db", AGENT_RELAY_PG_PASSWORD: "test password",
  }, { connect: () => client }), error =>
    /PostgreSQL verification failed \(ECONNRESET\)/.test(error.message) &&
    !error.message.includes("private server diagnostic"));
  assert.equal(closed, true);
});
