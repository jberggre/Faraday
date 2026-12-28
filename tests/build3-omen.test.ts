// What the test of build 3 with real local models turned up.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addedForModel } from "../packages/kernel/src/midRun.ts";
import { makeOffice } from "../packages/kernel/src/office/index.ts";
import { watchAsAsked, watchFromArgs } from "../packages/kernel/src/watch.ts";
import { tempDir } from "./helpers.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";

test("a message added mid-job is put as an addition, not a replacement", () => {
  assert.match(addedForModel("also create four.txt"), /still do all of that too[\s\S]*also create four\.txt$/);
});

test("a watch asked to only tell is not turned into a task", () => {
  const made = (text: string) => watchFromArgs({ kind: "folder", target: "inbox", text }).text;
  for (const text of ["Tell me when a new file lands in inbox", "notify me", "Let me know if something new arrives.", "Please alert the owner about new files"]) assert.equal(made(text), undefined, text);
  for (const text of ["summarise new files into notes.md", "Tell me when one lands and summarise it", "Tell me what is in it", "Notify me, then move it to done"]) assert.equal(made(text), text);
});

test("a formula that includes its own cell is refused, others are written", () => {
  const dir = tempDir();
  const make = (formula: string) => makeOffice(join(dir.dir, "a.xlsx"), `Item,Cost\nRent,900\nPower,240\nTotal,${formula}`);
  try {
    for (const formula of ["=SUM(B2:B4)", "=B4+B2", "=SUM(B:B)", "=SUM($B$2:$B$9)", "=SUM(4:4)", "=sum(a1:c9)"]) assert.throws(() => make(formula), /includes B4 itself/, formula);
    for (const formula of ["=SUM(B2:B3)", "=B2+B3", "=LOG10(B2)", "=Other!B4*2", '=IF(B2>0,"B4","")']) assert.doesNotThrow(() => make(formula), formula);
  } finally {
    dir.cleanup();
  }
});

test("writing over a spreadsheet is refused before anyone is asked", async (t) => {
  const { service, run, dir } = await scriptedRun(t);
  writeFileSync(join(dir, "budget.xlsx"), makeOffice(join(dir, "budget.xlsx"), "a,b\n1,2"));
  const out = await run([{ calls: [{ name: "fs_write", arguments: { path: "budget.xlsx", content: "a\n1" } }] }, { text: "Done." }], { access: "ask" });
  assert.equal(out.result.status, "done", out.result.error);
  assert.equal(service.store.listApprovals("pending", 5).length, 0);
  const events = service.store.listEvents(out.sessionId);
  assert.ok(!events.some((event) => event.type === "approval.requested"));
});

test("two files that land together go to one task, which is given both names", async (t) => {
  const { service, script } = await scriptedRun(t);
  const workspace = service.store.listWorkspaces()[0]!;
  const inbox = join(workspace.path, "inbox");
  mkdirSync(inbox, { recursive: true });
  const watch = await service.scheduler.createWatch({ workspaceId: workspace.id, type: "folder", target: "inbox", action: "task", text: "Summarise new files into notes.md." } as never);
  script([{ text: "Done." }]);
  writeFileSync(join(inbox, "a.txt"), "one");
  writeFileSync(join(inbox, "b.txt"), "two");
  await service.scheduler.checkWatch(watch.id);
  await service.scheduler.checkWatch(watch.id);
  const started = service.store.getJob(watch.id)!.watch!.runId!;
  await service.runControl.waitForRun(started);
  assert.match(service.store.getRun(started)!.prompt, /a\.txt, b\.txt/);
  assert.ok(existsSync(join(inbox, "b.txt")));
});

test("asking to hear about something makes a telling watch, whatever task the model writes", () => {
  const model = { type: "folder" as const, target: "inbox", text: "A new file has landed in inbox." };
  for (const words of ["Tell me when a new file lands in inbox", "Watch the inbox folder and let me know about new files", "Set up a watch that tells me when new files are added", "Send me a message if the page changes"]) assert.equal(watchAsAsked(model, words).text, undefined, words);
  for (const words of ["When a file lands in inbox, summarise it into notes.md and tell me", "Tell me when one arrives and move it to done", "Watch inbox and add each total to totals.csv", "yes, go ahead"]) assert.equal(watchAsAsked(model, words).text, model.text, words);
});

test("a refused total says exactly what to write, with and without a heading row", () => {
  const dir = tempDir();
  const make = (content: string) => makeOffice(join(dir.dir, "a.xlsx"), content);
  try {
    assert.throws(() => make("Item,Cost\nRent,900\nPower,240\nTotal,=SUM(B2:B4)"), /exactly =SUM\(B2:B3\)/);
    assert.throws(() => make("Rent,900\nPower,240\nFood,100\nTotal,=SUM(B2:B4)"), /exactly =SUM\(B1:B3\)/);
  } finally {
    dir.cleanup();
  }
});

test("after something is added mid-job, a claim that all is done is checked against the files", async (t) => {
  const { service, script, dir } = await scriptedRun(t);
  const workspace = service.store.listWorkspaces()[0]!;
  const session = service.sessions.createSession(workspace.id);
  const write = (path: string) => ({ calls: [{ name: "fs_write", arguments: { path, content: "x\n" } }] });
  let runId = "";
  let asked = 0;
  const sent: string[] = [];
  script(((request: { messages: Array<{ content?: string }> }) => {
    const last = request.messages.at(-1)?.content ?? "";
    sent.push(last);
    asked++;
    if (asked === 1) return service.runControl.addToRun(runId, "also create four.txt"), write("one.txt");
    if (asked === 2) return write("two.txt");
    if (asked === 3) return write("four.txt");
    return { text: "All four are created." };
  }) as never);
  const handle = service.runControl.startTurn(session.id, { text: "Create one.txt, two.txt and three.txt.", mode: "build", access: "auto", route: "private" });
  runId = handle.runId;
  const result = await service.runControl.waitForRun(runId);
  assert.ok(sent.some((text) => /Before you finish[\s\S]*not in the project: three\.txt\./.test(text)), sent.join("\n---\n"));
  assert.match(result.text, /Faraday's note: named in what you asked for, but not in the project: three\.txt\./);
  assert.ok(!existsSync(join(dir, "three.txt")));
});
