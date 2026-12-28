// Assembles the planner from its tested parts on one ledger database: planTask with an injected
// local model, candidates from the seeded ledger pools plus the helper registry, routePlan with the
// real ledger and routing config, PlanStore for approval, and dispatchPlan with gated step runners.
// Every method takes `now` as an ISO string; nothing here reads the system clock.
import type { DatabaseSync } from "node:sqlite";
import type { RoutedPlan, RoutedStep, StepKind } from "@faraday/protocol";
import { HELPER_ADAPTERS } from "../helperRegistry.ts";
import { LedgerStore } from "../ledger/ledgerStore.ts";
import { loadRoutingConfig } from "../ledger/routingConfig.ts";
import type { RoutingConfig } from "../ledger/routingConfigTypes.ts";
import { route, type Candidate, type RouteStep } from "../ledger/route.ts";
import { buildShadowCandidates } from "../ledger/shadow.ts";
import { recordLimitReset } from "../ledger/usageProbes.ts";
import { dispatchPlan, type DispatchResult } from "./dispatchPlan.ts";
import { proposeFromOutcome } from "./outcomes.ts";
import { makeRunStep, type StepRunners } from "./planRunStep.ts";
import { PlanStore } from "./planStore.ts";
import { planTask, type PlannerModel } from "./planTask.ts";
import { routePlan, routeSpread, sideBySide } from "./routePlan.ts";

export type { StepRunners, StepContext } from "./planRunStep.ts";

export type PlanServiceDeps = {
  db: DatabaseSync;
  /** The local planner model for a session. Tests pass a fake that returns canned JSON. */
  plannerModel: (sessionId: string) => PlannerModel;
  /** Providers that can run a plan step now: an installed, proven, unblocked helper. */
  readyProviders: () => ReadonlySet<string>;
  runners: StepRunners;
  /** When true, a helper step's limit error marks its pools full until the parsed reset. Off by default. */
  learnLimits?: boolean;
  stopPollMs?: number;
};

export type CreatePlanInput = { task: string; sessionId: string; chatPrivate: boolean; origin: "owner" | "untrusted" };

export type PlanView = { plan: RoutedPlan; lastRun?: DispatchResult };

const LOCAL = "local";
const OWNER_REASON = "chosen by owner";
const STEP_DURATION_MS = 600_000;
// The token figures are a rough guess at one helper step, so that a nearly spent token allowance is not overrun.
const ONE_REQUEST = { requests: 1, tokensIn: 20_000, tokensOut: 2_000, usd: 0 };
const ZERO_UNITS = { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 };

/** Every step is estimated as one request over ten minutes; the model's own estimates are never used. */
export function estimateStep(_kind: StepKind): Pick<RouteStep, "estUnits" | "estDurationMs"> {
  return { estUnits: { ...ONE_REQUEST }, estDurationMs: STEP_DURATION_MS };
}

export class PlanService {
  private readonly deps: PlanServiceDeps;
  private readonly ledger: LedgerStore;
  private readonly store: PlanStore;
  private readonly cfg: RoutingConfig;
  private readonly aborters = new Map<string, AbortController>();

  constructor(deps: PlanServiceDeps) {
    this.deps = deps;
    this.ledger = new LedgerStore(deps.db);
    this.store = new PlanStore(deps.db);
    this.cfg = loadRoutingConfig(deps.db);
    // A plan cannot still be running when the service that ran it is new.
    this.store.failInterrupted();
  }

  /**
   * Puts a stopped plan back up for approval with only its unfinished parts left to run. They are routed
   * again, and a provider that just hit its limit or declined is left out.
   */
  retry(id: string, now: string): RoutedPlan {
    const plan = this.store.get(id);
    if (plan === null) throw new Error(`no plan ${id}`);
    const unchecked = plan.state === "done" && (this.store.getLastRun(id)?.unchecked?.length ?? 0) > 0;
    if (plan.state !== "failed" && plan.state !== "rejected" && !unchecked) throw new Error(`plan ${id} is ${plan.state}; only a stopped plan can be tried again`);
    if (this.aborters.has(id)) throw new Error("the last run is still stopping; try again in a moment");
    this.ledger.expireReservations(now);
    const spent = this.store.getLastRun(id)?.blocked;
    const ready = new Set(this.deps.readyProviders());
    if (spent !== undefined) ready.delete(spent);
    return this.store.replaceSteps(id, this.rerouteSteps(plan, now, ready), "proposed");
  }

  /** Pooled providers from the ledger plus registry helpers; only ready providers are automatable. */
  candidates(now: string, ready: ReadonlySet<string> = this.deps.readyProviders()): Candidate[] {
    const pooled = buildShadowCandidates(this.deps.db, now);
    const known = new Set(pooled.map((c) => c.providerId));
    const helpers: Candidate[] = HELPER_ADAPTERS
      .filter((a) => a.kind !== "web" && !known.has(a.id))
      .map((a) => ({ providerId: a.id, model: "*", automatable: true, pools: [] }));
    return [...pooled, ...helpers].map((c) => ({ ...c, automatable: c.automatable && ready.has(c.providerId) }));
  }

