import { useEffect, useRef, useState } from "react";
import type { ModelTarget } from "@faraday/protocol";
import { apiGet, apiPost, apiPut } from "../api.ts";
import { useResources } from "../ModelPicker.tsx";
import { chooseModel, type PickerChat } from "../modelPickerModel.ts";
import { isStepLimit, plainSendError } from "../sendError.ts";
import { PhoneComposer } from "./PhoneComposer.tsx";
import { PhoneMessages, type ChatMessage } from "./PhoneMessages.tsx";

interface Chat {
  title: string;
  messages: ChatMessage[];
  running: string | null;
  target?: ModelTarget;
  staysLocal?: boolean;
}

const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One chat: its messages, then the message box. Key it by id, so that a new chat starts with a clean box. */
export function PhoneChat({ id, tick, waiting, draft, onDraft, onWaiting, onNewChat }: { id: string; tick: number; waiting: number; draft: string; onDraft: (text: string) => void; onWaiting: () => void; onNewChat: () => void }) {
  const [chat, setChat] = useState<Chat | null>(null);
  const [typed, setTyped] = useState(draft);
  const [loadError, setLoadError] = useState("");
  const [problem, setProblem] = useState("");
  const scroller = useRef<HTMLElement>(null);
  const sending = useRef(false);
  const [resources, loadResources] = useResources("/phone/models");

  useEffect(() => {
    let stale = false;
    apiGet<Chat>(`/phone/chats/${id}`).then(
      (next) => {
        if (stale) return;
        setChat(next);
        setLoadError("");
      },
      (error: unknown) => {
        if (!stale) setLoadError(words(error));
      },
    );
    return () => {
      stale = true;
    };
  }, [id, tick]);

  // A half-typed message survives a visit to another screen.
  useEffect(() => onDraft(typed), [typed, onDraft]);

  // The route gives the last 60 messages, so the count stops changing: follow the last seq.
  const lastSeq = chat?.messages.at(-1)?.seq;
  const running = Boolean(chat?.running);
  useEffect(() => {
    const box = scroller.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [lastSeq, running]);

  const refresh = () => apiGet<Chat>(`/phone/chats/${id}`).then(setChat, () => undefined);

  const send = async (text: string) => {
    if (sending.current) return;
    sending.current = true;
    setProblem("");
    try {
      await apiPost(`/phone/chats/${id}/messages`, { text });
      // Continue sends its own word: a half-typed message stays.
      setTyped((now) => (now === text ? "" : now));
      await refresh();
    } catch (error) {
      setProblem(plainSendError(words(error)));
    } finally {
      sending.current = false;
    }
  };

  const limits: PickerChat = { staysLocal: chat?.staysLocal === true, appsBarred: "Start this one from your computer" };

  const pick = async (next: ModelTarget) => {
    setProblem("");
    try {
      await apiPut(`/phone/chats/${id}/target`, next);
      await refresh();
    } catch (error) {
      setProblem(words(error));
    }
  };

  const submit = () => {
    if (!/^\/model(\s|$)/i.test(typed.trim())) return void send(typed);
    const chosen = chooseModel(typed, resources, limits);
    if ("error" in chosen) return setProblem(chosen.error);
    setTyped("");
    void pick(chosen.target);
  };

  const last = chat?.messages.at(-1);
  return (
    <>
      <main className="ph-scroll" ref={scroller} aria-label="Chat">
        <div className="ph-inner">
          <div className="ph-pinned">
          {waiting > 0 && (
            <button type="button" className="ph-small-btn is-ember ph-waiting-chip" onClick={onWaiting}>
              {waiting} waiting for you
            </button>
          )}
          {loadError && (
            <p className="ph-note is-bad" role="alert">
              {loadError}
            </p>
          )}
          </div>
          {chat && chat.messages.length === 0 && <p className="ph-empty">Ready on your computer. Send a message below to start.</p>}
          {chat && <PhoneMessages messages={chat.messages} resources={resources} />}
          {last?.who === "problem" && isStepLimit(last.text) && !chat?.running && (
            <button type="button" className="ph-pill-btn is-primary ph-continue" onClick={() => void send("continue")}>
              Continue
            </button>
          )}
          {chat?.running && (
            <p className="ph-working" role="status">
              <span className="ph-dot" aria-hidden="true" />
              Faraday is working…
            </p>
          )}
        </div>
      </main>
      <PhoneComposer
        typed={typed}
        problem={problem}
        working={Boolean(chat?.running)}
        resources={resources}
        target={chat?.target}
        limits={limits}
        ready={chat !== null}
        onType={setTyped}
        onSubmit={submit}
        onPick={(next) => void pick(next)}
        onOpenModels={loadResources}
        onNewChat={onNewChat}
      />
    </>
  );
}
