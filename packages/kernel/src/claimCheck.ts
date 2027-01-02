// A local model can report work it never did ("Opened gemini.google.com"). A claim that names a site, a file or a command
// is compared with the steps recorded in the chat. The reply is never taken away: a correction is added under it.
// Claims that name nothing ("I looked everywhere") are not judged: guessing would flag honest replies.

export type ClaimEvent = { type: string; data: Record<string, unknown> };

const HOST = String.raw`(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|co|edu|gov))(?![\w-]|\.\w)`;
const FILE = String.raw`([\w./~-]*\w\.(?:html|css|jsx?|tsx?|py|json|md|txt|sh|ya?ml|toml|csv|pdf|png|jpe?g|svg))(?![\w-]|\.\w)`;
const I = String.raw`I(?:'ve| have)?\s+(?:(?:also|then|just|already|now)\s+)?`;
// Without "I", only words that are not also how a plan or an instruction is written.
const LOOK = `(?:(?:${I})?(?:opened|visited|fetched|browsed|searched)|${I}(?:read|checked|loaded|navigated|looked at|reviewed))`;
const RAN = `(?:${I})?ran`;
const WROTE = `${I}(?:created|wrote|saved|edited|updated)`;
/** A few words may sit between the verb and what it names: "opened the page at …". */
const UPTO = String.raw`\b([^.!?\x60]{0,40}?)[\x60"'(<]*`;
const KINDS = [
  { said: "opened", kind: "host", re: new RegExp(`^${LOOK}${UPTO}(?<![\\w@./-])${HOST}`, "i") },
  { said: "read", kind: "file", re: new RegExp(`^${LOOK}${UPTO}(?<![\\w@])${FILE}`, "i") },
  { said: "ran", kind: "command", re: new RegExp(`^${RAN}\\b([^.!?\\x60]{0,40}?)\\x60([^\\x60\\n]+)\\x60`, "i") },
  { said: "wrote", kind: "file", re: new RegExp(`^${WROTE}${UPTO}(?<![\\w@])${FILE}`, "i") },
] as const;
/** Between the verb and the name, these make it something else than a report of work done. */
const HEDGE = /\b(?:not|no|never|nothing|if|would|could|should|will|can|when|once|before|without|you|your)\b/i;
const NOT_A_FILE = /^(?:node|next|vue|nuxt|three|d3|react|express|chart)\.js$/i;
const SKIPPED_HEADING = /\b(?:not done|next|plan|to do|todo|could|option|suggest|example|draft)/i;

/** "I created the image class in picture.py", said above the code itself, names the code shown and not a saved file. */
const SHOWN_CODE = /\b(?:class|function|method|snippet)\b/i;

function claims(reply: string): Array<{ said: string; kind: string; target: string }> {
  const found: Array<{ said: string; kind: string; target: string }> = [];
  let skip = false;
  const showsCode = reply.includes("```");
  // Code and quoted text are not the model speaking.
  for (const line of reply.replace(/```[\s\S]*?(?:```|$)/g, "\n").split("\n")) {
    const plain = line.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/, "").replace(/\*\*|__/g, "");
    if (/^#{1,6}\s/.test(line.trim()) || /^\s*\*\*[^*]+\*\*:?\s*$/.test(line)) skip = SKIPPED_HEADING.test(plain);
    if (skip || plain.startsWith(">")) continue;
    for (const sentence of plain.split(/(?<=[.!?])\s+/)) {
      if (sentence.endsWith("?")) continue;
      for (const { said, kind, re } of KINDS) {
        const match = re.exec(sentence);
        if (!match || HEDGE.test(match[1]!) || NOT_A_FILE.test(match[2]!)) continue;
        if (said === "wrote" && showsCode && SHOWN_CODE.test(match[1]!)) continue;
        found.push({ said, kind, target: match[2]! });
        break;
      }
    }
  }
  return found;
}

/**
 * The correction for a reply, or "" when every named claim has a step behind it.
 * `events` is the whole chat, so that telling again about earlier work stays true. `given` is what the model was
 * handed without a step, such as attached files; it can back a file, never a visit to a site.
 */
export function claimCorrection(reply: string, events: ClaimEvent[], given: string, runTools: number): string {
  const found = claims(reply);
  if (found.length === 0) return "";
  const denied = new Set(events.filter((e) => e.data.denied === true).map((e) => e.data.toolCallId));
  const args: string[] = [];
  const outputs: string[] = [];
  const reached: string[] = [];
  for (const e of events) {
    if (denied.has(e.data.toolCallId)) continue;
    if (e.type === "tool.requested") args.push(JSON.stringify(e.data.arguments ?? {}));
    if (e.type !== "tool.finished") continue;
    outputs.push(String(e.data.output ?? ""));
    // A search result naming a site is not a visit to it.
    if (!/search/.test(String(e.data.name))) reached.push(String(e.data.output ?? ""));
  }
  const where: Record<string, string> = {
    host: [...args, ...reached].join("\n").toLowerCase(),
    file: [...args, ...outputs, given].join("\n").toLowerCase(),
  };
  where.command = where.file!;
  const missing = found.filter(({ kind, target }) => {
    const name = target.toLowerCase();
    const sought = kind === "file" ? name.split("/").pop()! : kind === "command" ? name.split(/\s+/)[0]! : name;
    return !where[kind]!.includes(sought);
  });
  const lines = [...new Set(missing.map((c) => `Correction from Faraday: no step in this chat ${c.said} ${c.target}.`))].slice(0, 3).filter((line) => !reply.includes(line));
  if (lines.length === 0) return "";
  return lines.join("\n") + (runTools === 0 ? "\nNo tools ran for this reply." : "");
}
