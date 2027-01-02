// The reviews the planner adds to a plan: what each one checks, who may do it, and what its last line says.
import type { PlanStep, RoutedPlan, RoutedStep } from "@faraday/protocol";

/** One review of everything the plan built. */
export const JOB_REVIEW = "job-verify";

/** The build steps a planner-made review checks; empty for any other step. */
export function reviewedBuilds<T extends PlanStep>(steps: readonly T[], step: PlanStep): T[] {
  if (step.kind !== "review") return [];
  const builds = steps.filter((other) => other.kind === "build" && step.dependsOn.includes(other.id));
  if (step.id === JOB_REVIEW || step.id.startsWith(`${JOB_REVIEW}-`)) return builds;
  const [dep] = step.dependsOn;
  return step.dependsOn.length === 1 && step.id.startsWith(`${dep}-verify`) ? builds : [];
}

/**
 * Who may review, best first: a provider that built none of it, then one that did not build the last part.
 * A provider never reviews a job it built alone.
 */
export function reviewPools<T extends { providerId: string }>(candidates: T[], builders: string[]): T[][] {
  const none = candidates.filter((c) => !builders.includes(c.providerId));
  const notLast = candidates.filter((c) => c.providerId !== builders.at(-1));
  return notLast.length > none.length ? [none, notLast] : [none];
}

/** The review's last word. Null when it gave none. */
export function readJudgement(said: string, covered: readonly RoutedStep[]): { done: boolean; redo?: string; reason: string } | null {
  const last = [...said.matchAll(/^[\s>*_#-]*VERDICT[\s*_]*:[\s*_]*(NOT[ _]DONE|DONE)\b[\s*_]*[:,.-]?\s*(.*)$/gim)].pop();
  if (last === undefined) return null;
  if (/^done$/i.test(last[1])) return { done: true, reason: "" };
  const rest = last[2].replace(/[\s*_]+$/, "");
  const named = /^[<[(`]*([\w-]+)[>\])`]*\s*(?:[:,-]\s*(.*))?$/.exec(rest);
  const part = covered.find((step) => step.id === named?.[1]);
  return { done: false, redo: (part ?? covered.at(-1))?.id, reason: part ? (named?.[2] ?? "") : rest };
}

/** What a reviewer is told to end with. */
export function verdictRequest(covered: readonly RoutedStep[], wholeJob: boolean): string {
  if (!wholeJob) return "End your reply with one line: VERDICT: DONE, or VERDICT: NOT DONE: what is missing or wrong.";
  return `The parts are ${covered.map((step) => `${step.id} (${step.title})`).join(", ")}.\nEnd your reply with one line: VERDICT: DONE, or VERDICT: NOT DONE <part id>: <reason>.`;
}

/** Takes a review out of the steps that only waited for it, so it can be removed. Null when `id` is no review. */
export function withoutReview(plan: RoutedPlan, id: string): RoutedStep[] | null {
  const review = plan.steps.find((step) => step.id === id);
  if (review === undefined || reviewedBuilds(plan.steps, review).length === 0) return null;
  return plan.steps.filter((step) => step.id !== id).map((step) => (step.dependsOn.includes(id) ? { ...step, dependsOn: step.dependsOn.filter((dep) => dep !== id) } : step));
}
