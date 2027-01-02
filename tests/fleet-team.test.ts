// The Fleet as a small team: who gets a job, which jobs are reviewed, and how an older agents.json moves over.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentRole } from "@faraday/protocol";
import { ConfigStore, defaultAgents, defaultConfig } from "../packages/kernel/src/config.ts";
import { isSensitive, pathFor, roleForKind } from "../packages/kernel/src/fleet/team.ts";
import { FaradayService } from "../packages/kernel/src/index.ts";
import { migrateLedger } from "../packages/kernel/src/ledger/schema.ts";
import { seedRoutingConfig } from "../packages/kernel/src/ledger/seed.ts";
import { PlanService, type StepRunners } from "../packages/kernel/src/planner/planService.ts";

const NOW = "2026-12-20T12:00:00.000Z";

function tmp(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "faraday-team-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("research goes to the Tech Lead, which still cannot change files", () => {
  const { dir, cleanup } = tmp();
  const service = new FaradayService({ dataDir: dir });
  try {
    const role = service.runLoop.pickAgentForMode("research");
    assert.equal(role.id, "architect");
    assert.equal(role.name, "Tech Lead");
    for (const tool of ["fs_write", "fs_patch", "fs_edit_lines", "run_command"]) assert.ok(!role.tools.includes(tool), tool);
    assert.equal(service.runLoop.pickAgentForMode("build").id, "builder");
    assert.equal(service.runLoop.pickAgentForMode("plan").id, "architect");
    assert.equal(service.runLoop.pickAgentForMode("review").id, "reviewer");
    assert.equal(service.runLoop.pickAgentForMode("ask").id, "front-desk");
  } finally {
    service.close();
    cleanup();
  }
});

test("splitting and planning are the Tech Lead's, and a removed card falls back to the built-in one", () => {
  assert.equal(roleForKind("split", defaultAgents()).id, "architect");
  assert.equal(roleForKind("plan", defaultAgents()).id, "architect");
  assert.equal(roleForKind("fix", defaultAgents()).id, "builder");
  assert.equal(roleForKind("review", []).id, "reviewer");
});

test("the Tester and Release are run by Faraday, not by a model", () => {
  const roles = defaultAgents();
  for (const id of ["tester", "release"]) assert.equal(roles.find((role) => role.id === id)?.runBy, "faraday", id);
  assert.equal(roles.find((role) => role.id === "tester")?.escalation, "builder");
  assert.ok(!roles.some((role) => role.id === "indexer"));
});

test("how much of the team a job needs", () => {
  const job = (parts: number, filesChanged: number, touches: string[] = []) => pathFor({ parts, filesChanged, touches });
  assert.deepEqual(job(1, 2, ["src/date.ts", "src/list.ts"]), { lead: false, review: "none" });
  assert.deepEqual(job(2, 2), { lead: true, review: "job" });
  assert.deepEqual(job(1, 6), { lead: false, review: "job" });
  assert.deepEqual(job(1, 1, ["src/auth/session.ts"]), { lead: false, review: "part" });
  assert.equal(job(3, 1, ["src/payments.ts"]).review, "part");
});

test("sign-in, payment, permission, deletion and database changes are sensitive", () => {
  for (const path of ["src/login.ts", "src/userAuth.ts", "billing/invoice.ts", "src/permissions.ts", "db/migrations/002.sql"]) assert.ok(isSensitive(path, ""), path);
  for (const task of ["Change how people sign in", "Delete old accounts", "Take a payment", "Add a database column"]) assert.ok(isSensitive("", task), task);
  assert.ok(!isSensitive("src/date.ts", "Format the date on the list"));
});

type Said = { steps: Array<{ id: string; title: string; kind: "build" | "research"; dependsOn: string[] }> };

function planSetup(said: Said, options: { tests?: { passed?: boolean; line: string }; verdict?: string } = {}) {
  const db = new DatabaseSync(":memory:");
  migrateLedger(db);
  seedRoutingConfig(db, NOW);
  const calls: string[] = [];
  const prompts = new Map<string, string>();
  const runners: StepRunners = {
    helper: async (id, mode, ctx) => {
      calls.push(`${ctx.step.id}@${id}:${mode}`);
      prompts.set(ctx.step.id, ctx.prompt);
      const output = mode === "review" ? options.verdict ?? "VERDICT: DONE" : "changed it";
      return { text: output, output, applied: mode === "build" ? [`${ctx.step.id}.ts`] : [], skipped: [] };
    },
    local: async () => "",
    finalTests: async () => {
      calls.push("tests");
      return options.tests ?? { passed: true, line: "Faraday ran `npm test` at the end, and it passed" };
    },
    beginRun: () => "run",
    endRun: () => {},
    autonomyStopped: () => false,
  };
  const service = new PlanService({ db, plannerModel: () => async () => JSON.stringify(said), readyProviders: () => new Set(["claude", "agy"]), runners });
  const create = () => service.create({ task: "Tidy the date list", sessionId: "s", chatPrivate: false, origin: "owner" }, NOW);
  return { db, service, create, calls, prompts };
}

