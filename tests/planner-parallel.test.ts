// A plan shared out between two providers, through the real daemon, router and sandbox, with stand-in
// programs named claude and agy. Each stand-in does what the title of its step says.
process.env.FARADAY_PLANS = "1"; // plans are off unless asked for
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { planCardView } from "../apps/web/src/planCardModel.ts";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { migrateLedger } from "../packages/kernel/src/ledger/schema.ts";
import { PlanStore } from "../packages/kernel/src/planner/planStore.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";

const TOKEN = "parallel-token";

const STAND = (name: string) => `#!/bin/sh
if [ "$1" = "--version" ]; then echo "stand-in 1.0.0"; exit 0; fi
case "$2" in *proof.txt*) echo READY; exit 0 ;; esac
title=$(printf '%s\\n' "$*" | sed -n 's/.*Step: //p' | head -1)
case "$*" in *"VERDICT: NOT DONE"*)
  if grep -qs BAD *.txt; then echo "VERDICT: NOT DONE: a file still says BAD"
  elif printf '%s' "$title" | grep -q "no verdict"; then echo "Looks fine to me."
  elif printf '%s' "$title" | grep -q "shy verdict" && ! printf '%s' "$*" | grep -q "An earlier try"; then echo "I tried to run a command and was refused."
  else echo "Read the files. VERDICT: DONE"; echo "**VERDICT:** DONE"; fi
  exit 0 ;;
esac
start=$(date +%s%N)
case "$title" in *slow*) sleep 3 ;; esac
case "$title" in
  *"write one"*) echo one > one.txt ;;
  *"write two"*) echo two > two.txt ;;
  *"top line"*) sleep 1; sed -i '1s/.*/TOP/' shared.txt ;;
  *"bottom line"*) sleep 2; sed -i '$s/.*/BOTTOM/' shared.txt ;;
  *"clash early"*) sleep 1; sed -i '1s/.*/EARLY/' shared.txt ;;
  *"clash late"*) sleep 2; sed -i '1s/.*/LATE/' shared.txt ;;
  *lazy*) echo "All done! Everything was changed as asked."; exit 0 ;;
  *"wrong work"*) echo BAD > wrong.txt ;;
  *"signed out on ${name}"*) echo "Invalid API key. Please run /login"; exit 1 ;;
  *"limit on ${name}"*) echo "Claude usage limit reached. Try again in 3 hours."; exit 1 ;;
  *"signed out on"*|*"limit on"*) echo ok > limit.txt ;;
  *"fails once"*) if [ -f allow.txt ]; then echo ok > later.txt; else echo boom >&2; exit 1; fi ;;
  *"write slow"*) echo slow > slow.txt ;;
esac
echo "${name} did: $title"
echo "start=$start end=$(date +%s%N)"
`;

type Json = Record<string, any>;
type Part = { id: string; title: string; kind?: string; dependsOn?: string[]; private?: boolean };

