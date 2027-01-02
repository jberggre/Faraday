// View model for the plan card. Pure: no React, no fetch. Every line the card shows is built here, so the
// tests read the same words the owner reads. Types come from the protocol; the last run is described by shape only.
import type { GuiScope, RoutedPlan, RoutedStep, StepKind } from "@faraday/protocol";

export type PlanState = RoutedPlan["state"];

/** Matches LocalOffer in packages/kernel/src/localOffer.ts. */
export interface LocalOfferShape {
  title: string;
  body: string;
  actions: string[];
}

/** The shape of the daemon's last run record. */
export interface LastRunShape {
  unchecked?: string[];
  status: string;
  reason?: string;
  offer?: LocalOfferShape;
}

export interface PlanStepLine {
  number: number;
  id: string;
  title: string;
  kindLabel: string;
  providerModel: string;
  reason: string;
  estimate: string;
  /** Plain lines for a gui step (apps, hostnames, actions); null for any other step. */
  gui: string[] | null;
  /** What this step's copy of the project did not get, in plain words; null when nothing was held back. */
  leftOut: string | null;
}

export interface PlanButtons {
  edit: boolean;
  remove: boolean;
  approve: boolean;
  reject: boolean;
  retry: boolean;
}

export interface PlanCardView {
  task: string;
  stateLabel: string;
  banner: string | null;
  droppedVerify: string | null;
  lines: PlanStepLine[];
  buttons: PlanButtons;
  lastRun: string | null;
  offer: LocalOfferShape | null;
}

export const UNTRUSTED_BANNER = "This task came from outside text; check the allowed sites";

const KIND_LABELS: Record<StepKind, string> = {
  research: "Research",
  plan: "Planning",
  build: "Building",
  review: "Review",
  vision: "Looking at images",
  art: "Design",
  web: "Web lookup",
  email: "Email",
  gui: "Using apps",
  chat: "Chat",
};

const ACTION_LABELS: Record<GuiScope["actions"][number], string> = {
  read: "read pages",
  navigate: "open pages",
  type: "type text",
  click: "click buttons",
};

const STATE_LABELS: Record<PlanState, string> = {
  proposed: "Waiting for your approval",
  approved: "Approved, starting",
  rejected: "Cancelled",
  running: "Running",
  done: "Done",
  failed: "Failed",
};

/** The plan's state in plain words. */
export function stateLabel(state: PlanState): string {
  return STATE_LABELS[state];
}

/** The kind of a step in plain words. */
export function kindLabel(kind: StepKind): string {
  return KIND_LABELS[kind];
}

