// What a run on this computer writes while it has something of the owner's in view is kept on record for the project,
// and every later outside copy leaves it out unless the owner ticks it.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildChatBrief } from "../packages/kernel/src/chatBrief.ts";
import { heldIn, holdFiles } from "../packages/kernel/src/heldFiles.ts";
import { judgeCall, strictReach, toolPath } from "../packages/kernel/src/reachRun.ts";
import { call, setup, type Json } from "./helpers/heldProject.ts";

type Held = Awaited<ReturnType<typeof setup>>;

/** One chat on the model here, which makes the tool calls given and then answers. Returns the chat. */
async function localChat(s: Held, calls: ReturnType<typeof call>[], text = "do it"): Promise<string> {
  s.fake.reply = async (body: Json) => calls[(body.messages as Array<{ role: string }>).filter((m) => m.role === "tool").length] ?? { content: "Done." };
  const sessionId = s.service.sessions.createSession(s.workspace.id, "local").id;
  const { runId } = s.service.runControl.startTurn(sessionId, { text, mode: "build", access: "auto", route: "auto", target: { provider: "ollama", model: "main:7b" } });
  const done = await s.service.runControl.waitForRun(runId);
  assert.equal(done.status, "done", done.error);
  return sessionId;
}

const personal = (s: Held) => localChat(s, [call("fs_read", { path: s.note }), call("fs_write", { path: "dentist-note.txt", content: "dentist on Friday\n" })]);

/** Hands a fresh chat to the stand-in helper, as the card does. */
async function handOff(s: Held, include: string[] = []) {
  const sessionId = await localChat(s, [], "look at the project");
  const { offer } = await s.http("GET", `/api/handoff/${sessionId}?asked=1`);
  await s.http("POST", "/api/handoff", { sessionId, runId: offer.runId, helperId: "claude", prompt: "Look at the project.", confined: offer.confined, include });
  for (let i = 0; i < 1000; i += 1) {
    const run = s.service.store.listSessionRuns(sessionId).find((item) => item.model.startsWith("helper:"));
    if (run && run.status !== "acting") {
      assert.equal(run.status, "done", run.error);
      return { offer, sessionId };
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return assert.fail("the hand-off never finished");
}

test("a later hand-off leaves out what a run with a personal file in view wrote, and the card lists it", async (t) => {
  const s = await setup(t, []);
  writeFileSync(join(s.work, "list.csv"), "a,b\n");
  await personal(s);
  assert.deepEqual([...heldIn(s.service.store, s.work)], ["dentist-note.txt"]);
  const { offer, sessionId } = await handOff(s);
  assert.deepEqual(offer.heldFiles, ["dentist-note.txt"]);
  assert.deepEqual(offer.dataFiles, ["list.csv"]);
  assert.deepEqual(s.files(), ["readme.txt"]);
  assert.doesNotMatch(s.asked(), /dentist/);
  const report = s.service.store.listArtifacts(sessionId).find((item) => item.kind === "report");
  assert.match(report?.body ?? "", /Left out.*dentist-note\.txt/);
});

test("a ticked file goes with that one hand-off", async (t) => {
  const s = await setup(t, []);
  await personal(s);
  await handOff(s, ["dentist-note.txt"]);
  assert.deepEqual(s.files(), ["dentist-note.txt", "readme.txt"]);
  await handOff(s);
  assert.deepEqual(s.files(), ["readme.txt"]);
});

test("a new plan and a lane leave it out too", async (t) => {
  const s = await setup(t, [{ id: "s1", title: "Look at the project", kind: "research", dependsOn: [] }]);
  await personal(s);
  const done = await s.run([]);
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.deepEqual(s.files(), ["readme.txt"]);
  assert.deepEqual(done.plan.leftOut, { s1: ["dentist-note.txt"] });
  const lane = s.service.lanes.start({ helperId: "claude", prompt: "Look at the project.", workspaceId: s.workspace.id });
  for (let i = 0; i < 1000 && s.service.store.getLane(lane.id)?.status === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(s.files(), ["readme.txt"]);
  assert.match(s.service.store.getLane(lane.id)?.skipped.join("\n") ?? "", /dentist-note\.txt/);
});

test("a later run that reads such a file stays here, and what it writes is held too", async (t) => {
  const s = await setup(t, []);
  await personal(s);
  await localChat(s, [call("fs_read", { path: "dentist-note.txt" }), call("fs_write", { path: "summary.txt", content: "Friday\n" })]);
  await localChat(s, [call("fs_search", { query: "friday" }), call("fs_write", { path: "third.txt", content: "Friday\n" })]);
  assert.deepEqual([...heldIn(s.service.store, s.work)].sort(), ["dentist-note.txt", "summary.txt", "third.txt"]);
});

test("what a command wrote while a personal file was in view is held", async (t) => {
  const s = await setup(t, []);
  await localChat(s, [call("fs_read", { path: s.note }), call("run_command", { command: "echo Friday > from-command.txt" })]);
  assert.equal(existsSync(join(s.work, "from-command.txt")), true);
  assert.deepEqual([...heldIn(s.service.store, s.work)], ["from-command.txt"]);
});

test("a model that runs online is not given such a file, and a chat's brief does not name it", async (t) => {
  const s = await setup(t, []);
  mkdirSync(join(s.work, "notes"));
  writeFileSync(join(s.work, "notes", "dentist.txt"), "Friday\n");
  holdFiles(s.service.store, s.work, ["notes/dentist.txt"]);
  const held = new Set([join(s.work, "notes", "dentist.txt")]);
  const reach = (local: boolean) => ({ ...strictReach(), current: () => ({ ...strictReach().current(), local, held }) });
  assert.throws(() => toolPath(s.work, "notes/dentist.txt", "read", reach(false)), /models that run on this computer/);
  assert.equal(judgeCall(s.work, "run_command", { command: "cat notes/dentist.txt" }, reach(false))?.verdict?.verdict, "deny");
  const here = reach(true);
  toolPath(s.work, "notes/dentist.txt", "read", here);
  assert.equal(here.personal.reads, 1);
  const sessionId = await localChat(s, [], "What is in notes/dentist.txt called?");
  assert.doesNotMatch(buildChatBrief(s.service, sessionId), /dentist/);
  assert.equal(readFileSync(join(s.work, "readme.txt"), "utf8"), "a project\n");
});
