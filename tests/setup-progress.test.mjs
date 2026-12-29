import assert from "node:assert/strict";
import { test } from "node:test";
import { withProgress } from "../scripts/progress.mjs";

test("a waiting operation announces itself immediately, reports elapsed time, and then stops", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const progress = [];
  const lookup = Promise.withResolvers();
  let now = 0;
  const pending = withProgress("Requesting token", () => lookup.promise, {
    write: line => progress.push(line), now: () => now,
  });
  assert.deepEqual(progress, ["Requesting token..."]);
  now = 15_000;
  t.mock.timers.tick(now);
  assert.match(progress[1], /still running \(15s elapsed\)/);
  lookup.resolve("done");
  assert.equal(await pending, "done");
  t.mock.timers.tick(45_000);
  assert.equal(progress.length, 2);
});

test("a failed operation does not leave a progress timer running", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lines = [];
  await assert.rejects(withProgress("Signing in", async () => {
    throw new Error("sign-in cancelled");
  }, { write: line => lines.push(line) }), /cancelled/);
  t.mock.timers.tick(60_000);
  assert.deepEqual(lines, ["Signing in..."]);
});

test("cancellation stops ordinary progress without abandoning an active installation", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lines = [];
  const installation = Promise.withResolvers();
  const abort = new AbortController();
  const pending = withProgress("Installing", () => installation.promise, {
    write: line => lines.push(line), signal: abort.signal, cancelMessage: "Waiting for installer cleanup.",
  });
  abort.abort();
  t.mock.timers.tick(60_000);
  assert.deepEqual(lines, ["Installing...", "Waiting for installer cleanup."]);
  installation.resolve("finished");
  assert.equal(await pending, "finished");
});
