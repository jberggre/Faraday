import type { Approval } from "@faraday/protocol";
import { SHELL_TOOLS } from "@faraday/protocol";
import type { BootstrapState } from "@faraday/protocol";
import { apiPost } from "./api.ts";
import { kindLabel, plainSummary, statusLine } from "./approvalWords.ts";
import type { NotifyFn } from "./types.ts";
import { Badge, Button, Icon, statusTone } from "./ui.tsx";

/** What these save outlives the chat, so the whole text is shown, never behind a scroll bar. */
const KEPT = new Set(["memory_add", "remind", "schedule_task", "mission"]);

/** A job's card is "Label: value" lines, shown as two columns. */
function JobFacts({ body }: { body: string }) {
  return (
    <dl className="fa-job-facts">
      {body.split("\n").map((line) => {
        const at = line.indexOf(": ");
        return (
          <div key={line}>
            <dt>{line.slice(0, at)}</dt>
            <dd>{line.slice(at + 2)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

export function ApprovalCard({
  approvalId,
  state,
  refresh,
  notify,
  reason,
  alternative,
  compact,
}: {
  approvalId: string;
  state: BootstrapState;
  refresh: () => Promise<void>;
  notify: NotifyFn;
  reason?: string;
  alternative?: string;
  compact?: boolean;
}) {
  const approval: Approval | undefined = state.approvals.find((item) => item.id === approvalId);
  if (!approval) return null;
  const pending = approval.status === "pending";
  const workspaceId = state.sessions.find((session) => session.id === approval.sessionId)?.workspaceId;
  const project = state.workspaces.find((workspace) => workspace.id === workspaceId)?.name;
  const decide = async (decision: "once" | "session" | "project" | "deny") => {
    try {
      await apiPost(`/approvals/${approval.id}`, { decision });
      await refresh();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const isJob = approval.action.tool === "mission";
  return (
    <div className={`fa-approval ${pending ? "is-pending" : "is-decided"} ${compact ? "is-compact" : ""}`}>
      <div className="fa-approval-head">
        <span className={`fa-approval-icon ${approval.action.ownerAct ? "is-owner" : ""}`}>
          <Icon name={approval.action.ownerAct ? "key" : "shield"} size={16} />
        </span>
        <div className="fa-approval-title">
          <strong>{plainSummary(approval.action.summary)}</strong>
          <div className="fa-approval-badges">
            <Badge tone={approval.action.ownerAct ? "gold" : statusTone(approval.status)}>
              {approval.action.ownerAct ? "owner act" : approval.status}
            </Badge>
            <Badge tone="neutral">{kindLabel(approval.action.kind)}</Badge>
            {project && <Badge tone="info">Project: {project}</Badge>}
            {approval.action.reversible && <Badge tone="ok">reversible</Badge>}
            {approval.action.risk === "high" && <Badge tone="bad">high risk</Badge>}
          </div>
        </div>
      </div>
      {reason && <p className="fa-approval-reason">{reason}</p>}
      {isJob && approval.action.preview.body ? <JobFacts body={approval.action.preview.body} /> : (!compact || approval.action.tool.startsWith("web_") || approval.action.effects.sendOrKeep) && approval.action.preview.body && (
        <pre className={`fa-preview fa-preview-${approval.action.preview.kind}${KEPT.has(approval.action.tool) ? " fa-preview-whole" : ""}`}>{approval.action.preview.body}</pre>
      )}
      {approval.action.ownerAct && (
        <p className="fa-approval-owner-note">This act belongs to the owner. No grant and no Full access setting can cover it.</p>
      )}
      {pending ? (
        <div className="fa-approval-actions">
          <Button variant="primary" size="sm" onClick={() => void decide("once")}>
            {approval.action.effects.sendOrKeep ? "Send it" : isJob ? "Start it" : "Allow once"}
          </Button>
          {!approval.action.effects.onlyOnce && (
            <>
              <Button variant="subtle" size="sm" onClick={() => void decide("session")}>
                Allow for this session
              </Button>
              {!SHELL_TOOLS.has(approval.action.tool) && (
                <Button variant="subtle" size="sm" onClick={() => void decide("project")}>
                  Allow for project
                </Button>
              )}
            </>
          )}
          <Button variant="ghost" size="sm" onClick={() => void decide("deny")}>
            {approval.action.effects.sendOrKeep ? "Keep it here" : isJob ? "No thanks" : "Deny"}
          </Button>
        </div>
      ) : (
        <div className="fa-approval-result">
          <span>
            {approval.status === "approved" ? `Approved (${approval.decision ?? "once"})` : statusLine(approval.status)}
            {approval.decidedAt ? ` · ${new Date(approval.decidedAt * 1000).toLocaleTimeString()}` : ""}
          </span>
          {alternative && <span className="fa-muted">{alternative}</span>}
        </div>
      )}
    </div>
  );
}
