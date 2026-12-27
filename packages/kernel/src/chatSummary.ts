// What stays of older messages once a chat is too long to send whole: what the owner asked for, what was decided,
// what is still open and what comes next. It is picked by rules, not written by a model, so the same old messages
// always give the same text and the model does not have to read the chat again. The stored chat is never changed.

import type { HistoryItem } from "./context.ts";

export const SUMMARY_HEADING = "Earlier conversation summary (lossy; short quotes from older messages, and a later line replaces an earlier one):";
const LINE_LIMIT = 200;

const DECIDED = /\b(always|never|don't|do not|must|from now on|instead|let's|let us|we'll|we will|decided?|agreed|go with|stick with|make sure|actually|prefer|should|shouldn't|only|no more|rather than)\b|^(yes|no|ok|okay|sure)\b[,.! ]+\S/i;
const OPEN = /\b(not sure|undecided|open question|haven't decided|have not decided|still (need|have) to (decide|choose|pick|figure)|need to (decide|choose)|decide later|tbd)\b/i;
const NEXT = /\b(next step|next,|next:|to-?do|remaining|still (need|have) to|follow[- ]?up|after (that|this)|later|tomorrow|then (we|i)|we need to|i need to|don't forget)\b/i;
const DETAIL = /\d|\b(my|our|is|are|called|named)\b|(?<=\S )\p{Lu}\p{Ll}+/u;

type Kind = "first" | "decided" | "open" | "next" | "said";
interface Line {
  at: number;
  kind: Kind;
  text: string;
  /** Lower is kept first. */
  rank: number;
}

const short = (text: string): string => (text.length <= LINE_LIMIT ? text : `${text.slice(0, text.lastIndexOf(" ", LINE_LIMIT) + 1 || LINE_LIMIT).trimEnd()}...`);

/** Sentences of one message, without code blocks. A message with a file is read from the owner's own words on. */
function sentences(item: HistoryItem): string[] {
  const mark = item.pinned ? item.content.lastIndexOf("The owner's message: ") : -1;
  const own = item.pinned ? (mark >= 0 ? item.content.slice(mark + "The owner's message: ".length) : "") : item.content;
  return own
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .split(/\n+|(?<=[.!?])\s+(?=[\p{Lu}\d"'])/u)
    .map((part) => part.replace(/^[\s>*#-]+/, "").replace(/\s+/g, " ").trim())
    .filter((part) => part.length > 1);
}

function read(items: HistoryItem[]): Line[] {
  const lines: Line[] = [];
  let asked: { at: number; text: string } | null = null;
  items.forEach((item, index) => {
    const parts = sentences(item);
    const owner = item.role === "user";
    const add = (kind: Kind, text: string, rank: number, offset: number): void => {
      lines.push({ at: index + offset / 1000, kind, text: short(text), rank });
    };
    if (!owner) {
      const question = [...parts].reverse().find((part) => part.endsWith("?"));
      if (question) asked = { at: index, text: question };
      parts.forEach((part, i) => {
        if (part === question) return;
        if (OPEN.test(part)) add("open", `you: ${part}`, 2, i);
        else if (NEXT.test(part)) add("next", `you: ${part}`, 2, i);
        else if (i === 0) add("said", `you: ${part}`, 6, i);
      });
      return;
    }
    // The answer to a question Faraday asked is a decision, and only means something next to the question.
    if (asked && parts[0] && !parts[0].endsWith("?")) add("decided", `you asked "${short(asked.text)}" and the owner said: ${parts[0]}`, 1, 0);
    const answered = asked !== null;
    asked = null;
    parts.forEach((part, i) => {
      if (index === 0 && i < 3) add("first", part, 0, i);
      else if (OPEN.test(part)) add("open", part, 1, i);
      else if (DECIDED.test(part)) add("decided", part, 1, i);
      else if (NEXT.test(part)) add("next", part, 2, i);
      else if (answered && i === 0) return;
      else if (part.endsWith("?")) add("said", `owner asked: ${part}`, 5, i);
      else add("said", `owner: ${part}`, DETAIL.test(part) ? 3 : 4, i);
    });
  });
  // A question nobody answered stays open.
  const last = asked as { at: number; text: string } | null;
  if (last) lines.push({ at: last.at, kind: "open", text: short(`you asked: ${last.text}`), rank: 1 });
  return lines;
}

const SECTIONS: Array<[Kind, string]> = [
  ["first", "First asked:"],
  ["decided", "Decisions and rules:"],
  ["open", "Open questions:"],
  ["next", "Next steps:"],
  ["said", "Also said:"],
];

export function summarizeEarlier(items: HistoryItem[], maxChars: number): string {
  const all = read(items);
  // The most telling lines first, and the newest of each sort.
  const order = [...all].sort((a, b) => a.rank - b.rank || b.at - a.at);
  const room = maxChars - SUMMARY_HEADING.length - SECTIONS.reduce((sum, [, title]) => sum + title.length + 1, 0);
  const taken = new Set<Line>();
  const seen = new Set<string>();
  let used = 0;
  for (const line of order) {
    const key = line.text.toLowerCase();
    if (seen.has(key) || used + line.text.length + 3 > room) continue;
    seen.add(key);
    taken.add(line);
    used += line.text.length + 3;
  }
  const out = [SUMMARY_HEADING];
  for (const [kind, title] of SECTIONS) {
    const found = all.filter((line) => taken.has(line) && line.kind === kind).sort((a, b) => a.at - b.at);
    if (found.length > 0) out.push(title, ...found.map((line) => `- ${line.text}`));
  }
  return out.join("\n");
}
