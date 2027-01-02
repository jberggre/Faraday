// A local model at a low temperature, with a long report of its own in the chat, can copy it out again instead of
// answering the new message. Asked again with the earlier chat quoted as reference, not as its own turns, it answers.

import type { ModelMessage } from "./models.ts";

/** This much of an identical opening is a copy, not a habit of speech. Shorter replies ("Done.") may repeat. */
const OPENING = 200;
const MIN_LENGTH = 300;

export function copiesEarlier(reply: string, messages: ModelMessage[]): boolean {
  if (reply.length < MIN_LENGTH) return false;
  const opening = reply.slice(0, OPENING);
  return messages.some((m) => m.role === "assistant" && m.content.startsWith(opening));
}

/** The same request, with the earlier turns folded into it. Each repeated reply is quoted once. */
export function asReference(messages: ModelMessage[]): ModelMessage[] {
  const [system, ...rest] = messages;
  const request = rest.pop()!;
  const replies: string[] = [];
  const lines: string[] = [];
  for (const m of rest) {
    if (m.role === "assistant") {
      if (replies.includes(m.content)) continue;
      replies.push(m.content);
      lines.push(`You replied: ${m.content}`);
    } else {
      lines.push(`I wrote: ${replies.reduce((text, reply) => text.replace(reply, "(your reply above)"), m.content)}`);
    }
  }
  const images = rest.flatMap((m) => m.images ?? []).concat(request.images ?? []);
  const content = `[Earlier in this chat, for reference only. I have read all of it. Do not send any of it again.]\n\n${lines.join("\n\n")}\n\n[End of the earlier chat. Answer only my new message, and use a tool if it needs one.]\n\n${request.content}`;
  return [system!, { ...request, content, ...(images.length ? { images } : {}) }];
}
