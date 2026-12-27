// A password written loosely, in a comment, a text string or a reply: "password is hunter2", "pw: hunter2". One with
// digits or signs is a secret. A plain word after it is unclear, and then the owner is shown the line and asked.

import { DESCRIBES } from "./wordRules.ts";

const NOUN = String.raw`(?:pw|pwd|pass(?:word|wd|phrase|code)|secret(?:\s+(?:word|code))?|api[_ -]?key)`;
const GIVEN = new RegExp(String.raw`(?<![\w.$-])${NOUN}(?:\s+(?:for|to|on|of)(?:\s+[\w-]+){1,3}?)?(?:\s*[:=]|'s\b|\s+(?:is|was)\b)[ \t]*["'\x60]?([^\s"'\x60,;]{4,})`, "gi");
/** Words that talk about it, types, stand-ins and names in code. None of them is a value. */
const NOT_A_VALUE = /^(?:a|an|the|in|on|of|for|to|at|by|that|this|it|its|what|when|where|how|if|my|your|their|being|getting|not|no|set|reset|used|sent|read|gone|fine|working|also|now|still|already|just|only|confusing|unclear|too|string|number|boolean|object|none|null|undefined|true|false|redacted|changeme|example\w*|your[-_]\w+|test\w*|fake\w*|dummy|password|secret|token|x+|\*+)[.:!?)]*$/i;
const CODE_LIKE = /[()[\]{}<>$]|^[a-z]+(?:[A-Z][a-z0-9]*)+$|^[A-Z][a-z]+$|^\w+\.\w+/;
const COMMENT = /(?:^\s*[+-]?\s*(?:\/\/|#|\/\*|\*|<!--|--)|\s(?:\/\/|#)\s).*$/;
const STRING = /(["'\x60])(?:(?!\1)[^\\\n]|\\.)*\1/g;
const CODE_LINE = /[;{}]\s*$|=>|===|^\s*[+-]?\s*(?:const|let|var|function|import|export|return|if|def|class)\b/;

export type Loose = { line: number; text: string; word: string; clear: boolean };

export function looseLines(text: string): Loose[] {
  const found: Loose[] = [];
  text.split("\n").forEach((line, index) => {
    // Of a line of code only its comment and its strings are sentences; any other line is read whole.
    const parts = CODE_LINE.test(line) ? [COMMENT.exec(line)?.[0] ?? "", ...[...line.matchAll(STRING)].map((match) => match[0].slice(1, -1))] : [line];
    for (const part of parts) {
      for (const match of part.matchAll(GIVEN)) {
        const value = match[1]!.replace(/[.!?:]+$/, "");
        if (value.length < 4 || NOT_A_VALUE.test(value) || DESCRIBES.test(value) || CODE_LIKE.test(value)) continue;
        const word = new RegExp(NOUN, "i").exec(match[0])![0].toLowerCase();
        found.push({ line: index + 1, text: line.trim().slice(0, 200), word, clear: /\d|[!@#%^&*+=?~]/.test(value) });
      }
    }
  });
  return found;
}
