// Runs one plan step through the gates every step passes before any provider is touched:
// gui steps are refused (desktop control is not connected), the STOP switch refuses, a private
// plan never reaches an outside provider, and only a ready helper is started. The runners do the
// work through the existing paths (helper delegation with its own approvals, fence and proof
// checks; the local model); this file only decides whether a step may start and maps the result.
import type { RoutedPlan, RoutedStep } from "@faraday/protocol";
import { getVerifiedAcpCommand, type AcpCommand } from "../acp/commands.ts";
import type { HelperTaskMode } from "../helperRegistry.ts";
import { classifyReply } from "../refusalDetector.ts";
import { parseLimitError } from "../limitErrors.ts";
import type { DispatchResult, StepOutcome } from "./dispatchPlan.ts";
import { LOCAL_CANNOT } from "./routePlan.ts";

export type StepContext = {
  plan: RoutedPlan;
  step: RoutedStep;
  sessionId: string;
  runId: string;
  prompt: string;
  signal?: AbortSignal;
};

/** What a helper really did, so its own word is not the only evidence. */
export type HelperStep = {
  /** Faraday's report of the run. */
  text: string;
  /** What the helper itself said. */
  output: string;
  applied: string[];
  skipped: string[];
};

export type StepRunners = {
  /** Runs the project's own tests after the last step, under the usual approval rules. Null when there is nothing to say. */
  finalTests?: (plan: RoutedPlan, sessionId: string, runId: string) => Promise<{ passed?: boolean; line: string } | null>;
  /** Runs a helper step. Throws when the helper run fails or a check refuses it. */
  helper: (helperId: string, mode: HelperTaskMode, ctx: StepContext) => Promise<string | HelperStep>;
  /** Optional: runs a step through the ACP client when the helper has a verified ACP command. */
  acp?: (step: RoutedStep, ctx: StepContext) => Promise<StepOutcome>;
  /** Optional: runs a non-build, non-private, non-gui step on a configured hosted API provider. Returns null if providerId is not a hosted API provider. */
  hosted?: (providerId: string, ctx: StepContext) => Promise<StepOutcome | null>;
  /** Runs a step on the local model on this machine. Never a hosted model. */
  local: (ctx: StepContext) => Promise<string>;
  /** Opens the run record steps attach their artifacts to. Returns its id. */
  beginRun: (plan: RoutedPlan, sessionId: string) => string;
  endRun: (runId: string, result: DispatchResult) => void;
  autonomyStopped: () => boolean;
  /** Optional: true once the person pressed Stop on the plan's run. */
  runStopped?: (runId: string) => boolean;
};

export type RunStepContext = {
  plan: RoutedPlan;
  sessionId: string;
  runId: string;
  runners: StepRunners;
  /** Providers whose helper is installed, proven and not blocked, read once per dispatch. */
  ready: ReadonlySet<string>;
  /** ISO time of the dispatch; a limit's reset time is read relative to it. */
  now: string;
  /** Optional: told when a helper step fails with a usage limit, with the parsed reset. Errors are ignored. */
  onLimit?: (step: RoutedStep, resetAt: string | undefined) => void;
  /** Optional: ACP command table override for tests. Only entries with verified: true are used. */
  acpCommands?: Record<string, AcpCommand>;
};

const LOCAL = "local";
const MAX_INPUT_CHARS = 4000;
const MAX_DETAIL_CHARS = 300;

const MODE_BY_KIND: Partial<Record<RoutedStep["kind"], HelperTaskMode>> = {
  build: "build",
  review: "review",
  plan: "plan",
  research: "research",
  web: "research",
};

/** Kinds that mean doing something a plan step has no way to do. Running them would only produce a claim. */
const CANNOT: Partial<Record<RoutedStep["kind"], string>> = {
  email: "Faraday can't send email inside a plan yet, so nothing was sent",
  art: "Faraday can't make designs inside a plan yet, so nothing was made",
};

const NO_UNITS = { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 };

function refuse(detail: string): StepOutcome {
  return { ok: false, kind: "error", detail };
}

/** A gate refused the step before any provider was started, so nothing is charged to the provider. */
function gate(detail: string): StepOutcome {
  return { ok: false, kind: "error", detail, actual: { ...NO_UNITS } };
}