  async create(input: CreatePlanInput, now: string): Promise<RoutedPlan> {
    const draft = await planTask(
      { task: input.task, chatPrivate: input.chatPrivate, origin: input.origin },
      this.deps.plannerModel(input.sessionId),
    );
    this.ledger.expireReservations(now);
    const ready = this.deps.readyProviders();
    const plan = routePlan(draft, {
      ledger: this.ledger,
      cfg: this.cfg,
      candidates: () => this.candidates(now, ready),
      estimate: estimateStep,
    }, now);
    this.store.save(plan, input.sessionId);
    return plan;
  }

  view(id: string): PlanView | null {
    const plan = this.store.get(id);
    if (plan === null) return null;
    const lastRun = this.store.getLastRun(id);
    return lastRun === null ? { plan } : { plan, lastRun };
  }

  /** Records the approval and starts the dispatch. The returned promise settles when the run ends. */
  approve(id: string, now: string): { plan: RoutedPlan; dispatch: Promise<DispatchResult> } {
    const sessionId = this.store.sessionFor(id);
    const current = this.store.get(id);
    if (current === null) throw new Error(`no plan ${id}`);
    if (sessionId === null) throw new Error("this plan was made before the daemon restarted; make it again");
    this.ledger.expireReservations(now);
    this.store.approve(id, now);
    const plan = this.store.get(id) as RoutedPlan;
    const ready = this.deps.readyProviders();
    const runId = this.deps.runners.beginRun(plan, sessionId);
    const onLimit = this.deps.learnLimits ? this.limitLearner(id, now) : undefined;
    const runStep = makeRunStep({ plan, sessionId, runId, runners: this.deps.runners, ready, now, onLimit });
    const ac = new AbortController();
    this.aborters.set(id, ac);
    // The STOP switch and the chat's Stop button end the parts that are already running, not only the next ones.
    const watch = setInterval(() => {
      if (this.deps.runners.autonomyStopped() || this.deps.runners.runStopped?.(runId)) this.cancel(id);
    }, this.deps.stopPollMs ?? 500);
    watch.unref();
    const dispatch = dispatchPlan(id, {
      store: this.store,
      ledger: this.ledger,
      runStep,
      recheck: this.recheckFor(plan, now, ready),
      reroute: (p, at) => this.rerouteSteps(p, at, ready),
      signal: ac.signal,
    }, now).catch((error: unknown): DispatchResult => {
      // An unexpected failure ends the plan; it must never escape as an unhandled rejection.
      try {
        this.store.setState(id, "failed");
      } catch {
        // The plan state is best effort here; the result below still says what happened.
      }
      return { status: "stopped", reason: `the run broke: ${error instanceof Error ? error.message : String(error)}` };
    }).then((result) => this.testAtEnd(plan, sessionId, runId, result)).then((result) => {
      clearInterval(watch);
      this.aborters.delete(id);
      this.store.setLastRun(id, result);
      try {
        this.deps.runners.endRun(runId, result);
      } catch {
        // Closing the run record must not turn a finished plan into a failure.
      }
      this.recordOutcomes(plan, result, now);
      return result;
    });
    return { plan: this.store.get(id) as RoutedPlan, dispatch };
  }

  /** A finished plan says whether the project's tests pass, or that the result was not tested. A step's word is not enough. */
  private async testAtEnd(plan: RoutedPlan, sessionId: string, runId: string, result: DispatchResult): Promise<DispatchResult> {
    // A plan that stopped has said which step and why. It also says where the tests stand.
    if (result.status === "stopped" && result.reason !== "cancelled by owner") return { ...result, reason: `${result.reason ?? "a step did not finish"}; the tests were not run` };
    if (result.status !== "ran" || !this.deps.runners.finalTests) return result;
    // Still running as far as anyone watching is concerned: the tests may wait for a yes.
    this.store.setState(plan.id, "running");
    let tested: { passed?: boolean; line: string } | null;
    try {
      tested = await this.deps.runners.finalTests(plan, sessionId, runId);
    } catch (error) {
      tested = { line: `the result was not tested: ${error instanceof Error ? error.message : String(error)}` };
    }
    this.store.setState(plan.id, tested?.passed === false ? "failed" : "done");
    if (tested === null) return result;
    const reason = [result.reason, tested.line].filter(Boolean).join("; ");
    return tested.passed === false ? { ...result, status: "stopped", reason } : { ...result, reason };
  }

