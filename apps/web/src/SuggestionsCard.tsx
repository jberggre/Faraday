// Today card for proactive help: what Faraday noticed, the finished draft to look at, and the owner's answer.
// It loads /api/suggestions itself and checks again more often while Faraday is working.
import { useCallback, useEffect, useState } from "react";
import { readsLikeJob } from "@faraday/protocol";
import { answeredWords, cardList, jobRunning, saveLabel } from "./suggestionCardModel.ts";
import type { NotifyFn } from "./types.ts";
import { Badge, Button, Card } from "./ui.tsx";
import { apiGet, apiPost } from "./api.ts";

interface SuggestionView {
  id: string;
  area: string;
  topic: string;
  title: string;
  why: string;
  offer: string;
  maker: "none" | "files" | "code" | "design" | "message" | "reminder" | "tidy" | "list";
  facts: string[];
  factKeys: string[];
  status: "proposed" | "drafting" | "ready" | "failed";
  note: string;
  /** Wants an answer from the owner before it can be done. */
  asks: boolean;
}

interface AnsweredView {
  id: string;
  title: string;
  note: string;
  status: string;
  job?: { sessionId: string; status: string };
}

interface SuggestionsBody {
  suggestions: SuggestionView[];
  lastScan: { at: number; outcome: string; detail: string } | null;
  busy: "scan" | "draft" | null;
  sources: Array<{ id: string; label: string; reads: string; on: boolean }>;
  autoDrafts: Array<{ id: string; label: string; on: boolean }>;
  proposedFacts: string[];
  /** Cards just used or dismissed, shown in their places until the owner dismisses them. */
  used: AnsweredView[];
  /** Older ones, which can still be brought back. */
  earlier: AnsweredView[];
  order: string[];
  /** Kinds Faraday has stopped offering for a while, after two times No thanks. */
  quiet: string[];
  /** The stricter suggestions and goal ideas are on. */
  strict: boolean;
}

interface Sample {
  at: number;
  ideas: Array<{ title: string; why: string; offer: string; facts: string[] }>;
  goals: Array<{ title: string; why: string }>;
  error?: string;
}

interface DraftFile {
  name: string;
  kind: "text" | "image" | "other";
  size: number;
  text: string;
}

const USE_NOTE = {
  none: "Save a copy puts this in your Faraday Drafts folder. Nothing is run or installed.",
  files: "Save a copy puts this in your Faraday Drafts folder. Nothing is run or installed.",
  design: "Save a copy puts the designs in your Faraday Drafts folder. Nothing is printed or put on the website.",
  code: "Save a copy keeps the changes as a separate branch in the project. Your current files stay as they are.",
  message: "Save a copy puts the message in your Faraday Drafts folder. Faraday sends nothing.",
  reminder: "This sets the reminder. You can undo it.",
  tidy: "This moves exactly the files listed here. Nothing is deleted, and you can undo it.",
  list: "Save a copy puts the list and the spreadsheet in your Faraday Drafts folder.",
};
/** Written by fixed rules, so there is nothing to ask a model to change. */
const FIXED = new Set(["reminder", "tidy", "list"]);

function DraftView({ id, notify }: { id: string; notify: NotifyFn }) {
  const [files, setFiles] = useState<DraftFile[] | null>(null);
  useEffect(() => {
    apiGet<{ files: DraftFile[] }>(`/suggestions/${id}/draft`)
      .then((body) => setFiles(body.files))
      .catch((error: unknown) => notify(error instanceof Error ? error.message : String(error), "error"));
  }, [id, notify]);
  if (!files) return <p className="fa-small fa-muted">Loading the draft.</p>;
  const other = files.filter((f) => f.kind === "other");
  return (
    <div className="fa-stack-sm">
      {files.map((f, i) =>
        f.kind === "image" ? (
          <figure key={f.name} style={{ margin: 0 }}>
            <img src={f.text} alt={`Preview of ${f.name}`} style={{ maxWidth: "min(100%, 420px)", height: "auto", borderRadius: 8 }} />
            <figcaption className="fa-small fa-muted">{f.name}</figcaption>
          </figure>
        ) : f.kind === "text" ? (
          <details key={f.name} open={i === 0}>
            <summary>{f.name}</summary>
            <pre className="fa-small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 420, overflow: "auto" }}>{f.text}</pre>
          </details>
        ) : null,
      )}
      {other.length > 0 && <p className="fa-small fa-muted">Also in the draft: {other.map((f) => f.name).join(", ")}</p>}
    </div>
  );
}

