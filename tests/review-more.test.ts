// Findings 3, 5, 9 and 16 of the build 6 review.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveProjectCommand } from "../packages/kernel/src/slashCommands.ts";
import { mailTools } from "../packages/kernel/src/mail/tools.ts";
import { createTools } from "../packages/kernel/src/tools.ts";
import { tempDir } from "./helpers.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";

test("saving over a command of the project has to be asked for", () => {
  const dir = tempDir();
  try {
    const decisions = join(dir.dir, "decisions.json");
    saveProjectCommand(dir.dir, decisions, "tidy", "Sort the imports.");
    saveProjectCommand(dir.dir, decisions, "tidy", "Sort the imports.");
    assert.throws(() => saveProjectCommand(dir.dir, decisions, "tidy", "Delete the tests."), /already exists/);
    assert.equal(saveProjectCommand(dir.dir, decisions, "tidy", "Sort them.", true).text.trim(), "Sort them.");
  } finally {
    dir.cleanup();
  }
});

test("the approval card says when a file is replaced with much less text", () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir.dir, "notes.txt"), "x".repeat(1000));
    const write = createTools().find((tool) => tool.name === "fs_write")!;
    const ctx = { workspace: { id: "w", name: "w", path: dir.dir, isGit: false, private: false, createdAt: 0 }, sessionId: "s", runId: "r", privateMode: false, callbacks: {} } as never;
    assert.equal(write.action({ path: "notes.txt", content: "Done." }, ctx).summary, "Replace notes.txt: 1000 characters with only 5");
    assert.match(write.action({ path: "notes.txt", content: "y".repeat(900) }, ctx).summary, /^Write notes.txt/);
    assert.match(write.action({ path: "new.txt", content: "Done." }, ctx).summary, /^Write new.txt/);
  } finally {
    dir.cleanup();
  }
});

test("Check now starts no task while the STOP switch is on, and starts it afterwards", async (t) => {
  const { service, script, dir, dataDir } = await scriptedRun(t);
  const workspace = service.store.listWorkspaces()[0]!;
  mkdirSync(join(dir, "inbox"), { recursive: true });
  const watch = await service.scheduler.createWatch({ workspaceId: workspace.id, type: "folder", target: "inbox", action: "task", text: "Summarise new files into notes.md." } as never);
  script([{ text: "Done." }]);
  writeFileSync(join(dataDir, "STOP"), "stop\n");
  writeFileSync(join(dir, "inbox", "a.txt"), "one");
  await service.scheduler.checkWatch(watch.id);
  await service.scheduler.checkWatch(watch.id);
  assert.equal(service.store.getJob(watch.id)!.watch!.runId, undefined);
  rmSync(join(dataDir, "STOP"));
  await service.scheduler.checkWatch(watch.id);
  await service.scheduler.checkWatch(watch.id);
  const started = service.store.getJob(watch.id)!.watch!.runId;
  assert.ok(started);
  await service.runControl.waitForRun(started);
});

test("a reply draft written after files were read is pointed out to the owner", async () => {
  const warned: string[] = [];
  const tool = mailTools().find((one) => one.name === "mail_reply")!;
  const desk = { message: async () => ({ from: { address: "them@example.com" }, subject: "files" }), noteDraft: () => undefined, account: () => ({}) };
  const reach = { current: () => ({ local: true }), personal: { note: () => undefined } };
  const ctx = { reach, runId: "r1", sessionId: "s", callbacks: { mail: { desk, draft: () => "d1", warn: (text: string) => warned.push(text), filesRead: () => ["notes.txt"] } } } as never;
  const out = await tool.run({ id: 1, body: "here it is" }, ctx);
  assert.equal(out.ok, true, out.output);
  assert.match(warned.join(" "), /after Faraday read notes\.txt[\s\S]*them@example\.com/);
});
