import { useEffect, useRef, useState } from "react";
import { apiGet, apiPost } from "../api.ts";
import { isStepLimit } from "../sendError.ts";
import { CopyButton, MarkdownText } from "../ui.tsx";

interface Chat {
  title: string;
  messages: Array<{ seq: number; who: "you" | "faraday" | "problem"; text: string }>;
  running: string | null;
}

export function PhoneChat({ id, tick, waiting, onBack, onWaiting }: { id: string; tick: number; waiting: number; onBack: () => void; onWaiting: () => void }) {
  const [chat, setChat] = useState<Chat | null>(null);
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState("");
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    apiGet<Chat>(`/phone/chats/${id}`).then(setChat, (error: Error) => setProblem(error.message));
  }, [id, tick]);
  const count = chat?.messages.length ?? 0;
  const last = chat?.messages.at(-1);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [count]);

  const send = async (words: string) => {
    setProblem("");
    try {
      await apiPost(`/phone/chats/${id}/messages`, { text: words });
      // Continue sends its own word: a half-typed message stays.
      setTyped((now) => (now === words ? "" : now));
      setChat(await apiGet<Chat>(`/phone/chats/${id}`));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <main className="fa-phone-chat">
      <div className="fa-phone-row">
        <button type="button" className="fa-phone-button" onClick={onBack}>Back</button>
        {waiting > 0 && <button type="button" className="fa-phone-button is-yes" onClick={onWaiting}>{waiting} waiting for you</button>}
      </div>
      <p className="fa-phone-strong">{chat?.title ?? ""}</p>
      {chat?.messages.map((message) => (
        <div key={message.seq} className={`fa-phone-bubble is-${message.who}`}>
          {message.who === "faraday" ? (
            <>
              <MarkdownText text={message.text} />
              <CopyButton text={message.text} label="Copy this reply" />
            </>
          ) : (
            message.text
          )}
        </div>
      ))}
      {last?.who === "problem" && isStepLimit(last.text) && !chat?.running && (
        <button type="button" className="fa-phone-button is-yes" onClick={() => void send("continue")}>Continue</button>
      )}
      {chat?.running && <p className="fa-phone-muted">Faraday is working…</p>}
      {problem && <p className="fa-phone-note is-bad" role="alert">{problem}</p>}
      <div ref={end} />
      <form
        className="fa-phone-send fa-phone-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void send(typed);
        }}
      >
        <textarea value={typed} onChange={(e) => setTyped(e.target.value)} rows={2} aria-label="Message to Faraday" />
        <button type="submit" className="fa-phone-button is-yes" disabled={!typed.trim() || Boolean(chat?.running)}>Send</button>
      </form>
    </main>
  );
}
