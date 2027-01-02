import { Icon } from "./PhoneIcons.tsx";
import { PhoneScreen } from "./PhoneScreen.tsx";
import { ago, briefSeconds, runLine } from "./phoneTime.ts";
import type { PhoneState, Screen, Suggestion, TodayData } from "./phoneTypes.ts";
import { useNow } from "./useClocks.ts";

const STATUS: Record<Suggestion["status"], string> = {
  proposed: "",
  drafting: "Faraday is drafting this on your computer.",
  ready: "Ready to look at on your computer.",
  failed: "That did not work out.",
};

/** What needs you, what is running, and what Faraday suggests. `today` is null while /phone/today does not exist. */
export function PhoneToday({ state, today, onGo, onOpenChat, onSuggestion }: { state: PhoneState; today: TodayData | null; onGo: (screen: Screen) => void; onOpenChat: (id: string) => void; onSuggestion: (id: string, answer: "later" | "discard") => void }) {
  const now = useNow(true);
  const waiting = state.approvals.length + state.questions.length;
  const recent = [...state.chats].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5);
  const made = today ? briefSeconds(today.brief.generatedAt) : null;

  return (
    <PhoneScreen label="Today">
      {waiting > 0 && (
        <button type="button" className="ph-card is-waiting ph-link-card" onClick={() => onGo("running")}>
          <span className="ph-grow">
            <span className="ph-card-title">{waiting === 1 ? "1 thing is waiting for you" : `${waiting} things are waiting for you`}</span>
            <span className="ph-muted ph-block-text">Open Running to answer</span>
          </span>
          <Icon name="chevron" />
        </button>
      )}

      <section className="ph-block" aria-label="Running now">
        <h2 className="ph-eyebrow">Running now</h2>
        {state.running.length === 0 && <p className="ph-empty">Nothing is running right now.</p>}
        {state.running.length > 0 && (
          <ul className="ph-panel">
            {state.running.map((run) => (
              <li key={run.id}>
                <button type="button" className="ph-chat-row is-stacked" onClick={() => onOpenChat(run.sessionId)}>
                  <span className="ph-run-title">
                    <span className="ph-dot" aria-hidden="true" />
                    <span className="ph-ellipsis">{run.chat || "Chat"}</span>
                  </span>
                  <span className="ph-run-step">{[run.project, runLine(run)].filter(Boolean).join(" · ")}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {today && today.suggestions.length > 0 && (
        <section className="ph-block" aria-label="Suggestions">
          <h2 className="ph-eyebrow">Faraday suggests</h2>
          {today.suggestions.map((item) => (
            <article className="ph-card" key={item.id}>
              <h3 className="ph-card-title">{item.title}</h3>
              {item.why && <p className="ph-soft">{item.why}</p>}
              {item.offer && <p className="ph-muted">{item.offer}</p>}
              {STATUS[item.status] && <p className="ph-context">{STATUS[item.status]}</p>}
              {item.note && <p className="ph-note">{item.note}</p>}
              <div className="ph-actions">
                <button type="button" className="ph-pill-btn" onClick={() => onSuggestion(item.id, "later")}>
                  Not now
                </button>
                <button type="button" className="ph-pill-btn is-deny" onClick={() => onSuggestion(item.id, "discard")}>
                  No thanks
                </button>
              </div>
            </article>
          ))}
          <p className="ph-muted ph-pad">To accept a suggestion, open Faraday on your computer.</p>
        </section>
      )}

      {today && today.brief.lines.length > 0 && (
        <section className="ph-block" aria-label="Brief">
          <h2 className="ph-eyebrow">{made ? `Brief · ${ago(made, now)}` : "Brief"}</h2>
          <ul className="ph-panel ph-brief">
            {today.brief.lines.map((line, index) => (
              <li key={`${line.label}-${index}`}>
                <span className="ph-brief-label">{line.label}</span>
                <span className="ph-soft">{line.text}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="ph-block" aria-label="Recent chats">
        <h2 className="ph-eyebrow">Recent chats</h2>
        {recent.length === 0 && <p className="ph-empty">No chats yet.</p>}
        {recent.length > 0 && (
          <ul className="ph-panel">
            {recent.map((chat) => (
              <li key={chat.id}>
                <button type="button" className="ph-chat-row" onClick={() => onOpenChat(chat.id)}>
                  <span className="ph-chat-row-title">
                    {chat.title}
                    {chat.project && <span className="ph-muted ph-block-text">{chat.project}</span>}
                  </span>
                  <span className="ph-muted ph-nowrap">{ago(chat.updatedAt, now)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </PhoneScreen>
  );
}
