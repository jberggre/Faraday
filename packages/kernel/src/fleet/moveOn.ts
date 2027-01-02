// A job that failed moves to the next line of its position's card, by itself where the owner allows it. A model
// the owner picked is never replaced, and nothing online starts for a chat that must stay here.

import type { RoleTarget, RunMode, RunRecord, StepKind, Workspace } from "@faraday/protocol";
import { clampText } from "@faraday/protocol";
import { mayRunAlone, runOrigin } from "../handsOff.ts";
import { handoffBarred, handoffPrompt, handoffSign } from "../handoff.ts";
import { difficultyOf } from "../ledger/pace.ts";
import { LedgerStore } from "../ledger/ledgerStore.ts";
import { openLedger } from "../ledger/openLedger.ts";
import { blockAfterLimit } from "../ledger/usageProbes.ts";
import { parseLimitError } from "../limitErrors.ts";
import { getHelperAdapter } from "../helperRegistry.ts";
import { helperConfinement, isShutIn } from "../orchestrator.ts";
import { hideSecrets } from "../reach.ts";
import { staysLocal } from "../reachRun.ts";
import { classifyReply } from "../refusalDetector.ts";
import type { FaradayService } from "../service.ts";
import { fleetOn, noteAutoRun, noteOutcome, pickTarget, pickView } from "./autoPick.ts";
import type { NextTarget, Tried } from "./nextTarget.ts";
import { roleForKind } from "./team.ts";

export { needsSplit } from "@faraday/protocol";

export interface Failure {
  why: "limit" | "offline" | "failed";
  feedback?: string;
  appliedChanges: number;
  /** When a limit is over, as the provider said. */
  until?: string;
}

export interface Moved {
  /** "done": a later line finished it. "off": nothing moves by itself here. */
  action: "done" | "off" | "stopped" | "offer" | "wait" | "ask";
  reason: string;
}

const KIND: Record<string, StepKind> = { build: "build", plan: "plan", research: "research", review: "review", ask: "chat" };
const MAX_MOVES = 8;
const TIMEOUT_MS = 15 * 60_000;
/** A refusal to send is the owner's or the privacy rules' answer: it is not taken to another provider. */
const NOT_A_FAILURE = /did not approve|privacy checks|nothing was sent|stays on this computer|not handed to|STOP is on/i;

/** Whether a helper's changes may land in the project with nobody asked first. */
function mayChange(service: FaradayService, workspace: Workspace, run: RunRecord): boolean {
  return run.access !== "ask" || mayRunAlone({ workspace: service.store.getWorkspace(workspace.id) ?? workspace, origin: runOrigin(service.store, run.sessionId, run.id), localOnly: false, targets: [], policy: service.config.config.auto }).yes;
}

const nameOf = (service: FaradayService, target: RoleTarget): string =>
  target.provider === "ollama" ? (target.model === "@main" ? service.config.config.models.localModel : target.model) : `${target.provider === "claude" ? "Claude Code" : target.provider === "agy" ? "Antigravity" : getHelperAdapter(target.provider)?.name ?? target.provider} ${target.model}`;

const say = (service: FaradayService, sessionId: string, runId: string, text: string): void => {
  service.emitEvent(sessionId, runId, "note", { kind: "moved", text });
};

const changedBy = (service: FaradayService, runId: string): string[] => [...new Set(service.store.listRunCheckpoints(runId).map((point) => point.path))];

function noteLimit(service: FaradayService, target: RoleTarget, until: string | undefined): void {
  const now = new Date().toISOString();
  const db = openLedger(service.dataDir, now);
  try {
    blockAfterLimit(new LedgerStore(db), target.provider, until, now, undefined, target.model);
  } finally {
    db.close();
  }
}

interface Ended {
  runId: string;
  failure: Failure | null;
  cancelled?: boolean;
}

/** Reads a failed run: what kind of failure, or a reason to stop altogether. */
function failureOf(service: FaradayService, runId: string, target: RoleTarget, error: unknown): Ended {
  const run = service.store.getRun(runId);
  if (run?.status === "cancelled") return { runId, failure: null, cancelled: true };
  if (run?.status === "done") return { runId, failure: null };
  const message = run?.error ?? (error instanceof Error ? error.message : String(error));
  const limitText = (error as { limitText?: string } | null)?.limitText;
  const verdict = target.provider === "ollama" ? null : classifyReply({ text: limitText || message, exitCode: 1, nowMs: Date.now() });
  const why = verdict?.kind === "limit" ? "limit" : /ECONNREFUSED|ECONNRESET|fetch failed|ENOTFOUND/i.test(message) ? "offline" : "failed";
  const until = why === "limit" ? (parseLimitError(limitText || message, new Date().toISOString()).resetAt ?? undefined) : undefined;
  return { runId, failure: { why, feedback: message, appliedChanges: changedBy(service, runId).length, ...(until ? { until } : {}) } };
}

