// Settings per model, and the tools a run is offered only when it has to do with them.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LARGE_MODEL_REPLY_MS, mergeProfiles, noteModelFacts, profileFor } from "../packages/kernel/src/modelProfile.ts";
import { offerFor } from "../packages/kernel/src/offerTools.ts";
import { tempDir } from "./helpers.ts";

const models = { localContextWindow: 32_768, localTimeoutMs: 180_000 };

test("a model with nothing set and nothing unusual about it is left as it was", () => {
  noteModelFacts("plain:12b", { sizeBytes: 8e9, contextLength: 131_072 });
  assert.deepEqual(profileFor(models, "plain:12b"), {});
  assert.deepEqual(profileFor(models, "never-heard-of:latest"), {});
});

test("a short context gets the short instructions, and a very large model more time", () => {
  noteModelFacts("tiny:1b", { sizeBytes: 1e9, contextLength: 8192 });
  assert.deepEqual(profileFor(models, "tiny:1b"), { contextWindow: 8192, prompt: "short" });
  noteModelFacts("huge:70b", { sizeBytes: 40e9 });
  assert.equal(profileFor(models, "huge:70b").replyTimeoutMs, LARGE_MODEL_REPLY_MS);
});

test("what the owner sets wins, field by field, and nonsense is dropped", () => {
  const profiles = mergeProfiles({}, { "tiny:1b:latest": { prompt: "full", temperature: 0.4, maxSteps: 900, contextWindow: 3, toolsOff: ["watch", 4] }, other: {} });
  assert.deepEqual(profiles, { "tiny:1b": { prompt: "full", temperature: 0.4, maxSteps: 60, toolsOff: ["watch"] } });
  assert.equal(profileFor({ ...models, profiles }, "tiny:1b").prompt, "full");
  assert.deepEqual(mergeProfiles(profiles, { "tiny:1b": null }), {});
});

test("watch and the office wording are offered only when asked about, or the project has such files", () => {
  const code = tempDir().dir;
  writeFileSync(join(code, "price.js"), "export const x = 1;\n");
  const fix = offerFor(["Fix the discount when there is more than one. Run the tests when you are done."], code, "");
  assert.deepEqual(fix, { watch: false, office: false, autoTests: true });
  for (const said of ["Tell me when a new file lands in inbox", "watch this page", "when the build job fails, look at why", "Every time a photo is added to inbox, rename it"]) assert.equal(offerFor([said], code, "").watch, true, said);
  assert.equal(offerFor(["make me a spreadsheet of these"], code, "").office, true);
  mkdirSync(join(code, "docs"));
  writeFileSync(join(code, "docs", "Report.DOCX"), "");
  assert.equal(offerFor(["tidy up"], code, "").office, true);
});

test("one feature at a time can be forced, to measure what it changes", () => {
  const code = tempDir().dir;
  assert.deepEqual(offerFor(["hello"], code, "watch=on, office=on,auto-tests=off,short-prompt=on"), { watch: true, office: true, autoTests: false, shortPrompt: true });
});