const ONE: Said = { steps: [{ id: "s1", title: "Format the date", kind: "build", dependsOn: [] }] };
const TWO: Said = { steps: [{ id: "s1", title: "Format the date", kind: "build", dependsOn: [] }, { id: "s2", title: "Sort the list", kind: "build", dependsOn: [] }] };

test("one small part gets no review", async () => {
  const plan = await planSetup(ONE).create();
  assert.deepEqual(plan.steps.map((s) => s.id), ["s1"]);
  assert.equal(plan.droppedVerify, undefined);
});

test("two parts get one review of the whole job, after the tests", async () => {
  const { service, create, calls, prompts } = planSetup(TWO);
  const plan = await create();
  assert.deepEqual(plan.steps.map((s) => s.id), ["s1", "s2", "job-verify"]);
  assert.deepEqual(plan.steps[2]!.dependsOn, ["s1", "s2"]);
  const result = await service.approve(plan.id, NOW).dispatch;
  assert.equal(result.status, "ran", result.reason);
  assert.equal(calls.filter((c) => c === "tests").length, 1, "the tests are run once");
  assert.ok(calls.indexOf("tests") < calls.findIndex((c) => c.startsWith("job-verify")));
  const asked = prompts.get("job-verify")!;
  for (const needed of ["Tidy the date list", "s1.ts", "s2.ts", "and it passed", "VERDICT: NOT DONE <part id>: <reason>"]) assert.ok(asked.includes(needed), needed);
  assert.match(result.reason ?? "", /and it passed/);
});

test("a sensitive part is reviewed by itself before the next part starts", async () => {
  const { service, create, calls } = planSetup({ steps: [{ id: "s1", title: "Change the sign-in check", kind: "build", dependsOn: [] }, { id: "s2", title: "Sort the list", kind: "build", dependsOn: [] }] });
  const plan = await create();
  assert.deepEqual(plan.steps.map((s) => s.id), ["s1", "s1-verify", "s2", "job-verify"]);
  assert.ok(plan.steps.find((s) => s.id === "s2")!.dependsOn.includes("s1-verify"));
  assert.throws(() => service.removeStep(plan.id, "s1"), /depends on it/);
  await service.approve(plan.id, NOW).dispatch;
  assert.ok(calls.findIndex((c) => c.startsWith("s1-verify")) < calls.findIndex((c) => c.startsWith("s2@")));
});

test("the review of a sensitive part can be taken out, and the next part then waits only for the build", async () => {
  const { service, create } = planSetup({ steps: [{ id: "s1", title: "Change the sign-in check", kind: "build", dependsOn: [] }, { id: "s2", title: "Sort the list", kind: "build", dependsOn: ["s1"] }] });
  const plan = await create();
  const next = service.removeStep(plan.id, "s1-verify");
  assert.deepEqual(next.steps.find((s) => s.id === "s2")!.dependsOn, ["s1"]);
});

test("a job whose tests fail never reaches the Reviewer", async () => {
  const { service, create, calls } = planSetup(TWO, { tests: { passed: false, line: "Faraday ran `npm test` at the end, and it failed" } });
  const plan = await create();
  const result = await service.approve(plan.id, NOW).dispatch;
  assert.equal(result.status, "stopped");
  assert.ok(!calls.some((c) => c.startsWith("job-verify")));
  assert.match(result.reason ?? "", /it failed/);
  assert.ok(!(result.reason ?? "").includes("the tests were not run"));
  assert.deepEqual(Object.keys(service.view(plan.id)!.plan.done ?? {}), ["s1"], "the last part is done again");
});

for (const [name, verdict, left] of [
  ["the part it names", "VERDICT: NOT DONE s1: the date is still wrong", ["s2"]],
  ["the last part when it names none", "VERDICT: NOT DONE: something is missing", ["s1"]],
] as const) {
  test(`a whole-job review that says not done has ${name} done again`, async () => {
    const { service, create } = planSetup(TWO, { verdict });
    const plan = await create();
    const result = await service.approve(plan.id, NOW).dispatch;
    assert.equal(result.status, "stopped");
    assert.deepEqual(Object.keys(service.view(plan.id)!.plan.done ?? {}), left);
  });
}

test("research keeps memory search and subagents, and still cannot change files", () => {
  const { dir, cleanup } = tmp();
  const service = new FaradayService({ dataDir: dir });
  try {
    const role = service.runLoop.pickAgentForMode("research");
    for (const tool of ["memory_search", "subagent"]) assert.ok(role.tools.includes(tool), tool);
    for (const tool of ["fs_write", "fs_patch", "fs_edit_lines", "run_command", "run_background", "process"]) assert.ok(!role.tools.includes(tool), tool);
  } finally {
    service.close();
    cleanup();
  }
});

// The Tech Lead card as the first team update saved it: without memory search or subagents.
const FIRST_LEAD_TOOLS = ["fs_list", "fs_read", "fs_read_range", "fs_outline", "fs_search", "web_fetch", "web_search", "update_plan", "ask_owner", "git_status", "git_diff", "git_log", "delegate"];

