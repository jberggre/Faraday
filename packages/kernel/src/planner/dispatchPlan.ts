// Runs an approved plan. Nothing runs unless the stored plan is approved and every step's router
// choice still matches the approval; a changed choice sends the plan back to proposed.
// A limit or refusal stops the plan and returns the local-offer card data; no other provider starts.
// Times are ISO string arguments; nothing here reads the system clock.
import type { RoutedPlan, RoutedStep, Units } from "@faraday/protocol";
import type { LedgerStore, UsageEvent } from "../ledger/ledgerStore.ts";
import { buildLocalOffer, type LocalOffer } from "../localOffer.ts";
import type { ReplyVerdict } from "../refusalDetector.ts";
import type { PlanStore } from "./planStore.ts";
import { cardFor } from "./routePlan.ts";

export type StepOutcome = {
  ok: boolean;
  kind: "done" | "limit" | "refusal" | "error";
  resetAt?: string;
  artifact?: string;
  /** Plain words on why the step ended as it did; part of the reason a stopped plan gives. */
  detail?: string;
  /** Set on a finished step that nothing confirmed. Shown with the result. */
  note?: string;
  /** Set on a review that gave no verdict. The step is not counted as done. */
  unchecked?: boolean;
  /** Set by a review that found an earlier step unfinished, so a retry runs that step again. */
  redo?: string;
  /** Real usage for the step. Without it the step's reserved estimate is recorded as its usage. */
  actual?: Units;
  /** The runs a step on this computer was done in. */
  childRunIds?: string[];
  /** The line that really ran it, when that was chosen as the step started. */
  ran?: { provider: string; model: string };
  /** Changes put in the project before a step that did not finish. */
  applied?: number;
  /** Which files those were. */
  files?: string[];
  /** A gate stopped the step before any model was asked. */
  gated?: boolean;
  /** The step read something of the owner's, so what needs its result stays on this computer. */
  staysLocal?: boolean;
  /** It failed and may have left the owner's text in the folder, so no later step goes outside. */
  keepsAll?: boolean;
};

export type DispatchDeps = {
  store: PlanStore;
  ledger: LedgerStore;
  runStep: (step: RoutedStep, signal?: AbortSignal) => Promise<StepOutcome>;
  /** The provider the router would pick for this step now. `null` means no provider: local. */
  recheck: (step: RoutedStep) => string | null;
  /** Optional: re-routes all steps when pre-flight recheck detects a changed choice. */
  reroute?: (plan: RoutedPlan, now: string) => RoutedStep[];
  /** Optional: aborts a running dispatch, marking the plan rejected and releasing unused holds. */
  signal?: AbortSignal;
};

export type DispatchResult = {
  status: "ran" | "needs-reapproval" | "stopped";
  reason?: string;
  offer?: LocalOffer;
  /** The provider that hit a limit or declined. A retry leaves it out. */
  blocked?: string;
  /** Checks that gave no verdict. They can be run again. */
  unchecked?: string[];
  /** A check said a part is not finished. */
  redo?: string[];
  /** The line about the project's tests, when they failed at the end. */
  testsFailed?: string;
};

const LOCAL = "local";

type Failure = { step: RoutedStep; outcome: StepOutcome };

/** Local-offer card data for a limit or a refusal. Other outcomes carry no offer. */
function offerFor(failure: Failure, now: string): LocalOffer | undefined {
  const { step, outcome } = failure;
  let verdict: ReplyVerdict;
  if (outcome.kind === "limit") {
    verdict = {
      kind: "limit",
      reason: "usage limit reported",
      resetAt: outcome.resetAt === undefined ? null : Date.parse(outcome.resetAt),
    };
  } else if (outcome.kind === "refusal") {
    verdict = { kind: "refusal", reason: "declined" };
  } else {
    return undefined;
  }
  return buildLocalOffer(verdict, step.provider, Date.parse(now)) ?? undefined;
}

/** Runs one step. A thrown error is an error outcome, so the plan can stop cleanly. */
async function runOne(step: RoutedStep, deps: DispatchDeps): Promise<StepOutcome> {
  try {
    return await deps.runStep(step, deps.signal);
  } catch {
    return { ok: false, kind: "error" };
  }
}

