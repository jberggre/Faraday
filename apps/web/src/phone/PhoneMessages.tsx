import { Fragment } from "react";
import type { ResourceView } from "@faraday/protocol";
import { whoAnswered } from "../modelPickerModel.ts";
import { CopyButton, MarkdownText } from "../ui.tsx";
import { sameDay, stamp } from "./phoneTime.ts";

export interface ChatMessage {
  seq: number;
  who: "you" | "faraday" | "problem";
  text: string;
  at?: number;
  model?: string;
  provider?: string;
  kind?: string;
}

/** A day and time line shows where the day changes, or after an hour of quiet. */
function needsStamp(message: ChatMessage, before: ChatMessage | undefined): boolean {
  if (message.at === undefined) return false;
  if (before?.at === undefined) return true;
  return !sameDay(before.at, message.at) || message.at - before.at > 3600;
}

export function PhoneMessages({ messages, resources }: { messages: ChatMessage[]; resources: ResourceView[] }) {
  return (
    <div className="ph-stream">
      {messages.map((message, index) => (
        <Fragment key={message.seq}>
          {needsStamp(message, messages[index - 1]) && <p className="ph-stamp">{stamp(message.at as number)}</p>}
          <div className={`ph-bubble is-${message.who}`}>
            {message.who === "faraday" ? (
              <>
                {message.model && <p className="ph-muted">{whoAnswered(message, resources)}</p>}
                <MarkdownText text={message.text} />
                <CopyButton text={message.text} label="Copy this reply" />
              </>
            ) : (
              message.text
            )}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
