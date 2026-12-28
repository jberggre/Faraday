// Findings 6, 10, 11, 12 and 13 of the build 6 review.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeDocx, patchDocx } from "../packages/kernel/src/office/docx.ts";
import { partText, readZip, setPart, writeZip } from "../packages/kernel/src/office/zip.ts";
import { missingFiles } from "../packages/kernel/src/midRun.ts";
import { tempDir } from "./helpers.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";

test("removing a caption line keeps the picture in its paragraph", () => {
  const entries = readZip(makeDocx("Intro\n\nCaption here"));
  const body = partText(entries, "word/document.xml")!.replace(/(<w:r>(?:(?!<w:r>).)*?Caption here)/s, "<w:r><w:drawing/></w:r>$1");
  setPart(entries, "word/document.xml", body);
  const out = readZip(patchDocx(readZip(writeZip(entries)), "Caption here", ""));
  const xml = partText(out, "word/document.xml")!;
  assert.match(xml, /<w:drawing\/>/);
  assert.doesNotMatch(xml, /Caption here/);
});

test("a file far down a big project is not reported missing", () => {
  const dir = tempDir();
  try {
    for (let i = 0; i < 20_100; i++) writeFileSync(join(dir.dir, `a${i}`), "");
    mkdirSync(join(dir.dir, "zz"));
    writeFileSync(join(dir.dir, "zz", "report.txt"), "x");
    assert.deepEqual(missingFiles(dir.dir, ["update report.txt and make other.txt"]), ["other.txt"]);
  } finally {
    dir.cleanup();
  }
});

test("undoing a watch's task does not start it again", async (t) => {
  const { service, script, dir } = await scriptedRun(t);
  const workspace = service.store.listWorkspaces()[0]!;
  mkdirSync(join(dir, "inbox"), { recursive: true });
  const watch = await service.scheduler.createWatch({ workspaceId: workspace.id, type: "folder", target: "inbox", action: "task", access: "auto", text: "Tidy new files." } as never);
  script([{ calls: [{ name: "fs_write", arguments: { path: "inbox/a.txt", content: "tidied, and longer than before" } }] }, { text: "Done." }]);
  writeFileSync(join(dir, "inbox", "a.txt"), "one");
  await service.scheduler.checkWatch(watch.id);
  await service.scheduler.checkWatch(watch.id);
  const first = service.store.getJob(watch.id)!.watch!.runId!;
  await service.runControl.waitForRun(first);
  await service.scheduler.checkWatch(watch.id);
  service.runControl.revertRun(first);
  await service.scheduler.checkWatch(watch.id);
  await service.scheduler.checkWatch(watch.id);
  assert.equal(service.store.getJob(watch.id)!.watch!.runId, undefined);
});

test("a watch whose task waits for approval says so", async (t) => {
  const { service, script, dir } = await scriptedRun(t);
  const workspace = service.store.listWorkspaces()[0]!;
  mkdirSync(join(dir, "inbox"), { recursive: true });
  const watch = await service.scheduler.createWatch({ workspaceId: workspace.id, type: "folder", target: "inbox", action: "task", text: "Note new files." } as never);
  script([{ calls: [{ name: "fs_write", arguments: { path: "n.txt", content: "x" } }] }, { text: "Done." }]);
  writeFileSync(join(dir, "inbox", "a.txt"), "one");
  await service.scheduler.checkWatch(watch.id);
  await service.scheduler.checkWatch(watch.id);
  const run = service.store.getJob(watch.id)!.watch!.runId!;
  for (let i = 0; i < 200 && !service.store.listApprovals("pending", 20).some((approval) => approval.runId === run); i++) await new Promise((done) => setTimeout(done, 25));
  await service.scheduler.checkWatch(watch.id);
  assert.equal(service.store.getJob(watch.id)!.lastStatus, "waiting: its task needs your approval");
  service.runControl.cancelRun(run);
  await service.runControl.waitForRun(run);
});

test("a job cut off by a restart is marked failed", async (t) => {
  const { service } = await scriptedRun(t);
  const workspace = service.store.listWorkspaces()[0]!;
  const session = service.sessions.createSession(workspace.id);
  const job = service.scheduler.createJob({ title: "nightly", prompt: "x", workspaceId: workspace.id, schedule: { kind: "every", minutes: 60 }, access: "ask", mode: "ask", route: "private" } as never);
  service.store.updateJob(job.id, { lastStatus: "started", lastSessionId: session.id });
  service.store.createRun({ id: "run_cut", sessionId: session.id, workspaceId: workspace.id, status: "acting", mode: "ask", access: "ask", route: "private", model: "m", prompt: "x", startedAt: 1 } as never);
  service.store.recoverInterruptedRuns();
  assert.equal(service.store.getJob(job.id)!.lastStatus, "failed");
});
