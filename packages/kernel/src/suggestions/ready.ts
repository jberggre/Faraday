// Kinds of work Faraday can finish without guesswork. Code decides that each one is worth offering, and for all but
// messages code also writes the draft, so no model and no graphics card is needed.
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { writeFileSync } from "node:fs";
import { daysUntil, dayText, firstDate } from "./dates.ts";
import { fileKey, shortPath, type ReadFile } from "./documents.ts";
import { describeTidy, planTidy, sizeText, worthTidying, type TidyPlan } from "./tidy.ts";
import type { Maker, Suggestion } from "./types.ts";

/** Kinds whose draft is written by code the moment the idea is made. */
export const INSTANT: ReadonlySet<Maker> = new Set(["tidy", "reminder", "list"]);
/** Kinds only these rules offer, never the model. */
export const RULE_MADE: ReadonlySet<Maker> = new Set(["tidy", "reminder", "list", "message"]);

const DAY_MS = 86_400_000;
const REMIND_AHEAD_DAYS = 60;
const DATED_FACT = /\b(birthday|anniversary|renew\w*|expir\w*|due|deadline|appointment|warranty|insurance|registration|licen[cs]e|passport|subscription)\b/i;
const FOLLOW_UP = /\b(follow(?:ing)?[ -]?up|reply|respond|answer|email|e-mail|write (?:back|to)|message|get back to)\b/i;
export const MIN_LIST = 3;

export interface Reminder {
  text: string;
  /** Unix seconds. */
  at: number;
  due: string;
}

export interface ReadyIdea {
  card: Suggestion;
  /** Files of the finished draft, for the instant kinds. */
  files: Array<{ name: string; body: string }>;
}

export interface ReadyInput {
  now: Date;
  home: string;
  /** What was noticed in the owner's files. Empty when "Your files" is off. */
  files: ReadFile[];
  /** Saved facts. Empty when "Saved facts" is off. */
  facts: Array<{ id: string; text: string }>;
  /** The Downloads folder, or null when that source is off. */
  downloads: string | null;
  allowed: (path: string) => boolean;
  /** Reminders that already exist, so none is offered twice. */
  reminders: string[];
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Two days before at nine, else the day before, else nothing: too late to be worth a reminder. */
export function remindAt(due: string, now: Date): number | null {
  const [y, m, d] = due.split("-").map(Number);
  for (const ahead of [2, 1, 0]) {
    const at = new Date(y, m - 1, d - ahead, 9, 0).getTime();
    if (at > now.getTime()) return Math.floor(at / 1000);
  }
  return null;
}

const longDay = (seconds: number) => new Date(seconds * 1000).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });

function card(over: Pick<Suggestion, "topic" | "area" | "title" | "why" | "offer" | "maker" | "factKeys" | "facts">, now: number, score: number): Suggestion {
  return { id: randomUUID(), project: null, score, autoDraft: false, status: "proposed", note: "", draftDir: null, sessionId: null, createdAt: now, snoozedUntil: null, updatedAt: now, ...over };
}

/** Text of a reminder draft. `readReminder` reads it back when the owner presses Use it. */
function reminderDraft(reminder: Reminder): ReadyIdea["files"] {
  return [
    { name: "README.md", body: `# Reminder\n\n${reminder.text}\n\nFaraday would remind you on ${longDay(reminder.at)} at 9:00. The date it is about is ${reminder.due}.\n\nSet the reminder does it. You can undo it here, or delete it on the Automate page.\n` },
    { name: "reminder.json", body: `${JSON.stringify(reminder)}\n` },
  ];
}

function reminderIdea(input: ReadyInput, key: string, subject: string, from: string, due: string, fact: string): ReadyIdea | null {
  const days = daysUntil(due, input.now);
  if (days < 1 || days > REMIND_AHEAD_DAYS) return null;
  const at = remindAt(due, input.now);
  const text = clip(`${subject} (${due})`, 300);
  if (at === null || input.reminders.includes(text)) return null;
  return {
    card: card({ topic: `reminder:${key}:${due}`, area: "Dates", maker: "reminder", factKeys: [key], facts: [fact], title: clip(`Remind you: ${subject}`, 90), why: `${from} mentions ${due}, ${days} day(s) from now, and you have no reminder for it.`, offer: "A reminder two days before. Look at it, then press Set the reminder." }, input.now.getTime(), 4.5 - days / 100),
    files: reminderDraft({ text, at, due }),
  };
}

function reminders(input: ReadyInput): ReadyIdea[] {
  const out: ReadyIdea[] = [];
  for (const file of input.files) {
    const due = file.due || "";
    if (!file.open || !due) continue;
    const idea = reminderIdea(input, fileKey(file.path), file.open, `Your file ${basename(file.path)}`, due, `The owner's file ${shortPath(file.path, input.home)}: ${file.open}`);
    if (idea) out.push(idea);
  }
  for (const fact of input.facts) {
    if (!DATED_FACT.test(fact.text)) continue;
    const due = firstDate(fact.text, input.now);
    const idea = due ? reminderIdea(input, `fact:${fact.id}`, fact.text.replace(/\s+/g, " ").trim(), "Something you asked me to remember", due, `Saved fact: ${fact.text}`) : null;
    if (idea) out.push(idea);
  }
  return out;
}