async function setup(t: import("node:test").TestContext) {
  const tmp = tempDir();
  const home = join(tmp.dir, "home");
  const bin = join(home, ".local", "bin");
  const work = join(tmp.dir, "work");
  for (const dir of [bin, work, join(tmp.dir, "web")]) mkdirSync(dir, { recursive: true });
  for (const name of ["claude", "agy"]) {
    writeFileSync(join(bin, name), STAND(name));
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(work, "shared.txt"), "a\nb\nc\nd\ne\n");
  const before = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  let parts: Part[] = [];
  const running = await createFaradayServer({
    dataDir: join(tmp.dir, "data"),
    port: 0,
    seedSample: false,
    startScheduler: false,
    token: TOKEN,
    webDist: join(tmp.dir, "web"),
    plans: { plannerModel: () => async () => JSON.stringify({ steps: parts.map((p) => ({ kind: "build", dependsOn: [], ...p })) }) },
  });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
    Object.assign(process.env, before);
  });
  for (const name of ["claude", "agy"]) {
    const proof = await running.service.connections.proveHelperReview(name);
    assert.equal(proof.ok, true, proof.message);
  }
  const workspace = running.service.sessions.addWorkspace({ path: work, name: "Work" });
  const sessionId = running.service.sessions.createSession(workspace.id, "parallel").id;
  const call = async (method: string, path: string, body?: unknown): Promise<Json> => {
    const res = await fetch(`${running.url.replace(/\/$/, "")}${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return JSON.parse(await res.text()) as Json;
  };
  const settle = async (id: string): Promise<Json> => {
    for (let i = 0; i < 600; i += 1) {
      const got = await call("GET", `/api/plans/${id}`);
      if (got.lastRun !== undefined && got.plan.state !== "running") return got;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail("the plan never finished");
  };
  const make = async (list: Part[]): Promise<Json> => {
    parts = list;
    const made = await call("POST", "/api/plans", { task: "do the parts", sessionId });
    assert.ok(made.plan, made.error);
    return made.plan;
  };
  const run = async (list: Part[]): Promise<Json> => {
    const plan = await make(list);
    await call("POST", `/api/plans/${plan.id}/approve`);
    return { ...(await settle(plan.id)), proposed: plan };
  };
  const read = (file: string): string | null => (existsSync(join(work, file)) ? readFileSync(join(work, file), "utf8") : null);
  return { running, sessionId, work, call, settle, make, run, read };
}

const builds = (plan: Json): Json[] => plan.steps.filter((s: Json) => s.kind === "build");
const span = (text: string) => /start=(\d+) end=(\d+)/.exec(text)!.slice(1).map(BigInt);

test("independent parts go to both providers and run at the same time, with one check of the whole job", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "write one slow" }, { id: "s2", title: "write two slow" }]);
  assert.equal(got.lastRun.status, "ran", got.lastRun.reason);
  assert.equal(got.lastRun.reason, "the result was not tested: this project declares no test command");
  assert.deepEqual(new Set(builds(got.plan).map((s) => s.provider)), new Set(["claude", "agy"]));
  const checks = got.plan.steps.filter((s: Json) => s.kind === "review");
  assert.deepEqual(checks.map((s: Json) => [s.id, s.dependsOn]), [["job-verify", ["s1", "s2"]]]);
  assert.notEqual(checks[0].provider, builds(got.plan).at(-1)!.provider);
  assert.ok(got.plan.done["job-verify"]);
  assert.equal(env.read("one.txt"), "one\n");
  assert.equal(env.read("two.txt"), "two\n");
  const [a, b] = [span(got.plan.done.s1), span(got.plan.done.s2)];
  assert.ok(a[0] < b[1] && b[0] < a[1], "the two parts overlapped in time");
});

test("a part that depends on another starts after it", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "write one slow" }, { id: "s2", title: "write two", dependsOn: ["s1"] }]);
  assert.equal(got.lastRun.status, "ran", got.lastRun.reason);
  assert.ok(span(got.plan.done.s2)[0] > span(got.plan.done.s1)[1]);
});

test("two parts that change different lines of one file both keep their change", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "top line" }, { id: "s2", title: "bottom line" }]);
  assert.equal(got.lastRun.status, "ran", got.lastRun.reason);
  assert.equal(env.read("shared.txt"), "TOP\nb\nc\nd\nBOTTOM\n");
});

test("two parts that change the same line: the second is reported as not done, and a retry redoes only it", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "clash early" }, { id: "s2", title: "clash late" }]);
  assert.equal(got.lastRun.status, "stopped");
  assert.match(got.lastRun.reason, /clash late ended with error: not all of its changes/);
  assert.equal(env.read("shared.txt")!.split("\n")[0], "EARLY");
  assert.deepEqual(Object.keys(got.plan.done).filter((id) => !id.endsWith("verify")), ["s1"]);

  const again = await env.call("POST", `/api/plans/${got.plan.id}/retry`);
  assert.equal(again.plan?.state, "proposed", again.error);
  await env.call("POST", `/api/plans/${got.plan.id}/approve`);
  const second = await env.settle(got.plan.id);
  assert.equal(second.lastRun.status, "ran", second.lastRun.reason);
  assert.equal(env.read("shared.txt")!.split("\n")[0], "LATE");
});

test("a helper that only says it is done is not believed", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "be lazy" }, { id: "s2", title: "write two" }]);
  assert.equal(got.lastRun.status, "stopped");
  assert.match(got.lastRun.reason, /it changed no files/);
  assert.equal(got.plan.done.s1, undefined);
  assert.equal(env.read("two.txt"), "two\n", "the other part still finished");
  assert.ok(got.plan.done.s2);
});

test("a review that finds the work wrong stops the plan, and the retry runs that build again", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "do wrong work on sign-in" }]);
  assert.equal(got.lastRun.status, "stopped");
  assert.match(got.lastRun.reason, /the review says the work is not done: a file still says BAD/);
  assert.equal(got.plan.done?.s1, undefined);
});

for (const [what, pattern] of [["limit", /limit/], ["signed out", /failed|sign|login/i]] as const) {
  test(`${what} on one provider: the plan says so, and the retry gives the part to the other`, async (t) => {
    const env = await setup(t);
    const plan = await env.make([{ id: "s1", title: `${what} on claude` }]);
    await env.call("POST", `/api/plans/${plan.id}/steps/s1`, { provider: "claude" });
    await env.call("POST", `/api/plans/${plan.id}/approve`);
    let got = await env.settle(plan.id);
    if (got.lastRun.status === "needs-reapproval") {
      await env.call("POST", `/api/plans/${plan.id}/approve`);
      got = await env.settle(plan.id);
    }
    assert.equal(got.lastRun.status, "stopped", got.lastRun.reason);
    assert.match(got.lastRun.reason, pattern);
    const again = await env.call("POST", `/api/plans/${plan.id}/retry`);
    assert.equal(again.plan?.state, "proposed", again.error);
    // With one provider out, the check falls to this computer's model, which this test does not have.
    await env.call("DELETE", `/api/plans/${plan.id}/steps/s1-verify`);
    await env.call("POST", `/api/plans/${plan.id}/steps/s1`, { provider: "agy" });
    await env.call("POST", `/api/plans/${plan.id}/approve`);
    let second = await env.settle(plan.id);
    if (second.lastRun.status === "needs-reapproval") {
      await env.call("POST", `/api/plans/${plan.id}/approve`);
      second = await env.settle(plan.id);
    }
    assert.equal(second.lastRun.status, "ran", second.lastRun.reason);
    assert.equal(env.read("limit.txt"), "ok\n");
  });
}

for (const way of ["cancel", "stop button", "STOP switch"] as const) {
  test(`${way} ends parts that are already running and nothing of theirs is applied`, async (t) => {
    const env = await setup(t);
    const plan = await env.make([{ id: "s1", title: "write slow" }]);
    await env.call("POST", `/api/plans/${plan.id}/approve`);
    await new Promise((r) => setTimeout(r, 800));
    if (way === "cancel") await env.call("POST", `/api/plans/${plan.id}/cancel`);
    else if (way === "STOP switch") env.running.service.setAutonomyStopped(true);
    else env.running.service.runControl.cancelRun(env.running.service.store.listRuns(1)[0].id);
    const got = await env.settle(plan.id);
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(env.read("slow.txt"), null);
    assert.equal(got.lastRun.reason, "cancelled by owner");
    assert.equal(env.running.service.store.listRuns(1)[0].status, "cancelled");
  });
}

test("parts that cannot really be done are refused, not reported as done", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "email the report", kind: "email" }]);
  assert.equal(got.lastRun.status, "stopped");
  assert.match(got.lastRun.reason, /can't send email inside a plan yet/);
});

test("a plan cut off by a restart is shown as stopped, keeps what finished, and can be tried again", () => {
  const db = new DatabaseSync(":memory:");
  migrateLedger(db);
  const store = new PlanStore(db);
  const step = { id: "s1", title: "x", kind: "research" as const, dependsOn: [], provider: "agy", model: "*", reason: "", estimate: "", reservedUnits: { requests: 1, tokensIn: 0, tokensOut: 0, usd: 0 } };
  store.save({ id: "p1", task: "t", private: false, origin: "owner", state: "running", steps: [step, { ...step, id: "s2" }] });
  store.markDone("p1", "s1", "found it");
  assert.equal(store.failInterrupted(), 1);
  assert.equal(store.get("p1")!.state, "failed");
  assert.deepEqual(store.get("p1")!.done, { s1: "found it" });
  assert.match(store.getLastRun("p1")!.reason!, /stopped while this was running/);
});

test("a local part whose report may go to a helper reads no saved facts", async (t) => {
  const env = await makeService();
  const fixture = copyFixture();
  t.after(() => { env.cleanup(); fixture.cleanup(); });
  const workspace = env.service.sessions.addWorkspace({ path: fixture.dir });
  const sessionId = env.service.sessions.createSession(workspace.id).id;
  env.service.store.addFact({ id: "f1", text: "The owner's secret project is called Bluebird.", scope: "user", source: "owner", confidence: 1, privacy: "private", createdAt: 1 } as never);
  const seen: string[] = [];
  const adapter = {
    id: "local", kind: "local", model: "tiny", baseUrl: "http://127.0.0.1:1",
    chat: async (request: { messages: unknown; tools: Array<{ name: string }> }) => {
      seen.push(JSON.stringify(request.messages), request.tools.map((tool) => tool.name).join(","));
      return { text: "report", toolCalls: [], tokensIn: 0, tokensOut: 0, costUsd: 0 };
    },
  } as never;
  const run = (leaves: boolean) => env.service.subagents.runSubagent(workspace, sessionId, "run_x", true, adapter, "Where is the secret project Bluebird?", "explore", leaves);
  await run(false);
  assert.match(seen[0], /owner's secret project/);
  seen.length = 0;
  await run(true);
  assert.doesNotMatch(seen[0], /owner's secret project/);
  assert.doesNotMatch(seen[1], /memory_search/);
});

test("a check that gives no verdict twice is shown as not checked and can be run again", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "write one for sign-in, no verdict" }]);
  assert.equal(got.lastRun.status, "ran");
  assert.deepEqual(got.lastRun.unchecked, ["s1-verify"]);
  assert.equal(got.plan.done["s1-verify"], undefined);
  const view = planCardView(got.plan, got.lastRun);
  assert.equal(view.stateLabel, "Done, not fully checked");
  assert.match(view.lastRun!, /not all of it was checked/);
  assert.match(view.lines[0].kindLabel, /done, not checked/);
  assert.equal(view.buttons.retry, true);
  const again = await env.call("POST", `/api/plans/${got.plan.id}/retry`);
  assert.equal(again.plan?.state, "proposed", again.error);
  assert.ok(again.plan.done.s1, "the build is not run again");
});

test("a check that gives its verdict the second time counts", async (t) => {
  const env = await setup(t);
  const got = await env.run([{ id: "s1", title: "write one for sign-in, shy verdict" }]);
  assert.equal(got.lastRun.status, "ran", got.lastRun.reason);
  assert.equal(got.lastRun.unchecked, undefined);
  assert.equal(got.lastRun.reason, "the result was not tested: this project declares no test command");
  assert.ok(got.plan.done["s1-verify"]);
});

test("a private step is never given to a helper, even when the owner asks", async (t) => {
  const env = await setup(t);
  const plan = await env.make([{ id: "s1", title: "read my notes", kind: "research", private: true }, { id: "s2", title: "write two" }]);
  assert.equal(plan.steps.find((s: Json) => s.id === "s1").provider, "local");
  assert.notEqual(plan.steps.find((s: Json) => s.id === "s2").provider, "local");
  const edit = await env.call("POST", `/api/plans/${plan.id}/steps/s1`, { provider: "claude" });
  assert.match(edit.error, /private step stays on this machine/);
});

test("a plan the model cannot make is reported to the person", async (t) => {
  const env = await setup(t);
  const made = await env.call("POST", "/api/plans", { task: "do the parts", sessionId: env.sessionId });
  assert.equal(made.ok, false);
  assert.match(made.error, /did not give a usable plan \(plan has no steps\)/);
});
