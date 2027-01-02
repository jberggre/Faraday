// What the Context panel says. Pure: no React, no fetch.
import type { FaradayEvent, RoutedPlan } from "@faraday/protocol";
import { stepState, stepWho, type PlanState } from "../planCardModel.ts";

const FILE_TOOLS = new Set(["fs_read", "fs_read_range", "fs_outline", "fs_patch", "fs_write"]);

export function shortTokens(count: number): string {
  return count < 1000 ? String(count) : `${Math.round(count / 1000)}K`;
}

/** "18K of 64K" from a context note, or null when it holds no sizes. */
export function contextSize(note: Record<string, unknown>): string | null {
  const { estimatedTokens: used, budgetTokens: room } = note;
  return typeof used === "number" && typeof room === "number" ? `${shortTokens(used)} of ${shortTokens(room)}` : null;
}

/** A plan the panel follows: one that still has something ahead of it. */
export function isPlanActive(state: PlanState): boolean {
  return state === "proposed" || state === "approved" || state === "running";
}

export interface CurrentStep {
  id: string;
  number: number;
  total: number;
  title: string;
  who: string;
  /** Done on this computer, in a chat of its own that Faraday can look into. */
  local: boolean;
}

/** The steps being worked on now. There can be more than one. */
export function currentSteps(plan: RoutedPlan): CurrentStep[] {
  return plan.steps.flatMap((step, index) => {
    if (stepState(plan, step.id) !== "now") return [];
    const local = step.provider === "local";
    const model = local && !["*", "@main", "local"].includes(step.model) ? ` (${step.model})` : "";
    return [{ id: step.id, number: index + 1, total: plan.steps.length, title: step.title, who: `${stepWho(step.provider)}${model}`, local }];
  });
}

/** Files attached, read or changed in a chat, each once, the latest first. */
export function filesInUse(events: FaradayEvent[]): string[] {
  const seen: string[] = [];
  for (const event of events) {
    const names: unknown[] = [];
    if (event.type === "turn.started" && Array.isArray(event.data.attachments)) {
      names.push(...(event.data.attachments as Array<{ name?: unknown }>).map((file) => file.name));
    }
    if (event.type === "tool.requested" && FILE_TOOLS.has(String(event.data.name))) {
      names.push((event.data.arguments as { path?: unknown } | undefined)?.path);
    }
    for (const name of names) {
      if (typeof name !== "string" || !name) continue;
      const at = seen.indexOf(name);
      if (at >= 0) seen.splice(at, 1);
      seen.unshift(name);
    }
  }
  return seen;
}

/** The routes, when they do not all come to the same answer. Otherwise there is nothing to tell apart. */
export function routesThatDiffer<T extends { chosen: string }>(routes: T[]): T[] | null {
  return new Set(routes.map((route) => route.chosen)).size > 1 ? routes : null;
}
