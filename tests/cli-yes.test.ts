// --yes answers only what Full access would have allowed without asking.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { scriptedRun } from "./helpers/scriptedRun.ts";
import { yesCovers } from "../packages/kernel/src/index.ts";

test("yes covers ordinary approvals and nothing Full access would still ask about", () => {
  const act = (kind: string, args = {}, ownerAct = false) => ({ kind, args, ownerAct });
  assert.equal(yesCovers(act("execute"), { code: "approval_required" }), true);
  assert.equal(yesCovers(act("network"), { code: "network_ask" }), true);
  assert.equal(yesCovers(act("execute", { network: true }), { code: "approval_required" }), false);
  assert.equal(yesCovers(act("execute"), { code: "network_ask" }), false);
  assert.equal(yesCovers(act("write", {}, true), { code: "approval_required" }), false);
  for (const code of ["owner_act", "outside_project", "own_rules", "startup_file", "each_handoff", "keeps_after_chat", "chosen_name", "personal_network", "handoff"]) {
    assert.equal(yesCovers(act("write"), { code }), false, code);
  }
});

test("work run --yes writes a project file and not the project's rules", async (t) => {
  const { dir, dataDir, script } = await scriptedRun(t);
  script([{ calls: [{ name: "fs_write", arguments: { path: "inside.txt", content: "x" } }, { name: "fs_write", arguments: { path: "AGENTS.md", content: "x" } }] }, { text: "Done." }] as never);
  const env: NodeJS.ProcessEnv = { ...process.env, FARADAY_HOME: dataDir };
  delete env.FARADAY_DAEMON_URL;
  delete env.FARADAY_FORCE_DEMO;
  const output = await new Promise<string>((done, fail) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", resolve("apps/cli/src/main.ts"), "work", "run", "Write.", "--workspace", dir, "--mode", "build", "--access", "ask", "--yes"], { env });
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk));
    child.stderr.on("data", (chunk) => (text += chunk));
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`The command did not end.\n${text}`)); }, 60_000);
    child.on("close", () => { clearTimeout(timer); done(text); });
    child.stdin.end();
  });
  assert.equal(existsSync(join(dir, "inside.txt")), true, output);
  assert.equal(existsSync(join(dir, "AGENTS.md")), false, output);
  assert.match(output, /--yes does not cover this/);
});