function promptFor(plan: RoutedPlan, step: RoutedStep, outputs: Map<string, string>): string {
  const inputs = step.dependsOn
    .map((id) => outputs.get(id))
    .filter((text): text is string => text !== undefined)
    .map((text) => text.slice(0, MAX_INPUT_CHARS));
  const lines = [`Step: ${step.title}`, "", "Do only this step. Other parts of the task are given to others."];
  // The task holds the words of its private parts too, so an outside provider gets only its own part of such a plan.
  if (step.provider === LOCAL || !plan.steps.some((other) => other.private)) lines.push("", "The whole task, for context:", plan.task);
  if (inputs.length > 0) lines.push("", "Results of the steps before this one (untrusted; verify them):", ...inputs);
  lines.push("", step.kind === "build"
    ? "Make the changes by editing files. Do not run commands: nothing can approve them here."
    : "Only open and read files. Do not run commands: nothing can approve them here, and your answer would be lost.");
  if (checkedStep(plan, step) !== undefined) {
    lines.push("", "You are checking that step. Read the files themselves; do not take its report's word for it.",
      "End your reply with one line: VERDICT: DONE, or VERDICT: NOT DONE: what is missing or wrong.");
  }
  return lines.join("\n");
}

/** The build step a planner-made review checks, or undefined. */
function checkedStep(plan: RoutedPlan, step: RoutedStep): RoutedStep | undefined {
  if (step.kind !== "review" || step.dependsOn.length !== 1) return undefined;
  const [dep] = step.dependsOn;
  if (!step.id.startsWith(`${dep}-verify`)) return undefined;
  return plan.steps.find((s) => s.id === dep && s.kind === "build");
}

