// Faraday on a paired phone: what is waiting for you, what is running, and your chats. A device key reaches only
// these screens' routes. Settings, permissions and projects stay on the computer.
import { useCallback, useEffect, useRef, useState } from "react";
import { apiGet, apiPost, subscribeEvents } from "../api.ts";
import { forgetKey, noticesPossible, turnNoticesOff, turnNoticesOn } from "./device.ts";
import { PhoneApproval, type PhoneApprovalItem } from "./PhoneApproval.tsx";
import { PhoneChat } from "./PhoneChat.tsx";
import "./phone.css";

export interface PhoneState {
  device: { id: string; name: string; notices: boolean };
  stopped: boolean;
  approvals: PhoneApprovalItem[];
  questions: Array<{ id: string; question: string; options: string[]; chat: string; project: string }>;
  running: Array<{ id: string; sessionId: string; prompt: string; startedAt: number; step: string; chat: string; project: string }>;
  chats: Array<{ id: string; title: string; project: string; updatedAt: number }>;
  projects: Array<{ id: string; name: string }>;
}

type Tab = "waiting" | "running" | "chats";

export function PhoneApp() {
  const [state, setState] = useState<PhoneState | null>(null);
  const [problem, setProblem] = useState("");
  const [live, setLive] = useState(true);
  const [tab, setTab] = useState<Tab>("waiting");
  const [open, setOpen] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [sure, setSure] = useState<"" | "stop" | "forget">("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      setState(await apiGet<PhoneState>("/phone/state"));
      setProblem("");
    } catch (error) {
      // A removed phone's key stops working: forget it, and show how to pair again.
      if ((error as { status?: number }).status === 401) forgetKey();
      else setProblem(error instanceof Error ? error.message : String(error));
    }
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    void load();
    const later = () => {
      if (timer.current) return;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        void load();
      }, 500);
    };
    const stop = subscribeEvents(later, setLive);
    // A phone sleeps and drops its connection, so look again when the screen comes back.
    const seen = () => document.visibilityState === "visible" && later();
    document.addEventListener("visibilitychange", seen);
    const every = window.setInterval(later, 15_000);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", seen);
      window.clearInterval(every);
    };
  }, [load]);

  const act = async (work: () => Promise<unknown>): Promise<boolean> => {
    let failed = "";
    try {
      await work();
    } catch (error) {
      failed = error instanceof Error ? error.message : String(error);
    }
    await load();
    if (failed) setProblem(failed);
    return !failed;
  };

  if (!state) {
    return (
      <div className="fa-phone">
        <p className="fa-phone-empty">{problem || "Reaching your computer…"}</p>
      </div>
    );
  }
  const waiting = state.approvals.length + state.questions.length;

  return (
    <div className="fa-phone">
      <header className="fa-phone-head">
        <strong>Faraday</strong>
        <span className="fa-phone-muted">{state.device.name}</span>
      </header>
      {!live && <p className="fa-phone-note is-bad" role="alert">Your computer is not answering.</p>}
      {state.stopped && <p className="fa-phone-note is-bad">Stopped. Start it again on your computer.</p>}
      {problem && <p className="fa-phone-note is-bad" role="alert">{problem}</p>}

      {open ? (
        <PhoneChat id={open} tick={tick} waiting={waiting} onBack={() => setOpen(null)} onWaiting={() => (setOpen(null), setTab("waiting"))} />
      ) : (
        <>
          <nav className="fa-phone-tabs">
            {(["waiting", "running", "chats"] as Tab[]).map((name) => (
              <button type="button" key={name} aria-current={tab === name ? "page" : undefined} onClick={() => setTab(name)}>
                {name === "waiting" ? `Waiting${waiting ? ` (${waiting})` : ""}` : name === "running" ? `Running${state.running.length ? ` (${state.running.length})` : ""}` : "Chats"}
              </button>
            ))}
          </nav>

          {tab === "waiting" && (
            <main>
              {waiting === 0 && <p className="fa-phone-empty">Nothing is waiting for you.</p>}
              {state.approvals.map((item) => (
                <PhoneApproval key={item.id} item={item} decide={(decision) => act(() => apiPost(`/phone/approvals/${item.id}`, { decision }))} />
              ))}
              {state.questions.map((q) => (
                <section className="fa-phone-card" key={q.id}>
                  <p className="fa-phone-muted">{[q.project, q.chat].filter(Boolean).join(" · ")}</p>
                  <p className="fa-phone-strong">{q.question}</p>
                  {q.options.map((option) => (
                    <button type="button" className="fa-phone-button" key={option} onClick={() => void act(() => apiPost(`/phone/questions/${q.id}/answer`, { answer: option }))}>
                      {option}
                    </button>
                  ))}
                  <form
                    className="fa-phone-send"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void act(() => apiPost(`/phone/questions/${q.id}/answer`, { answer: answers[q.id] ?? "" }));
                    }}
                  >
                    <input value={answers[q.id] ?? ""} onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })} aria-label="Your answer" />
                    <button type="submit" className="fa-phone-button" disabled={!answers[q.id]?.trim()}>Answer</button>
                  </form>
                </section>
              ))}
            </main>
          )}

          {tab === "running" && (
            <main>
              {state.running.length === 0 && <p className="fa-phone-empty">Nothing is running.</p>}
              {state.running.map((run) => (
                <section className="fa-phone-card" key={run.id}>
                  <p className="fa-phone-muted">{[run.project, run.chat].filter(Boolean).join(" · ")}</p>
                  <p className="fa-phone-strong">{run.step}</p>
                  <p className="fa-phone-text">{run.prompt}</p>
                  <div className="fa-phone-row">
                    <button type="button" className="fa-phone-button" onClick={() => setOpen(run.sessionId)}>Open chat</button>
                    <button type="button" className="fa-phone-button is-no" onClick={() => void act(() => apiPost(`/phone/runs/${run.id}/stop`))}>Stop</button>
                  </div>
                </section>
              ))}
              {!state.stopped && (
                <button type="button" className="fa-phone-button is-no" onClick={() => (sure === "stop" ? (setSure(""), void act(() => apiPost("/phone/stop"))) : setSure("stop"))}>
                  {sure === "stop" ? "Tap again to stop everything" : "Stop everything"}
                </button>
              )}
            </main>
          )}

          {tab === "chats" && (
            <main>
              {state.projects.map((project) => (
                <button
                  type="button"
                  className="fa-phone-button"
                  key={project.id}
                  onClick={() => void act(async () => setOpen((await apiPost<{ id: string }>("/phone/chats", { workspaceId: project.id })).id))}
                >
                  New chat in {project.name}
                </button>
              ))}
              {state.chats.map((c) => (
                <button type="button" className="fa-phone-card fa-phone-link" key={c.id} onClick={() => setOpen(c.id)}>
                  <span className="fa-phone-strong">{c.title}</span>
                  <span className="fa-phone-muted">{c.project}</span>
                </button>
              ))}
            </main>
          )}

          <footer className="fa-phone-foot">
            {noticesPossible() ? (
              <button type="button" className="fa-phone-button" onClick={() => void act(state.device.notices ? turnNoticesOff : turnNoticesOn)}>
                {state.device.notices ? "Turn notices off" : "Tell me when something waits"}
              </button>
            ) : (
              <p className="fa-phone-muted">This browser cannot show notices.</p>
            )}
            <p className="fa-phone-muted">A notice only says that something is waiting. It travels through your browser&apos;s push service and carries no words from your chats or files.</p>
            <button
              type="button"
              className="fa-phone-button is-no"
              onClick={() => (sure === "forget" ? void apiPost("/phone/forget").then(forgetKey, (error: Error) => setProblem(error.message)) : setSure("forget"))}
            >
              {sure === "forget" ? "Tap again to unpair this phone" : "Unpair this phone"}
            </button>
          </footer>
        </>
      )}
    </div>
  );
}
