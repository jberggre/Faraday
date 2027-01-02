import { apiPost } from "../api.ts";
import { forgetKey, noticesPossible, turnNoticesOff, turnNoticesOn } from "./device.ts";
import { PhoneScreen } from "./PhoneScreen.tsx";
import type { Act, PhoneState } from "./phoneTypes.ts";
import { useTwoTap } from "./useClocks.ts";

const PRIVACY = "A notice only says that something is waiting. It travels through your browser's push service and carries no words from your chats or files.";

/** Notices on or off with what they send, and Unpair this phone, which needs a second tap. */
export function PhoneSettings({ state, act, onProblem }: { state: PhoneState; act: Act; onProblem: (message: string) => void }) {
  const [armed, tap] = useTwoTap(() => {
    onProblem("");
    void apiPost("/phone/forget").then(forgetKey, (error: Error) => onProblem(error.message));
  });
  const on = state.device.notices;

  return (
    <PhoneScreen label="Settings">
      <p className="ph-muted ph-pad">Paired as {state.device.name}</p>
      <section className="ph-card">
        {noticesPossible() ? (
          <button type="button" role="switch" aria-checked={on} className="ph-switch" onClick={() => void act(on ? turnNoticesOff : turnNoticesOn)}>
            <span className="ph-grow">
              <span className="ph-switch-title">Notices</span>
              <span className="ph-muted ph-block-text">{on ? "On. Tap to turn off" : "Tell me when something waits"}</span>
            </span>
            <span className="ph-track" aria-hidden="true">
              <span className="ph-thumb" />
            </span>
          </button>
        ) : (
          <p className="ph-muted">This browser cannot show notices.</p>
        )}
        <p className="ph-muted">{PRIVACY}</p>
      </section>
      <div className="ph-stop-zone">
        <button type="button" className={`ph-pill-btn ${armed ? "is-armed" : "is-danger"}`} onClick={tap}>
          {armed ? "Tap again to unpair this phone" : "Unpair this phone"}
        </button>
      </div>
    </PhoneScreen>
  );
}
