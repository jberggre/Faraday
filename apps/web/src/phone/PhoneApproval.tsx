import { useState } from "react";
import type { PhoneApprovalItem } from "./phoneTypes.ts";
import { plainSummary } from "../approvalWords.ts";

export type { PhoneApprovalItem } from "./phoneTypes.ts";

/** The whole text the computer shows, never cut or scrolled away, with the answers under it. */
export function PhoneApproval({ item, decide }: { item: PhoneApprovalItem; decide: (decision: "once" | "deny") => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  const answer = (decision: "once" | "deny") => {
    setBusy(true);
    void decide(decision).finally(() => setBusy(false));
  };
  const tags = [item.kind, item.risk === "high" ? "high risk" : "", item.reversible ? "can be undone" : "cannot be undone"].filter(Boolean).join(" · ");
  return (
    <article className="ph-card is-waiting">
      <p className="ph-context">{[item.project, item.chat].filter(Boolean).join(" · ")}</p>
      <h3 className="ph-card-title">{plainSummary(item.summary)}</h3>
      <p className="ph-muted">{tags}</p>
      {item.reason && <p className="ph-soft">{item.reason}</p>}
      {item.preview.body && <pre className="ph-preview">{item.preview.body}</pre>}
      {item.whyNot && <p className="ph-note">{item.whyNot}</p>}
      <div className="ph-actions">
        <button type="button" className="ph-pill-btn is-deny" disabled={busy} onClick={() => answer("deny")}>
          {item.sendOrKeep ? "Keep it here" : "Deny"}
        </button>
        {item.canAllow && (
          <button type="button" className="ph-pill-btn is-primary" disabled={busy} onClick={() => answer("once")}>
            {item.sendOrKeep ? "Send it" : "Allow once"}
          </button>
        )}
      </div>
    </article>
  );
}
