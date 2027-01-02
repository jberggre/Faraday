// "Get this done for me": a mission or loop offered from a chat, on one card, started only on a yes.
// The card is the only way in: it is asked every time (see KEEPS_AFTER_CHAT) and never from a run nobody watches.

import type { Action } from "@faraday/protocol";
import { clampText } from "@faraday/protocol";
import { kept } from "./remember.ts";
import { parseHours } from "./runnerWait.ts";
import type { ToolDefinition } from "./tools.ts";

export interface MissionInput {
  title: string;
  objective: string;
  /** Set makes it a loop: the same step again until this is true. */
  doneWhen?: string;
  turns: number;
  hours?: string;
}

export function missionFromArgs(args: Record<string, unknown>): MissionInput {
  const objective = kept(args.objective);
  if (!objective) throw new Error('"objective" is required: the result the owner wants.');
  if (objective.length > 2000) throw new Error('"objective" is limited to 2,000 characters.');
  const turns = Number(args.turns ?? 8);
  return {
    title: clampText(kept(args.title) || objective, 80),
    objective,
    doneWhen: kept(args.done_when).slice(0, 500) || undefined,
    turns: Number.isFinite(turns) ? Math.max(1, Math.min(30, Math.floor(turns))) : 8,
    hours: parseHours(args.only_between),
  };
}

/** What the card says, as "Label: value" lines. `who` and `limits` come from the chat the job is offered in. */
export function describeMission(job: MissionInput, where: string, who: string, limits: string): string {
  return [
    `What it does: ${job.objective}`,
    job.doneWhen ? `Repeats until: ${job.doneWhen}` : null,
    `When: starts now, up to ${job.turns} ${job.doneWhen ? "rounds" : "turns"}${job.hours ? `, only between ${job.hours.replace("-", " and ")}` : ""}. Carries on after a restart or a usage limit.`,
    `Where: ${where}`,
    `Who does it: ${who}`,
    `What it may do: ${limits}`,
    "You get: a check-in while it works, and it stops to ask when it needs you.",
  ].filter(Boolean).join("\n");
}

export const missionTool: ToolDefinition = {
  name: "mission",
  description: "Offer to carry out a whole job over many turns while the owner is away. Use when they want something done that takes several steps. done_when: makes it repeat until true. only_between: \"22:00-07:00\".",
  parameters: {
    type: "object",
    required: ["objective"],
    properties: { objective: { type: "string" }, title: { type: "string" }, done_when: { type: "string" }, turns: { type: "integer" }, only_between: { type: "string" } },
  },
  sideEffect: "external",
  action(args, ctx): Action {
    if (!ctx.callbacks.describeMission) throw new Error("Jobs cannot be started from here.");
    const job = missionFromArgs(args);
    return {
      kind: "write",
      tool: "mission",
      summary: `Start a ${job.doneWhen ? "loop" : "mission"}: ${job.title}`,
      preview: { kind: "text", body: ctx.callbacks.describeMission(job) },
      effects: { onlyOnce: true },
      dataClasses: [],
      reversible: true,
      risk: "low",
      ownerAct: false,
    };
  },
  async run(args, ctx) {
    if (!ctx.callbacks.addMission) return { ok: false, output: "Jobs cannot be started from here." };
    return { ok: true, output: ctx.callbacks.addMission(missionFromArgs(args)) };
  },
};
