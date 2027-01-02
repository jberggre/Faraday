import { useState } from "react";
import type { AccessMode, BootstrapState, JobSchedule, RunMode } from "@faraday/protocol";
import { RUN_MODES } from "@faraday/protocol";
import { apiDelete, apiGet, apiPatch, apiPost } from "../api.ts";
import type { NotifyFn } from "../types.ts";
import { Badge, Button, Card, EmptyState, Icon, SectionHeader, fmtDateTime } from "../ui.tsx";
import { Watches } from "./Watches.tsx";
import { JobBoard } from "../JobBoard.tsx";
import { GoalsCard } from "../GoalsCard.tsx";
import { RunnersPanel } from "../HarnessPanels.tsx";

type ScheduleKind = "every" | "hourly" | "daily";

/** Only for a plain address, so that nothing can be slipped into the link. */
function mailtoLink(draft: { to: string; subject: string; body: string }): string | null {
  if (!/^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+$/.test(draft.to)) return null;
  return `mailto:${encodeURIComponent(draft.to).replace("%40", "@")}?subject=${encodeURIComponent(draft.subject)}&body=${encodeURIComponent(draft.body.replace(/\r?\n/g, "\r\n"))}`;
}

export function AutomatePage({
  state,
  refresh,
  notify,
  openSession,
}: {
  state: BootstrapState;
  refresh: () => Promise<void>;
  notify: NotifyFn;
  openSession: (id: string) => void;
}) {
  const [tab, setTab] = useState<"jobs" | "goals" | "outbox">("jobs");
  const [newKind, setNewKind] = useState<"task" | "mission" | "watch">("task");
  const [goal, setGoal] = useState("");
  const [showJobForm, setShowJobForm] = useState(false);
  const [jobTitle, setJobTitle] = useState("");
  const [jobPrompt, setJobPrompt] = useState("");
  const [jobWorkspace, setJobWorkspace] = useState(state.workspaces[0]?.id ?? "");
  const [jobKind, setJobKind] = useState<ScheduleKind>("every");
  const [jobMinutes, setJobMinutes] = useState("60");
  const [jobTime, setJobTime] = useState("09:00");
  const [jobMode, setJobMode] = useState<RunMode>("plan");
  const [jobAccess, setJobAccess] = useState<AccessMode>("ask");
  const [draftTo, setDraftTo] = useState("");
  const [draftSubject, setDraftSubject] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [showDraftForm, setShowDraftForm] = useState(false);
  const [stopping, setStopping] = useState(false);

  const planJob = (objective: string) => {
    setGoal(objective);
    setNewKind("mission");
    setShowJobForm(true);
    setTab("jobs");
  };

  const createJob = async () => {
    if (!jobTitle.trim() || !jobPrompt.trim()) return;
    let schedule: JobSchedule;
    if (jobKind === "hourly") schedule = { kind: "hourly" };
    else if (jobKind === "daily") schedule = { kind: "daily", time: jobTime };
    else schedule = { kind: "every", minutes: Math.max(1, Number(jobMinutes) || 60) };
    try {
      await apiPost("/jobs", {
        title: jobTitle.trim(),
        prompt: jobPrompt.trim(),
        workspaceId: jobWorkspace || undefined,
        schedule,
        access: jobAccess,
        route: "auto",
        mode: jobMode,
      });
      setJobTitle("");
      setJobPrompt("");
      setShowJobForm(false);
      await refresh();
      notify("Job created.", "ok");
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const toggleStop = async () => {
    setStopping(true);
    try {
      const result = await apiPost<{ stopped: boolean }>("/autonomy/stop", { stopped: !state.autonomy.stopped });
      await refresh();
      notify(result.stopped ? "STOP is on. Autonomous job starts are paused." : "STOP is off. Autonomous jobs can start again.", "ok");
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setStopping(false);
    }
  };

  const createDraft = async () => {
    if (!draftTo.trim()) return;
    try {
      await apiPost("/outbox", { to: draftTo.trim(), subject: draftSubject.trim(), body: draftBody.trim() });
      setDraftTo("");
      setDraftSubject("");
      setDraftBody("");
      setShowDraftForm(false);
      await refresh();
      notify("Draft saved. Faraday will never send it for you.", "ok");
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  };

  return (
    <div className="fa-page">
      <SectionHeader
        title="Automate"
        text="Everything Faraday does without you watching. Jobs never approve sensitive actions on their own."
        actions={
          <>
            <Button variant={state.autonomy.stopped ? "primary" : "ghost"} size="sm" onClick={() => void toggleStop()} disabled={stopping}>
              {state.autonomy.stopped ? "Resume all jobs" : "Stop all jobs"}
            </Button>
            <Button variant="primary" size="sm" onClick={() => { setTab("jobs"); setGoal(""); setShowJobForm((s) => tab !== "jobs" || !s); }}>
              <Icon name="plus" size={14} /> New job
            </Button>
          </>
        }
      />
      <p className="fa-muted fa-small">
        Jobs that run alone use the safe sandbox and stop at the spending limit. "Stop all jobs" is the file <code className="fa-inline-code">{state.autonomy.stopFile}</code>.
        {!state.server.sandbox.proven && " The safe sandbox has not been proven on this computer."}
      </p>
      {state.autonomy.stopped && (
        <p className="fa-needs" role="status">
          All jobs are stopped. Nothing starts on its own until you press Resume. "Run now" still works.
        </p>
      )}
      <div className="fa-tabs" role="tablist">
        {([["jobs", "Jobs"], ["goals", "Goals"], ["outbox", `Outbox (${state.outbox.filter((d) => d.status === "draft").length})`]] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "is-active" : ""} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>

      {tab === "jobs" && (
        <>
          {showJobForm && (
            <div className="fa-chip-row" role="group" aria-label="Kind of job">
              {([["task", "Scheduled task"], ["mission", "Mission or loop"], ["watch", "Watch"]] as const).map(([id, label]) => (
                <Button key={id} variant={newKind === id ? "subtle" : "ghost"} size="sm" onClick={() => setNewKind(id)}>
                  {label}
                </Button>
              ))}
            </div>
          )}
      {showJobForm && newKind === "task" && (
        <Card title="New job" subtitle="A job starts a fresh session in a workspace. Full access is never allowed for jobs.">
          <div className="fa-form-grid">
            <label className="fa-field">
              <span>Title</span>
              <input value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} placeholder="Nightly review" />
            </label>
            <label className="fa-field">
              <span>Workspace</span>
              <select value={jobWorkspace} onChange={(e) => setJobWorkspace(e.target.value)}>
                <option value="">Any / none</option>
                {state.workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>{ws.name}</option>
                ))}
              </select>
            </label>
            <label className="fa-field fa-field-wide">
              <span>Prompt</span>
              <textarea rows={3} value={jobPrompt} onChange={(e) => setJobPrompt(e.target.value)} placeholder="Review the repo for risks and write a short report. Do not edit files." />
            </label>
            <label className="fa-field">
              <span>Schedule</span>
              <select value={jobKind} onChange={(e) => setJobKind(e.target.value as ScheduleKind)}>
                <option value="every">Every N minutes</option>
                <option value="hourly">Every hour</option>
                <option value="daily">Daily at</option>
              </select>
            </label>
            {jobKind === "every" && (
              <label className="fa-field">
                <span>Minutes</span>
                <input type="number" min={1} value={jobMinutes} onChange={(e) => setJobMinutes(e.target.value)} />
              </label>
            )}
            {jobKind === "daily" && (
              <label className="fa-field">
                <span>Time (24h)</span>
                <input type="time" value={jobTime} onChange={(e) => setJobTime(e.target.value)} />
              </label>
            )}
            <label className="fa-field">
              <span>Mode</span>
              <select value={jobMode} onChange={(e) => setJobMode(e.target.value as RunMode)}>
                {RUN_MODES.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>
            <label className="fa-field">
              <span>Access</span>
              <select value={jobAccess} onChange={(e) => setJobAccess(e.target.value as AccessMode)}>
                <option value="ask">Ask — anything needing approval is refused</option>
                <option value="auto">Auto — routine steps inside the safe sandbox only</option>
              </select>
            </label>
          </div>
          <div className="fa-form-actions">
            <Button variant="primary" size="sm" onClick={() => void createJob()} disabled={!jobTitle.trim() || !jobPrompt.trim()}>
              Create job
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setShowJobForm(false)}>
              Cancel
            </Button>
          </div>
        </Card>
      )}


          {showJobForm && newKind === "mission" && <RunnersPanel key={goal} initialObjective={goal} state={state} refresh={refresh} notify={notify} openSession={openSession} />}
          {showJobForm && newKind === "watch" && <Watches state={state} refresh={refresh} notify={notify} />}
          <JobBoard state={state} refresh={refresh} notify={notify} openSession={openSession} />
        </>
      )}

      {tab === "goals" && <GoalsCard notify={notify} planJob={planJob} />}

      {tab === "outbox" && (
        <Card
          title="Outbox"
          subtitle="Mail drafts written by Faraday and kept on this computer. Faraday never sends them."
          actions={
            <Button variant="subtle" size="sm" onClick={() => setShowDraftForm((s) => !s)}>
              <Icon name="plus" size={14} /> New draft
            </Button>
          }
        >
          {showDraftForm && (
            <div className="fa-add-form">
              <input placeholder="To (name@example.com)" value={draftTo} onChange={(e) => setDraftTo(e.target.value)} aria-label="Draft recipient" />
              <input placeholder="Subject" value={draftSubject} onChange={(e) => setDraftSubject(e.target.value)} aria-label="Draft subject" />
              <textarea rows={4} placeholder="Body" value={draftBody} onChange={(e) => setDraftBody(e.target.value)} aria-label="Draft body" />
              <div className="fa-form-actions">
                <Button variant="primary" size="sm" onClick={() => void createDraft()} disabled={!draftTo.trim()}>
                  Save draft
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setShowDraftForm(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {state.outbox.length === 0 ? (
            <EmptyState icon="mail" title="Outbox is empty" text="Draft a message by hand or ask Faraday to prepare one. Drafts never send themselves." />
          ) : (
            <div className="fa-stack-sm">
              {state.outbox.map((draft) => (
                <article className={`fa-draft-card ${draft.status === "sent" ? "is-sent" : ""}`} key={draft.id}>
                  <div className="fa-draft-head">
                    <div>
                      <strong>{draft.subject || "(no subject)"}</strong>
                      <span className="fa-muted fa-small"> · to {draft.to}</span>
                    </div>
                    <Badge tone={draft.status === "sent" ? "ok" : "gold"}>{draft.status}</Badge>
                  </div>
                  <pre className="fa-preview">{draft.body}</pre>
                  <div className="fa-chip-row">
                    <span className="fa-muted fa-small">{fmtDateTime(draft.createdAt)}{draft.sentAt ? ` · sent ${fmtDateTime(draft.sentAt)}` : ""}</span>
                    {draft.status === "draft" ? (
                      <>
                        {/* Faraday never sends. The owner's own mail program opens with the draft filled in. */}
                        {mailtoLink(draft) && <a className="fa-button fa-button-subtle fa-button-sm" href={mailtoLink(draft) ?? undefined}>Open in your mail program</a>}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            void navigator.clipboard.writeText(draft.body).then(
                              () => notify("Copied the message.", "ok"),
                              () => notify("Could not copy. Select the text instead.", "error"),
                            )
                          }
                        >
                          Copy text
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            void apiDelete(`/outbox/${draft.id}`)
                              .then(() => refresh())
                              .catch((error) => notify(error instanceof Error ? error.message : String(error), "error"))
                          }
                        >
                          Delete draft
                        </Button>
                      </>
                    ) : null}
                  </div>
                </article>
              ))}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