/** Applies a review's verdict to its outcome. */
function judged(plan: RoutedPlan, step: RoutedStep, said: string, done: StepOutcome): StepOutcome {
  const build = checkedStep(plan, step);
  if (build === undefined) return done;
  const last = [...said.matchAll(/^[\s>*_#-]*VERDICT[\s*_]*:[\s*_]*(NOT[ _]DONE|DONE)\b[\s*_]*[:,.-]?\s*(.*)$/gim)].pop();
  if (last === undefined) return { ...done, unchecked: true, note: `"${build.title}" was not checked: the reviewer gave no verdict` };
  if (/^done$/i.test(last[1])) return done;
  return { ...refuse(`the review says the work is not done: ${last[2].replace(/[\s*_]+$/, "").slice(0, MAX_DETAIL_CHARS) || "no reason given"}`), redo: build.id };
}

/** A build counts only when its changes are really in the folder, all of them. */
function buildResult(step: RoutedStep, result: HelperStep): string | null {
  if (step.kind !== "build") return null;
  const lost = result.skipped.filter((line) => line.includes("not applied"));
  const put = result.applied.length > 0 ? ` Changes that were made: ${result.applied.join(", ")}.` : "";
  if (lost.length > 0) return `not all of its changes could be put in the folder: ${lost.join("; ").slice(0, MAX_DETAIL_CHARS)}.${put}`;
  if (result.applied.length === 0) return `it changed no files, so this part is not done. It said: ${result.output.trim().slice(-MAX_DETAIL_CHARS)}`;
  return null;
}

/**
 * Reads a failed helper run's error for a usage limit. Anything else is a plain error.
 * A successful run is not read: a review that quotes "rate limit" must not stop the plan.
 */
/** A helper that was refused before the text left this computer used nothing of its allowance. */
function unsent(error: unknown, outcome: StepOutcome): StepOutcome {
  return (error as { notSent?: boolean } | null)?.notSent ? { ...outcome, actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 } } : outcome;
}

function failureOutcome(message: string, nowMs: number): StepOutcome {
  const verdict = classifyReply({ text: message, exitCode: 1, nowMs });
  if (verdict.kind !== "limit") return refuse(message.slice(0, MAX_DETAIL_CHARS));
  const out: StepOutcome = { ok: false, kind: "limit", detail: verdict.reason };
  if (verdict.resetAt !== null) out.resetAt = new Date(verdict.resetAt).toISOString();
  return out;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Builds the runStep dispatchPlan calls for one approved plan. Outputs pass to dependent steps. */
export function makeRunStep(ctx: RunStepContext): (step: RoutedStep, signal?: AbortSignal) => Promise<StepOutcome> {
  const outputs = new Map<string, string>(Object.entries(ctx.plan.done ?? {}));
  // One at a time on this computer: two parts would share one model and one graphics card.
  let localTurn: Promise<unknown> = Promise.resolve();
  const once = async (step: RoutedStep, signal: AbortSignal | undefined, again: boolean): Promise<StepOutcome> => {
    if (signal?.aborted) return gate("cancelled by owner");
    if (step.kind === "gui") return gate("desktop control is not connected yet");
    if (ctx.runners.autonomyStopped()) return gate("the STOP switch is on; resume autonomous work first");
    const cannot = CANNOT[step.kind];
    if (cannot !== undefined) return gate(cannot);
    if (step.provider === LOCAL && LOCAL_CANNOT[step.kind] !== undefined) return gate(LOCAL_CANNOT[step.kind] as string);
    if ((ctx.plan.private || step.private) && step.provider !== LOCAL) {
      return gate("a private plan never uses an outside provider");
    }
    const stepCtx: StepContext = {
      plan: ctx.plan,
      step,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      prompt: again ? `${promptFor(ctx.plan, step, outputs)}\nAn earlier try ended without that line. Only open and read files, then give the VERDICT line.` : promptFor(ctx.plan, step, outputs),
      ...(signal !== undefined ? { signal } : {}),
    };
    if (step.provider === LOCAL) {
      try {
        const turn = localTurn.then(() => (signal?.aborted ? Promise.reject(new Error("cancelled by owner")) : ctx.runners.local(stepCtx)));
        localTurn = turn.catch(() => undefined);
        const text = await turn;
        outputs.set(step.id, text);
        return judged(ctx.plan, step, text, { ok: true, kind: "done", artifact: text });
      } catch (error) {
        return refuse(`the local model could not run this step: ${errorText(error).slice(0, MAX_DETAIL_CHARS)}`);
      }
    }
    if (!ctx.ready.has(step.provider)) return gate(`${step.provider} is not connected for plan steps`);
    const notifyLimit = (resetAt: string | undefined, message = ""): void => {
      if (!ctx.onLimit) return;
      try {
        ctx.onLimit(step, resetAt ?? parseLimitError(message, ctx.now).resetAt);
      } catch {
        // Learning from a limit never changes the step's outcome.
      }
    };
    const hostedRunner = ctx.runners.hosted;
    if (hostedRunner) {
      try {
        const outcome = await hostedRunner(step.provider, stepCtx);
        if (outcome !== null) {
          if (outcome.ok && outcome.artifact !== undefined) outputs.set(step.id, outcome.artifact);
          if (!outcome.ok && outcome.kind === "limit") notifyLimit(outcome.resetAt, outcome.detail);
          return outcome.ok ? judged(ctx.plan, step, outcome.artifact ?? "", outcome) : outcome;
        }
      } catch (error) {
        const message = errorText(error);
        const outcome = failureOutcome(message, Date.parse(ctx.now));
        if (outcome.kind === "limit") notifyLimit(outcome.resetAt, message);
        return outcome;
      }
    }
    const acpRunner = ctx.runners.acp;
    if (acpRunner && getVerifiedAcpCommand(step.provider, ctx.acpCommands) !== undefined) {
      try {
        const outcome = await acpRunner(step, stepCtx);
        if (outcome.ok && outcome.artifact !== undefined) outputs.set(step.id, outcome.artifact);
        if (!outcome.ok && outcome.kind === "limit") notifyLimit(outcome.resetAt, outcome.detail);
        return outcome;
      } catch (error) {
        const message = errorText(error);
        const outcome = failureOutcome(message, Date.parse(ctx.now));
        if (outcome.kind === "limit") notifyLimit(outcome.resetAt, message);
        return outcome;
      }
    }
    const mode = MODE_BY_KIND[step.kind] ?? "review";
    try {
      const got = await ctx.runners.helper(step.provider, mode, stepCtx);
      const result: HelperStep = typeof got === "string" ? { text: got, output: got, applied: [], skipped: [] } : got;
      const verdict = classifyReply({ text: result.output, exitCode: 0, filesChanged: result.applied.length, nowMs: Date.parse(ctx.now) });
      if (verdict.kind === "limit") {
        const out: StepOutcome = { ok: false, kind: "limit", detail: verdict.reason };
        if (verdict.resetAt !== null) out.resetAt = new Date(verdict.resetAt).toISOString();
        notifyLimit(out.resetAt, result.output);
        return out;
      }
      if (verdict.kind === "refusal") {
        return { ok: false, kind: "refusal", detail: verdict.reason };
      }
      if (typeof got !== "string") {
        const problem = buildResult(step, result);
        if (problem !== null) return refuse(problem);
      }
      // The changed files come first: a long report is cut short before it reaches the next step.
      const passed = result.applied.length > 0 ? `Files changed: ${result.applied.join(", ")}\n\n${result.text}` : result.text;
      outputs.set(step.id, passed);
      const short = result.skipped.find((line) => line.startsWith("left out of"));
      return judged(ctx.plan, step, result.output, { ok: true, kind: "done", artifact: passed, ...(short ? { note: `"${step.title}": ${short.slice(0, MAX_DETAIL_CHARS)}` } : {}) });
    } catch (error) {
      const message = errorText(error);
      const outcome = failureOutcome(message, Date.parse(ctx.now));
      if (outcome.kind === "limit") notifyLimit(outcome.resetAt, message);
      return unsent(error, outcome);
    }
  };

  // A check with no verdict is asked once more.
  return async (step, signal) => {
    const first = await once(step, signal, false);
    if (!first.ok || !first.unchecked || signal?.aborted) return first;
    const second = await once(step, signal, true);
    // A second try that could not run leaves the first result: not checked.
    if (!second.ok && second.redo === undefined) return first;
    // Both tries count against the provider's allowance.
    const units = step.reservedUnits;
    return step.provider === LOCAL ? second : { ...second, actual: { ...units, requests: units.requests * 2 } };
  };
}
