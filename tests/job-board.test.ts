// The Automate page's cards: one per job, saying what it is, where it is and what can be done.
import test from "node:test";
import assert from "node:assert/strict";
import type { JobRecord, RunnerRecord } from "@faraday/protocol";
import { jobCards } from "../apps/web/src/jobBoardModel.ts";

const runner = (extra: Partial<RunnerRecord>) => ({ id: "m", kind: "mission", title: "Site", objective: "Do it", status: "running", turns: 2, iterations: 0, maxTurns: 5, maxIterations: 5, progress: ["page two done"], ...extra }) as RunnerRecord;
const job = (extra: Partial<JobRecord>) => ({ id: "j", title: "Brief", prompt: "Summarise", enabled: true, schedule: { kind: "daily", time: "07:00" }, ...extra }) as JobRecord;
const cards = (runners: RunnerRecord[], jobs: JobRecord[] = []) => jobCards(runners, jobs, { time: (at) => `at ${at}`, schedule: () => "Daily at 07:00", project: () => "Site" });

test("a working mission shows its progress", () => {
  const [card] = cards([runner({})]);
  assert.equal(card?.status, "Working now");
  assert.deepEqual(card?.progress, { done: 2, total: 5 });
  assert.equal(card?.note, "page two done");
  assert.deepEqual(card?.actions, ["pause", "stop"]);
});

test("a question, a wait and an end read plainly", () => {
  const [asking] = cards([runner({ status: "paused", stopReason: "needs you: which font?" })]);
  assert.equal(asking?.needs, "which font?");
  const [waiting] = cards([runner({ waitingFrom: 1, stopReason: "waiting until Fri 5:20 AM: a usage limit was reached" })]);
  assert.equal(waiting?.group, "scheduled");
  assert.match(waiting?.status ?? "", /^Waiting until/);
  const [failed] = cards([runner({ status: "failed", lastError: "no model" })]);
  assert.deepEqual([failed?.group, failed?.note, failed?.actions], ["finished", "no model", ["delete"]]);
});

test("the mark that keeps text local is not shown, and working cards come first", () => {
  const list = cards([runner({ status: "done", objective: "[From outside the project. Stays on this computer.]\nSort my notes" })], [job({ nextRunAt: 9 }), job({ id: "w", lastStatus: "started" })]);
  assert.deepEqual(list.map((c) => c.group), ["working", "scheduled", "finished"]);
  assert.equal(list[2]?.about, "Sort my notes");
  assert.equal(list[1]?.status, "Next: at 9");
});

test("a reminder has nothing to run, a watch can be checked", () => {
  const [reminder] = cards([], [job({ kind: "reminder" })]);
  assert.ok(!reminder?.actions.includes("run"));
  const [watch] = cards([], [job({ kind: "watch", watch: { type: "folder", target: "inbox", action: "notify", everyMinutes: 5 } as JobRecord["watch"] })]);
  assert.deepEqual(watch?.actions, ["check", "disable", "delete"]);
});

test("what went wrong is never hidden", () => {
  const [held] = cards([runner({ status: "paused", stopReason: "STOP switch is on" })]);
  assert.equal(held?.note, "STOP switch is on");
  const [check] = cards([], [job({ kind: "watch", lastStatus: "check failed: no network", watch: { type: "folder", target: "inbox", action: "notify", everyMinutes: 5 } as JobRecord["watch"] })]);
  assert.equal(check?.note, "check failed: no network");
  const [once] = cards([], [job({ enabled: false, lastStatus: "started", schedule: { kind: "once", at: 1 } })]);
  assert.equal(once?.group, "working");
  const [fresh] = cards([runner({ status: "idle", turns: 0, progress: [] })]);
  assert.equal(fresh?.actions[0], "start");
});