function SuggestionItem({ s, strict, busy, working, act, notify }: { strict: boolean; s: SuggestionView; busy: boolean; working: boolean; act: (id: string, action: string, body?: Record<string, unknown>) => Promise<void>; notify: NotifyFn }) {
  const [open, setOpen] = useState(false);
  const [change, setChange] = useState<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [which, setWhich] = useState(false);
  const replies = s.topic.startsWith("message:reply:");
  const file = s.factKeys.find((key) => key.startsWith("file:"))?.split("/").pop()?.replace(/^file:/, "");
  const waiting = s.status === "proposed" || s.status === "failed";
  const answerable = (replies && waiting) || (s.asks && (waiting || s.status === "ready"));
  const typed = answer.trim();
  const startJob = () => void act(s.id, "job", { text: typed });
  const sendReply = () => void act(s.id, "accept", { text: typed, as: "reply" });
  const badge = s.status === "ready" ? <Badge tone="ok">Draft ready</Badge> : s.status === "drafting" ? <Badge tone="warn">Making a draft</Badge> : <Badge>{s.area}</Badge>;
  return (
    <Card title={s.title} subtitle={strict ? `Why it matters: ${s.why}` : s.why} actions={badge}>
      <div className="fa-stack-sm">
        <p className="fa-small">{s.offer}</p>
        {s.factKeys.filter((key) => key.startsWith("file:")).map((key) => (
          <p key={key} className="fa-small fa-muted" style={{ overflowWrap: "anywhere" }}>From your file {key.slice("file:".length)}</p>
        ))}
        {s.note && <p className="fa-small fa-muted">{s.note}</p>}
        <details>
          <summary className="fa-small">{strict ? "Based on" : "What I noticed"}</summary>
          <ul className="fa-small">{s.facts.map((f) => <li key={f} style={{ overflowWrap: "anywhere" }}>{f}</li>)}</ul>
        </details>
        {s.status === "ready" && open && <DraftView id={s.id} notify={notify} />}
        {s.status === "ready" && open && <p className="fa-small fa-muted">{USE_NOTE[s.maker]}</p>}
        {change !== null && s.status === "ready" && (
          <div className="fa-stack-sm">
            <label className="fa-small" htmlFor={`change-${s.id}`}>What should be different?</label>
            <textarea id={`change-${s.id}`} rows={3} value={change} onChange={(e) => setChange(e.target.value)} />
            <div className="fa-card-actions">
              <Button variant="primary" size="sm" disabled={busy || working || change.trim() === ""} onClick={() => void act(s.id, "change", { text: change }).then(() => setChange(null))}>Make the change</Button>
              <Button variant="ghost" size="sm" onClick={() => setChange(null)}>Cancel</Button>
            </div>
          </div>
        )}
        {s.status === "ready" && change === null && (
          <div className="fa-card-actions">
            {!open && <Button variant="primary" size="sm" onClick={() => setOpen(true)}>Look at the draft</Button>}
            {open && <Button variant="primary" size="sm" disabled={busy} onClick={() => void act(s.id, "use")}>{saveLabel(s.maker)}</Button>}
            {open && !FIXED.has(s.maker) && <Button variant="ghost" size="sm" disabled={busy} onClick={() => setChange("")}>Change it</Button>}
            {open && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(s.id, "later")}>Not now</Button>}
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(s.id, "discard")}>No thanks</Button>
          </div>
        )}
        {(s.status === "proposed" || s.status === "failed") && s.maker === "design" && !s.factKeys.some((key) => key.startsWith("file:")) && (
          <p className="fa-small fa-muted">Making these searches the web for the title above, unless it is about a private project.</p>
        )}
        {answerable && (
          <div className="fa-stack-sm">
            <label className="fa-small" htmlFor={`answer-${s.id}`}>{replies ? `Your reply to the person who wrote ${file ?? "to you"}. I write it up as a message to them.` : "Your answer. It starts as a job."}</label>
            <textarea id={`answer-${s.id}`} rows={2} value={answer} placeholder={replies ? "For example: yes, one table please" : "For example: look up what is popular, then make our own"} onChange={(e) => { setAnswer(e.target.value); setWhich(false); }} /> {/* placeholder-ok */}
          </div>
        )}
        {which && (
          <div className="fa-stack-sm">
            <p className="fa-small"><strong>That reads like a job for me. Which did you mean?</strong></p>
            <div className="fa-card-actions">
              <Button variant="primary" size="sm" disabled={busy || working} onClick={sendReply}>A reply to them</Button>
              <Button variant="primary" size="sm" disabled={busy} onClick={startJob}>A new job for Faraday</Button>
            </div>
          </div>
        )}
        {strict && change === null && (s.status === "proposed" || s.status === "failed" || s.status === "ready") && (
          <select aria-label="No, because" value="" disabled={busy} onChange={(e) => e.target.value && void act(s.id, s.status === "ready" || e.target.value === "already done" ? "discard" : "never", { reason: e.target.value })}>
            <option value="">No, because…</option>
            <option value="not useful">Not useful</option>
            <option value="wrong">It is wrong</option>
            <option value="already done">Already done</option>
          </select>
        )}
        {s.asks && s.status === "ready" && (
          <div className="fa-card-actions">
            <Button variant="primary" size="sm" disabled={busy || !typed} onClick={startJob}>Start this</Button>
          </div>
        )}
        {waiting && (
          <div className="fa-card-actions">
            {replies && !which && (
              <>
                <Button variant="primary" size="sm" disabled={busy || working || !typed} onClick={() => (readsLikeJob(typed) ? setWhich(true) : sendReply())}>Write the reply</Button>
                <Button variant="subtle" size="sm" disabled={busy || !typed} onClick={startJob}>Start this as a new job instead</Button>
              </>
            )}
            {!replies && (
              <Button variant="primary" size="sm" disabled={busy || (s.asks ? !typed : working)} onClick={() => (s.asks ? startJob() : void act(s.id, "accept"))}>
                {s.status === "failed" && !s.asks ? "Try again" : "Start this"}
              </Button>
            )}
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(s.id, "later")}>Not now</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(s.id, "never")}>Never suggest this</Button>
          </div>
        )}
        {s.status === "drafting" && <p className="fa-small fa-muted">This can take a while. The draft is made on this computer, and this card updates by itself.</p>}
      </div>
    </Card>
  );
}

