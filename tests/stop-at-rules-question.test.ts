import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";

test("Stop at the first project-rules question ends the run without a second question", async (t) => {
  const project = tempDir();
  t.after(() => project.cleanup());
  writeFileSync(join(project.dir, "AGENTS.md"), "Run the tests.");
  mkdirSync(join(project.dir, ".faraday"));
  writeFileSync(join(project.dir, ".faraday", "rules.md"), "Keep it small.");
  const env = await scriptedRun(t, project.dir);
  let asked = 0;
  env.service.subscribe((event) => {
    if (event.type !== "question.asked") return;
    asked += 1;
    setImmediate(() => env.service.runControl.cancelRun(event.runId!));
  });
  const { record } = await env.run([{ text: "It is a project." }], { mode: "ask", text: "Explain this project." });
  assert.equal(asked, 1);
  assert.equal(record!.status, "cancelled");
});
