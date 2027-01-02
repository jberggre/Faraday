// A cd into a folder that is not there says so, and says where the project is.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTools } from "../packages/kernel/src/tools.ts";
import { tempDir } from "./helpers.ts";

const runCommand = createTools().find((tool) => tool.name === "run_command")!;

function shell(t: { after: (fn: () => unknown) => void }) {
  const tmp = tempDir();
  t.after(() => tmp.cleanup());
  mkdirSync(join(tmp.dir, "web"));
  const ctx = { workspace: { id: "w", path: tmp.dir }, sessionId: "s", runId: "r", privateMode: true };
  return { dir: tmp.dir, run: async (command: string) => (await runCommand.run({ command }, ctx as never)).output };
}

test("a cd into a folder that does not exist names the project folder", async (t) => {
  const { dir, run } = shell(t);
  const output = await run("cd /some/invented/path && ls");
  assert.ok(output.includes(`[The folder /some/invented/path does not exist. The project folder is ${dir}, and every command starts there`), output);
  assert.match(await run("cd nowhere; ls missing-too"), /\[The folder nowhere does not exist\./);
});

test("other failures, and output that only quotes such a line, get no such note", async (t) => {
  const { run } = shell(t);
  assert.doesNotMatch(await run("cd web && false"), /does not exist/);
  assert.doesNotMatch(await run("echo \"/bin/sh: 1: cd: can't cd to web\"; false"), /does not exist\. The project/);
});