/** Cancels the plan: drops holds on uncompleted steps, marks the plan rejected, and says why. */
function cancel(
  plan: RoutedPlan,
  unfinished: RoutedStep[],
  deps: DispatchDeps,
): DispatchResult {
  for (const s of unfinished) deps.ledger.release(plan.id, s.id);
  deps.store.setState(plan.id, "rejected");
  return { status: "stopped", reason: "cancelled by owner" };
}

/** Waits for a batch of step promises, or resolves to null as soon as `signal` aborts. */
function raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
}

/** Releases the step's holds. A step that ran also records its usage under `runId:stepId`. */
function finish(runId: string, step: RoutedStep, outcome: StepOutcome, now: string, ledger: LedgerStore): void {
  const moved = outcome.ran !== undefined && outcome.ran.provider !== step.provider;
  const { provider, model } = outcome.ran ?? step;
  if (provider === LOCAL) {
    ledger.release(runId, step.id);
    return;
  }
  const units = outcome.actual ?? step.reservedUnits;
  const event: UsageEvent = {
    ...units,
    idemKey: moved ? `${runId}:${step.id}:moved` : `${runId}:${step.id}`,
    at: now,
    provider,
    model,
    stepKind: step.kind,
    source: outcome.kind === "limit" ? "limit-error" : "faraday",
  };
  ledger.release(runId, step.id, event);
}

/** Ends the plan early: drops holds on steps that never ran, marks the plan failed, and says why. */
function stop(
  plan: RoutedPlan,
  unfinished: RoutedStep[],
  failure: Failure | undefined,
  now: string,
  deps: DispatchDeps,
  reason: string,
): DispatchResult {
  for (const s of unfinished) deps.ledger.release(plan.id, s.id);
  deps.store.setState(plan.id, "failed");
  const result: DispatchResult = { status: "stopped", reason };
  if (failure !== undefined && (failure.outcome.kind === "limit" || failure.outcome.kind === "refusal")) result.blocked = failure.outcome.ran?.provider ?? failure.step.provider;
  const offer = failure === undefined ? undefined : offerFor(failure, now);
  if (offer !== undefined) result.offer = offer;
  return result;
}

/**
 * Runs the approved plan in dependency order. Steps whose dependencies are done start together, except that writing steps
 * on the same provider take turns.
 * A failed step stops the plan: no later step starts, and no step moves to another provider.
 */
