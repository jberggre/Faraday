// A job that fails moves down its position's card by itself, only where the owner allows it. Stand-in model and
// stand-in claude and agy programs, temporary folders.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { probeSandbox } from "../apps/sys/src/index.ts";
import { moveOn, needsSplit } from "../packages/kernel/src/fleet/moveOn.ts";
import { LedgerStore } from "../packages/kernel/src/ledger/ledgerStore.ts";
import { openLedger } from "../packages/kernel/src/ledger/openLedger.ts";
import { copyFixture, tempDir } from "./helpers.ts";
import { fakeOllama } from "./helpers/fakeOllama.ts";

const TOKEN = "move-on-token";
const MAIN = "main-model:7b";
type Json = Record<string, any>;

/** A stand-in helper: `work` runs when it is given a real job. */
const stand = (work: string) => `#!/bin/sh
if [ "$1" = "--version" ]; then echo "stand-in 1.0.0"; exit 0; fi
if [ "$1" = "models" ]; then printf 'gemini-4-carbon\\tGemini 4 Carbon\\n'; exit 0; fi
if [ "$1" = "usage" ]; then exit 0; fi
case "$*" in *proof.txt*) echo READY; exit 0 ;; esac
${work}
`;

const line = (provider: string, model: string, level: 1 | 2 | 3) => ({ provider, model, level });
const MAIN_LINE = line("ollama", "@main", 1);
const AGY = line("agy", "gemini-4-carbon", 2);
const CLAUDE = line("claude", "sonnet", 3);

