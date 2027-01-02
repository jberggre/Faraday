// Reads what a helper printed. Each is asked for its JSON form; anything else, a stand-in or an older program printing
// plain text, is passed on as it is.

export interface HelperOutput {
  text: string;
  model?: string;
  tokensIn?: number;
  tokensOut?: number;
  isError: boolean;
  /** The helper's own words for what went wrong, apart from any reply it gave. */
  error?: string;
}

export type Json = Record<string, unknown>;

export const asObject = (value: unknown): Json => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});

/** The JSON objects in the output, one per line. A line that isn't one (a cut-off first line, a warning) is skipped. */
export function jsonLines(stdout: string): Json[] {
  const out: Json[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      out.push(asObject(JSON.parse(line)));
    } catch {
      // not a whole object
    }
  }
  return out;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

const worded = (value: unknown): string => (typeof value === "string" ? value : value ? JSON.stringify(value) : "");

/** The reply, or null when this is not Claude's output. Input tokens include what was written to and read from its cache. */
function claudeOutput(stdout: string): HelperOutput | null {
  const lines = jsonLines(stdout);
  const result = lines.findLast((line) => line.type === "result" && typeof line.is_error === "boolean");
  if (!result) {
    if (!lines.some((line) => (line.type === "system" && typeof line.subtype === "string") || line.type === "rate_limit_event")) return null;
    // A stream that stopped before its result.
    const said = lines.filter((line) => line.type === "assistant").flatMap((line) => {
      const content = asObject(line.message).content;
      return Array.isArray(content) ? content.map((part) => asObject(part).text).filter((text) => typeof text === "string") : [];
    });
    return { text: said.join("\n"), isError: true };
  }
  const usage = asObject(result.usage);
  const models = Object.entries(asObject(result.modelUsage)).sort((a, b) => count(asObject(b[1]).outputTokens) - count(asObject(a[1]).outputTokens));
  const model = models[0]?.[0];
  const isError = result.is_error === true;
  const said = typeof result.result === "string" ? result.result : String(result.subtype ?? "");
  const error = isError ? [said, ...(Array.isArray(result.errors) ? result.errors.map(worded) : [])].filter(Boolean).join("\n") : "";
  return {
    text: isError ? error : said,
    ...(model ? { model } : {}),
    ...(result.usage ? { tokensIn: count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens), tokensOut: count(usage.output_tokens) } : {}),
    isError,
    ...(error ? { error } : {}),
  };
}

/** Whole JSON, or the `result` event of a stream. */
function agyOutput(stdout: string): HelperOutput | null {
  let reply: Json;
  const lines = jsonLines(stdout);
  try {
    reply = asObject(JSON.parse(stdout));
  } catch {
    reply = lines.findLast((line) => typeof line.status === "string" || line.event === "result") ?? {};
  }
  if (reply.event === "result") reply = asObject(reply.result);
  if (typeof reply.status !== "string") {
    if (!lines.some((line) => line.event === "init" || line.event === "step_update")) return null;
    // A stream that stopped before its result.
    const said = lines.map((line) => asObject(line.step_update).text_delta).filter((text) => typeof text === "string").join("");
    return { text: said, isError: true };
  }
  const isError = reply.status !== "SUCCESS";
  const response = worded(reply.response);
  const failure = worded(reply.error);
  if (!isError && typeof reply.response !== "string" && !failure) return null;
  const usage = asObject(reply.usage);
  const error = isError ? failure || response || reply.status : "";
  return {
    text: isError ? [response, failure].filter(Boolean).join("\n") || reply.status : response || failure,
    ...(reply.usage ? { tokensIn: count(usage.input_tokens), tokensOut: count(usage.output_tokens) } : {}),
    isError,
    ...(error ? { error } : {}),
  };
}

const strings = (list: unknown[]): string[] => list.filter((text): text is string => typeof text === "string" && text !== "");

/** The reply as Faraday keeps it: what was said, or what went wrong. */
function replyOf(said: string[], errors: string[], ended: boolean, usage: Partial<HelperOutput>): HelperOutput {
  const isError = !ended;
  const error = isError ? [...new Set(errors)].join("\n") : "";
  return { text: (isError ? [...said, ...new Set(errors)] : said).join("\n"), ...usage, isError, ...(error ? { error } : {}) };
}

/** `codex exec --json`. An item of type error is only a warning; so is an error event in a turn that then completed. */
function codexOutput(stdout: string): HelperOutput | null {
  const lines = jsonLines(stdout);
  if (!lines.some((line) => /^(thread|turn|item)\.|^error$/.test(String(line.type)))) return null;
  const messages = lines.map((line) => asObject(line.item)).filter((item) => item.type === "agent_message");
  const final = messages.filter((item) => item.phase === "final_answer");
  const done = lines.findLast((line) => line.type === "turn.completed");
  const usage = asObject(done?.usage);
  const errors = strings(lines.map((line) => (line.type === "error" ? line.message : line.type === "turn.failed" ? asObject(line.error).message : undefined)));
  return replyOf(strings((final.length ? final : messages).map((item) => item.text)), errors, Boolean(done) && !lines.some((line) => line.type === "turn.failed"),
    // Its input tokens already include the cached ones.
    done?.usage ? { tokensIn: count(usage.input_tokens), tokensOut: count(usage.output_tokens) } : {});
}

