import type { RunRecord, SessionRecord } from "@faraday/protocol";

/** A chat in this project that nothing has been said in yet. */
export function emptySession(sessions: readonly SessionRecord[], runs: readonly RunRecord[], workspaceId: string): SessionRecord | undefined {
  return sessions.find((s) => s.workspaceId === workspaceId && s.title === "New session" && !s.lastMessage && !runs.some((run) => run.sessionId === s.id));
}