  /** Changes a step's provider or model. Only `local` or a ready provider; a private plan stays local. */
  editStep(id: string, stepId: string, change: { provider?: string; model?: string }, now: string): RoutedPlan {
    const plan = this.store.get(id);
    if (plan === null) throw new Error(`no plan ${id}`);
    const existing = plan.steps.find((s) => s.id === stepId);
    if (existing === undefined) throw new Error(`plan ${id} has no step ${stepId}`);
    const nextProvider = change.provider ?? existing.provider;
    let nextModel = change.model;
    if (change.provider !== undefined && change.provider !== LOCAL) {
      if (plan.private || existing.private) throw new Error("a private step stays on this machine; only local can be chosen");
      const known = this.candidates(now).find((c) => c.providerId === change.provider);
      if (known === undefined) throw new Error(`${change.provider} is not a provider Faraday knows`);
      if (!known.automatable) throw new Error(`${change.provider} is not connected for plan steps`);
      nextModel = change.model ?? known.model;
    } else if (nextProvider === LOCAL) {
      nextModel = LOCAL;
    }
    const est = estimateStep(existing.kind);
    const reservedUnits = nextProvider === LOCAL ? { ...ZERO_UNITS } : { ...est.estUnits };
    const next = this.store.editStep(id, stepId, {
      provider: change.provider,
      model: nextModel,
      reservedUnits,
    });
    this.ledger.release(id, stepId);
    if (nextProvider !== LOCAL) {
      const expiresAt = new Date(Date.parse(now) + est.estDurationMs).toISOString();
      const modelToReserve = nextModel ?? existing.model;
      for (const p of this.ledger.windowsFor(nextProvider, modelToReserve, now)) {
        this.ledger.reserve({ runId: id, stepId, poolId: p.poolId, units: est.estUnits, expiresAt });
      }
    }
    return next;
  }

  removeStep(id: string, stepId: string): RoutedPlan {
    const next = this.store.removeStep(id, stepId);
    this.ledger.release(id, stepId);
    return next;
  }

  /** Records outcome signals for completed plan steps. Never throws so dispatch cannot break. */
  private recordOutcomes(plan: RoutedPlan, result: DispatchResult, now: string): void {
    if (result.status !== "ran") return;
    for (const step of plan.steps) {
      // Only a build that another step reviewed, and passed, says anything about how good its provider is.
      const reviews = step.kind === "build" ? plan.steps.filter((other) => other.kind === "review" && other.dependsOn.includes(step.id)) : [];
      if (step.provider === LOCAL || reviews.length === 0 || reviews.some((review) => result.unchecked?.includes(review.id))) continue;
      try {
        proposeFromOutcome(
          this.deps.db,
          { kind: step.kind, provider: step.provider, verifyPassed: true, ownerRating: null },
          now,
        );
      } catch {
        // Outcome tracking is best effort and must never fail plan dispatch.
      }
    }
  }

  /** Cancels a proposed, approved, or running plan: aborts in-flight work and drops every hold. */
  cancel(id: string): RoutedPlan {
    const plan = this.store.get(id);
    if (plan === null) throw new Error(`no plan ${id}`);
    if (plan.state !== "proposed" && plan.state !== "approved" && plan.state !== "running") {
      throw new Error(`plan ${id} is ${plan.state}; only a proposed, approved or running plan can be cancelled`);
    }
    // The aborter stays until the run has ended, so a retry cannot start on top of it.
    this.aborters.get(id)?.abort();
    this.store.setState(id, "rejected");
    for (const s of plan.steps) this.ledger.release(id, s.id);
    return { ...plan, state: "rejected" };
  }

  /** Cancels a proposed, approved, or running plan and drops every hold it made. */
  reject(id: string): RoutedPlan {
    return this.cancel(id);
  }