export async function dispatchPlan(planId: string, deps: DispatchDeps, now: string): Promise<DispatchResult> {
  const plan = deps.store.get(planId);
  if (plan === null) return { status: "stopped", reason: `no plan ${planId}` };
  if (plan.state !== "approved") {
    return { status: "stopped", reason: `plan is ${plan.state}; only an approved plan runs` };
  }

  if (deps.signal?.aborted) {
    return cancel(plan, plan.steps, deps);
  }

  let changedReason: string | undefined;
  const fallbackSteps: RoutedStep[] = [];
  const finished = new Set(Object.keys(plan.done ?? {}));
  for (const s of plan.steps) {
    if (finished.has(s.id)) {
      fallbackSteps.push(s);
      continue;
    }
    const choice = deps.recheck(s) ?? LOCAL;
    if (choice !== s.provider) {
      if (changedReason === undefined) {
        changedReason = `${s.title}: approved for ${s.provider}, the router now picks ${choice}`;
      }
      fallbackSteps.push({
        ...s,
        // The old model belonged to the old provider; "*" leaves it to the new one.
        ...cardFor(s.kind, choice, choice === LOCAL ? LOCAL : "*"),
        provider: choice,
        model: choice === LOCAL ? LOCAL : "*",
        reason: choice === LOCAL ? "no provider available; local fallback" : `router now picks ${choice}`,
      });
    } else {
      fallbackSteps.push(s);
    }
  }
  if (changedReason !== undefined) {
    const nextSteps = deps.reroute ? deps.reroute(plan, now) : fallbackSteps;
    deps.store.replaceSteps(planId, nextSteps, "proposed");
    return { status: "needs-reapproval", reason: changedReason };
  }

  deps.store.setState(planId, "running");
  const done = new Set<string>(finished);
  const notes: string[] = [];
  const unchecked: string[] = [];
  const redo: string[] = [];
  let waiting = plan.steps.filter((s) => !done.has(s.id));
  while (waiting.length > 0) {
    if (deps.signal?.aborted) {
      return cancel(plan, waiting, deps);
    }
    const ready = waiting.filter((s) => s.dependsOn.every((d) => done.has(d)));
    if (ready.length === 0) {
      return stop(plan, waiting, undefined, now, deps, "plan steps depend on each other in a loop");
    }
    waiting = waiting.filter((s) => !ready.includes(s));

    const settled = new Map<string, StepOutcome>();
    // Writing steps on the same provider take turns: at once they overwrite each other, or one's finished work is
    // turned away. Different providers still work side by side, and their changes are merged.
    const writing = new Map<string, Promise<unknown>>();
    const inTurn = (s: RoutedStep): Promise<StepOutcome> => {
      if (s.kind !== "build" && s.kind !== "web") return runOne(s, deps);
      const before = writing.get(s.provider);
      const mine = before ? before.then(() => (deps.signal?.aborted ? { ok: false, kind: "error" as const } : runOne(s, deps))) : runOne(s, deps);
      writing.set(s.provider, mine);
      return mine;
    };
    const batch = Promise.all(
      ready.map(async (s) => {
        const outcome = await inTurn(s);
        settled.set(s.id, outcome);
        if (outcome.staysLocal) deps.store.keepLocal(planId, s.id, outcome.keepsAll);
        if (!outcome.ok && outcome.files?.length) deps.store.notePartial(planId, s.id, outcome.detail ?? "it did not finish", outcome.files);
        if (outcome.ok && !outcome.unchecked && !deps.signal?.aborted) {
          deps.store.markDone(planId, s.id, outcome.artifact ?? "");
          const target = outcome.ran ? cardFor(s.kind, outcome.ran.provider, outcome.ran.model).target : s.target;
          if (target) deps.store.noteRan(planId, s.id, target);
        }
        return { step: s, outcome };
      }),
    );
    const results = await raceAbort(batch, deps.signal);
    if (results === null || deps.signal?.aborted) {
      const unfinished: RoutedStep[] = [...waiting];
      for (const s of ready) {
        const outcome = settled.get(s.id);
        if (outcome !== undefined) finish(plan.id, s, outcome, now, deps.ledger);
        else unfinished.push(s);
      }
      return cancel(plan, unfinished, deps);
    }

    let failure: Failure | undefined;
    for (const { step, outcome } of results) {
      finish(plan.id, step, outcome, now, deps.ledger);
      if (outcome.ok) {
        done.add(step.id);
        if (outcome.note) notes.push(outcome.note);
        if (outcome.unchecked) unchecked.push(step.id);
      } else {
        if (outcome.redo) {
          redo.push(outcome.redo);
          const by = deps.store.get(planId)?.ran?.[outcome.redo] ?? plan.steps.find((each) => each.id === outcome.redo)?.target;
          if (by) deps.store.addFeedback(planId, outcome.redo, outcome.detail ?? "the check did not pass", by);
        }
        failure ??= { step, outcome };
      }
    }
    for (const id of redo) deps.store.unmarkDone(planId, id);
    if (failure !== undefined) {
      const others = results.filter((r) => !r.outcome.ok && r.step.id !== failure.step.id).map((r) => `${r.step.title} also failed${r.outcome.detail ? `: ${r.outcome.detail}` : ""}`);
      const reason = [`${failure.step.title} ended with ${failure.outcome.kind}${failure.outcome.detail ? `: ${failure.outcome.detail}` : ""}`, ...others].join(". ");
      return { ...stop(plan, waiting, failure, now, deps, reason), ...(redo.length > 0 ? { redo } : {}) };
    }
  }

  deps.store.setState(planId, "done");
  const builds = plan.steps.filter((s) => s.kind === "build" && !plan.steps.some((r) => r.kind === "review" && r.dependsOn.includes(s.id)));
  for (const s of builds) notes.push(`no second helper checked "${s.title}"`);
  return { status: "ran", ...(notes.length > 0 ? { reason: notes.join("; ") } : {}), ...(unchecked.length > 0 ? { unchecked } : {}) };
}
