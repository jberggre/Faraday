// A provider that hit its limit is left alone until the reset. Temporary folders, pinned clock.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoutedStep } from "@faraday/protocol";
import { LedgerStore } from "../packages/kernel/src/ledger/ledgerStore.ts";
import { openLedger } from "../packages/kernel/src/ledger/openLedger.ts";
import { loadRoutingConfig } from "../packages/kernel/src/ledger/routingConfig.ts";
import { route, type RouteStep } from "../packages/kernel/src/ledger/route.ts";
import { buildShadowCandidates } from "../packages/kernel/src/ledger/shadow.ts";
import { recordLimitError } from "../packages/kernel/src/ledger/usageProbes.ts";
import { PlanStore } from "../packages/kernel/src/planner/planStore.ts";
import { PlanService, type StepRunners } from "../packages/kernel/src/planner/planService.ts";

const NOW = "2026-12-31T18:00:00.000Z";
const after = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STEP: RouteStep = {
  kind: "build", private: false, estUnits: { requests: 1, tokensIn: 0, tokensOut: 0, usd: 0 }, estDurationMs: MINUTE,
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "faraday-blocked-"));
  let db = openLedger(dir, NOW);
  return {
    ledger: () => new LedgerStore(db),
    db: () => db,
    pick: (at: string) => route(STEP, buildShadowCandidates(db, at, new Set(["claude"])), loadRoutingConfig(db), at).choice,
    reopen: () => { db.close(); db = openLedger(dir, NOW); },
    close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const limit = (resetAt?: string, idemKey = "lim") => ({ provider: "claude", model: "*", at: NOW, idemKey, resetAt });

test("a limit with a reset keeps the provider out until that reset", () => {
  const t = setup();
  try {
    assert.equal(t.pick(NOW), "claude");
    recordLimitError(t.ledger(), limit(after(4 * HOUR)));
    assert.equal(t.pick(after(MINUTE)), "local");
    assert.equal(t.pick(after(4 * HOUR + MINUTE)), "claude");
  } finally { t.close(); }
});

test("a limit with no reset blocks for 30 minutes, and never shortens a longer block", () => {
  const t = setup();
  try {
    recordLimitError(t.ledger(), limit());
    assert.equal(t.ledger().blockedUntil("claude", after(29 * MINUTE)), after(30 * MINUTE));
    assert.equal(t.ledger().blockedUntil("claude", after(30 * MINUTE)), null);
    t.ledger().block("claude", after(4 * HOUR), "limit");
    t.ledger().block("claude", after(HOUR), "limit");
    assert.equal(t.ledger().blockedUntil("claude", NOW), after(4 * HOUR));
  } finally { t.close(); }
});

test("the block survives reopening the ledger file", () => {
  const t = setup();
  try {
    recordLimitError(t.ledger(), limit(after(4 * HOUR)));
    t.reopen();
    assert.equal(t.ledger().blockedUntil("claude", after(MINUTE)), after(4 * HOUR));
    assert.equal(t.pick(after(MINUTE)), "local");
  } finally { t.close(); }
});

test("a plan step that hits a limit blocks its provider", async () => {
  const t = setup();
  try {
    const step: RoutedStep = {
      id: "s1", title: "Step", kind: "research", dependsOn: [], provider: "claude", model: "*",
      reason: "r", estimate: "e", reservedUnits: { requests: 1, tokensIn: 0, tokensOut: 0, usd: 0 },
    };
    const runners: StepRunners = {
      helper: async () => { throw new Error("You've hit your session limit, resets in 2h"); },
      local: async () => "local", beginRun: () => "run_1", endRun: () => undefined, autonomyStopped: () => false,
    };
    const service = new PlanService({
      db: t.db(), runners, learnLimits: true,
      readyProviders: () => new Set(["claude"]),
      plannerModel: () => { throw new Error("not used"); },
    });
    new PlanStore(t.db()).save({ id: "p", task: "t", private: false, origin: "owner", steps: [step], state: "proposed" }, "ses");
    await service.approve("p", NOW).dispatch;
    assert.equal(t.ledger().blockedUntil("claude", after(MINUTE)), after(2 * HOUR));
  } finally { t.close(); }
});