/** Starts the job again on the chosen line and waits for it to end. */
async function attempt(service: FaradayService, sessionId: string, first: RunRecord, target: RoleTarget, again: string[]): Promise<Ended> {
  const mode = first.mode;
  if (target.provider === "ollama" || !isShutIn(target.provider)) {
    const model = target.model === "@main" ? service.config.config.models.localModel : target.model;
    const text = [...again, "", "Finish this job:", first.prompt].join("\n");
    // Full access is typed by the owner for one run, so a later one has Auto.
    const { runId } = service.runControl.startTurn(sessionId, { text, mode, access: first.access === "full" ? "auto" : first.access, route: first.route, target: { provider: target.provider, model } }, { moved: true });
    await service.runControl.waitForRun(runId);
    return failureOf(service, runId, target, undefined);
  }
  const prompt = [handoffPrompt(service, sessionId, first), hideSecrets(again.join("\n"))].join("\n\n");
  let runId = "";
  const settle = (status: RunRecord["status"], text: string, error?: string): void => {
    service.runControl.clearRun(runId);
    service.runControl.resolveRunWaiters({ runId, sessionId, status, text, ...(error ? { error } : {}) });
  };
  try {
    const done = await service.subagents.delegateDirect({
      workspaceId: first.workspaceId,
      helperId: target.provider,
      prompt,
      asked: clampText(first.prompt, 500),
      model: target.model,
      mode: mode === "build" ? "build" : mode === "plan" ? "plan" : mode === "research" ? "research" : "review",
      sessionId,
      canAsk: true,
      timeoutMs: TIMEOUT_MS,
      onStart: (id) => {
        runId = id;
        return service.runControl.runCancellation(id).controller.signal;
      },
    });
    settle("done", done.result);
    return { runId, failure: null };
  } catch (error) {
    if (!runId) throw error;
    const ended = failureOf(service, runId, target, error);
    settle(service.store.getRun(runId)?.status ?? "failed", "", ended.failure?.feedback);
    return ended;
  }
}

