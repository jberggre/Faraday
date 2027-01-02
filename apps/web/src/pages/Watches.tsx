// Setting up a watch in plain words. The job board shows and pauses them.
import { useState } from "react";
import type { BootstrapState, WatchType } from "@faraday/protocol";
import { apiPost } from "../api.ts";
import type { NotifyFn } from "../types.ts";
import { Button, Card } from "../ui.tsx";

const KINDS: Record<WatchType, { label: string; ask: string; hint: string; usual: number; min: number }> = {
  folder: { label: "a new or changed file in a folder", ask: "Folder, inside the project", hint: "inbox", usual: 2, min: 1 },
  page: { label: "a web page changes", ask: "Page address", hint: "https://example.com/stock", usual: 60, min: 15 },
  program: { label: "a program stops running", ask: "Program name", hint: "orca-slicer", usual: 2, min: 1 },
  job: { label: "a job finishes or fails", ask: "Job", hint: "", usual: 1, min: 1 },
};

export function Watches({ state, refresh, notify }: { state: BootstrapState; refresh: () => Promise<void>; notify: NotifyFn }) {
  const jobs = state.jobs.filter((job) => !job.kind);
  const [type, setType] = useState<WatchType>("folder");
  const [target, setTarget] = useState("");
  const [contains, setContains] = useState("");
  const [when, setWhen] = useState("");
  const [action, setAction] = useState<"notify" | "task">("notify");
  const [text, setText] = useState("");
  const [minutes, setMinutes] = useState("");
  const [workspaceId, setWorkspaceId] = useState(state.workspaces[0]?.id ?? "");
  const [access, setAccess] = useState<"ask" | "auto">("ask");
  const [busy, setBusy] = useState("");

  const attempt = async (key: string, work: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try {
      await work();
      await refresh();
      if (done) notify(done, "ok");
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
      return false;
    } finally {
      setBusy("");
    }
  };

  const add = async () => {
    const made = await attempt("add", () => apiPost("/watches", {
      type, target: target.trim(), contains: contains.trim() || undefined, when: when || undefined, action,
      text: action === "task" ? text.trim() : undefined, everyMinutes: Number(minutes) || undefined, workspaceId, access,
    }), "Watch set up.");
    if (!made) return;
    setTarget("");
    setContains("");
    setText("");
  };

  const kind = KINDS[type];
  return (
    <Card title="New watch" subtitle="Faraday looks for something and then tells you, or starts a task. Looking uses no model.">
        <div className="fa-add-form">
          <div className="fa-form-grid">
            <label className="fa-field">
              <span>Tell me when</span>
              <select value={type} onChange={(e) => { setType(e.target.value as WatchType); setTarget(""); }}>
                {Object.entries(KINDS).map(([value, entry]) => <option key={value} value={value}>{entry.label}</option>)}
              </select>
            </label>
            <label className="fa-field">
              <span>{kind.ask}</span>
              {type === "job" ? (
                <select value={target} onChange={(e) => setTarget(e.target.value)}>
                  <option value="">Choose a job</option>
                  {jobs.map((job) => <option key={job.id} value={job.id}>{job.title}</option>)}
                </select>
              ) : (
                <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder={kind.hint} /> /* placeholder-ok */
              )}
            </label>
            <label className="fa-field">
              <span>Project</span>
              <select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
                {state.workspaces.map((ws) => <option key={ws.id} value={ws.id}>{ws.name}</option>)}
              </select>
            </label>
            {(type === "folder" || type === "page") && (
              <label className="fa-field">
                <span>{type === "folder" ? "Only names containing (optional)" : "Only new lines mentioning (optional)"}</span>
                <input value={contains} onChange={(e) => setContains(e.target.value)} placeholder={type === "folder" ? ".stl" : "in stock"} /> {/* placeholder-ok */}
              </label>
            )}
            {type === "job" && (
              <label className="fa-field">
                <span>When it</span>
                <select value={when} onChange={(e) => setWhen(e.target.value)}>
                  <option value="">finishes or fails</option>
                  <option value="finishes">finishes</option>
                  <option value="fails">fails</option>
                </select>
              </label>
            )}
            <label className="fa-field">
              <span>Look every (minutes, at least {kind.min})</span>
              <input type="number" min={kind.min} value={minutes} onChange={(e) => setMinutes(e.target.value)} placeholder={String(kind.usual)} /> {/* placeholder-ok */}
            </label>
            <label className="fa-field">
              <span>Then</span>
              <select value={action} onChange={(e) => setAction(e.target.value as "notify" | "task")}>
                <option value="notify">tell me</option>
                <option value="task">start a task</option>
              </select>
            </label>
            {action === "task" && (
              <label className="fa-field fa-field-wide">
                <span>Task</span>
                <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Summarise what is new and save it to notes.md." /> {/* placeholder-ok */}
              </label>
            )}
            {action === "task" && type !== "page" && (
              <label className="fa-field">
                <span>Access</span>
                <select value={access} onChange={(e) => setAccess(e.target.value as "ask" | "auto")}>
                  <option value="ask">Ask: anything needing approval is refused</option>
                  <option value="auto">Auto: routine steps inside the safe sandbox only</option>
                </select>
              </label>
            )}
          </div>
          {action === "task" && type === "page" && <p className="fa-muted fa-small">A task started by a web page can read and report. It cannot approve anything or change files, because strangers write web pages.</p>}
          <div className="fa-form-actions">
            <Button variant="primary" size="sm" onClick={() => void add()} disabled={busy === "add" || !target.trim() || (action === "task" && !text.trim())}>Start watching</Button>
          </div>
        </div>
    </Card>
  );
}