async function setup(t: TestContext, options: { claude?: string; agy?: string; allowed?: string[]; cascade?: Json[]; access?: "ask" | "auto"; parts?: Json[]; runners?: Json } = {}) {
  const tmp = tempDir();
  const home = join(tmp.dir, "home");
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, work] of [["claude", options.claude ?? "echo looked"], ["agy", options.agy ?? "echo looked"]] as const) {
    writeFileSync(join(bin, name), stand(work));
    chmodSync(join(bin, name), 0o755);
  }
  const before = { HOME: process.env.HOME, PATH: process.env.PATH, FARADAY_PLANS: process.env.FARADAY_PLANS };
  process.env.HOME = home;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  process.env.FARADAY_PLANS = "1";
  const fake = await fakeOllama([{ name: MAIN }]);
  const fixture = copyFixture();
  // With no test command, a plan has nothing to ask about at its end.
  rmSync(join(fixture.dir, "package.json"));
  const sent: Array<{ helper: string; step: string; prompt: string }> = [];
  const running = await createFaradayServer({
    dataDir: join(tmp.dir, "data"),
    port: 0,
    token: TOKEN,
    seedSample: false,
    startScheduler: false,
    webDist: join(tmp.dir, "web"),
    plans: { plannerModel: () => async () => JSON.stringify({ steps: options.parts ?? [] }), ...(options.runners ? { runners: options.runners } : {}) },
  });
  const service = running.service;
  service.config.updateModels({ ollamaUrl: fake.url, localModel: MAIN, providers: [] });
  service.config.updateAuto({ allowed: options.allowed ?? ["claude", "agy"] });
  if (options.cascade) service.config.saveRole("builder", { cascade: options.cascade as never, localTries: 2, whenUsedUp: "ask" });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    await fake.close();
    fixture.cleanup();
    tmp.cleanup();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const id of ["claude", "agy"]) {
    const proof = await service.connections.proveHelperReview(id);
    assert.equal(proof.ok, true, proof.message);
  }
  const workspace = service.sessions.addWorkspace({ path: fixture.dir });
  const sessionId = service.sessions.createSession(workspace.id).id;
  const moves = () => service.store.listEvents(sessionId).filter((event) => event.type === "note" && event.data.kind === "moved").map((event) => String(event.data.text));
  const runs = () => service.store.listSessionRuns(sessionId).map((run) => run.model);
  const base = running.url.replace(/\/$/, "");
  const http = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return JSON.parse(await res.text()) as Json;
  };
  let count = 0;
  /** A run on this computer that used all its steps, as the run loop would have left it. */
  const failedRun = (about: { route?: "auto" | "private"; prompt?: string } = {}): string => {
    const id = `run_test_${++count}`;
    const error = "Step limit reached (40 steps). The work is not finished.";
    const prompt = about.prompt ?? "Fix add() in src/calc.mjs and check it.";
    service.store.createRun({ id, sessionId, workspaceId: workspace.id, status: "failed", mode: "build", access: options.access ?? "auto", route: about.route ?? "auto", model: MAIN, prompt, startedAt: 1 });
    service.store.updateRun(id, { error });
    service.emitEvent(sessionId, id, "turn.started", { prompt, mode: "build" });
    return id;
  };
  const move = (runId: string, why: "failed" | "limit" = "failed", appliedChanges = 0) => moveOn(service, { sessionId, runId }, { why, feedback: "Step limit reached (40 steps).", appliedChanges });
  const run = async (plan: Json): Promise<Json> => {
    await http("POST", `/api/plans/${plan.id}/approve`, {});
    for (let i = 0; i < 1000; i += 1) {
      const got = await http("GET", `/api/plans/${plan.id}`);
      if (got.lastRun !== undefined && !["approved", "running"].includes(got.plan.state)) return got;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail("the plan never finished");
  };
  const make = async (): Promise<Json> => (await http("POST", "/api/plans", { task: "do the parts", sessionId })).plan;
  const held = (provider: string, model: string): string | null => {
    const db = openLedger(service.dataDir, new Date().toISOString());
    try {
      return new LedgerStore(db).blockedUntil(provider, new Date().toISOString(), model);
    } finally {
      db.close();
    }
  };
  const retry = async (id: string): Promise<Json> => (await http("POST", `/api/plans/${id}/retry`, {})).plan;
  /** A reading for each subscription, so that neither is unknown. */
  const readings = (): void => {
    const db = openLedger(service.dataDir, new Date().toISOString());
    const reading = (provider: string, group: string) => ({ provider, group, window: "5h" as const, remaining: 0.9, resetAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), lengthMs: 5 * 3_600_000, readAt: new Date().toISOString(), source: "reported" as const, overage: "off" as const });
    new LedgerStore(db).saveGauges([reading("agy", "gemini"), reading("claude", "claude")]);
    db.close();
  };
  return { readings, retry, fake, service, workspace, sessionId, fixture, moves, runs, failedRun, move, run, make, held, sent };
}

/** The local model reads the same file over and over, so the run fails. */
const stuck = async () => ({ content: "", tool_calls: [{ function: { name: "fs_read", arguments: { path: "README.md" } } }] });
const sandbox = async (t: TestContext): Promise<boolean> => {
  if ((await probeSandbox()).proven) return true;
  t.skip("bubblewrap is not proven here");
  return false;
};
const SEEN = `${"$"}(echo seen)`;

test("needsSplit asks for two separate results", () => {
  assert.equal(needsSplit("Fix the typo in the header"), false);
  assert.equal(needsSplit("Add a login page. Build an export button."), true);
  assert.equal(needsSplit("- a header\n- a footer"), true);
  assert.equal(needsSplit("Add a button that saves and closes."), false);
});

