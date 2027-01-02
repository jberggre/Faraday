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
import { cardFor } from "./routePlan.ts";
import type { NextTarget, Tried } from "../fleet/nextTarget.ts";
import { JOB_REVIEW, readJudgement, reviewedBuilds, verdictRequest } from "./verify.ts";

export type StepContext = {
  plan: RoutedPlan;
  step: RoutedStep;
  sessionId: string;
  runId: string;
  prompt: string;
  signal?: AbortSignal;
  /** An earlier step it needs read something of the owner's. */
  held?: boolean;
  /** For a part on this computer: how to ask, at any moment, which files it has written that must stay here. */
  writing?: (written: () => string[]) => void;
  /** For an outside part: the files its copy of the project must not hold. */
  keepOut?: () => ReadonlySet<string>;
  /** Told which of those the copy really left out. */
  leftOut?: (files: string[]) => void;
};

/** What a helper really did, so its own word is not the only evidence. */
export type HelperStep = {
  /** Faraday's report of the run. */
  text: string;
  /** What the helper itself said. */
  output: string;
  applied: string[];
  skipped: string[];
  /** What the helper said it used, when it says. */
  usage?: { model?: string; tokensIn?: number; tokensOut?: number };
  /** The run itself finished well, so nothing in its reply is read as a usage limit. */
  succeeded?: boolean;
};

/** What a model on this computer did in a build or web step. */
export type LocalStep = {
  text: string;
  /** Files it changed, which undoing the plan puts back. */
  applied: string[];
  /** It ran commands, whose changes are not tracked. */
  commands?: boolean;
  childRunIds: string[];
  staysLocal: boolean;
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
  local: (ctx: StepContext) => Promise<string | LocalStep>;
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
  /** The project's own tests, run before the review of a finished job. Null when there is nothing to say. */
  tests?: () => Promise<{ passed?: boolean; line: string } | null>;
  /** Chooses a card step's line as it starts, and again when it fails. */
  mover?: StepMover;
  /** Why a plan that was approved without asking may not go on by itself, or null. */
  stillAlone?: () => string | null;
  /** Keeps a note, with the plan, of files that must stay out of later outside copies. */
  onHeld?: (files: string[]) => void;
  /** Keeps a note of what an outside part's copy left out, for its card. */
  onLeftOut?: (step: RoutedStep, files: string[]) => void;
  /** Optional: ACP command table override for tests. Only entries with verified: true are used. */
  acpCommands?: Record<string, AcpCommand>;
};

/** The card's side of running a plan: which line takes a step now, and what is remembered about it. */
export type StepMover = {
  /** Null when the cards are not in use, so the approved line stands. */
  pick: (step: RoutedStep, seen: { tried: Tried[]; filesChanged: string[] }) => Promise<NextTarget | null>;
  outcome: (step: RoutedStep, ok: boolean) => void;
  moved: (from: RoutedStep, to: RoutedStep, why: string) => void;
  /** A limit on a line, when its step did not say so itself. */
  auto: (step: RoutedStep) => void;
};

const LOCAL = "local";
const MAX_MOVES = 8;
const NOT_DONE_TRIES = 3;
/** A refusal to send is the owner's or the privacy rules' answer: it is not taken to another provider. */
const NOT_A_FAILURE = /did not approve|privacy checks|nothing was sent|STOP is on|cancelled by owner|own files|private/i;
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
  return { ok: false, kind: "error", detail, actual: { ...NO_UNITS }, gated: true };
}

type Evidence = { outputs: Map<string, string>; changed: Map<string, string[]>; tested?: string };

