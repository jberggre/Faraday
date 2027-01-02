// Reads an online provider's reply as it is written (server-sent events), and puts it back together in the shape the
// provider would have sent it whole, so there is one way of reading a reply.

type Json = Record<string, any>;

async function eachData(res: Response, take: (data: string) => void): Promise<void> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) if (line.startsWith("data:")) take(line.slice(5).trim());
    if (done) return;
  }
}

const event = (data: string): Json => {
  try {
    return JSON.parse(data) as Json;
  } catch {
    return {};
  }
};

export const isStream = (res: Response): boolean => (res.headers.get("content-type") ?? "").includes("text/event-stream");

/** A reply that failed part way, with what had already been used: it is charged for all the same. */
export class BrokenStream extends Error {
  readonly heard: { tokensIn?: number; chars: number; limited: boolean };
  constructor(message: string, heard: BrokenStream["heard"]) {
    super(message);
    this.heard = heard;
  }
}

const CUT_SHORT = "The reply stopped part way.";
const isLimit = (error: unknown): boolean => /rate.?limit|quota|\b429\b|too many requests/i.test(JSON.stringify(error ?? ""));

/** An OpenAI-style stream, as the whole reply. */
export async function readOpenAiStream(res: Response, onDelta: (text: string) => void): Promise<Json> {
  let id: string | undefined;
  let content = "";
  let finish: string | null = null;
  let ended = false;
  let usage: Json | undefined;
  let failed = "";
  let limited = false;
  const calls: Array<{ id?: string; function: { name?: string; arguments: string } }> = [];
  await eachData(res, (data) => {
    if (data === "[DONE]") return void (ended = true);
    const chunk = event(data);
    if (chunk.error) {
      failed = String(chunk.error.message ?? "the provider reported an error");
      limited = isLimit(chunk.error);
    }
    id ??= chunk.id;
    usage = chunk.usage ?? usage;
    const choice = chunk.choices?.[0];
    finish = choice?.finish_reason ?? finish;
    const delta = choice?.delta;
    if (typeof delta?.content === "string" && delta.content) {
      content += delta.content;
      onDelta(delta.content);
    }
    for (const piece of delta?.tool_calls ?? []) {
      // Some providers send no index. There a new id starts a new call, and a piece without one goes on with the last.
      const last = Math.max(0, calls.length - 1);
      const at = piece.index ?? (piece.id && calls[last]?.id && calls[last].id !== piece.id ? calls.length : last);
      const call = (calls[at] ??= { function: { arguments: "" } });
      call.id ??= piece.id;
      call.function.name ||= piece.function?.name;
      call.function.arguments += piece.function?.arguments ?? "";
    }
  });
  const broken = failed || (!ended && !finish ? CUT_SHORT : "");
  if (broken) throw new BrokenStream(broken, { tokensIn: usage?.prompt_tokens, chars: calls.reduce((sum, call) => sum + (call?.function.arguments.length ?? 0), content.length), limited });
  return { id, choices: [{ finish_reason: finish, message: { content, tool_calls: calls.filter(Boolean) } }], usage };
}

/** An Anthropic stream, as the whole reply. */
export async function readAnthropicStream(res: Response, onDelta: (text: string) => void): Promise<Json> {
  let id: string | undefined;
  let stop: string | null = null;
  let ended = false;
  let failed = "";
  let limited = false;
  const usage: Json = {};
  const blocks: Array<Json & { partial?: string }> = [];
  await eachData(res, (data) => {
    const chunk = event(data);
    if (chunk.type === "error") {
      failed = String(chunk.error?.message ?? "the provider reported an error");
      limited = isLimit(chunk.error);
    }
    if (chunk.type === "message_start") {
      id = chunk.message?.id;
      Object.assign(usage, chunk.message?.usage);
    }
    if (chunk.type === "content_block_start") blocks[chunk.index] = { ...chunk.content_block };
    const block = blocks[chunk.index];
    if (chunk.type === "content_block_delta" && block) {
      if (chunk.delta?.type === "text_delta") {
        block.text = `${block.text ?? ""}${chunk.delta.text}`;
        onDelta(chunk.delta.text);
      }
      if (chunk.delta?.type === "input_json_delta") block.partial = `${block.partial ?? ""}${chunk.delta.partial_json}`;
    }
    if (chunk.type === "message_delta") {
      stop = chunk.delta?.stop_reason ?? stop;
      Object.assign(usage, chunk.usage);
    }
    if (chunk.type === "message_stop") ended = true;
  });
  const broken = failed || (!ended ? CUT_SHORT : "");
  if (broken) throw new BrokenStream(broken, { tokensIn: usage.input_tokens, chars: blocks.reduce((sum, block) => sum + (block?.text?.length ?? 0) + (block?.partial?.length ?? 0), 0), limited });
  return { id, stop_reason: stop, usage, content: blocks.filter(Boolean).map((block) => (block.partial === undefined ? block : { ...block, input: event(block.partial) })) };
}
