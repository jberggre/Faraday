// What the shipped everyday words still block. "Fix the password field" is about a feature; "my password is sunflower"
// gives one away. Passwords never leave the computer, so anything that is not clearly the first kind is blocked.

const WORD = /(?<![\w.$-])(passwords?|passwd|passphrases?|passcodes?|secrets?|api[_ -]?keys?|private)(?![\w-])/gi;

/** What may come straight after the word when it names a feature or a piece of code. */
const FEATURE = String.raw`(?:fields?|checks?|checking|screen|page|forms?|inputs?|box|reset|change|validation|validator|hash(?:ing|es)?|policy|rules?|strength|length|prompt|dialog|manager|handling|logic|functions?|methods?|helpers?|class|tests?|code|module|feature|flow|settings?|columns?|variables?|parameters?|arguments?|propert(?:y|ies)|types?|options?|button|label|errors?|messages?|files?|storage|store|endpoint|route|recovery|protection|authentication|login|sign[- ]?in|readonly|static|members?|repo(?:sitory)?|branch|keys?)`;
/** Words after which no value is being handed over: "passwords stay private", "the secret in settings". */
const PLAIN = String.raw`(?:and|or|in|on|of|when|after|before|from|with(?!\s+\S*\d)|stays?|are|must|should|can|will|never|remains?|still|so|but|then)`;
/** What a feature can be said to be, so "the password check is broken" passes and "the password is sunflower" does not. */
export const DESCRIBES = /^(?:not\b|never\b|too\b|no longer\b|(?:broken|wrong|missing|empty|required|optional|hidden|failing|slow|shown|stored|hashed|checked|validated|encrypted|compared|ignored|rejected|accepted|saved|kept|left|sent|logged|visible|masked|incorrect|invalid|correct|weak|case-sensitive)\b)/i;
const ENDS = /^["'`)\]]*(?:[.!?,;](?=\s|$)|$)/;
/** The value came first: "sunflower is my password", "use sunflower as the password". */
const GIVEN_BEFORE = /(?:\b(?:my|our|his|her)\s+(?:\w+\s+){0,2}|(?:\b(?:is|as|was)\b|'s|=|:)\s*(?:the|a|an|my|our)?\s*(?:\w+\s+)?)$/i;
/** With nothing after it, a password word passes only as the thing being worked on: "check the password." */
const WORKED_ON = /\b(?:check|fix|add|remove|validate|hash|mask|hide|show|test|encrypt|rename|refactor|handle|store|save|reset|rotate|verify|compare)(?:s|es|ing)?\s+(?:(?:the|a|an|each|all|every)\s+)?$/i;
const POINTS_AT_VALUE = /(?:[:=]|'s\b|\b(?:is|was|are|be|to|as|equals?|accept|use|contain|match)\b)\s*(?=(\S.*))/gi;
export const PIN = /\bpin(?:\s+(?:code|number))?(?:\s*[:=]|'s|\s+(?:is|was))?\s*["']?\d{3,}/i;
export const LOG_IN = /\b(?:log|sign)(?:ged|ging)?[- ]?in\s+(?:(?:to|on)\s+(?:\S+\s+){1,3}?)?(?:with|using)\s+(?!(?:a|an|the|their|your|his|her|its|google|github|apple|microsoft|email|e-mail|sso|oauth|passkeys?|biometrics|that|this)\b)\S+/i;

/** Lines that are code, where the words are names. A sentence in a comment is not code. */
export const COMMENT = /^[+-]?\s*(?:\/\/|#|\/\*|\*|<!--|--)/;
const CODE = /(?:[=(){}].*[;{}]\s*$|^[+-]?\s*[{}]|=>|===|!==)|^[+-]?\s*(?:const|let|var|function|import|export|return|if|for|while|class|interface|type|private|public|protected|static|async|await|def)\b[^.!?]*[({=;:.]|^[+-]?\s*["']?[\w-]+["']?\??\s*:\s*(?:[a-z]+[A-Z]\w*|[\w$]+\.[\w$.]+|[A-Z]\w*|string|number|boolean)\s*[,;]?\s*$/;

function mayGiveValue(word: string, before: string, after: string): boolean {
  if (ENDS.test(after)) return GIVEN_BEFORE.test(before) || (!/^(?:private|secret)$/i.test(word) && !WORKED_ON.test(before));
  const rest = after.split(/(?<=[.!?])\s/)[0]!;
  const feature = new RegExp(String.raw`^(?:\s+|[-_])(?:${FEATURE}\b\s*)+`, "i").exec(rest);
  const plain = new RegExp(String.raw`^\s+${PLAIN}\b`, "i").test(rest);
  const tail = feature ? rest.slice(feature[0].length) : rest.replace(/^\s+/, "");
  // A value set off by commas, as in "the password field, sunflower, is wrong".
  if (/^\s*,\s*[^\s,]+\s*,/.test(tail)) return true;
  const pointed = [...tail.matchAll(POINTS_AT_VALUE)].map((match) => match[1]!);
  if (pointed.some((value) => !DESCRIBES.test(value))) return true;
  if (/^\s*(?:is|was|are)\b/i.test(rest) && pointed.length === 0) return true;
  if (feature) return /["'`]|\b\w*\d\w*[!@#$%^&*]|[!@#$%^&*]\w*\d/.test(tail);
  return !plain;
}

/** The word that keeps this text here, or null when every use of them is about code or a feature. */
export function everydayBlock(text: string): string | null {
  if (PIN.test(text)) return "PIN";
  if (LOG_IN.test(text)) return "log in with";
  for (const whole of text.split("\n")) {
    // A comment after a line of code is a sentence, and is read as one.
    const [code, ...comment] = whole.split(/(?<=[;{}]\s*)\/\//);
    const isCode = !COMMENT.test(code!) && !/\b(?:my|our)\s+\w|\sis\s/i.test(code!) && CODE.test(code!);
    for (const line of [...(isCode ? [] : [code!]), ...comment]) {
      for (const match of line.matchAll(WORD)) {
        if (mayGiveValue(match[1]!, line.slice(0, match.index), line.slice(match.index + match[0].length))) return match[1]!.toLowerCase();
      }
    }
  }
  return null;
}