test("the local model gets two tries, then the next line gets the task, the failure and no more than one note a move", async (t) => {
  if (!(await sandbox(t))) return;
  const s = await setup(t, { cascade: [MAIN_LINE, CLAUDE], claude: `printf '%s' "$*" > "$HOME/asked.txt" 2>/dev/null; echo done ${SEEN}` });
  s.fake.reply = stuck;
  s.readings();
  const moved = await s.move(s.failedRun());
  assert.equal(moved.action, "done", moved.reason);
  assert.deepEqual(s.runs().slice(-2), [MAIN, "helper:claude"]);
  assert.equal(s.moves().length, 2);
  assert.match(s.moves()[1], /^Moved from main-model:7b to Claude Code sonnet, because /);
  const helperRun = s.service.store.listSessionRuns(s.sessionId).find((run) => run.model === "helper:claude")!;
  const report = s.service.store.listEvents(s.sessionId).find((event) => event.runId === helperRun.id && event.type === "note" && event.data.kind === "helper");
  assert.ok(report, "the helper was run");
});

test("nothing moves by itself on a fresh install, with a provider not allowed, or for a chat that stays here", async (t) => {
  const fresh = await setup(t, { allowed: [] });
  assert.equal((await fresh.move(fresh.failedRun())).action, "off");
  assert.equal(fresh.moves().length, 0);

  // Allowed providers make the cards count, but this one is not among them.
  fresh.readings();
  fresh.service.config.updateAuto({ allowed: ["agy"] });
  fresh.service.config.saveRole("builder", { cascade: [CLAUDE] as never, localTries: 2, whenUsedUp: "ask" });
  const offered = await fresh.move(fresh.failedRun());
  assert.equal(offered.action, "offer", offered.reason);
  assert.match(offered.reason, /not allowed/);

  fresh.service.config.updateAuto({ allowed: ["claude"] });
  const run = fresh.failedRun();
  fresh.service.emitEvent(fresh.sessionId, run, "tool.started", { toolCallId: "c1", name: "web_fetch", arguments: {} });
  const outside = await fresh.move(run);
  assert.equal(outside.action, "ask");
  assert.match(outside.reason, /from outside/);

  const kept = await fresh.move(fresh.failedRun({ route: "private" }));
  assert.equal(kept.action, "ask");
  assert.match(kept.reason, /This computer only/);

  fresh.service.store.setWorkspacePrivate(fresh.workspace.id, true);
  const inPrivate = await fresh.move(fresh.failedRun());
  assert.equal(inPrivate.action, "ask");
  assert.match(inPrivate.reason, /private/);
  assert.ok(!fresh.runs().some((model) => model.startsWith("helper:")));
});

test("a build is not handed over where the project asks before changes, and never on top of half-finished work", async (t) => {
  const s = await setup(t, { cascade: [CLAUDE], access: "ask" });
  s.readings();
  const asked = await s.move(s.failedRun());
  assert.equal(asked.action, "offer", asked.reason);
  assert.match(asked.reason, /would change files/);
  const half = await s.move(s.failedRun(), "limit", 2);
  assert.equal(half.action, "ask");
  assert.match(half.reason, /half-finished/);
  assert.ok(!s.runs().some((model) => model.startsWith("helper:")));
});

test("a model that keeps failing a kind of work is passed over, and comes back after 7 days", async (t) => {
  const s = await setup(t);
  const db = openLedger(s.service.dataDir, new Date().toISOString());
  t.after(() => db.close());
  const ledger = new LedgerStore(db);
  const at = (days: number) => new Date(Date.parse("2026-12-20T00:00:00Z") + days * 86_400_000).toISOString();
  for (const [day, ok] of [[0, false], [0.1, true], [0.2, false], [0.3, true], [0.4, false]] as const) ledger.noteOutcome("build", "ollama", MAIN, ok, at(day));
  assert.equal(ledger.keepsFailing("build", "ollama", MAIN, at(1)), true);
  assert.equal(ledger.keepsFailing("review", "ollama", MAIN, at(1)), false);
  assert.equal(ledger.keepsFailing("build", "ollama", "other:7b", at(1)), false);
  assert.equal(ledger.keepsFailing("build", "ollama", MAIN, at(8)), false);
});