/** Turns the route's estimate ("N requests, about Ns") into plain words. Text it cannot read is not shown raw. */
export function plainEstimate(raw: string): string {
  const match = /^(\d+) requests?, about (\d+)s$/.exec(raw.trim());
  if (!match) return "time not known";
  const requests = Number(match[1]);
  const seconds = Number(match[2]);
  const count = `${requests} ${requests === 1 ? "request" : "requests"}`;
  if (seconds >= 60) {
    const minutes = Math.round(seconds / 60);
    return `${count}, about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  return `${count}, about ${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

/** Plain lines for a gui step: the apps, the exact hostnames and what the step may do. Null when not a gui step. */
export function guiDetails(step: RoutedStep): string[] | null {
  if (!step.gui) return null;
  const apps = step.gui.apps.length > 0 ? step.gui.apps.join(", ") : "no app named";
  const hosts = step.gui.hostnames.length > 0 ? step.gui.hostnames.join(", ") : "no site named";
  const actions = step.gui.actions.length > 0 ? step.gui.actions.map((a) => ACTION_LABELS[a]).join(", ") : "nothing allowed";
  return [`Apps: ${apps}`, `Sites: ${hosts}`, `Allowed: ${actions}`];
}

function leftOutLine(files: string[] | undefined): string | null {
  if (!files?.length) return null;
  const more = files.length > 10 ? ` and ${files.length - 10} more` : "";
  return `Not sent outside, because they were written from your own files: ${files.slice(0, 10).join(", ")}${more}`;
}

/** One line per step, in plan order. */
export function stepLines(plan: RoutedPlan, unchecked: readonly string[] = []): PlanStepLine[] {
  return plan.steps.map((step, index) => ({
    number: index + 1,
    id: step.id,
    title: step.title,
    kindLabel: kindLabel(step.kind) + (unchecked.some((check) => check === step.id || check.startsWith(`${step.id}-verify`) || plan.steps.some((other) => other.id === check && check.startsWith("job-verify") && other.dependsOn.includes(step.id)))
      ? (step.kind === "build" ? ", done, not checked" : ", no verdict")
      : plan.done?.[step.id] === undefined ? "" : ", done"),
    providerModel: `${step.provider}, ${step.model === "*" ? "default model" : step.model}`,
    reason: step.reason,
    estimate: plainEstimate(step.estimate),
    gui: guiDetails(step),
    leftOut: leftOutLine(plan.leftOut?.[step.id]),
  }));
}

export type StepState = "done" | "now" | "stopped" | "waiting";

/** A step's mark: done, being worked on, where the plan stopped, or not started. Steps with nothing left to wait for run together. */
export function stepState(plan: RoutedPlan, id: string): StepState {
  if (plan.done?.[id] !== undefined) return "done";
  const ready = plan.steps.find((step) => step.id === id)?.dependsOn.every((before) => plan.done?.[before] !== undefined) ?? false;
  if (ready && (plan.state === "running" || plan.state === "approved")) return "now";
  return ready && plan.state === "failed" ? "stopped" : "waiting";
}

/** Who a step is on, in a word or two. */
export function stepWho(provider: string): string {
  const names: Record<string, string> = { local: "This computer", claude: "Claude Code", agy: "Antigravity", codex: "Codex", copilot: "Copilot", opencode: "OpenCode", openrouter: "OpenRouter" };
  return names[provider] ?? provider;
}

/** The one line the chat keeps once a plan is under way. Null while it still needs the owner's yes. */
export function planProgress(plan: RoutedPlan): string | null {
  if (plan.state === "proposed") return null;
  const total = plan.steps.length;
  const next = plan.steps.findIndex((step) => plan.done?.[step.id] === undefined);
  // The tests at the end can fail a plan whose steps are all done.
  if (next < 0) return plan.state === "failed" ? `Failed after all ${total} steps` : `All ${total} steps done`;
  if (plan.state === "running" || plan.state === "approved") return `Step ${next + 1} of ${total}: ${plan.steps[next]!.title}`;
  return `${stateLabel(plan.state)} at step ${next + 1} of ${total}`;
}

/** The banner for a plan whose task came from outside text. Null for the owner's own task. */
export function untrustedBanner(origin: RoutedPlan["origin"]): string | null {
  return origin === "untrusted" ? UNTRUSTED_BANNER : null;
}

/** The note for a verify step that could not be run by a second model. Null when the plan dropped none. */
export function droppedVerifyNote(plan: RoutedPlan): string | null {
  return plan.droppedVerify ? `Not checked by a second model: ${plan.droppedVerify}` : null;
}

/** Whether the UI should keep polling the daemon for this plan state. */
export function shouldPollPlan(state: PlanState): boolean {
  return state === "approved" || state === "running";
}

/** Edit, remove and approve are offered only while proposed; Cancel plan stays available while approved or running. */
export function buttonsFor(state: PlanState, unchecked = false): PlanButtons {
  const proposed = state === "proposed";
  const cancellable = proposed || state === "approved" || state === "running";
  return { edit: proposed, remove: proposed, approve: proposed, reject: cancellable, retry: state === "failed" || state === "rejected" || (state === "done" && unchecked) };
}

/** What the last run did, in plain words. Null when no run has happened. */
export function lastRunText(lastRun: LastRunShape | undefined): string | null {
  if (!lastRun) return null;
  if (lastRun.status === "ran") {
    if (lastRun.unchecked?.length) return `Finished, but not all of it was checked: ${lastRun.reason ?? "a check gave no verdict"}.`;
    return lastRun.reason ? `All steps ran, but ${lastRun.reason}.` : "All steps ran.";
  }
  if (lastRun.status === "needs-reapproval") {
    return `Needs your approval again${lastRun.reason ? `: ${lastRun.reason}` : "."}`;
  }
  if (lastRun.status === "stopped") return `Stopped${lastRun.reason ? `: ${lastRun.reason}` : "."}`;
  return "The last run ended without a clear result.";
}

/** The plain note shown when the daemon answers that plans are off. Null for any other error. */
export function plansOffNote(error: string): string | null {
  return error === "plans are off" ? "Plans are turned off" : null;
}

/** Everything the card shows for one plan. */
export function planCardView(plan: RoutedPlan, lastRun?: LastRunShape): PlanCardView {
  const unchecked = plan.state === "done" ? lastRun?.unchecked ?? [] : [];
  return {
    task: plan.task,
    stateLabel: unchecked.length > 0 ? "Done, not fully checked" : stateLabel(plan.state),
    banner: untrustedBanner(plan.origin),
    droppedVerify: droppedVerifyNote(plan),
    lines: stepLines(plan, unchecked),
    buttons: buttonsFor(plan.state, unchecked.length > 0),
    // While a retry runs, what the run before it came to is out of date.
    lastRun: plan.state === "running" ? null : lastRunText(lastRun),
    offer: lastRun?.offer ?? null,
  };
}