function AnsweredItem({ done, busy, act, openSession }: { done: AnsweredView; busy: boolean; act: (id: string, action: string) => Promise<void>; openSession: (id: string) => void }) {
  const job = done.job;
  return (
    <Card title={done.title} subtitle={answeredWords(done)}>
      <div className="fa-card-actions">
        {job && <Button variant="primary" size="sm" onClick={() => openSession(job.sessionId)}>Open the job</Button>}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(done.id, "undo")}>{job && jobRunning(job.status) ? "Stop and undo" : "Undo"}</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(done.id, "close")}>Dismiss</Button>
      </div>
    </Card>
  );
}

export function SuggestionsCard({ notify, openSession }: { notify: NotifyFn; openSession: (id: string) => void }) {
  const [data, setData] = useState<SuggestionsBody | null>(null);
  const [sample, setSample] = useState<Sample | null>(null);
  const [facts, setFacts] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await apiGet<SuggestionsBody>("/suggestions"));
      // Only this computer may see the sample; a phone is refused and shows none.
      setSample(await apiGet<{ sample: Sample | null }>("/suggestions/sample").then((body) => body.sample, () => null));
    } catch {
      // Keep the last view; the next check tries again.
    }
  }, []);

  const working = Boolean(data?.busy);
  const watching = working || Boolean(data?.used.some((c) => c.job && jobRunning(c.job.status)));
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), watching ? 10_000 : 120_000);
    return () => window.clearInterval(timer);
  }, [watching, load]);

  if (!data) return null;

  const post = async (path: string, body?: Record<string, unknown>, done?: string) => {
    setBusy(true);
    try {
      const out = await apiPost<{ message?: string }>(path, body);
      const message = out?.message ?? done;
      if (message) notify(message, "ok");
      await load();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };
  const act = (id: string, action: string, body?: Record<string, unknown>) => post(`/suggestions/${id}/${action}`, body);

  return (
    <div className="fa-stack">
      {cardList(data).map((item) =>
        item.answered
          ? <AnsweredItem key={item.id} done={item.card} busy={busy} act={act} openSession={openSession} />
          : <SuggestionItem key={item.id} strict={data.strict} s={item.card} busy={busy} working={working} act={act} notify={notify} />,
      )}

      {data.proposedFacts.length > 0 && (
        <Card title="Is this right?" subtitle="These facts help Faraday find better ways to help you. Edit them, one per line, then save.">
          <div className="fa-stack-sm">
            <textarea aria-label="Facts about you" rows={5} value={facts ?? data.proposedFacts.join("\n")} onChange={(e) => setFacts(e.target.value)} />
            <div className="fa-card-actions">
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void post("/suggestions/facts", { facts: (facts ?? data.proposedFacts.join("\n")).split("\n") }, "Saved. Faraday will use these facts.")}>Save</Button>
            </div>
          </div>
        </Card>
      )}

      <Card title="Stricter suggestions" subtitle={data.strict ? "On. Three wait at most, only ones I am sure are worth it, and I may suggest a goal." : "Off. Look at a sample first: at most three, only ones worth your time, and goals I could add."}>
        <div className="fa-card-actions">
          <Button variant="subtle" size="sm" disabled={busy || working} onClick={() => void post("/suggestions/sample", undefined, "Making a sample. It takes a few minutes.")}>Show me a sample</Button>
          {((sample && !sample.error) || data.strict) && <Button variant={data.strict ? "ghost" : "primary"} size="sm" disabled={busy} onClick={() => void post("/suggestions/strict", { on: !data.strict })}>{data.strict ? "Go back to the old way" : "Use these from now on"}</Button>}
        </div>
        {sample && (
          <details>
            <summary className="fa-small">Sample from {new Date(sample.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}. Nothing in it is started.</summary>
            {sample.error && <p className="fa-small">{sample.error}</p>}
            {!sample.error && sample.ideas.length === 0 && <p className="fa-small fa-muted">Nothing was worth bringing up.</p>}
            <ul className="fa-small">
              {sample.ideas.map((idea) => (
                <li key={idea.title}><strong>{idea.title}.</strong> Why it matters: {idea.why} I would: {idea.offer} Based on: {idea.facts.join(" ")}</li>
              ))}
              {sample.goals.map((goal) => (
                <li key={goal.title}><strong>A goal: {goal.title}.</strong> {goal.why}</li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      <Card
        title="Ways I can help"
        subtitle={data.busy === "scan" ? "Looking around now." : data.lastScan ? `${data.lastScan.detail} Last looked ${new Date(data.lastScan.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.` : "I look around a few times a day and suggest ways to help."}
        actions={<Button variant="ghost" size="sm" disabled={busy || working} onClick={() => void post("/suggestions/scan")}>Look now</Button>}
      >
        {data.earlier.length > 0 && (
          <details>
            <summary className="fa-small">Cards you answered before</summary>
            <ul className="fa-small">
              {data.earlier.map((done) => (
                <li key={done.id}>
                  {done.title}. {answeredWords(done)} <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(done.id, "undo")}>Undo</Button>
                </li>
              ))}
            </ul>
          </details>
        )}
        <details>
          <summary className="fa-small">What I look at</summary>
          <div className="fa-stack-sm">
            {data.sources.map((source) => (
              <label key={source.id} className="fa-small">
                <input type="checkbox" checked={source.on} disabled={busy} onChange={(e) => void post("/suggestions/sources", { id: source.id, on: e.target.checked })} /> <strong>{source.label}.</strong> {source.reads}.
              </label>
            ))}
            {data.quiet?.length > 0 && <p className="fa-small fa-muted">You said no thanks twice to {data.quiet.join(" and ")}, so I have stopped offering that for a month.</p>}
            <p className="fa-small fa-muted">Read on this computer by the local model only, and nothing from your files goes to the internet. I do not read your photos or mail. Turning off Your files also deletes what I noted from them.</p>
          </div>
        </details>
        <details>
          <summary className="fa-small">What I may prepare before you ask</summary>
          <div className="fa-stack-sm">
            {data.autoDrafts.map((kind) => (
              <label key={kind.id} className="fa-small">
                <input type="checkbox" checked={kind.on} disabled={busy} onChange={(e) => void post("/suggestions/auto-drafts", { maker: kind.id, on: e.target.checked })} /> {kind.label}
              </label>
            ))}
            <p className="fa-small fa-muted">When these are off, I only suggest, and you press the button for a draft. When one is on, I make up to two drafts a day for you to look at. Nothing is used until you say so.</p>
          </div>
        </details>
      </Card>
    </div>
  );
}
