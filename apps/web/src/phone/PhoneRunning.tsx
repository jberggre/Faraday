import { apiPost } from "../api.ts";
import { Icon } from "./PhoneIcons.tsx";
import { PhoneApproval } from "./PhoneApproval.tsx";
import { PhoneQuestion } from "./PhoneQuestion.tsx";
import { PhoneScreen } from "./PhoneScreen.tsx";
import { elapsed, runLine } from "./phoneTime.ts";
import type { Act, PhoneState } from "./phoneTypes.ts";
import { useNow, useTwoTap } from "./useClocks.ts";

/** Waiting items first, then the running jobs, then Stop everything, apart from the rest and needing a second tap. */
export function PhoneRunning({ state, act, onOpenChat }: { state: PhoneState; act: Act; onOpenChat: (id: string) => void }) {
  const now = useNow(state.running.length > 0);
  const [armed, tap] = useTwoTap(() => void act(() => apiPost("/phone/stop")));
  const waiting = state.approvals.length + state.questions.length;

  return (
    <PhoneScreen label="Running">
      <section className="ph-block" aria-label="Waiting on you">
        <h2 className="ph-eyebrow">Waiting on you</h2>
        {waiting === 0 && <p className="ph-empty">Nothing is waiting for you.</p>}
        {state.approvals.map((item) => (
          <PhoneApproval key={item.id} item={item} decide={(decision) => act(() => apiPost(`/phone/approvals/${item.id}`, { decision }))} />
        ))}
        {state.questions.map((item) => (
          <PhoneQuestion key={item.id} item={item} answer={(text) => act(() => apiPost(`/phone/questions/${item.id}/answer`, { answer: text }))} />
        ))}
      </section>

      <section className="ph-block" aria-label="Running now">
        <h2 className="ph-eyebrow">Running now</h2>
        {state.running.length === 0 && <p className="ph-empty">Nothing is running right now.</p>}
        <ul className="ph-list">
          {state.running.map((run) => {
            const title = run.chat || "Chat";
            return (
              <li className="ph-run" key={run.id}>
                <button type="button" className="ph-run-open" onClick={() => onOpenChat(run.sessionId)}>
                  <span className="ph-run-title">
                    <span className="ph-dot" aria-hidden="true" />
                    <span className="ph-ellipsis">{title}</span>
                  </span>
                  <span className="ph-run-meta">{[run.project, elapsed(run.startedAt, now)].filter(Boolean).join(" · ")}</span>
                  <span className="ph-run-step">{runLine(run)}</span>
                </button>
                <button type="button" className="ph-round is-stop" aria-label={`Stop ${title}`} onClick={() => void act(() => apiPost(`/phone/runs/${run.id}/stop`))}>
                  <Icon name="stop" size={16} />
                </button>
              </li>
            );
          })}
        </ul>
      </section>

      {!state.stopped && (
        <div className="ph-stop-zone">
          <button type="button" className={`ph-pill-btn ${armed ? "is-armed" : "is-danger"}`} onClick={tap}>
            {armed ? "Tap again to stop everything" : "Stop everything"}
          </button>
        </div>
      )}
    </PhoneScreen>
  );
}
