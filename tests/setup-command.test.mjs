import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test("downloaded doctor checks the ESM driver from the installed plugin", async t => {
  const home = await mkdtemp(join(tmpdir(), "relay-installed-driver-"));
  t.after(() => rm(home, { recursive: true }));
  const plugin = join(home, "extensions", "agent-relay", "plugins", "agent-relay-pg");
  const pg = join(plugin, "node_modules", "pg");
  await mkdir(pg, { recursive: true });
  await writeFile(join(plugin, "package.json"), JSON.stringify({ name: "agent-relay-pg", main: "index.mjs" }));
  await writeFile(join(plugin, "index.mjs"), "");
  await writeFile(join(pg, "package.json"), JSON.stringify({ name: "pg", exports: {
    ".": { import: "./index.mjs", require: "./index.cjs" }, "./package.json": "./package.json",
  } }));
  await writeFile(join(pg, "index.cjs"), "throw new Error('CommonJS must not load');");
  await writeFile(join(plugin, ".env"), [
    "AGENT_RELAY_PG_HOST=fixture.invalid", "AGENT_RELAY_PG_USER=fixture",
    "AGENT_RELAY_PG_DB=fixture", "AGENT_RELAY_PG_PASSWORD=fictional",
  ].join("\n"));
  const command = fileURLToPath(new URL("../scripts/agent-relay-pg.mjs", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AGENT_RELAY_/i.test(key)));
  const run = () => promisify(execFile)(process.execPath, [command, "doctor"], {
    env: { ...env, COPILOT_HOME: home }, timeout: 60_000,
  });
  await assert.rejects(run(), error => error.code === 1 && /missing or incomplete/.test(error.stderr));
  const driver = `class Client {
    on() {} async connect() {} async query(sql) { if (sql !== "SELECT 1") throw Error("Unexpected diagnostic query"); }
    async end() {}
  }`;
  await writeFile(join(pg, "index.mjs"), `${driver}\nexport default { Client };`);
  await assert.rejects(run(), error => error.code === 1 && /missing or incomplete/.test(error.stderr));
  await writeFile(join(pg, "index.mjs"), `${driver}\nexport default { Client, Pool: class {} };`);
  assert.match((await run()).stdout, /connection verified/);
});
