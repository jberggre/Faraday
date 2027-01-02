import { useEffect, useRef } from "react";
import type { ResourceView, ModelTarget } from "@faraday/protocol";
import { ModelPicker } from "../ModelPicker.tsx";
import type { PickerChat } from "../modelPickerModel.ts";
import { Icon } from "./PhoneIcons.tsx";

interface Props {
  typed: string;
  problem: string;
  working: boolean;
  resources: ResourceView[];
  target: ModelTarget | undefined;
  limits: PickerChat;
  /** False until the chat has loaded: there is no model to show before that. */
  ready: boolean;
  onType: (text: string) => void;
  onSubmit: () => void;
  onPick: (target: ModelTarget) => void;
  onOpenModels: () => void;
  onNewChat: () => void;
}

/** The pill-shaped message box: text, a plus for a new chat, the model choice, and send. Errors show right above it. */
export function PhoneComposer({ typed, problem, working, resources, target, limits, ready, onType, onSubmit, onPick, onOpenModels, onNewChat }: Props) {
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const box = area.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${Math.min(120, box.scrollHeight)}px`;
  }, [typed]);

  return (
    <div className="ph-composer-wrap">
      {problem && (
        <p className="ph-note is-bad ph-composer-problem" role="alert">
          {problem}
        </p>
      )}
      <form
        className="ph-composer"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <textarea ref={area} value={typed} onChange={(event) => onType(event.target.value)} rows={1} placeholder="Message Faraday…" aria-label="Message to Faraday" /> {/* placeholder-ok: a real hint in an input box */}
        <div className="ph-composer-actions">
          <button type="button" className="ph-round" aria-label="New chat" onClick={onNewChat}>
            <Icon name="plus" />
          </button>
          <div className="ph-model">{ready && <ModelPicker resources={resources} target={target} chat={limits} onPick={onPick} onOpen={onOpenModels} />}</div>
          <button type="submit" className="ph-round is-ember" aria-label="Send message" disabled={!typed.trim() || working}>
            <Icon name="send" />
          </button>
        </div>
      </form>
    </div>
  );
}
