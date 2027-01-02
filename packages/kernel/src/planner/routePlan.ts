// Routes a validated plan step by step, in dependency order. Each routed step reserves its
// estimate in the pools it draws on, so the next step sees the lower headroom.
// Times are ISO string arguments; nothing here reads the system clock.
import type { PlanStep, RoleTarget, RoutedPlan, RoutedStep, RoutingPlan, StepKind, Units } from "@faraday/protocol";
import { route, type Candidate, type RouteStep } from "../ledger/route.ts";
import type { LedgerStore } from "../ledger/ledgerStore.ts";
import type { RoutingConfig } from "../ledger/routingConfigTypes.ts";
import { isSensitive, pathFor, roleForKind } from "../fleet/team.ts";
import { JOB_REVIEW, reviewPools } from "./verify.ts";

export type RoutePlanDeps = {
  ledger: LedgerStore;
  cfg: RoutingConfig;
  /**
   * Provider and model pairs to consider. The `pools` field is ignored: pools are read
   * from the ledger before every step, so each step sees the reservations made before it.
   */
  candidates: () => Candidate[];
  estimate: (kind: StepKind) => Pick<RouteStep, "estUnits" | "estDurationMs">;
};

type Placement = {
  provider: string;
  model: string;
  reason: string;
  estimate: string;
  reservedUnits: Units;
  local: boolean;
};

const ZERO_UNITS: Units = { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 };
const LOCAL = "local";
const MAX_TITLE_LENGTH = 120;

/** Dependency order, keeping the plan's own order where the dependencies allow. */
function orderSteps(steps: PlanStep[]): PlanStep[] {
  const done = new Set<string>();
  const left = [...steps];
  const out: PlanStep[] = [];
  while (left.length > 0) {
    const index = left.findIndex((s) => s.dependsOn.every((dep) => done.has(dep)));
    if (index === -1) throw new Error("plan steps depend on each other in a loop");
    const [next] = left.splice(index, 1);
    done.add(next.id);
    out.push(next);
  }
  return out;
}

/** Candidates with their pools read from the ledger at `now`, reservations included. */
function liveCandidates(deps: RoutePlanDeps, now: string): Candidate[] {
  return deps.candidates().map((c) => ({
    ...c,
    pools: deps.ledger.windowsFor(c.providerId, c.model, now).map((p) => ({ kind: p.kind, windows: p.windows })),
  }));
}

/** Every step this one needs, directly or through others. */
function ancestors(step: PlanStep, byId: Map<string, PlanStep>, seen = new Set<string>()): Set<string> {
  for (const dep of step.dependsOn) {
    if (seen.has(dep)) continue;
    seen.add(dep);
    const next = byId.get(dep);
    if (next) ancestors(next, byId, seen);
  }
  return seen;
}

/**
 * How many already-placed steps each provider has that could run at the same time as `step`
 * (neither needs the other). Steps placed on this computer are not counted.
 */
export function sideBySide(step: PlanStep, placed: ReadonlyArray<PlanStep & { provider: string }>): Map<string, number> {
  const byId = new Map<string, PlanStep>(placed.map((s) => [s.id, s]));
  const mine = ancestors(step, byId);
  const load = new Map<string, number>();
  for (const other of placed) {
    // A check is short and follows its build, so it does not count against its provider.
    if (other.provider === LOCAL || other.id === step.id || other.id.includes("-verify") || mine.has(other.id) || ancestors(other, byId).has(step.id)) continue;
    load.set(other.provider, (load.get(other.provider) ?? 0) + 1);
  }
  return load;
}

/** The router's pick, taking the least busy providers first, so parts that can run together are shared out. */
export function routeSpread(step: RouteStep, candidates: Candidate[], load: Map<string, number>, cfg: RoutingConfig, now: string): ReturnType<typeof route> {
  const levels = [...new Set(candidates.map((c) => load.get(c.providerId) ?? 0))].sort((a, b) => a - b);
  for (const level of levels) {
    const result = route(step, candidates.filter((c) => (load.get(c.providerId) ?? 0) <= level), cfg, now);
    if ("model" in result) return result;
  }
  return route(step, candidates, cfg, now);
}

/** The position and line a placed step goes by. A step on this computer follows the main model setting. */
export function cardFor(kind: StepKind, provider: string, model: string): Pick<RoutedStep, "role" | "target"> {
  const target: RoleTarget = provider === LOCAL ? { provider: "ollama", model: "@main", level: 1 } : { provider, model, level: 2 };
  return { role: roleForKind(kind, []).id, target };
}