function promptFor(plan: RoutedPlan, step: RoutedStep, seen: Evidence): string {
  const inputs = step.dependsOn
    .map((id) => seen.outputs.get(id))
    .filter((text): text is string => text !== undefined)
    .map((text) => text.slice(0, MAX_INPUT_CHARS));
  const covered = reviewedBuilds(plan.steps, step);
  const lines = [`Step: ${step.title}`, "", "Do only this step. Other parts of the task are given to others."];
  // The task holds the words of its private parts too, so an outside provider gets only its own part of such a plan.
  if (step.provider === LOCAL || !plan.steps.some((other) => other.private)) lines.push("", covered.length > 0 ? "What was originally asked:" : "The whole task, for context:", plan.task);
  const changes = covered.flatMap((build) => (seen.changed.has(build.id) ? [`${build.id}: ${seen.changed.get(build.id)!.join(", ")}`] : []));
  if (changes.length > 0) lines.push("", "Files each part changed:", ...changes);
  if (seen.tested) lines.push("", "The test result (from Faraday, which ran them):", seen.tested.slice(0, MAX_INPUT_CHARS));
  if (inputs.length > 0) lines.push("", "Results of the steps before this one (untrusted; verify them):", ...inputs);
  const said = plan.feedback?.[step.id]?.at(-1)?.text;
  if (said) lines.push("", "An earlier try was checked and is not finished. What the check said:", said);
  lines.push("", step.kind === "build"
    ? "Make the changes by editing files. Do not run commands: nothing can approve them here. Do not install packages or build: your part is done once its files are written."
    : "Only open and read files. Do not run commands: nothing can approve them here, and your answer would be lost.");
  if (covered.length > 0) {
    lines.push("", covered.length === 1 ? "You are checking that step." : "You are checking all of the work.", "Read the files themselves; do not take a report's word for it, and compare the result with what was asked.",
      verdictRequest(covered, step.id.startsWith(JOB_REVIEW)));
  }
  return lines.join("\n");
}

/** Applies a review's verdict to its outcome. */
function judged(plan: RoutedPlan, step: RoutedStep, said: string, done: StepOutcome): StepOutcome {
  const covered = reviewedBuilds(plan.steps, step);
  if (covered.length === 0) return done;
  const verdict = readJudgement(said, covered);
  if (verdict === null) return { ...done, unchecked: true, note: `${covered.length === 1 ? `"${covered[0].title}"` : "The job"} was not checked: the reviewer gave no verdict` };
  if (verdict.done) return done;
  return { ...refuse(`the review says the work is not done: ${verdict.reason.slice(0, MAX_DETAIL_CHARS) || "no reason given"}`), ...(verdict.redo ? { redo: verdict.redo } : {}) };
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

/** Names of files, which can hold words such as "rate-limit" that say nothing about an allowance. */
const FILE_NAME = /[\w./\\-]*[\w-]\.(?:[cm]?[jt]sx?|json|md|py|rs|go|java|rb|css|html|ya?ml|toml|txt|sh|sql)\b/gi;

/**
 * Reads a failed helper run for a usage limit. Anything else is a plain error. A run that names its own error
 * words (`limitText`) is judged by those alone, and one refused before anything was sent is never a limit.
 */
/** A helper that was refused before the text left this computer used nothing of its allowance. */
function unsent(error: unknown, outcome: StepOutcome): StepOutcome {
  return (error as { notSent?: boolean } | null)?.notSent ? { ...outcome, actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 } } : outcome;
}