/** `copilot --output-format json`. It says no input token count. */
function copilotOutput(stdout: string): HelperOutput | null {
  const lines = jsonLines(stdout);
  if (!lines.some((line) => (line.type === "result" && typeof line.exitCode === "number") || /^(session|assistant)\./.test(String(line.type)))) return null;
  const messages = lines.filter((line) => line.type === "assistant.message").map((line) => asObject(line.data));
  const model = strings(messages.map((data) => data.model)).at(-1);
  const out = messages.reduce((sum, data) => sum + count(data.outputTokens), 0);
  const errors = strings(lines.filter((line) => line.type === "session.error").map((line) => asObject(line.data).message));
  return replyOf(strings(messages.map((data) => data.content)), errors, lines.some((line) => line.type === "result" && line.exitCode === 0), { ...(model ? { model } : {}), ...(out ? { tokensOut: out } : {}) });
}

/** `opencode run --format json`. */
function opencodeOutput(stdout: string): HelperOutput | null {
  const lines = jsonLines(stdout);
  if (!lines.some((line) => /^(step_start|step_finish|text|tool_use|error)$/.test(String(line.type)) && (line.part || line.error))) return null;
  const tokens = lines.filter((line) => line.type === "step_finish").map((line) => asObject(asObject(line.part).tokens));
  const errors = lines.filter((line) => line.type === "error").map((line) => {
    const error = asObject(line.error);
    return [error.name, asObject(error.data).message].filter(Boolean).join(": ");
  });
  return replyOf(strings(lines.filter((line) => line.type === "text").map((line) => asObject(line.part).text)), errors, tokens.length > 0 && errors.length === 0, tokens.length ? {
    tokensIn: tokens.reduce((sum, t) => sum + count(t.input) + count(asObject(t.cache).read) + count(asObject(t.cache).write), 0),
    tokensOut: tokens.reduce((sum, t) => sum + count(t.output) + count(t.reasoning), 0),
  } : {});
}

const READERS: Record<string, (stdout: string) => HelperOutput | null> = { claude: claudeOutput, agy: agyOutput, codex: codexOutput, copilot: copilotOutput, opencode: opencodeOutput };

const parses = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** JSON that stops part way, or whose start was trimmed off a long line. */
function cutOff(stdout: string): boolean {
  const all = stdout.trim();
  if (all.startsWith("[start of a long line not kept]")) return all.endsWith("}");
  return all.startsWith("{") && !parses(all) && !parses(all.slice(all.lastIndexOf("\n") + 1));
}

export function parseHelperOutput(helperId: string, stdout: string): HelperOutput {
  if (!Object.hasOwn(READERS, helperId)) return { text: stdout, isError: false };
  const read = READERS[helperId]!(stdout);
  if (read) return read;
  if (!cutOff(stdout)) return { text: stdout, isError: false };
  const error = "The helper's output was cut off, so it could not be read.";
  return { text: error, isError: true, error };
}

/** Gives `onDelta` each piece of the reply as the program writes it. Feed it the output in chunks of any size. */
export function deltaReader(helperId: string, onDelta: (text: string) => void): (chunk: string) => void {
  let part = "";
  let step: unknown;
  let said = false;
  const say = (text: unknown, fresh: boolean): void => {
    if (typeof text !== "string" || !text) return;
    onDelta(fresh && said ? `\n\n${text}` : text);
    said = true;
  };
  let block = false;
  const take = (line: Json): void => {
    if (helperId === "claude") {
      // What a side job of its own writes is not the reply.
      if (line.type !== "stream_event" || line.parent_tool_use_id) return;
      const event = asObject(line.event);
      if (event.type === "content_block_start") block = true;
      const delta = asObject(event.delta);
      if (delta.type !== "text_delta") return;
      say(delta.text, block);
      block = false;
      return;
    }
    if (helperId === "codex") {
      const item = asObject(line.item);
      return say(item.type === "agent_message" ? item.text : undefined, true);
    }
    if (helperId === "copilot") return say(line.type === "assistant.message" ? asObject(line.data).content : undefined, true);
    if (helperId === "opencode") return say(line.type === "text" ? asObject(line.part).text : undefined, true);
    if (line.event !== "step_update") return;
    const update = asObject(line.step_update);
    if (typeof update.text_delta !== "string") return;
    say(update.text_delta, step !== undefined && update.step_index !== step);
    step = update.step_index;
  };
  return (chunk) => {
    const lines = (part + chunk).split("\n");
    part = (lines.pop() ?? "").slice(-100_000);
    for (const line of jsonLines(lines.join("\n"))) take(line);
  };
}
