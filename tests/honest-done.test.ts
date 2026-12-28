// A run that changed code must not look finished when nothing showed that the code works.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { command, scriptedRun } from "./helpers/scriptedRun.ts";
import type { Reply } from "./helpers/scriptedRun.ts";

const edit = (text = "export const a = 1;\n") => ({ name: "fs_write", arguments: { path: "probe.mjs", content: text } });
const UNTESTED = /Faraday's note: not tested\./;
const FAILED = /Faraday's note: the last check failed/;

/** A project with something to check, but no tests Faraday could run by itself (see auto-check.test.ts for those). */
async function reply(t: TestContext, script: Reply[], options: { tests?: boolean; maxSteps?: number } = {}) {
  const k = await scriptedRun(t);
  if (options.tests !== false) writeFileSync(join(k.dir, "package.json"), JSON.stringify({ scripts: { build: "true" } }));
  if (options.maxSteps) k.service.updateHarness({ maxSteps: options.maxSteps });
  return k.run(script, { access: "auto", decide: "once" });
}

test("a change the model never tested is marked, even after it was reminded", async (t) => {
  const r = await reply(t, [{ calls: [edit()] }, { text: "All done." }, { text: "All done and working." }]);
  assert.match(r.result.text, UNTESTED);
});

test("looking around is not a test", async (t) => {
  const r = await reply(t, [{ calls: [edit()] }, { calls: [command("ls -la && cat probe.mjs | head -5")] }, { text: "All done, tested." }]);
  assert.match(r.result.text, UNTESTED);
});

test("a test that failed is said under the answer", async (t) => {
  const r = await reply(t, [{ calls: [edit()] }, { calls: [command("node -e \"process.exit(1)\"")] }, { text: "All done, tests pass." }]);
  assert.match(r.result.text, FAILED);
  assert.match(r.result.text, /process\.exit\(1\)/);
});

test("a failed test stays said after the model only looks around", async (t) => {
  const r = await reply(t, [{ calls: [edit()] }, { calls: [command("false")] }, { calls: [command("git status")] }, { text: "All done." }]);
  assert.match(r.result.text, FAILED);
});

test("a test that passed adds nothing", async (t) => {
  const r = await reply(t, [{ calls: [edit()] }, { calls: [command("node probe.mjs")] }, { text: "All done." }]);
  assert.equal(r.result.text, "All done.");
});

test("a failure that was fixed and tested again adds nothing", async (t) => {
  const r = await reply(t, [{ calls: [edit()] }, { calls: [command("false")] }, { calls: [edit("export const a = 2;\n")] }, { calls: [command("node probe.mjs")] }, { text: "Fixed." }]);
  assert.equal(r.result.text, "Fixed.");
});

test("a change after a passing test is untested again", async (t) => {
  const r = await reply(t, [{ calls: [edit()] }, { calls: [command("node probe.mjs")] }, { calls: [edit("export const a = 2;\n")] }, { text: "Done." }, { text: "Done." }]);
  assert.match(r.result.text, UNTESTED);
});

test("a failing command in a run that changed nothing adds nothing", async (t) => {
  const r = await reply(t, [{ calls: [command("false")] }, { text: "The command fails." }]);
  assert.equal(r.result.text, "The command fails.");
});

test("a project with nothing to test gets no note", async (t) => {
  const k = await scriptedRun(t, await emptyFolder(t));
  const r = await k.run([{ calls: [edit()] }, { text: "Made it." }], { access: "auto", decide: "once" });
  assert.equal(r.result.text, "Made it.");
});

test("a report that says finished does not count while the last check failed", async (t) => {
  const r = await reply(t, [{ calls: [edit()] }, { calls: [command("false")] }, { text: "FINISHED\nEverything works." }], { maxSteps: 3 });
  assert.equal(r.record?.status, "failed");
  assert.match(r.result.text, FAILED);
});

async function emptyFolder(t: TestContext): Promise<string> {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "faraday-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