function failureOutcome(error: unknown, nowMs: number): { outcome: StepOutcome; said: string } {
  const message = errorText(error);
  const from = error as { limitText?: string; notSent?: boolean } | null;
  const said = from?.notSent ? "" : (from?.limitText ?? message).replace(FILE_NAME, " ");
  const verdict = classifyReply({ text: said, exitCode: 1, nowMs });
  if (verdict.kind !== "limit") return { outcome: refuse(message.slice(0, MAX_DETAIL_CHARS)), said };
  const outcome: StepOutcome = { ok: false, kind: "limit", detail: verdict.reason };
  if (verdict.resetAt !== null) outcome.resetAt = new Date(verdict.resetAt).toISOString();
  return { outcome, said };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Builds the runStep dispatchPlan calls for one approved plan. Outputs pass to dependent steps. */
export function makeRunStep(ctx: RunStepContext): (step: RoutedStep, signal?: AbortSignal) => Promise<StepOutcome> {
  const outputs = new Map<string, string>(Object.entries(ctx.plan.done ?? {}));
  const changed = new Map<string, string[]>();
  const builds = ctx.plan.steps.filter((step) => step.kind === "build").length;
  /** Steps whose result holds the owner's own things. */
  const kept = new Set<string>(ctx.plan.heldSteps);
  /** Files such a step wrote, and the steps writing now. */
  const heldFiles = new Set<string>(ctx.plan.heldFiles);
  const writing = new Set<() => string[]>();
  const keepOut = (): ReadonlySet<string> => new Set([...heldFiles, ...[...writing].flatMap((written) => written())]);
  /** Set once such a step failed: the folder may hold that text, so every later step stays here. */
  let allHeld = false;
  // One at a time on this computer: two parts would share one model and one graphics card.
  let localTurn: Promise<unknown> = Promise.resolve();
  const once = async (step: RoutedStep, signal: AbortSignal | undefined, again: boolean, earlier?: { detail: string; files: string[] }): Promise<StepOutcome> => {
    if (signal?.aborted) return gate("cancelled by owner");
    if (step.kind === "gui") return gate("desktop control is not connected yet");
    if (ctx.runners.autonomyStopped()) return gate("the STOP switch is on; resume autonomous work first");
    const alone = ctx.stillAlone?.() ?? null;
    if (alone) return gate(alone);
    const cannot = CANNOT[step.kind];
    if (cannot !== undefined) return gate(cannot);
    if ((ctx.plan.private || step.private) && step.provider !== LOCAL) {
      return gate("a private plan never uses an outside provider");
    }
    // The review of a finished job comes after its tests, and a job whose tests fail is not sent to be reviewed.
    const covered = reviewedBuilds(ctx.plan.steps, step);
    let tested: string | undefined;
    if (ctx.tests && covered.length > 0 && (step.id.startsWith(JOB_REVIEW) || builds === 1)) {
      const result = await ctx.tests();
      if (result?.passed === false) return { ...gate(`not reviewed, because the tests failed. ${result.line}`), redo: covered.at(-1)!.id };
      tested = result?.line;
      if (signal?.aborted) return gate("cancelled by owner");
    }
    const last = earlier ? `\n\nAn earlier try at this part failed: ${earlier.detail}${earlier.files.length ? `\nFiles it changed: ${earlier.files.join(", ")}` : ""}` : "";
    // Names of held files are not given to an outside provider.
    const partial = ctx.plan.partial?.[step.id];
    const names = partial?.files.filter((file) => step.provider === LOCAL || !heldFiles.has(file)) ?? [];
    const resumed = partial ? `\n\nAn earlier try at this part did not finish: ${partial.why}\nWhat it wrote is still in the project${names.length ? `: ${names.join(", ")}` : ""}.\nRead those files first and continue from them. Do not start over.` : "";
    /** A finished part's files are those of all its tries, so a check reads every one. */
    const allFiles = (now: string[]): string[] => [...new Set([...(partial?.files ?? []), ...now])];
    const asked = `${promptFor(ctx.plan, step, { outputs, changed, ...(tested ? { tested } : {}) })}${resumed}${last}`;
    const stepCtx: StepContext = {
      plan: ctx.plan,
      step,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      prompt: again ? `${asked}\nAn earlier try ended without that line. Only open and read files, then give the VERDICT line.` : asked,
      ...(signal !== undefined ? { signal } : {}),
      ...(kept.has(step.id) ? { held: true } : {}),
      keepOut,
      leftOut: (files) => ctx.onLeftOut?.(step, files),
    };
    if (step.provider === LOCAL) {
      let written: (() => string[]) | undefined;
      stepCtx.writing = (now) => {
        written = now;
        writing.add(now);
      };
      try {
        const turn = localTurn.then(async () => {
          if (signal?.aborted) throw new Error("cancelled by owner");
          try {
            return await ctx.runners.local(stepCtx);
          } finally {
            // Noted before the next part can start, also when this one failed.
            const files = written?.() ?? [];
            if (written) writing.delete(written);
            for (const file of files) heldFiles.add(file);
            if (files.length > 0) ctx.onHeld?.(files);
          }
        });
        localTurn = turn.catch(() => undefined);
        const got = await turn;
        if (typeof got === "string") {
          outputs.set(step.id, got);
          return judged(ctx.plan, step, got, { ok: true, kind: "done", artifact: got });
        }
        const failed = step.kind === "build" && got.applied.length === 0 && !got.commands;
        const keepsAll = got.staysLocal && failed;
        if (got.staysLocal) kept.add(step.id);
        if (keepsAll) allHeld = true;
        const ran = { childRunIds: got.childRunIds, ...(got.staysLocal ? { staysLocal: true } : {}), ...(keepsAll ? { keepsAll: true } : {}) };
        if (failed) {
          return { ...refuse(`it changed no files, so this part is not done. It said: ${got.text.trim().slice(-MAX_DETAIL_CHARS)}`), ...ran };
        }
        const applied = allFiles(got.applied);
        const passed = applied.length > 0 ? `Files changed: ${applied.join(", ")}\n\n${got.text}` : got.text;
        outputs.set(step.id, passed);
        if (step.kind === "build" && applied.length > 0) changed.set(step.id, applied);
        const note = got.commands ? { note: `"${step.title}": files changed by its commands can't be undone by Faraday` } : {};
        return judged(ctx.plan, step, got.text, { ok: true, kind: "done", artifact: passed, ...ran, ...note });
      } catch (error) {
        const files = (error as { applied?: string[] } | null)?.applied ?? [];
        const held = (error as { staysLocal?: boolean } | null)?.staysLocal === true;
        if (held) {
          kept.add(step.id);
          allHeld = true;
        }
        return { ...refuse(`the local model could not run this step: ${errorText(error).slice(0, MAX_DETAIL_CHARS)}`), files, applied: files.length, ...(held ? { staysLocal: true, keepsAll: true } : {}) };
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
        const { outcome, said } = failureOutcome(error, Date.parse(ctx.now));
        if (outcome.kind === "limit") notifyLimit(outcome.resetAt, said);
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
        const { outcome, said } = failureOutcome(error, Date.parse(ctx.now));
        if (outcome.kind === "limit") notifyLimit(outcome.resetAt, said);
        return outcome;
      }
    }
    const mode = MODE_BY_KIND[step.kind] ?? "review";
    try {
      const got = await ctx.runners.helper(step.provider, mode, stepCtx);
      const result: HelperStep = typeof got === "string" ? { text: got, output: got, applied: [], skipped: [] } : got;
      const verdict = classifyReply({ text: result.output, exitCode: 0, filesChanged: result.applied.length, nowMs: Date.parse(ctx.now) });
      if (verdict.kind === "limit" && !result.succeeded) {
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
        if (problem !== null) return { ...refuse(problem), applied: result.applied.length, files: result.applied };
      }
      // The changed files come first: a long report is cut short before it reaches the next step.
      const applied = allFiles(result.applied);
      const passed = applied.length > 0 ? `Files changed: ${applied.join(", ")}\n\n${result.text}` : result.text;
      outputs.set(step.id, passed);
      if (step.kind === "build" && applied.length > 0) changed.set(step.id, applied);
      const short = result.skipped.find((line) => line.startsWith("left out of"));
      const { tokensIn, tokensOut } = result.usage ?? {};
      const actual = tokensIn !== undefined ? { requests: 1, tokensIn, tokensOut: tokensOut ?? 0, usd: 0 } : undefined;
      return judged(ctx.plan, step, result.output, { ok: true, kind: "done", artifact: passed, ...(actual ? { actual } : {}), ...(short ? { note: `"${step.title}": ${short.slice(0, MAX_DETAIL_CHARS)}` } : {}) });
    } catch (error) {
      const { outcome, said } = failureOutcome(error, Date.parse(ctx.now));
      if (outcome.kind === "limit") notifyLimit(outcome.resetAt, said);
      const files = (error as { applied?: string[] } | null)?.applied;
      return unsent(error, files?.length ? { ...outcome, applied: files.length, files } : outcome);
    }
  };

  /** Runs a step on the line its card gives now, and moves down the card when that line fails. */
  const routed = async (approved: RoutedStep, signal: AbortSignal | undefined, again: boolean): Promise<StepOutcome> => {
    const mover = ctx.mover;
    if (!mover || approved.via !== "card") return once(approved, signal, again);
    const tried: Tried[] = [];
    // A line a check has sent back too often has had its turns.
    const sentBack = ctx.plan.feedback?.[approved.id] ?? [];
    for (const entry of sentBack) {
      if (sentBack.filter((other) => other.by.provider === entry.by.provider && other.by.model === entry.by.model).length >= NOT_DONE_TRIES) tried.push({ target: entry.by, why: "offline" });
    }
    const files: string[] = [];
    let before = approved;
    let failed: StepOutcome | undefined;
    for (let move = 0; move < MAX_MOVES; move += 1) {
      const held = approved.private === true || ctx.plan.private || allHeld || approved.dependsOn.some((id) => kept.has(id));
      const pick = await mover.pick(held ? { ...approved, private: true } : approved, { tried, filesChanged: files });
      if (pick === null) return once(approved, signal, again);
      let step = approved;
      if (pick.action === "use" || (pick.action === "offer" && approved.target && pick.target.provider === approved.target.provider && pick.target.model === approved.target.model)) {
        const provider = pick.target.provider === "ollama" ? LOCAL : pick.target.provider;
        const model = provider === LOCAL ? LOCAL : pick.target.model;
        step = { ...approved, provider, model, target: pick.target };
      } else {
        const why = failed?.detail ? `${failed.detail}. ${pick.reason}` : pick.reason;
        return failed ? { ...failed, detail: why } : gate(why);
      }
      if (held && step.provider !== LOCAL) return gate("this part works with private information, so it stays on this computer");
      const from = before.target;
      if (from && step.target && (from.provider !== step.target.provider || from.model !== step.target.model)) {
        mover.moved(before, step, failed ? (failed.kind === "limit" ? "it reached its usage limit" : failed.detail ?? "it failed") : pick.reason);
      }
      if (step.provider !== LOCAL && (move > 0 || ctx.plan.alone || step.provider !== approved.provider)) mover.auto(step);
      const asked = failed ? { ...step, title: step.title } : step;
      const outcome = await once(asked, signal, again, failed ? { detail: failed.detail ?? "it did not finish", files } : undefined);
      const result: StepOutcome = { ...outcome, ran: { provider: step.provider, model: step.model } };
      if (outcome.ok) {
        mover.outcome(step, true);
        return result;
      }
      // A check that found work unfinished did its own job; a gate or a refusal is not a failed try.
      if (signal?.aborted || outcome.gated || outcome.redo !== undefined || outcome.kind === "refusal" || NOT_A_FAILURE.test(outcome.detail ?? "")) return result;
      mover.outcome(step, false);
      if (files.length > 0) result.files = [...new Set([...files, ...(result.files ?? [])])];
      if ((outcome.applied ?? 0) > 0 && step.provider !== LOCAL) {
        return { ...result, detail: `${outcome.detail ?? "it did not finish"} Nothing else was started on top of half-finished work.` };
      }
      tried.push({ target: step.target!, why: outcome.kind === "limit" ? "limit" : "failed", role: step.role, ...(outcome.kind === "limit" ? { until: outcome.resetAt ?? new Date(Date.parse(ctx.now) + 30 * 60_000).toISOString() } : {}) });
      files.push(...(outcome.files ?? []));
      before = step;
      failed = result;
    }
    return failed!;
  };

  // A check with no verdict is asked once more.
  return async (planned, signal) => {
    // What needs a result that holds the owner's own things is done on this computer, whatever was approved.
    const needsHeld = allHeld || planned.dependsOn.some((id) => kept.has(id));
    const step = !needsHeld ? planned : planned.provider !== LOCAL ? { ...planned, private: true, ...cardFor(planned.kind, LOCAL, LOCAL), provider: LOCAL, model: LOCAL } : { ...planned, private: true };
    if (needsHeld) kept.add(step.id);
    const first = await routed(step, signal, false);
    if (needsHeld) first.staysLocal = true;
    if (step.provider !== planned.provider) first.actual = { ...NO_UNITS };
    if (!first.ok || !first.unchecked || signal?.aborted) return first;
    const second = await routed(step, signal, true);
    // A second try that could not run leaves the first result: not checked.
    if (!second.ok && second.redo === undefined) return first;
    // Both tries count against the provider's allowance.
    const units = step.reservedUnits;
    const used = first.actual && second.ok && second.actual;
    const both = used
      ? { requests: first.actual!.requests + used.requests, tokensIn: first.actual!.tokensIn + used.tokensIn, tokensOut: first.actual!.tokensOut + used.tokensOut, usd: 0 }
      : { ...units, requests: units.requests * 2 };
    return step.provider === LOCAL ? second : { ...second, actual: both };
  };
}
