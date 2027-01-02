// What Faraday may do without asking: how much of an allowance is held back, and which projects are hands-off.
// The switch for each provider is on its row in the provider list.

import { useEffect, useState } from "react";
import type { AutoView } from "@faraday/protocol";
import { apiGet, apiPut } from "../api.ts";
import type { NotifyFn } from "../types.ts";
import { Card, Toggle } from "../ui.tsx";

export function AutoCard({ notify }: { notify: NotifyFn }) {
  const [view, setView] = useState<AutoView | null>(null);
  const failed = (error: unknown) => notify(error instanceof Error ? error.message : String(error), "error");
  const load = () => apiGet<AutoView>("/auto").then(setView).catch(failed);
  useEffect(() => {
    void load();
  }, []);
  if (!view) return null;

  const save = (patch: object) => apiPut<AutoView>("/auto", patch).then(setView).catch(failed);
  const { policy } = view;

  return (
    <Card title="Without asking" subtitle="The switch for each provider is on its row in Providers above.">
      <label className="fa-field">
        <span>Share held back at the start of a window (0 to 1)</span>
        <input type="number" min={0} max={1} step={0.05} defaultValue={policy.reserve} onBlur={(event) => void save({ reserve: Number(event.target.value) })} />
      </label>
      <label className="fa-field">
        <span>Runs per 5 hours when nothing says what is left (hard jobs only)</span>
        <input type="number" min={0} max={100} step={1} defaultValue={policy.runsPer5h} onBlur={(event) => void save({ runsPer5h: Number(event.target.value) })} />
      </label>
      <h4>Hands-off</h4>
      <div className="fa-approval-actions">
        <Toggle checked={policy.handsOffAll === true} label="Hands-off for all projects" onChange={(on) => void save({ handsOffAll: on })} />
        <span>Hands-off for all projects, old and new</span>
      </div>
      <p className="fa-small-note">
        With it on, Faraday edits files (with undo), runs sandboxed commands and tests, hands work to the providers switched on above and approves its own plans.
        It still asks before anything outside the project, internet from a command, publishing, pushing, sending, spending and rules or startup files.
        Commands can change or delete files in a project, and Faraday cannot undo that.
      </p>
      <p className="fa-small-note">To set one project differently, right-click it on the Work page, or use its gear button.</p>
    </Card>
  );
}
