// What a person typed. A shipped everyday word with a value clearly after it is kept here with no question. Otherwise
// Faraday does not guess what the sentence means: it shows the exact text and asks, and where nobody can answer it
// keeps the text here.

import type { Action, PolicyVerdict } from "@faraday/protocol";
import { checkOutbound, type FencePolicy } from "./fenceFloor.ts";
import { DESCRIBES, LOG_IN, PIN, everydayBlock } from "./wordRules.ts";
import { PROSE, wordsForWork } from "./secretValues.ts";

const WORD = /(?<![\w.$-])(passwords?|passwd|passphrases?|passcodes?|secrets?|api[_ -]?keys?|private|confidential)(?![\w-])/i;
const NOUN = String.raw`(?:pass(?:word|wd|phrase|code)|secret(?:\s+(?:word|code))?|api[_ -]?key|pin(?:\s+(?:code|number))?)`;
const VALUE_AFTER = new RegExp(String.raw`(?<![\w.$-])${NOUN}(?:\s+(?:for|to|on|of)(?:\s+[\w-]+){1,3}?)?(?:\s*[:=]|'s\b|\s+(?:is|was)\b)[ \t]*["'\x60]?([^\s"'\x60]{3,})`, "gi");
const VALUE_BEFORE = new RegExp(String.raw`[^\s.,]{4,}\s+is\s+(?:my|our)\s+(?:new\s+)?${NOUN}\b`, "i");
/** Words that go on to talk about it, where a value would stand. */
const TALK = /^(?:a|an|the|in|on|of|for|to|at|by|that|this|it|its|what|when|where|how|if|my|your|their|being|getting|not|no|set|reset|used|sent|read|gone|fine|working|also|now|still|already|just|only|confusing|unclear|too)\b/i;

export function valueFollows(text: string): boolean {
  if (PIN.test(text) || VALUE_BEFORE.test(text)) return true;
  return [...text.matchAll(VALUE_AFTER)].some((match) => !TALK.test(match[1]!) && !DESCRIBES.test(match[1]!));
}

export type PersonText = { kind: "send" } | { kind: "block"; reason: string } | { kind: "ask"; word: string };

/** Only for the shipped words: an edited list blocks in the fence itself, and so do keys, values and private places. */
export function screenPerson(policy: FencePolicy, text: string): PersonText {
  if (!policy.checks || wordsForWork(policy.keywords).length === policy.keywords.length) return { kind: "send" };
  const word = WORD.exec(text)?.[1]?.toLowerCase() ?? (LOG_IN.test(text) ? "log in with" : null);
  if (valueFollows(text)) return { kind: "block", reason: `The word "${word ?? "PIN"}" is followed by what looks like the value itself, so this stays on this computer.` };
  return word ? { kind: "ask", word } : { kind: "send" };
}

/** Text read from a note or a document: not typed just now and not code, so a word that may carry a value keeps it. */
export function noteKeeps(policy: FencePolicy, path: string, text: string): boolean {
  return policy.checks && PROSE.test(path) && wordsForWork(policy.keywords).length < policy.keywords.length && (/\bconfidential\b/i.test(text) || everydayBlock(text) !== null);
}

/** The same, for a path with no card to answer: the word is named and nothing is sent. */
export function nobodyToAsk(word: string): string {
  return `It says "${word}", and nobody here can be asked whether to send it, so it stays on this computer.`;
}

/** Runs started with nobody watching, such as a scheduled job. */
export const unattendedRuns = new Set<string>();

type Asker = { proposeApproval: (action: Action, verdict: PolicyVerdict, sessionId: string, runId: string) => Promise<boolean> };
type Question = { to: string[]; word: string; body: string; sessionId: string; runId: string };
const answers = new Map<string, { to: Set<string>; answer: Promise<boolean> }>();

const named = (to: string[]): string => (to.length > 1 ? `${to.slice(0, -1).join(", ")} and ${to.at(-1)}` : to[0]!);

/** One answer covers this exact text, for this run and the helpers the card named. Another helper asks again. */
function ask(asker: Asker, question: Question): Promise<boolean> {
  const key = `${question.runId}\n${question.body}`;
  const earlier = answers.get(key);
  if (earlier && question.to.every((name) => earlier.to.has(name))) return earlier.answer;
  const action: Action = {
    kind: "network",
    tool: "send_text",
    summary: `Send this to ${named(question.to)}? It says "${question.word}".`,
    preview: { kind: "text", body: question.body },
    effects: { hosts: question.to, onlyOnce: true, sendOrKeep: true },
    dataClasses: ["private-keyword"],
    reversible: false,
    risk: "high",
    ownerAct: false,
  };
  const answer = asker.proposeApproval(action, { verdict: "ask", code: "private_word", reason: `Goes to ${named(question.to)} only if you choose Send it.` }, question.sessionId, question.runId);
  answers.set(key, { to: new Set(question.to), answer });
  if (answers.size > 500) answers.delete(answers.keys().next().value!);
  return answer;
}

type Send = { policy: FencePolicy; to: string[]; sessionId: string; runId: string; canAsk: boolean };

/** Keys, values, the owner's words and private places are the fence's to refuse; this is only about what was typed. */
export async function maySendTyped(asker: Asker, input: Send & { text: string }): Promise<string | null> {
  const found = screenPerson(input.policy, input.text);
  if (found.kind === "send") return null;
  if (found.kind === "block") return found.reason;
  if (!input.canAsk || unattendedRuns.has(input.runId)) return nobodyToAsk(found.word);
  return (await ask(asker, { ...input, word: found.word, body: input.text })) ? null : `You chose to keep the text that says "${found.word}" on this computer.`;
}

/** Lines of files or of a change that may hold a password. True only when the owner saw them and said to send them. */
export async function maySendLines(asker: Asker, input: Send & { lines: { at: string; text: string; word: string }[] }): Promise<boolean> {
  if (input.lines.length === 0 || !input.canAsk || unattendedRuns.has(input.runId)) return false;
  const body = `These lines may hold a password:\n${input.lines.slice(0, 40).map((line) => `${line.at}: ${line.text}`).join("\n")}`;
  return ask(asker, { ...input, word: input.lines[0]!.word, body });
}
