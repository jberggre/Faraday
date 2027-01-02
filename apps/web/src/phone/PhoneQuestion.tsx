import { useState } from "react";
import type { PhoneQuestionItem } from "./phoneTypes.ts";

/** A question Faraday is waiting on: its options as buttons, and a box for any other answer. */
export function PhoneQuestion({ item, answer }: { item: PhoneQuestionItem; answer: (text: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const send = (text: string) => {
    if (busy) return;
    setBusy(true);
    void answer(text).finally(() => setBusy(false));
  };
  return (
    <article className="ph-card is-waiting">
      <p className="ph-context">{[item.project, item.chat].filter(Boolean).join(" · ")}</p>
      <h3 className="ph-card-title">{item.question}</h3>
      <div className="ph-options">
        {item.options.map((option) => (
          <button type="button" key={option} className="ph-option" disabled={busy} onClick={() => send(option)}>
            {option}
          </button>
        ))}
      </div>
      <form
        className="ph-answer"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim()) send(draft);
        }}
      >
        <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Your answer…" aria-label="Your answer" /> {/* placeholder-ok: a real hint in an input box */}
        <button type="submit" className="ph-pill-btn is-primary" disabled={busy || !draft.trim()}>
          Answer
        </button>
      </form>
    </article>
  );
}
