// What Faraday does without you watching: first what needs you, then one card per job.
import { useEffect, useState } from "react";
import type { BootstrapState } from "@faraday/protocol";
import { apiDelete, apiPatch, apiPost } from "./api.ts";
import { jobCards, type JobCard, type JobGroup } from "./jobBoardModel.ts";
import type { NotifyFn } from "./types.ts";
import { Badge, Button, EmptyState, fmtDateTime, fmtSchedule } from "./ui.tsx";

const LABELS: Record<JobCard["actions"][number], string> = {
  run: "Run now",
  check: "Check now",
  start: "Start",
  pause: "Pause",
  resume: "Resume",
  stop: "Stop",
  enable: "Turn on",
  disable: "Pause",
  delete: "Delete",
};
const FILTERS: Array<{ id: "all" | JobGroup; label: string }> = [
  { id: "all", label: "All" },
  { id: "working", label: "Working" },
  { id: "scheduled", label: "Scheduled" },
  { id: "finished", label: "Finished" },
];

export function JobBoard({ state, refresh, notify, openSession }: { state: BootstrapState; refresh: () => Promise<void>; notify: NotifyFn; openSession: (id: string) => void }) {
  const [filter, setFilter] = useState<"all" | JobGroup>("all");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const cards = jobCards(state.runners, state.jobs, { time: fmtDateTime, schedule: fmtSchedule, project: (id) => state.workspaces.find((w) => w.id === id)?.name });
  const needing = cards.filter((card) => card.needs);
  const shown = cards.filter((card) => filter === "all" || card.group === filter);

  // A check or a wait sends no live event, so the page looks again while something is on.
  const live = cards.some((card) => card.group !== "finished");
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, [live, refresh]);

  const attempt = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await work();
      await refresh();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy("");
    }
  };

  const act = (card: JobCard, action: JobCard["actions"][number]) => {
    if (action === "delete" && !window.confirm(`Delete "${card.title}"? Its chats stay.`)) return;
    void attempt(card.key, async () => {
      if (card.from === "runner") {
        if (action === "delete") return apiDelete(`/runners/${card.id}`);
        return apiPost(`/runners/${card.id}/${action}`);
      }
      if (action === "delete") return apiDelete(`/jobs/${card.id}`);
      if (action === "enable" || action === "disable") return apiPatch(`/jobs/${card.id}`, { enabled: action === "enable" });
      if (action === "check") return apiPost(`/watches/${card.id}/check`);
      const handle = await apiPost<{ sessionId: string }>(`/jobs/${card.id}/run`);
      openSession(handle.sessionId);
    });
  };

  const answer = (card: JobCard) =>
    void attempt(card.key, async () => {
      await apiPost(`/runners/${card.id}/steer`, { note: answers[card.key] });
      // Cleared here, so that a refused resume does not send the same note twice.
      setAnswers((all) => ({ ...all, [card.key]: "" }));
      await apiPost(`/runners/${card.id}/resume`);
    });

  const steer = (card: JobCard) =>
    void attempt(card.key, async () => {
      await apiPost(`/runners/${card.id}/steer`, { note: notes[card.key] });
      setNotes((all) => ({ ...all, [card.key]: "" }));
    });

  return (
    <>
      {needing.length > 0 && (
        <section className="fa-needs" aria-label="Needs you">
          <strong>Needs you ({needing.length})</strong>
          {needing.map((card) => (
            <div className="fa-needs-row" key={card.key}>
              <span>
                <b>{card.title}:</b> {card.needs}
              </span>
              <input value={answers[card.key] ?? ""} onChange={(e) => setAnswers((all) => ({ ...all, [card.key]: e.target.value }))} aria-label={`Answer for ${card.title}`} />
              <Button variant="primary" size="sm" disabled={busy === card.key || !(answers[card.key] ?? "").trim()} onClick={() => answer(card)}>
                Answer and carry on
              </Button>
              {card.sessionId && (
                <Button variant="ghost" size="sm" onClick={() => openSession(card.sessionId as string)}>
                  Open
                </Button>
              )}
            </div>
          ))}
        </section>
      )}
      <div className="fa-chip-row" role="group" aria-label="Show">
        {FILTERS.map((item) => (
          <Button key={item.id} variant={filter === item.id ? "subtle" : "ghost"} size="sm" onClick={() => setFilter(item.id)}>
            {item.label} {item.id === "all" ? cards.length : cards.filter((card) => card.group === item.id).length}
          </Button>
        ))}
      </div>
      {shown.length === 0 ? (
        <EmptyState icon="automate" title={cards.length === 0 ? "Nothing runs on its own yet" : "Nothing here"} text='Press New job, or ask in a chat: "work through this while I am away".' />
      ) : (
        <div className="fa-job-grid">
          {shown.map((card) => (
            <article className="fa-job-card" key={card.key}>
              <div className="fa-chip-row">
                <Badge tone={card.type === "Mission" || card.type === "Loop" ? "gold" : "info"}>{card.type}</Badge>
                <span className="fa-muted fa-small">{card.status}</span>
              </div>
              <strong>{card.title}</strong>
              <p className="fa-job-prompt">{card.about}</p>
              {card.progress && (
                <>
                  <progress className="fa-job-progress" max={card.progress.total} value={card.progress.done} aria-label={`Progress of ${card.title}`} />
                  <span className="fa-small">
                    {card.progress.done} of at most {card.progress.total} {card.type === "Loop" ? "rounds" : "turns"}
                  </span>
                </>
              )}
              {card.note && <p className="fa-job-prompt">{card.note}</p>}
              {card.detail && <span className="fa-muted fa-small">{card.detail}</span>}
              {card.steerable && (
                <div className="fa-needs-row">
                  <input value={notes[card.key] ?? ""} onChange={(e) => setNotes((all) => ({ ...all, [card.key]: e.target.value }))} placeholder="Add a note for this job…" aria-label={`Note for ${card.title}`} /> {/* placeholder-ok */}
                  <Button variant="subtle" size="sm" disabled={busy === card.key || !(notes[card.key] ?? "").trim()} onClick={() => steer(card)}>
                    Add
                  </Button>
                </div>
              )}
              <div className="fa-chip-row">
                {card.actions.map((action) => (
                  <Button key={action} variant={action === "delete" ? "ghost" : "subtle"} size="sm" disabled={busy === card.key} onClick={() => act(card, action)}>
                    {LABELS[action]}
                  </Button>
                ))}
                {card.sessionId && (
                  <Button variant="ghost" size="sm" onClick={() => openSession(card.sessionId as string)}>
                    Open
                  </Button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </>
  );
}
