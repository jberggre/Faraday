// The model check's own jobs: every check fails before the work and passes after the reference answer.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { probeSandbox } from "@faraday/sys";
import { tempDir } from "./helpers.ts";

test("every model check job and its check behaves", async (t) => {
  if (!(await probeSandbox()).proven) return t.skip("no working sandbox here");
  const tmp = tempDir("faraday-model-check-");
  const script = fileURLToPath(new URL("../scripts/model-check/run.mjs", import.meta.url));
  const selftest = (args: string[]) => new Promise<string>((done, fail) =>
    execFile(process.execPath, [script, "selftest", "--work", tmp.dir, ...args], { timeout: 180_000 }, (error, stdout) => (error ? fail(new Error(stdout || error.message)) : done(stdout))),
  );
  const out = await selftest([]);
  const hard = await selftest(["--set", "hard"]);
  const office = await selftest(["--set", "office"]);
  tmp.cleanup();
  assert.match(out, /every job and check behaves/);
  assert.match(office, /selftest \(office set\)[\s\S]*every job and check behaves/);
  assert.match(hard, /selftest \(hard set\)[\s\S]*every job and check behaves/);
});
