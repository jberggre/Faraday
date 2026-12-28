// What one run takes from the chat so far and from the saved facts.

import type { Fact } from "@faraday/protocol";
import { pickFacts } from "./factPick.ts";

type Event = { type: string; runId?: string; data: Record<string, unknown> };
const LEFT_OUT = "[A reply is left out here: it used something kept on this computer.]";

export function chatMemory<T extends Event>(prior: T[], facts: Fact[], prompt: string, local: boolean): { events: T[]; facts: Fact[]; summarizedBefore: number } {
  const context = prior.filter((event) => event.type === "note" && event.data.kind === "context");
  const previous = [...prior].reverse().find((event) => event.type === "turn.started" && typeof event.data.prompt === "string")?.data.prompt as string | undefined;
  // A reply made with a local-only fact may repeat it, so an online model is not shown that reply.
  const kept = facts.filter((fact) => fact.privacy === "private").map((fact) => fact.text);
  const usedOne = (event: Event): boolean =>
    (event.type === "note" && event.data.kind === "context" && event.data.localFacts === true) ||
    (event.type === "tool.finished" && event.data.name === "memory_search" && kept.some((text) => String(event.data.output ?? "").includes(text)));
  const hidden = new Set(local ? [] : prior.filter(usedOne).map((event) => event.runId));
  const events = hidden.size === 0 ? prior : prior.map((event) => (event.type === "assistant.message" && hidden.has(event.runId) ? { ...event, data: { ...event.data, text: LEFT_OUT } } : event));
  return {
    events,
    facts: pickFacts(facts, prompt, { local, previous }),
    summarizedBefore: Number(context.at(-1)?.data.summarized) || 0,
  };
}