export async function moveOn(service: FaradayService, job: { sessionId: string; runId: string }, failure: Failure): Promise<Moved> {
  const { sessionId } = job;
  const first = service.store.getRun(job.runId);
  const workspace = first && service.store.getWorkspace(first.workspaceId);
  if (!first || !workspace) return { action: "off", reason: "That run is gone." };
  const kind = KIND[first.mode as RunMode] ?? "chat";
  let role = roleForKind(kind, service.config.agents);
  if (!fleetOn(service, role)) return { action: "off", reason: "No provider may be used without asking." };

  let target: RoleTarget = { provider: "ollama", model: first.model, level: 1 };
  let runId = first.id;
  let last = failure;
  let passedUp = false;
  const tried: Tried[] = [];
  const files = new Set<string>();
  const stop = (action: Moved["action"], reason: string): Moved => {
    say(service, sessionId, runId, reason);
    return { action, reason };
  };

  for (let move = 0; move < MAX_MOVES; move += 1) {
    noteOutcome(service, kind, target, false);
    changedBy(service, runId).forEach((path) => files.add(path));
    if (last.why === "limit") noteLimit(service, target, last.until);
    if (last.why !== "failed" && last.appliedChanges > 0) {
      return stop("ask", `${nameOf(service, target)} stopped after changing files, so nothing else was started on top of half-finished work. Check the changes, or undo them, and ask again.`);
    }
    if (NOT_A_FAILURE.test(last.feedback ?? "")) return stop("stopped", "Nothing else was started.");
    if (service.autonomyState().stopped) return { action: "stopped", reason: "STOP is on." };
    // The owner has moved on: a new message ends the chain.
    const newest = service.store.listEvents(sessionId).filter((event) => event.type === "turn.started").at(-1)?.runId;
    if (newest !== runId) return { action: "stopped", reason: "The chat has moved on." };

    const resetAt = last.why === "limit" ? { until: last.until ?? new Date(Date.now() + 30 * 60_000).toISOString() } : {};
    tried.push({ target, why: last.why, role: role.id, ...resetAt });
    const failedTargets = new Set(tried.filter((entry) => entry.why === "failed").map((entry) => `${entry.target.provider}/${entry.target.model}`)).size;
    const difficulty = difficultyOf({ kind, task: first.prompt, parts: 1, filesChanged: files.size, touches: [...files], failedTargets });
    const here = first.route === "private" ? "It was sent with This computer only."
      : handoffBarred(service, sessionId, workspace) ?? (staysLocal(service.store, sessionId) ? "This chat stays on this computer."
        : runOrigin(service.store, sessionId, runId) === "untrusted" ? "This chat has read text from outside, so nothing from it goes online by itself." : null);

    const view = await pickView(service);
    let pick: NextTarget = pickTarget(service, view, { role, kind, difficulty, localOnly: here !== null, tried, passedUp });
    if (pick.action === "pass-up") {
      const above = service.config.agents.find((agent) => agent.id === (pick as { to: string }).to);
      if (above) {
        say(service, sessionId, runId, `Passed up from the ${role.name} to the ${above.name}: every line on its card has failed.`);
        role = above;
        passedUp = true;
        pick = pickTarget(service, view, { role, kind, difficulty, localOnly: here !== null, tried, passedUp });
      }
    }
    const note = here ? `${pick.reason} ${here}` : pick.reason;
    if (pick.action === "wait") return stop("wait", `${note} Ask again then.`);
    if (pick.action === "offer") return stop("offer", `${note} Nothing was sent.`);
    if (pick.action !== "use") return stop("ask", note);

    const next = pick.target;
    const agent = isShutIn(next.provider);
    if (next.provider !== "ollama") {
      if (first.mode === "build" && !mayChange(service, workspace, first)) {
        return stop("offer", `${nameOf(service, next)} is next, and it would change files. This project asks before changes, so hand the job over from the card.`);
      }
      if (agent && !(await helperConfinement())) return stop("ask", "The sandbox does not work on this computer, so no helper is run.");
    }
    if (service.store.listRuns(50).some((run) => run.workspaceId === workspace.id && !["done", "failed", "cancelled"].includes(run.status))) {
      return stop("ask", "Another task is running in this project, so nothing else was started.");
    }
    const why = last.why === "limit" ? "it reached its usage limit" : last.why === "offline" ? "it could not be reached" : handoffSign({ status: "failed", error: last.feedback, prompt: "" }) ?? "it failed";
    say(service, sessionId, runId, `Moved from ${nameOf(service, target)} to ${nameOf(service, next)}, because ${why.replace(/\.$/, "").replace(/^It /, "it ")}. ${pick.reason}`);
    noteAutoRun(service, next, sessionId, runId);
    const again = [`An earlier try did not finish: ${clampText(last.feedback ?? why, 600)}`, ...(files.size ? [`Files it changed: ${[...files].join(", ")}`] : [])];
    let ended: Ended;
    try {
      ended = await attempt(service, sessionId, first, next, again);
    } catch (error) {
      return stop("ask", `${nameOf(service, next)} could not be started: ${error instanceof Error ? error.message : String(error)}`);
    }
    runId = ended.runId;
    target = next;
    if (ended.cancelled) return { action: "stopped", reason: "Stopped." };
    if (!ended.failure) {
      noteOutcome(service, kind, target, true);
      return { action: "done", reason: `${nameOf(service, target)} finished it.` };
    }
    last = ended.failure;
  }
  return stop("ask", "Several models have tried this, so Faraday stopped here.");
}

/**
 * Called when a run the owner started, with no model picked, has failed. It moves only a run on this computer that
 * shows the signs of a job too big for its model.
 */
export async function afterRun(service: FaradayService, sessionId: string, runId: string): Promise<void> {
  try {
    const run = service.store.getRun(runId);
    if (!run || run.status !== "failed" || !handoffSign(run)) return;
    const route = service.store.listEvents(sessionId).find((event) => event.runId === runId && event.type === "note" && event.data.kind === "route");
    if (route?.data.modelKind !== "local") return;
    await moveOn(service, { sessionId, runId }, { why: "failed", feedback: run.error, appliedChanges: changedBy(service, runId).length });
  } catch (error) {
    // The service may have closed, or the ledger may not be readable: the failed run already shows.
    console.warn(`the job was not moved on: ${error instanceof Error ? error.message : String(error)}`);
  }
}
