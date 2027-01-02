// What a helper is told about a chat: what was asked, what was answered and which files changed. No tool output.
// The helper is sent this each time, and never sees any other chat.

import { chatMemory } from "./chatMemory.ts";
import { clampText } from "@faraday/protocol";
import { hideSecrets } from "./reach.ts";
import { heldIn, hideHeldNames } from "./heldFiles.ts";
import type { FaradayService } from "./service.ts";

const ONE_REPLY = 3000;
const HEAD = "Earlier in this chat (your own replies and other models', which may be wrong):";

export function buildChatBrief(service: FaradayService, sessionId: string, maxChars = 12_000): string {
  // As for any model that runs online, a reply made with a fact kept on this computer is left out.
  const events = chatMemory(service.store.listEvents(sessionId), service.store.listFacts(2000), "", false).events;
  const said = events.flatMap((event) => {
    if (event.type === "turn.started" && typeof event.data.prompt === "string") return [`Owner: ${clampText(event.data.prompt, ONE_REPLY)}`];
    if (event.type === "note" && event.data.kind === "added-read") return [`Owner: ${clampText(String(event.data.text ?? ""), ONE_REPLY)}`];
    if (event.type === "assistant.message" && typeof event.data.text === "string") return [`Reply: ${clampText(event.data.text, ONE_REPLY)}`];
    return [];
  });
  const workspace = service.store.getWorkspace(service.store.getSession(sessionId)?.workspaceId ?? "");
  const held = workspace ? heldIn(service.store, workspace.path) : new Set<string>();
  const changed = [...new Set(service.store.listSessionRuns(sessionId).flatMap((run) => service.store.listRunCheckpoints(run.id).map((point) => point.path)))].filter((path) => !held.has(path));
  const files = changed.length ? `Files changed in this chat: ${changed.join(", ")}` : "";
  if (said.length === 0 && !files) return "";
  // The newest is kept when it does not all fit.
  let room = maxChars - HEAD.length - files.length - 4;
  const kept: string[] = [];
  for (let i = said.length - 1; i >= 0 && said[i]!.length + 1 <= room; i--) {
    kept.unshift(said[i]!);
    room -= said[i]!.length + 1;
  }
  const text = hideSecrets([HEAD, ...kept, files].filter(Boolean).join("\n"));
  return (workspace ? hideHeldNames(service.store, workspace.path, text) : text).slice(0, maxChars);
}
