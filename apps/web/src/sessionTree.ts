// The chat list: a plan's parts sit folded under the chat that started the plan. Pure, so tests can import it.
import type { Approval, OwnerQuestion, RunRecord, SessionRecord } from "@faraday/protocol";

export interface SessionGroup {
  session: SessionRecord;
  parts: SessionRecord[];
  /** What a folded group must not hide. Empty when all its parts are quiet. */
  notice: string;
}

const OVER = new Set(["done", "failed", "cancelled"]);

/** A part whose chat is not listed under a listed parent stays a chat of its own, so nothing drops out of the list. */
export function groupSessions(
  sessions: SessionRecord[],
  runs: RunRecord[],
  approvals: Approval[],
  questions: OwnerQuestion[],
  stopped = false,
): SessionGroup[] {
  const listed = new Set(sessions.map((s) => s.id));
  const partsOf = new Map<string, SessionRecord[]>();
  for (const s of sessions) {
    if (!s.parentId || !listed.has(s.parentId)) continue;
    const parts = partsOf.get(s.parentId);
    if (parts) parts.push(s);
    else partsOf.set(s.parentId, [s]);
  }
  const asking = new Set([...approvals, ...questions].filter((a) => a.status === "pending").map((a) => a.sessionId));
  const latest = new Map<string, RunRecord>();
  for (const run of runs) {
    const seen = latest.get(run.sessionId);
    if (!seen || run.startedAt >= seen.startedAt) latest.set(run.sessionId, run);
  }
  return sessions
    .filter((s) => !s.parentId || !listed.has(s.parentId))
    .map((session) => {
      const parts = (partsOf.get(session.id) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt);
      let waiting = 0;
      let running = 0;
      let failed = 0;
      for (const part of parts) {
        const run = latest.get(part.id);
        const open = !stopped && run !== undefined && !OVER.has(run.status);
        if (asking.has(part.id) || (open && run.status === "awaiting_approval")) waiting += 1;
        else if (open) running += 1;
        else if (run?.status === "failed") failed += 1;
      }
      const notice = [waiting ? `${waiting} waiting for you` : "", running ? `${running} running` : "", failed ? `${failed} failed` : ""].filter(Boolean).join(", ");
      return { session, parts, notice };
    });
}