/** Routes one step among the given candidates and, when a provider is chosen, reserves its estimate. */
function place(
  deps: RoutePlanDeps,
  plan: RoutingPlan,
  stepId: string,
  kind: StepKind,
  candidates: Candidate[],
  now: string,
  load: Map<string, number>,
  held = false,
): Placement {
  const est = deps.estimate(kind);
  const estimate = `${est.estUnits.requests} requests, about ${Math.max(1, Math.round(est.estDurationMs / 1000))}s`;
  const result = routeSpread(
    { kind, private: plan.private || held, estUnits: est.estUnits, estDurationMs: est.estDurationMs },
    candidates,
    load,
    deps.cfg,
    now,
  );
  if (!("model" in result)) {
    return { provider: LOCAL, model: LOCAL, reason: result.reason, estimate, reservedUnits: { ...ZERO_UNITS }, local: true };
  }
  const expiresAt = new Date(Date.parse(now) + est.estDurationMs).toISOString();
  for (const pool of deps.ledger.windowsFor(result.choice, result.model, now)) {
    deps.ledger.reserve({ runId: plan.id, stepId, poolId: pool.poolId, units: est.estUnits, expiresAt });
  }
  return {
    provider: result.choice,
    model: result.model,
    reason: result.reason,
    estimate,
    reservedUnits: { ...est.estUnits },
    local: false,
  };
}

function withPlacement(step: PlanStep, placement: Placement): RoutedStep {
  return {
    ...step,
    ...cardFor(step.kind, placement.provider, placement.model),
    provider: placement.provider,
    model: placement.model,
    reason: placement.reason,
    estimate: placement.estimate,
    reservedUnits: placement.reservedUnits,
  };
}

/**
 * Routes every step, then adds the reviews `pathFor` asks for: a sensitive part is reviewed by itself before a later
 * part starts, and a job of several parts gets one review of the whole. A review goes to a provider that did not
 * build it. Where none can, the plan records `droppedVerify`.
 */
export function routePlan(plan: RoutingPlan, deps: RoutePlanDeps, now: string): RoutedPlan {
  const routed: RoutedStep[] = [];
  const dropped: string[] = [];
  const usedIds = new Set(plan.steps.map((s) => s.id));
  const ordered = orderSteps(plan.steps);
  const parts = ordered.filter((s) => s.kind === "build").length;
  const builds: RoutedStep[] = [];
  /** Reviews that every later part waits for. */
  const gates: string[] = [];

  const freshId = (base: string): string => {
    let id = base;
    for (let suffix = 2; usedIds.has(id); suffix++) id = `${base}-${suffix}`;
    usedIds.add(id);
    return id;
  };

  const review = (id: string, title: string, covered: RoutedStep[], label: string): RoutedStep | null => {
    const sent = covered.filter((step) => step.provider !== LOCAL);
    const held = covered.some((step) => step.private);
    const after: PlanStep = { id, title, kind: "review", dependsOn: covered.map((step) => step.id), ...(held ? { private: true } : {}) };
    let placed: Placement | undefined;
    for (const pool of reviewPools(liveCandidates(deps, now), sent.map((step) => step.provider))) {
      placed = place(deps, plan, id, "review", pool, now, sideBySide(after, routed), held);
      if (!placed.local) break;
    }
    if (placed === undefined || placed.local) {
      dropped.push(`${label}: no other provider above the fit floor could review it (${placed?.reason})`);
      return null;
    }
    const shared = sent.some((step) => step.provider === placed.provider);
    return withPlacement(after, shared ? { ...placed, reason: `${placed.reason}; it also built part of this job` } : placed);
  };

  for (const step of ordered) {
    const waits = step.kind === "build" ? gates.filter((id) => !step.dependsOn.includes(id)) : [];
    const next = waits.length > 0 ? { ...step, dependsOn: [...step.dependsOn, ...waits] } : step;
    const main = place(deps, plan, step.id, step.kind, liveCandidates(deps, now), now, sideBySide(next, routed), step.private);
    const placed = withPlacement(next, main);
    routed.push(placed);
    if (step.kind !== "build") continue;
    builds.push(placed);
    // With one part, the task is that part, so what the task says is sensitive counts too.
    if (!isSensitive("", parts === 1 ? `${step.title}\n${plan.task}` : step.title)) continue;
    const check = review(freshId(`${step.id}-verify`), `Review: ${step.title}`.slice(0, MAX_TITLE_LENGTH), [placed], step.id);
    if (check) {
      routed.push(check);
      gates.push(check.id);
    }
  }

  // One part alone is its own job, so a sensitive one has had its review above.
  if (pathFor({ parts, filesChanged: 0, touches: [] }).review === "job") {
    const check = review(freshId(JOB_REVIEW), "Review the whole job", builds, "the whole job");
    if (check) routed.push(check);
  }

  const out: RoutedPlan = {
    id: plan.id,
    task: plan.task,
    private: plan.private,
    origin: plan.origin,
    steps: routed,
    state: "proposed",
  };
  if (dropped.length > 0) out.droppedVerify = dropped.join("; ");
  return out;
}