  /** Re-routes every step of a plan sent back for re-approval, replacing its holds. */
  private rerouteSteps(plan: RoutedPlan, now: string, ready: ReadonlySet<string>): RoutedStep[] {
    for (const s of plan.steps) this.ledger.release(plan.id, s.id);
    const assigned = new Map<string, string>();
    const out: RoutedStep[] = [];
    for (const step of plan.steps) {
      if (plan.done?.[step.id] !== undefined) {
        assigned.set(step.id, step.provider);
        out.push(step);
        continue;
      }
      let pool = this.liveCandidates(now, ready);
      const build = verifiedBuild(plan, step);
      if (build !== undefined) {
        const buildProvider = assigned.get(build.id) ?? build.provider;
        pool = pool.filter((c) => c.providerId !== buildProvider);
      }
      const est = estimateStep(step.kind);
      const routeStep: RouteStep = { kind: step.kind, private: plan.private || step.private === true, ...est };
      const ownerPick = step.reason === OWNER_REASON && step.provider !== LOCAL
        ? route(routeStep, pool.filter((c) => c.providerId === step.provider), this.cfg, now)
        : undefined;
      const pick = step.reason === OWNER_REASON && step.provider === LOCAL
        ? undefined
        : ownerPick && "model" in ownerPick
          ? ownerPick
          : routeSpread(routeStep, pool, sideBySide(step, out), this.cfg, now);
      if (pick === undefined || !("model" in pick)) {
        const reason = step.reason === OWNER_REASON && step.provider === LOCAL ? OWNER_REASON : (pick?.reason ?? step.reason);
        assigned.set(step.id, LOCAL);
        out.push({ ...step, provider: LOCAL, model: LOCAL, reason, reservedUnits: { ...ZERO_UNITS } });
        continue;
      }
      const expiresAt = new Date(Date.parse(now) + est.estDurationMs).toISOString();
      for (const p of this.ledger.windowsFor(pick.choice, pick.model, now)) {
        this.ledger.reserve({ runId: plan.id, stepId: step.id, poolId: p.poolId, units: est.estUnits, expiresAt });
      }
      assigned.set(step.id, pick.choice);
      const reason = ownerPick && "model" in ownerPick ? OWNER_REASON : pick.reason;
      out.push({ ...step, provider: pick.choice, model: pick.model, reason, reservedUnits: { ...est.estUnits } });
    }
    return out;
  }

  /**
   * The router's pick for a step now, as routePlan would have made it: the step's own hold and the
   * holds of the steps routed after it are left out, a verify step excludes its build's provider,
   * and an owner's choice stands while that provider can still take the step.
   */
  /**
   * Records the step's limit-error event exactly as dispatchPlan does (same idemKey, holds dropped
   * first, so the ledger's lowering reads the same numbers and dispatchPlan's later record is a
   * duplicate), then marks the provider's pools full until the parsed reset.
   */
  private limitLearner(planId: string, now: string): (step: RoutedStep, resetAt: string | undefined) => void {
    return (step, resetAt) => {
      this.ledger.release(planId, step.id, {
        ...step.reservedUnits,
        idemKey: `${planId}:${step.id}`,
        at: now,
        provider: step.provider,
        model: step.model,
        stepKind: step.kind,
        source: "limit-error",
      });
      for (const pool of this.ledger.windowsFor(step.provider, step.model, now)) recordLimitReset(this.ledger, pool.poolId, resetAt, now);
    };
  }

  recheckFor(plan: RoutedPlan, now: string, ready: ReadonlySet<string>): (step: RoutedStep) => string | null {
    return (step) => {
      const index = plan.steps.findIndex((s) => s.id === step.id);
      const later = plan.steps.slice(Math.max(0, index)).map((s) => s.id);
      return this.withoutHolds(plan.id, later, () => {
        let pool = this.liveCandidates(now, ready);
        const build = verifiedBuild(plan, step);
        if (build !== undefined) pool = pool.filter((c) => c.providerId !== build.provider);
        const routeStep: RouteStep = { kind: step.kind, private: plan.private || step.private === true, ...estimateStep(step.kind) };
        // What was approved stands for as long as it can still take the step.
        if (step.provider === LOCAL) return null;
        const own = route(routeStep, pool.filter((c) => c.providerId === step.provider), this.cfg, now);
        if ("model" in own) return own.choice;
        const pick = route(routeStep, pool, this.cfg, now);
        return "model" in pick ? pick.choice : null;
      });
    };
  }

  /** Candidates with pools read from the ledger at `now`, holds counted, as routePlan reads them. */
  private liveCandidates(now: string, ready: ReadonlySet<string>): Candidate[] {
    return this.candidates(now, ready).map((c) => ({
      ...c,
      pools: this.ledger.windowsFor(c.providerId, c.model, now).map((p) => ({ kind: p.kind, windows: p.windows })),
    }));
  }

  /** Runs `read` with some of a plan's holds removed, then puts them back. Synchronous, so nothing sees the gap. */
  private withoutHolds<T>(runId: string, stepIds: string[], read: () => T): T {
    const db = this.deps.db;
    db.exec("SAVEPOINT plan_recheck");
    try {
      const drop = db.prepare("DELETE FROM reservation WHERE run_id = ? AND step_id = ?");
      for (const stepId of stepIds) drop.run(runId, stepId);
      return read();
    } finally {
      db.exec("ROLLBACK TO plan_recheck");
      db.exec("RELEASE plan_recheck");
    }
  }
}

/** The build step a routePlan verify step reviews, if this is one. */
function verifiedBuild(plan: RoutedPlan, step: RoutedStep): RoutedStep | undefined {
  if (step.kind !== "review" || step.dependsOn.length !== 1) return undefined;
  const [dep] = step.dependsOn;
  if (step.id !== `${dep}-verify`) return undefined;
  return plan.steps.find((s) => s.id === dep && s.kind === "build");
}