for (const [name, tools, gains] of [
  ["an unedited saved Tech Lead gains memory search and subagents", FIRST_LEAD_TOOLS, true],
  ["a Tech Lead whose tools the owner changed is left alone", FIRST_LEAD_TOOLS.filter((t) => t !== "web_search"), false],
] as const) {
  test(name, () => {
    const roles = defaultAgents().map((role) => (role.id === "architect" ? { ...role, tools: [...tools] } : role));
    const env = seeded(roles, 4);
    try {
      const lead = new ConfigStore(env.dir).agents.find((role) => role.id === "architect")!;
      assert.equal(lead.tools.includes("memory_search"), gains);
      assert.equal(lead.tools.includes("subagent"), gains);
      if (!gains) assert.equal(env.read(), env.original);
    } finally {
      env.cleanup();
    }
  });
}

// The roles as an install from before the team held them.
function oldRoles(): AgentRole[] {
  const now = defaultAgents();
  const old = (id: string, name: string, mandate: string, over: Partial<AgentRole> = {}): AgentRole => {
    const { team: _team, runBy: _runBy, ...role } = now.find((entry) => entry.id === id)!;
    return { ...role, name, mandate, ...over };
  };
  return [
    old("front-desk", "Front Desk", "Understand the request, choose the right route and hand work to the right role.", { escalation: "builder" }),
    old("builder", "Builder", "Make the smallest correct change, run the checks and show the evidence."),
    old("architect", "Architect", "Decide structure, find root causes and propose measured designs. It does not edit files.", { jobs: ["design", "plan"], tools: [...FIRST_LEAD_TOOLS] }),
    old("reviewer", "Reviewer", "Review a change in a proven no-edit, no-shell state and report concrete risks."),
    old("vision", "Vision", "Read an image and describe only what is visible."),
    { id: "indexer", name: "Memory Indexer", mandate: "Turn text into searchable facts and documents with sources.", modelRoute: "fast", tools: ["memory_search"], skills: [], maxSteps: 4, escalation: "owner", jobs: ["memory"] },
  ];
}

function seeded(roles: AgentRole[], version = 3) {
  const { dir, cleanup } = tmp();
  const configDir = join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "faraday.json"), JSON.stringify(defaultConfig(), null, 2));
  writeFileSync(join(configDir, "defaults-version.json"), JSON.stringify({ defaultsVersion: version, undone: false }));
  const original = JSON.stringify(roles, null, 2);
  writeFileSync(join(configDir, "agents.json"), original);
  return { dir, configDir, original, cleanup, read: () => readFileSync(join(configDir, "agents.json"), "utf8") };
}

test("an untouched old team gets the new names, gains Tester and Release, and loses the unused indexer", () => {
  const env = seeded(oldRoles());
  try {
    const store = new ConfigStore(env.dir);
    const byId = new Map(store.agents.map((role) => [role.id, role]));
    assert.deepEqual(store.agents.map((role) => role.id).sort(), ["architect", "builder", "front-desk", "release", "reviewer", "tester", "vision"]);
    assert.equal(byId.get("architect")!.name, "Tech Lead");
    assert.ok(byId.get("architect")!.jobs.includes("research"));
    assert.equal(byId.get("front-desk")!.name, "Assistant");
    assert.equal(byId.get("front-desk")!.team, "everyday");
    assert.equal(byId.get("front-desk")!.escalation, "architect");
    assert.equal(byId.get("vision")!.name, "Picture Reader");
    assert.equal(byId.get("builder")!.team, "coding");
    assert.equal(store.pendingMigrationNote()?.version, 6);
    assert.ok(byId.get("architect")!.tools.includes("subagent"));
    assert.equal(readdirSync(env.configDir).filter((n) => n.startsWith("agents.json.bak-before-defaults-v6")).length, 1);
    assert.equal(store.undoDefaultsMigration(), true);
    assert.equal(env.read(), env.original);
  } finally {
    env.cleanup();
  }
});

test("a card the owner edited is left alone, and so is an edited indexer", () => {
  const roles = oldRoles();
  roles[2]!.mandate = "My own words.";
  roles[5]!.maxSteps = 9;
  const env = seeded(roles);
  try {
    const store = new ConfigStore(env.dir);
    const architect = store.agents.find((role) => role.id === "architect")!;
    assert.equal(architect.name, "Architect");
    assert.equal(architect.mandate, "My own words.");
    assert.deepEqual(architect.jobs, ["design", "plan"]);
    assert.equal(store.agents.find((role) => role.id === "indexer")?.maxSteps, 9);
  } finally {
    env.cleanup();
  }
});

test("stored memory still works without the indexer", () => {
  const env = seeded(oldRoles());
  const service = new FaradayService({ dataDir: env.dir });
  try {
    const fact = service.memory.addFact({ text: "The list sorts by date.", source: "owner" });
    assert.ok(service.store.listFacts(10).some((entry) => entry.id === fact.id));
  } finally {
    service.close();
    env.cleanup();
  }
});
