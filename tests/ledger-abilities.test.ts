// Only offer work a provider can do: a provider reached by key answers chats and nothing else.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canDo } from "../packages/kernel/src/ledger/abilities.ts";
import { openLedger } from "../packages/kernel/src/ledger/openLedger.ts";
import { route, type Candidate, type RouteStep } from "../packages/kernel/src/ledger/route.ts";
import { DEFAULT_SCORE_CONFIG } from "../packages/kernel/src/ledger/score.ts";
import type { RoutingConfig } from "../packages/kernel/src/ledger/routingConfigTypes.ts";
import { migrateLedger } from "../packages/kernel/src/ledger/schema.ts";
import { seedRoutingConfig } from "../packages/kernel/src/ledger/seed.ts";
import { PlanService, type StepRunners } from "../packages/kernel/src/planner/planService.ts";

const NOW = "2026-12-31T18:00:00.000Z";
const step = (kind: RouteStep["kind"]): RouteStep => ({ kind, private: false, estUnits: { requests: 1, tokensIn: 0, tokensOut: 0, usd: 0 }, estDurationMs: 60_000 });
const cfg: RoutingConfig = { fit: (_kind, id) => (id === "openrouter" ? 0.9 : 0.5), floor: () => 0.2, score: DEFAULT_SCORE_CONFIG };
const ready = (ids: string[]): Candidate[] => ids.map((providerId) => ({ providerId, model: "m", automatable: true, pools: [{ kind: "free", windows: [] }] }));

test("a provider reached by key only chats, a helper does its own kinds of work, this computer builds", () => {
  for (const kind of ["build", "research", "review"] as const) assert.equal(canDo("openrouter", kind), false, kind);
  assert.equal(canDo("openrouter", "chat"), true);
  assert.equal(canDo("anthropic", "build"), false);
  assert.equal(canDo("ollama", "build"), true);
  assert.equal(canDo("claude", "build"), true);
  assert.equal(canDo("claude", "plan"), true, "a plan is read as a review");
  assert.equal(canDo("claude", "web"), true, "a web step runs as research");
  assert.equal(canDo("claude", "email"), false);
});

test("with Claude and OpenRouter ready, a build goes to Claude even though OpenRouter rates higher", () => {
  assert.equal(route(step("build"), ready(["openrouter", "claude"]), cfg, NOW).choice, "claude");
  assert.equal(route(step("chat"), ready(["openrouter", "claude"]), cfg, NOW).choice, "openrouter");
  assert.equal(route(step("build"), ready(["openrouter"]), cfg, NOW).choice, "local");
});

test("an existing ledger with Antigravity marked free reads subscription after migration", () => {
  const dir = mkdtempSync(join(tmpdir(), "faraday-abilities-"));
  try {
    const old = openLedger(dir, NOW);
    old.prepare("UPDATE pool SET kind = 'free' WHERE id = 'pool-agy-free'").run();
    old.prepare("UPDATE ledger_meta SET version = 7").run();
    old.close();
    const db = openLedger(dir, NOW);
    assert.equal((db.prepare("SELECT kind FROM pool WHERE id = 'pool-agy-free'").get() as { kind: string }).kind, "subscription");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new ledger seeds Antigravity as a subscription", () => {
  const db = new DatabaseSync(":memory:");
  migrateLedger(db);
  seedRoutingConfig(db, NOW);
  assert.equal((db.prepare("SELECT kind FROM pool WHERE id = 'pool-agy-free'").get() as { kind: string }).kind, "subscription");
  db.close();
});

test("the owner cannot put a build step on a provider that only chats", async () => {
  const db = new DatabaseSync(":memory:");
  migrateLedger(db);
  seedRoutingConfig(db, NOW);
  const service = new PlanService({
    db,
    plannerModel: () => async () => JSON.stringify({ task: "t", steps: [{ id: "s1", title: "Build it", kind: "build", dependsOn: [] }] }),
    readyProviders: () => new Set(["claude", "openrouter"]),
    runners: { local: async () => "", helper: async () => "", beginRun: () => "r", endRun: () => {}, autonomyStopped: () => false } as StepRunners,
  });
  const plan = await service.create({ task: "build it", sessionId: "s", chatPrivate: false, origin: "owner" }, NOW);
  assert.equal(plan.steps[0]!.provider, "claude");
  assert.throws(() => service.editStep(plan.id, "s1", { provider: "openrouter" }, NOW), /openrouter can't do a build step/);
  db.close();
});
