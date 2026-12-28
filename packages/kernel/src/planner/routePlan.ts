// Routes a validated plan step by step, in dependency order. Each routed step reserves its
// estimate in the pools it draws on, so the next step sees the lower headroom.
// Times are ISO string arguments; nothing here reads the system clock.
import type { PlanStep, RoutedPlan, RoutedStep, RoutingPlan, StepKind, Units } from "@faraday/protocol";
import { route, type Candidate, type RouteStep } from "../ledger/route.ts";
import type { LedgerStore } from "../ledger/ledgerStore.ts";
import type { RoutingConfig } from "../ledger/routingConfigTypes.ts";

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

/** What this computer cannot do inside a plan: its plan steps only read. */
export const LOCAL_CANNOT: Partial<Record<StepKind, string>> = {
  build: "this computer can't change files inside a plan, so this part will not run; choose a provider or do it as a Build job",
  web: "this computer can't look things up on the web inside a plan, so this part will not run",
};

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
    const cannot = LOCAL_CANNOT[kind];
    const reason = cannot ? `${result.reason}; ${cannot}` : result.reason;
    return { provider: LOCAL, model: LOCAL, reason, estimate, reservedUnits: { ...ZERO_UNITS }, local: true };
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
    provider: placement.provider,
    model: placement.model,
    reason: placement.reason,
    estimate: placement.estimate,
    reservedUnits: placement.reservedUnits,
  };
}

/**
 * Routes every step. A `build` step gets a `review` step by a different provider when one is
 * above the fit floor and has headroom; otherwise the plan records `droppedVerify`.
 */
export function routePlan(plan: RoutingPlan, deps: RoutePlanDeps, now: string): RoutedPlan {
  const routed: RoutedStep[] = [];
  const dropped: string[] = [];
  const usedIds = new Set(plan.steps.map((s) => s.id));

  for (const step of orderSteps(plan.steps)) {
    const main = place(deps, plan, step.id, step.kind, liveCandidates(deps, now), now, sideBySide(step, routed), step.private);
    routed.push(withPlacement(step, main));
    if (step.kind !== "build") continue;

    if (main.local) {
      dropped.push(`${step.id}: no review, the build did not go to a provider (${main.reason})`);
      continue;
    }
    const others = liveCandidates(deps, now).filter((c) => c.providerId !== main.provider);
    let verifyId = `${step.id}-verify`;
    let suffix = 2;
    while (usedIds.has(verifyId)) {
      verifyId = `${step.id}-verify-${suffix++}`;
    }
    usedIds.add(verifyId);
    const after: PlanStep = { id: verifyId, title: "", kind: "review", dependsOn: [step.id] };
    const verify = place(deps, plan, verifyId, "review", others, now, sideBySide(after, routed), step.private);
    if (verify.local) {
      dropped.push(`${step.id}: no other provider above the fit floor could review it (${verify.reason})`);
      continue;
    }
    const verifyStep: PlanStep = {
      id: verifyId,
      title: `Review: ${step.title}`.slice(0, MAX_TITLE_LENGTH),
      kind: "review",
      dependsOn: [step.id],
      ...(step.private ? { private: true } : {}),
    };
    routed.push(withPlacement(verifyStep, verify));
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