function messages(input: ReadyInput): ReadyIdea[] {
  return input.files
    .filter((f) => f.open && (f.kind === "reply" || (f.kind === "task" && FOLLOW_UP.test(f.open))) && input.now.getTime() - f.mtime < 90 * DAY_MS)
    .map((f) => {
      // Someone asked: what to answer is the owner's to say. Chasing something up needs no decision.
      const reply = f.kind === "reply";
      const offer = reply ? "Say in a few words what you want to answer, and I write it as a message you can copy. Faraday sends nothing." : "A short follow-up you can copy and send yourself. Faraday sends nothing.";
      const made = card({ topic: `message:${reply ? "reply" : "follow"}:${fileKey(f.path)}`, area: "Messages", maker: "message", factKeys: [fileKey(f.path)], facts: [`The owner's file ${shortPath(f.path, input.home)}: ${f.open}`], title: clip(`Write the ${reply ? "reply" : "follow-up"} for ${basename(f.path)}`, 90), why: f.open, offer }, input.now.getTime(), 4.2);
      return { card: { ...made, autoDraft: !reply }, files: [] };
    });
}

async function tidyIdea(input: ReadyInput): Promise<ReadyIdea[]> {
  if (!input.downloads) return [];
  const plan = await planTidy(input.downloads, input.now.getTime(), input.allowed);
  if (!worthTidying(plan)) return [];
  const summary = `${plan.moves.length} file(s), ${sizeText(plan.bytes)}, in ${basename(plan.folder)} are exact copies, old installers or unfinished downloads.`;
  return [{
    card: card({ topic: "tidy:downloads", area: "Tidying", maker: "tidy", factKeys: ["downloads:tidy"], facts: [summary], title: `Tidy your ${basename(plan.folder)} folder`, why: summary, offer: "They move into one folder inside it. Nothing is deleted, and you can undo it." }, input.now.getTime(), 4),
    files: [{ name: "README.md", body: describeTidy(plan) }, { name: "plan.json", body: `${JSON.stringify(plan satisfies TidyPlan)}\n` }],
  }];
}

/** A cell that a spreadsheet cannot take for a formula. */
const cell = (text: string) => `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;

function openList(input: ReadyInput): ReadyIdea[] {
  const open = input.files.filter((f) => f.open).sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || b.mtime - a.mtime);
  if (open.length < MIN_LIST) return [];
  const rows = open.slice(0, 100).map((f) => ({ what: f.open, due: f.due && daysUntil(f.due, input.now) >= 0 ? f.due : "", file: shortPath(f.path, input.home), changed: dayText(new Date(f.mtime)) }));
  const list = [`# Still open in your files`, "", `Noted on ${dayText(input.now)}. Each line is one sentence about one file, so check the file before you act on it.`, "", ...rows.map((r) => `- [ ] ${r.what}${r.due ? ` (by ${r.due})` : ""} — ${r.file}`), ""].join("\n");
  const csv = [["What is open", "Date", "File", "Last changed"].join(","), ...rows.map((r) => [r.what, r.due, r.file, r.changed].map(cell).join(","))].join("\n");
  return [{
    card: card({ topic: "list:open", area: "Your files", maker: "list", factKeys: ["list:open"], facts: [`${open.length} of your files have something still open.`], title: "One list of what is still open in your files", why: `${open.length} files have something unfinished or waiting.`, offer: "A checklist and a spreadsheet, soonest date first." }, input.now.getTime(), 3.6),
    files: [{ name: "README.md", body: list }, { name: "open-items.csv", body: `${csv}\n` }],
  }];
}

/** Everything the rules can offer right now, the most pressing first. */
export async function readyIdeas(input: ReadyInput): Promise<ReadyIdea[]> {
  return [...reminders(input), ...messages(input), ...(await tidyIdea(input)), ...openList(input)].sort((a, b) => b.card.score - a.card.score);
}

/** Never nag: one that is waiting, refused for good, or answered in the last 30 days is not offered again. */
export function alreadyOffered(topic: string, past: Suggestion[], now: number): boolean {
  return past.some((s) => s.topic === topic && s.status !== "expired" && (s.status === "never" || ["proposed", "drafting", "ready", "failed", "snoozed"].includes(s.status) || now - s.updatedAt < 30 * DAY_MS));
}

/** True after two "No thanks" in a row for this kind of work, for 30 days from the second. */
export function kindIsQuiet(maker: Maker, past: Suggestion[], now: number): boolean {
  const answered = past.filter((s) => s.maker === maker && ["used", "discarded", "never"].includes(s.status)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 2);
  return answered.length === 2 && answered.every((s) => s.status !== "used") && now - answered[0].updatedAt < 30 * DAY_MS;
}

export function writeReady(dir: string, files: ReadyIdea["files"]): void {
  for (const file of files) writeFileSync(join(dir, file.name), file.body, "utf8");
}