test("an Antigravity limit holds only the model group that hit it", async (t) => {
  const s = await setup(t);
  const now = new Date().toISOString();
  const db = openLedger(s.service.dataDir, now);
  t.after(() => db.close());
  const ledger = new LedgerStore(db);
  ledger.block("agy", new Date(Date.now() + 3_600_000).toISOString(), "limit", "gemini-4-carbon");
  assert.ok(ledger.blockedUntil("agy", now, "gemini-4-neon"));
  assert.equal(ledger.blockedUntil("agy", now, "claude-opus-5-5"), null);
  assert.equal(ledger.wholeBlockedUntil("agy", now), null);
  assert.ok(ledger.blockedUntil("agy", now), "with no model named, a held group counts");
});

const PART = { id: "s1", title: "Add a greeting", kind: "build", dependsOn: [] };

test("Antigravity reaches its limit and Claude continues the same part", async (t) => {
  if (!(await sandbox(t))) return;
  const s = await setup(t, { parts: [PART], cascade: [AGY, CLAUDE], agy: `echo "Usage limit reached. Try again in 2h." >&2; exit 1`, claude: "echo hi > greeting.txt; echo done" });
  s.readings();
  const done = await s.run(await s.make());
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.ok(existsSync(join(s.fixture.dir, "greeting.txt")));
  assert.ok(s.held("agy", "gemini-4-carbon"), "the group that hit the limit is held");
  assert.equal(s.held("agy", "claude-opus-5-5"), null);
  assert.equal(s.moves().length, 1);
  assert.match(s.moves()[0], /moved from agy gemini-4-carbon to claude sonnet: it reached its usage limit/);
});

test("an owner's pick is never swapped when a plan is tried again", async (t) => {
  if (!(await sandbox(t))) return;
  const s = await setup(t, { parts: [PART], agy: `echo "Usage limit reached. Try again in 2h." >&2; exit 1` });
  const plan = await s.make();
  const base = plan.steps[0];
  assert.equal(base.via, "card");
  const edited = await (async () => {
    const { PlanStore } = await import("../packages/kernel/src/planner/planStore.ts");
    const db = openLedger(s.service.dataDir, new Date().toISOString());
    try {
      return new PlanStore(db).editStep(plan.id, "s1", { provider: "agy", model: "gemini-4-carbon" });
    } finally {
      db.close();
    }
  })();
  assert.equal(edited.steps[0].via, undefined);
  const done = await s.run(edited);
  assert.equal(done.lastRun.status, "stopped");
  assert.equal(s.moves().length, 0, "nothing else was started");
  const again = await s.retry(plan.id);
  assert.equal(again.steps[0].provider, "agy");
});

