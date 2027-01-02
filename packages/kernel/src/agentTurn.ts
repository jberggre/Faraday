// One message of a chat whose target is an agent app, such as Claude Code. It goes the way every helper run goes,
// with the chat's brief, after the owner's yes to using that app in this chat.

import type { Action, ApprovalDecision, PickedTarget, PolicyVerdict, RunRequest } from "@faraday/protocol";
import { buildChatBrief } from "./chatBrief.ts";
import { maySendTyped, screenPerson } from "./askWords.ts";
import { TargetUnavailableError } from "./chatTarget.ts";
import { checkOutbound, policyOf } from "./fenceFloor.ts";
import { handoffBarred, HANDOFF_HELPERS } from "./handoff.ts";
import { dataFiles } from "./helperCopy.ts";
import { heldPresent } from "./heldFiles.ts";
import { heldRefusal } from "./helperAllowance.ts";
import { PERSONAL_MARK } from "./reach.ts";
import { staysLocal } from "./reachRun.ts";
import { DEFAULT_SESSION_TITLE, deriveSessionTitle } from "./sessionTitle.ts";
import { RequestError } from "./setup/controller.ts";
import type { FaradayService } from "./service.ts";
import type { TurnHandle } from "./serviceTypes.ts";

const TIMEOUT_MS = 15 * 60_000;
const APPROVED = "handoff-approved";

type Approver = (action: Action, verdict: PolicyVerdict) => Promise<ApprovalDecision>;

