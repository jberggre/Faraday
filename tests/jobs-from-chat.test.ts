// A job offered from a chat: one card, started only on a yes, and it carries on through waits and restarts.
import test from "node:test";
import assert from "node:assert/strict";
import { scriptedRun } from "./helpers/scriptedRun.ts";
import { ownerQuestion, parseHours, waitForHours, waitForLimit } from "../packages/kernel/src/runnerWait.ts";

const call = (name: string, args: Record<string, unknown>) => ({ calls: [{ name, arguments: args }] });
const done = { text: "Done." };
const offer = call("mission", { objective: "Get the five pages ready", turns: 4 });
const now = () => Math.floor(Date.now() / 1000);

type Env = Awaited<ReturnType<typeof scriptedRun>>;
async function until(env: Env, id: string, ready: (r: NonNullable<ReturnType<Env["service"]["runners"]["get"]>>) => boolean) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const runner = env.service.runners.get(id)!;
    if (ready(runner)) return runner;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`never ready: ${JSON.stringify(env.service.runners.get(id))}`);
}
const make = (env: Env, extra: Record<string, unknown> = {}) =>
  env.service.runners.create({ objective: "Do it.", workspaceId: env.workspace.id, mode: "build", access: "auto", route: "private", maxTurns: 5, ...extra });

test("hours, limits and questions are read", () => {
  assert.equal(parseHours("22-7"), "22:00-07:00");
  assert.throws(() => parseHours("at night"), /22:00-07:00/);
  const noon = Math.floor(new Date(2027, 0, 1, 12).getTime() / 1000);
  assert.equal(waitForHours("22:00-07:00", noon), Math.floor(new Date(2027, 0, 1, 22).getTime() / 1000));
  assert.equal(waitForHours("09:00-17:00", noon), null);
  assert.equal(waitForHours("22:00-07:00", Math.floor(new Date(2027, 0, 1, 3).getTime() / 1000)), null);
  assert.equal(waitForLimit("Claude usage limit reached", noon), noon + 1800);
  assert.equal(waitForLimit("429 Too Many Requests", noon), noon + 300);
  assert.equal(waitForLimit("disk full", noon), null);
  assert.equal(ownerQuestion("Done one.\nNEEDS YOU: which font?"), "which font?");
});

test("a job is asked about even with Full access, and a no starts nothing", async (t) => {
  const env = await scriptedRun(t);
  for (const access of ["ask", "auto", "full"] as const) {
    const { asked } = await env.run([offer, done], { access, decide: "deny" });
    assert.equal(asked[0]?.action.tool, "mission");
    assert.equal(asked[0]?.action.effects.onlyOnce, true);
    assert.match(asked[0]!.action.preview.body ?? "", /What it does: Get the five pages ready\nWhen: starts now, up to 4 turns/);
    assert.match(asked[0]!.action.preview.body ?? "", access === "ask" ? /read and plan only/ : /safe sandbox/);
  }
  assert.equal(env.service.runners.list().length, 0);
});

test("a chat that asks before changes gets a job that only plans", async (t) => {
  const env = await scriptedRun(t);
  await env.run([offer, { text: "MISSION COMPLETE: planned." }], { access: "ask", decide: "once" });
  const [mission] = env.service.runners.list();
  assert.equal(mission?.mode, "plan");
  await until(env, mission.id, (r) => r.status === "done");
});

test("a yes starts a mission that gets no more access than its chat, and done_when makes a loop", async (t) => {
  const env = await scriptedRun(t);
  await env.run([offer, { text: "MISSION COMPLETE: all five." }], { access: "full", decide: "once" });
  const [mission] = env.service.runners.list();
  assert.equal(mission?.kind, "mission");
  assert.equal(mission.access, "auto");
  assert.equal(mission.route, "private");
  assert.equal(mission.maxTurns, 4);
  await until(env, mission.id, (r) => r.status === "done");
  await env.run([call("mission", { objective: "Fix tests", done_when: "all pass" }), { text: "EXIT: all pass" }], { decide: "once" });
  const loop = env.service.runners.list().find((r) => r.kind === "loop")!;
  assert.equal(loop.exitCondition, "all pass");
  await until(env, loop.id, (r) => r.status === "done");
});

test("a job that runs alone cannot start another", async (t) => {
  const env = await scriptedRun(t);
  env.script([offer, done]);
  const session = env.service.sessions.createSession(env.workspace.id);
  const handle = env.service.runControl.startTurn(session.id, { text: "Go", mode: "build", access: "auto", route: "private" }, { autonomous: true });
  await env.service.runControl.waitForRun(handle.runId);
  assert.equal(env.service.runners.list().length, 0);
});

test("a question pauses the job until the owner answers", async (t) => {
  const env = await scriptedRun(t);
  env.script([{ text: "NEEDS YOU: which folder?" }, { text: "MISSION COMPLETE: used it." }]);
  const mission = make(env);
  env.service.runners.start(mission.id);
  const paused = await until(env, mission.id, (r) => r.status === "paused");
  assert.equal(paused.stopReason, "needs you: which folder?");
  // Answered a day later: the wait does not count against its minutes.
  env.service.store.updateRunner(mission.id, { startedAt: now() - 90_000, waitingFrom: now() - 90_000 });
  env.service.runners.steer(mission.id, "the new one");
  env.service.runners.resume(mission.id);
  await until(env, mission.id, (r) => r.status === "done");
});

test("outside its hours a job waits, and the wait does not use up its minutes", async (t) => {
  const env = await scriptedRun(t);
  const hour = new Date().getHours();
  const hours = `${(hour + 2) % 24}-${(hour + 3) % 24}`;
  const mission = make(env, { hours });
  env.service.runners.start(mission.id);
  const waiting = await until(env, mission.id, (r) => r.waitingFrom !== undefined);
  assert.equal(waiting.status, "running");
  assert.match(waiting.stopReason ?? "", /^waiting until/);
  assert.equal(waiting.turns, 0);
  // Two hours later it is woken, and only working time has counted.
  env.script([{ text: "MISSION COMPLETE: yes." }]);
  env.service.store.updateRunner(mission.id, { hours: undefined, nextRunAt: now() - 1, waitingFrom: now() - 7200, startedAt: now() - 7200, maxMinutes: 60 });
  env.service.runners.tick();
  assert.equal(env.service.runners.get(mission.id)?.waitingFrom !== undefined, true, "only the daemon wakes a waiting job");
  env.service.runners.recover();
  env.service.runners.tick();
  const after = await until(env, mission.id, (r) => r.status === "done");
  assert.equal(after.turns, 1);
});

test("after a restart a working job carries on, and STOP keeps it paused", async (t) => {
  const env = await scriptedRun(t);
  const first = make(env);
  const second = make(env);
  const session = env.service.sessions.createSession(env.workspace.id);
  env.script([{ text: "MISSION COMPLETE: carried on." }]);
  // As a restart leaves them: marked running, with nothing running them.
  env.service.store.updateRunner(first.id, { status: "running", sessionId: session.id, startedAt: now(), turns: 2 });
  assert.equal(env.service.runners.recover(), 1);
  const after = await until(env, first.id, (r) => r.status === "done");
  assert.equal(after.turns, 3);
  env.service.setAutonomyStopped(true);
  env.service.store.updateRunner(second.id, { status: "running", sessionId: session.id });
  assert.equal(env.service.runners.recover(), 0);
  assert.equal(env.service.runners.get(second.id)?.status, "paused");
});