test("a failed run of the owner's moves by itself, and one with a picked model does not", async (t) => {
  if (!(await sandbox(t))) return;
  const s = await setup(t, { cascade: [MAIN_LINE, CLAUDE], claude: "echo done" });
  s.fake.reply = stuck;
  s.readings();
  const picked = s.service.runControl.startTurn(s.sessionId, { text: "Fix add() in src/calc.mjs.", mode: "build", access: "auto", target: { provider: "ollama", model: MAIN } });
  assert.equal((await s.service.runControl.waitForRun(picked.runId)).status, "failed");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(s.moves().length, 0, "a manual pick is reported and nothing else is started");
  assert.equal(s.runs().length, 1);

  const own = s.service.sessions.createSession(s.workspace.id).id;
  s.service.runControl.startTurn(own, { text: "Fix add() in src/calc.mjs.", mode: "build", access: "auto" });
  const models = () => s.service.store.listSessionRuns(own).map((run) => `${run.model} ${run.status}`);
  for (let i = 0; i < 500 && !models().includes("helper:claude done"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(models().sort(), ["helper:claude done", `${MAIN} failed`, `${MAIN} failed`].sort());
});

const TWO = [PART, { id: "s2", title: "Add a footer", kind: "build", dependsOn: ["s1"] }];
const made = (ctx: Json) => ({ text: "made it", output: "made it", applied: [`${ctx.step.id}.txt`], skipped: [], succeeded: true });

test("Claude going fast between two parts sends the next one elsewhere, and finished parts are not run again", async (t) => {
  if (!(await sandbox(t))) return;
  const ran: string[] = [];
  let gauge = () => {};
  const s = await setup(t, {
    parts: TWO,
    cascade: [CLAUDE, AGY],
    runners: {
      helper: async (id: string, mode: string, ctx: Json) => {
        ran.push(`${ctx.step.id} ${id} ${mode}`);
        if (ctx.step.id === "s1") gauge();
        return mode === "build" ? made(ctx) : "fine\nVERDICT: DONE";
      },
    },
  });
  s.readings();
  gauge = () => {
    const db = openLedger(s.service.dataDir, new Date().toISOString());
    new LedgerStore(db).saveGauges([{ provider: "claude", group: "claude", window: "5h", remaining: 0.4, resetAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), lengthMs: 5 * 3_600_000, readAt: new Date().toISOString(), source: "reported", overage: "off" }]);
    db.close();
  };
  const done = await s.run(await s.make());
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.deepEqual(ran.filter((entry) => entry.endsWith("build")), ["s1 claude build", "s2 agy build"]);
  assert.match(s.moves()[0], /moved from claude sonnet to agy/);
});

test("a check's NOT DONE reaches the next try, and failed tests add a part to fix them, twice at the most", async (t) => {
  const prompts: string[] = [];
  let reviews = 0;
  const s = await setup(t, {
    parts: [PART],
    cascade: [CLAUDE],
    runners: {
      helper: async (_id: string, mode: string, ctx: Json) => {
        if (mode === "build") prompts.push(ctx.prompt);
        return mode === "build" ? made(ctx) : "fine\nVERDICT: DONE";
      },
      local: async (ctx: Json) => {
        if (ctx.step.kind !== "build") return "fine\nVERDICT: DONE";
        prompts.push(ctx.prompt);
        return { text: "made it", applied: ["a.txt"], childRunIds: [], staysLocal: false };
      },
      finalTests: async () => ({ passed: false, line: "Faraday ran `npm test` at the end, and it failed: 1 test ${reviews++}" }),
    },
  });
  s.readings();
  let plan = await s.make();
  let done = await s.run(plan);
  assert.match(done.lastRun.testsFailed, /it failed/);
  for (const expected of [1, 2, 2]) {
    plan = await s.retry(plan.id);
    assert.equal(plan.steps.filter((step: Json) => step.id.startsWith("fix-tests-")).length, expected);
    done = await s.run(plan);
  }
  assert.ok(prompts.some((text) => /What the check said:\nFaraday ran `npm test`/.test(text)));
});

test("a part a check sends back twice moves to the next line on its third try", async (t) => {
  const builds: string[] = [];
  const prompts: string[] = [];
  const s = await setup(t, {
    parts: [{ id: "s1", title: "Add a password reset", kind: "build", dependsOn: [] }],
    cascade: [CLAUDE, AGY],
    runners: {
      helper: async (id: string, mode: string, ctx: Json) => {
        if (mode !== "build") return "read it\nVERDICT: NOT DONE: no email is sent";
        builds.push(id);
        prompts.push(ctx.prompt);
        return made(ctx);
      },
      local: async (ctx: Json) => (ctx.step.kind === "build" ? { text: "made it", applied: ["a.txt"], childRunIds: [], staysLocal: false } : "read it\nVERDICT: NOT DONE: no email is sent"),
    },
  });
  s.readings();
  let plan = await s.make();
  await s.run(plan);
  for (let i = 0; i < 3; i += 1) {
    plan = await s.retry(plan.id);
    await s.run(plan);
  }
  assert.deepEqual(builds, ["claude", "claude", "claude", "agy"]);
  assert.match(prompts[1], /no email is sent/);
});
