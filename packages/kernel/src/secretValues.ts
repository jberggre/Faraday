// Whether a file that is about to be copied for an outside helper holds a real secret. It goes by key formats and by
// values that look like keys, not by everyday words: source code says "password" and "private" all the time.

import { classifyForLeaving } from "./fence.ts";
import { looseLines } from "./loosePasswords.ts";
import { everydayBlock } from "./wordRules.ts";

/** Privacy words that are ordinary words. Any other word the owner set still keeps a file back. */
const EVERYDAY = new Set(["private", "secret", "password", "passphrase", "api_key"]);

const NAME = String.raw`[\w-]*(?:passw(?:or)?d|passwd|passphrase|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[\w-]*`;
/** An unquoted one, only in files that are settings or notes: in code it is a variable or a type. */
const BARE = new RegExp(String.raw`(?:^|[\s{,])(?:export\s+)?${NAME}["']?[ \t]*(?:=|:|[ \t](?:is|was)[ \t])[ \t]*([^\s"'\x60#,;]{6,})`, "gim");
export const PROSE = /(^|\/)(readme|notes?|todo)$|\.(txt|md|markdown|rst|rtf|csv|tsv|docx|xlsx|pdf|odt)$/i;
const SETTINGS_OR_NOTES = /(^|\/)[^/.]+$|\.(env|ini|cfg|conf|toml|ya?ml|properties|txt|md|sh)$|(^|\/)\.[^/]*(rc|env)[^/]*$/i;
/** Stand-ins written where a real value would go. */
const STAND_IN = /^(<.*>|\$.*|%.*%|\{.*\}|x{3,}|\*{3,}|\.{3,}|change[-_]?me.*|your[-_].*|example.*|redacted|none|null|undefined|true|false|string|required|optional)$/i;

/** The list as Faraday ships it. A saved list that differs was edited, and then its words are all the owner's. */
const SHIPPED = ["private", "confidential", "secret", "password", "passphrase", "api_key"];

/** The words that keep a task or a piece of code back: all of them, unless the list was never touched. */
export function wordsForWork(keywords: readonly string[]): string[] {
  const words = keywords.map((word) => word.trim().toLowerCase());
  const untouched = words.length === SHIPPED.length && SHIPPED.every((word) => words.includes(word));
  return untouched ? [] : [...keywords];
}

/** Any quoted value given to such a name is a secret, unless it is plainly a stand-in, a test value or a name. */
const ASSIGNED = new RegExp(String.raw`(?<![\w-])(${NAME})["'\x60]?\s*(?::|={1,3}|:=|=>|!==?)\s*(["'\x60])((?:(?!\2)[^\n]){3,})\2`, "gi");
const ABOUT_THE_FIELD = /(?:label|error|message|msg|hint|field|placeholder|title|text|url|path|type|regex|pattern|header|param|column|prompt|name)$/i; // placeholder-ok
const TEST_VALUE = /^(?:test|fake|dummy|sample|mock|example|changeme|change-me|password|secret|token|passphrase|letmein|wrong|foo|bar|x+|\*+)(?:[-_ ]?(?:password|secret|token|value|key|123))?$/i;
const NAMES_A_THING = /^[a-z]+(?:[_-](?:token|password|secret|key|id))+$|^(?:[a-z]+[_-])*(?:token|password|secret)[_-][a-z]+$/i;
/** A name, then = or : and one plain value that ends the line, as in a settings file or a note. */
const ENDS_LINE = new RegExp(String.raw`^[+-]?\s*(?:export\s+)?${NAME}["']?[ \t]*[=:][ \t]*([^\s"'\x60#,;()<>{}\[\].]{6,})[ \t]*$`, "gim");
/** camelCase or a type name is code naming a thing, not the thing. */
const CODE_NAME = /^[a-z]+(?:[A-Z][a-z]*)+$|^[A-Z][a-z]+(?:[A-Z][a-z]*)*$/;

const assignsValue = (text: string): boolean =>
  [...text.matchAll(ASSIGNED)].some((match) => !ABOUT_THE_FIELD.test(match[1]!) && !STAND_IN.test(match[3]!) && !TEST_VALUE.test(match[3]!) && !NAMES_A_THING.test(match[3]!));

/** "my password is sunflower" or "the PIN is 4821" gives a value away wherever it is written. */
const GIVEN_AWAY = new RegExp(String.raw`\b(?:my|our|wifi|wi-fi|router)\b[^.\n]{0,30}${NAME}[ \t]+is[ \t]+(?!not\b|never\b|stored\b|hashed\b|checked\b|wrong\b|missing\b|empty\b|required\b)[^\s.,;]{4,}|\bpin(?:[ \t]+is|'s|[ \t]*[:=])[ \t]*\d{3,}`, "i");

/** Whether a task's wording or a piece of code writes a secret out. Key formats are checked by the fence. */
export function wordingGivesSecret(text: string): boolean {
  if (GIVEN_AWAY.test(text)) return true;
  if (assignsValue(text)) return true;
  if (looseLines(text).some((found) => found.clear)) return true;
  if ([...text.matchAll(new RegExp(BARE.source, "gim"))].some((match) => /\d|[!@#$%^&*+=?~]/.test(match[1]!) && !/[()<>[\]{}]/.test(match[1]!) && !STAND_IN.test(match[1]!))) return true;
  return [...text.matchAll(ENDS_LINE)].some((match) => !STAND_IN.test(match[1]!) && !CODE_NAME.test(match[1]!));
}

/** `unclearToo`: a loosely written password with a plain word after it also keeps the file, unless the owner said send. */
export function holdsSecret(path: string, text: string, keywords: readonly string[], unclearToo = true): boolean {
  // In a source file only the words the owner added count. A note keeps "confidential" as well.
  const skipped = PROSE.test(path) ? EVERYDAY : new Set(SHIPPED);
  const own = keywords.filter((word) => !skipped.has(word.trim().toLowerCase()));
  // Key formats and the owner's own words. The loose "password = anything" rule is replaced by the two below.
  if (classifyForLeaving({ text, keywords: own }).findings.some((finding) => finding.rule !== "password-assignment")) return true;
  if (assignsValue(text) || GIVEN_AWAY.test(text)) return true;
  if (looseLines(text).some((found) => unclearToo || found.clear)) return true;
  if (PROSE.test(path) && everydayBlock(text) !== null) return true;
  return SETTINGS_OR_NOTES.test(path) && [...text.matchAll(BARE)].some((match) => !STAND_IN.test(match[1]!) && !/[()<>[\]]/.test(match[1]!));
}

/** The word a blocked value was written after, to name it in the message. Never the value. */
export function namedWord(text: string): string | null {
  const loose = looseLines(text).find((found) => found.clear);
  if (loose) return loose.word;
  return /(?<![\w.$-])(password|passwd|passphrase|passcode|secret|api[_ -]?key|pin)(?![a-z])/i.exec(text)?.[1]?.toLowerCase() ?? null;
}
