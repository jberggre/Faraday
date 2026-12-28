// Which saved facts go with a question: the ones about it, never one that a newer fact has replaced, and never a
// local-only one to an online model. Matching is by words, on this computer, with no model call.

import type { Fact } from "@faraday/protocol";
import { nowUnix } from "@faraday/protocol";
import { searchWords } from "./remember.ts";

const MOST = 8;
const MOST_CHARS = 3000;

// Words that say nothing about the subject of a question.
const FILLER = new Set("use used using get got make made need want new one some any all day today now just like also then than there here them they his her their which into over more most very much thing help show list give take going work write tell say said run set put see saw good best right next last first time way not but if or so as am being no yes".split(" "));
const subjectWords = (text: string): string[] => searchWords(text).filter((word) => !FILLER.has(word));

const STANDING = /^(please )?(always|never)\b|\b(reply|answer|respond|call me|address me)\b/i;
const ABOUT_MEMORY = /\b(what (do|did) you (remember|know)|what have i (told|asked you to remember)|about me)\b/i;

const same = (a: string, b: string): boolean => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));

// ---- Contradiction. Deliberately narrow: keeping two facts costs a line, dropping a true one loses it.

const plain = (text: string): string => text.trim().replace(/[.!]+$/, "").replace(/^(remember that|note that|actually|update)[:,]? /i, "").replace(/\bnow |\bcurrently /gi, "");
// A thing that has one value at a time.
const SINGLE = /\b(favou?rite|preferred|default|address|e-?mail|phone|number|name|version|port|deadline|budget|birthday|time ?zone|editor|language|manager)\b/i;
const SLOT = /^((?:my|our|the) [\p{L}\p{N}' -]{2,40}?|[\p{Lu}][\p{Ll}]+'s [\p{L}\p{N}' -]{2,30}?) (?:is|are|=|:) (.+)$/iu;
const NAMELIKE = /^(a |an |the |\d|\p{Lu})/u;
const HABIT = /^(i|we) (prefer|use|like|drink|drive) .+?( (?:for|as) .+)$/i;
const ONE_PLACE = /^(i|we) (live in|work at|work for|bank with|go by) /i;

/** What the newer fact says is over: "no longer X", "switched from X to Y". */
function retired(text: string): string[] {
  const from = /\b(?:switched|moved|changed|migrated) (?:away )?from (.+?) to\b/i.exec(text)?.[1];
  const gone = /\b(?:no longer|stopped|quit|gave up)\b(?: (?:use|using|have|having|like|liking|drink|drinking|work at|working at|live in|living in))? (.+)$/i.exec(text)?.[1]
    ?? /\b(?:don't|do not|doesn't|does not) (?:use|have|like|drink) (.+?) (?:any ?more|any longer)$/i.exec(text)?.[1];
  return subjectWords(from ?? gone ?? "");
}

function replaces(newer: Fact, older: Fact): boolean {
  if (newer.workspaceId && older.workspaceId && newer.workspaceId !== older.workspaceId) return false;
  const a = plain(newer.text);
  const b = plain(older.text);
  const gone = retired(a);
  if (gone.length > 0) {
    const have = subjectWords(b);
    if (gone.every((word) => have.some((other) => same(word, other))) && retired(b).length === 0) return true;
  }
  const slotA = SLOT.exec(a);
  const slotB = SLOT.exec(b);
  if (slotA && slotB && slotA[1]!.toLowerCase() === slotB[1]!.toLowerCase()) {
    return SINGLE.test(slotA[1]!) || (NAMELIKE.test(slotA[2]!) && NAMELIKE.test(slotB[2]!));
  }
  const habitA = HABIT.exec(a);
  const habitB = HABIT.exec(b);
  if (habitA && habitB && habitA[2]!.toLowerCase() === habitB[2]!.toLowerCase() && habitA[3]!.toLowerCase() === habitB[3]!.toLowerCase()) return true;
  const placeA = ONE_PLACE.exec(a);
  const placeB = ONE_PLACE.exec(b);
  return Boolean(placeA && placeB && placeA[2]!.toLowerCase() === placeB[2]!.toLowerCase());
}

/** The facts that still hold. `facts` is newest first, as the store lists them; so is the answer. */
export function currentFacts(facts: Fact[], now = nowUnix()): Fact[] {
  const kept: Fact[] = [];
  for (const fact of facts) {
    if (fact.expiresAt && fact.expiresAt <= now) continue;
    if (!kept.some((newer) => replaces(newer, fact))) kept.push(fact);
  }
  return kept;
}

// ---- Fitting the question.

function about(facts: Fact[], question: string): Fact[] {
  const words = subjectWords(question);
  if (words.length === 0) return [];
  const have = facts.map((fact) => subjectWords(fact.text));
  // A word that many facts share says less than one that few do.
  const weight = words.map((word) => Math.log(1 + facts.length / Math.max(1, have.filter((list) => list.some((other) => same(word, other))).length)));
  return facts
    .map((fact, i) => ({ fact, i, score: words.reduce((sum, word, w) => sum + (have[i]!.some((other) => same(word, other)) ? weight[w]! : 0), 0) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((entry) => entry.fact);
}

export interface PickOptions {
  /** False for a model that runs online. It never gets a local-only fact. */
  local?: boolean;
  /** The owner's message before this one, for a follow-up such as "and the other one?". */
  previous?: string;
}

/** `all` is every fact, newest first. Replaced facts are dropped before privacy, so a stale public one cannot come back. */
export function pickFacts(all: Fact[], question: string, options: PickOptions = {}): Fact[] {
  const usable = currentFacts(all).filter((fact) => options.local !== false || fact.privacy !== "private");
  if (ABOUT_MEMORY.test(question)) return limit(usable);
  const standing = usable.filter((fact) => STANDING.test(fact.text)).slice(0, 3);
  const rest = usable.filter((fact) => !standing.includes(fact));
  let found = about(rest, question);
  if (found.length === 0 && options.previous && subjectWords(question).length <= 3) found = about(rest, options.previous);
  return limit([...standing, ...found]);
}

function limit(facts: Fact[]): Fact[] {
  let chars = 0;
  return facts.slice(0, MOST).filter((fact) => (chars += fact.text.length) <= MOST_CHARS);
}

export function factBlock(facts: Fact[]): string {
  if (facts.length === 0) return "";
  return `Saved facts that may matter for this message (from the owner's memory list, may be out of date):\n${facts.map((fact) => `- [${fact.scope}] ${fact.text} (source: ${fact.source})`).join("\n")}`;
}
