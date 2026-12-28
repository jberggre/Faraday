import { useState } from "react";
import { plainSummary } from "../approvalWords.ts";

export interface PhoneApprovalItem {
  id: string;
  summary: string;
  kind: string;
  tool: string;
  preview: { kind: string; body: string };
  reversible: boolean;
  risk: string;
  reason: string;
  canAllow: boolean;
  whyNot?: string;
  sendOrKeep?: boolean;
  chat: string;
  project: string;
}

/** The whole text the computer shows, never cut or scrolled away, with the answers under it. */
export function PhoneApproval({ item, decide }: { item: PhoneApprovalItem; decide: (decision: "once" | "deny") => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  const answer = (decision: "once" | "deny") => {
    setBusy(true);
    void decide(decision).finally(() => setBusy(false));
  };
  return (
    <section className="fa-phone-card is-waiting">
      <p className="fa-phone-muted">{[item.project, item.chat].filter(Boolean).join(" · ")}</p>
      <p className="fa-phone-strong">{plainSummary(item.summary)}</p>
      <p className="fa-phone-muted">
        {[item.kind, item.risk === "high" ? "high risk" : "", item.reversible ? "can be undone" : "cannot be undone"].filter(Boolean).join(" · ")}
      </p>
      {item.reason && <p className="fa-phone-text">{item.reason}</p>}
      {item.preview.body && <pre className="fa-phone-preview">{item.preview.body}</pre>}
      {item.whyNot && <p className="fa-phone-note">{item.whyNot}</p>}
      <div className="fa-phone-row">
        <button type="button" className="fa-phone-button is-no" disabled={busy} onClick={() => answer("deny")}>{item.sendOrKeep ? "Keep it here" : "Deny"}</button>
        {item.canAllow && (
          <button type="button" className="fa-phone-button is-yes" disabled={busy} onClick={() => answer("once")}>{item.sendOrKeep ? "Send it" : "Allow once"}</button>
        )}
      </div>
    </section>
  );
}