export function runAgentTurn(service: FaradayService, sessionId: string, input: RunRequest, target: PickedTarget, approver?: Approver): TurnHandle {
  const session = service.store.getSession(sessionId);
  const workspace = session && service.store.getWorkspace(session.workspaceId);
  if (!session || !workspace) throw new Error("Session not found.");
  const text = input.text.trim();
  if (!text) throw new Error("Type a request first.");
  const nothing = (why: string) => new RequestError(409, `${why} Nothing was sent.`);
  if (service.autonomyState().stopped) throw nothing("STOP is on.");
  const barred = handoffBarred(service, sessionId, workspace) ?? (staysLocal(service.store, sessionId) ? "This chat stays on this computer." : null);
  if (barred) throw nothing(barred);
  if (input.attachments?.length) throw nothing("Attached files only go to a model on this computer.");
  const helper = service.connections.listHelpers().find((h) => h.id === target.provider);
  if (!helper?.canDelegate) {
    throw new TargetUnavailableError(target, `${helper?.name ?? target.provider} is not ${helper?.installed ? "checked" : "installed"}. Set it up on the Connect page, or pick another model.`);
  }
  const held = heldRefusal(service.dataDir, helper.id, helper.name, undefined, target.model);
  if (held) throw new TargetUnavailableError(target, held);
  const brief = buildChatBrief(service, sessionId);
  const prompt = brief ? `${brief}\n\nThe owner now asks:\n${text}` : text;
  if (prompt.includes(PERSONAL_MARK)) throw nothing("That text comes from your own files.");
  // Read before this message is stored, so it holds the earlier ones only.
  const earlier = service.store.listEvents(sessionId).flatMap((event) =>
    event.type === "turn.started" ? [String(event.data.prompt ?? "")] : event.type === "note" && event.data.kind === "added-read" ? [String(event.data.text ?? "")] : [],
  );
  const mode = input.mode === "build" || input.mode === "plan" || input.mode === "research" ? input.mode : "review";
  const changes = mode === "build";

  if (session.title === DEFAULT_SESSION_TITLE && session.lastMessage === undefined) service.store.updateSession(sessionId, { title: deriveSessionTitle(text) });

  /** The owner's yes to this app in this chat. One given for reading does not cover changing files. */
  const agreed = async (runId: string): Promise<void> => {
    const policy = policyOf(service.config.config.privacy);
    // Text that will be blocked is not asked about: the run stops at the check just after this.
    if (checkOutbound(policy, { text: prompt, work: true }).blocked) return;
    const given = service.store.listEvents(sessionId).some((e) => e.type === "note" && e.data.kind === APPROVED && e.data.provider === helper.id && (!changes || e.data.changes === true));
    if (!given) {
      const plan = HANDOFF_HELPERS.find((h) => h.id === helper.id)?.plan ?? "that provider's limits";
      const mine = heldPresent(service.store, workspace.path);
      const own = mine.length ? ` Files written from your own files are left out: ${mine.slice(0, 20).join(", ")}${mine.length > 20 ? ` and ${mine.length - 20} more` : ""}.` : "";
      const left = dataFiles(workspace.path, policy).filter((file) => !mine.includes(file));
      const records = left.length ? ` Records and documents are left out: ${left.slice(0, 20).join(", ")}${left.length > 20 ? ` and ${left.length - 20} more` : ""}.` : "";
      const action: Action = {
        kind: "network",
        tool: "handoff",
        summary: `Send this chat to ${helper.name} (${target.model})`,
        preview: { kind: "text", body: `${helper.name} gets this text and a copy of the project folder${changes ? ", and may change files. Changes can be undone" : ", to read only"}.${records}${own}\nA yes covers this chat.\n\n${prompt}` },
        effects: { hosts: [helper.name], onlyOnce: true },
        dataClasses: [],
        reversible: false,
        risk: "medium",
        ownerAct: true,
        args: { helperId: helper.id },
      };
      const verdict: PolicyVerdict = { verdict: "ask", code: "handoff", reason: `This uses ${plan}.`, alternative: "Pick a model on this computer." };
      if (!(await service.runControl.proposeApproval(action, verdict, sessionId, runId, approver))) throw new Error(`You did not approve sending this to ${helper.name}. Nothing was sent.`);
      service.emitEvent(sessionId, runId, "note", { kind: APPROVED, provider: helper.id, changes, text: `You allowed ${helper.name} in this chat.` });
    }
    // What was typed earlier goes along, so it is screened like what is typed now.
    for (const typed of earlier.filter((line) => screenPerson(policy, line).kind !== "send")) {
      const kept = await maySendTyped(service.runControl, { policy, to: [helper.name], sessionId, runId, canAsk: helper.id !== "opencode", text: typed });
      if (kept) throw new Error(`Privacy checks blocked this: ${kept}`);
    }
  };

  let runId = "";
  // Sent on in small batches, so a long reply is not thousands of events.
  let pending = "";
  let timer: NodeJS.Timeout | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (pending && !service.runControl.runCancellation(runId).controller.signal.aborted) {
      service.emitEvent(sessionId, runId, "assistant.delta", { text: pending, model: target.model, provider: helper.id, kind: "hosted" });
    }
    pending = "";
  };
  const hear = (_id: string, delta: string) => {
    pending += delta;
    if (pending.length > 500) flush();
    else timer ??= setTimeout(flush, 80);
  };
  const settle = (status: "done" | "failed" | "cancelled", reply: string, error?: string) => {
    service.runControl.clearRun(runId);
    service.runControl.resolveRunWaiters({ runId, sessionId, status, text: reply, ...(error ? { error } : {}) });
  };
  const run = service.subagents.delegateDirect({
    workspaceId: workspace.id,
    helperId: helper.id,
    prompt,
    asked: text,
    model: target.model,
    mode,
    sessionId,
    canAsk: true,
    timeoutMs: TIMEOUT_MS,
    before: agreed,
    onDelta: hear,
    onStart: (id) => {
      runId = id;
      return service.runControl.runCancellation(id).controller.signal;
    },
  });
  run.finally(() => {
    clearTimeout(timer);
    pending = "";
  }).then(
    (done) => settle("done", done.result),
    // The run shows its own failure in the chat.
    (error) => settle(service.store.getRun(runId)?.status === "cancelled" ? "cancelled" : "failed", "", error instanceof Error ? error.message : String(error)),
  );
  return { runId, sessionId };
}
