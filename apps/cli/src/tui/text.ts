// Text that came from a model, a file or a web page, made safe for a terminal, and measured in columns.

// eslint-disable-next-line no-control-regex
const SEQUENCES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Drops escape sequences and control characters, so printed text cannot clear, move or retitle the terminal. */
export function cleanText(text: string): string {
  return text.replace(SEQUENCES, "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(CONTROLS, "");
}

/** For approvals: what would run is shown in full, with hidden characters spelled out. */
export function showHidden(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, "    ")
    .replace(CONTROLS, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const ZERO = /[\p{Mn}\p{Me}\p{Cf}]/u;
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u;

export function charWidth(ch: string): number {
  if (ZERO.test(ch)) return 0;
  return WIDE.test(ch) ? 2 : 1;
}

export function columns(text: string): number {
  let total = 0;
  for (const ch of text) total += charWidth(ch);
  return total;
}

/** The longest start of `text` that fits in `width` columns. */
export function takeColumns(text: string, width: number): string {
  let used = 0;
  let out = "";
  for (const ch of text) {
    used += charWidth(ch);
    if (used > width) break;
    out += ch;
  }
  return out;
}
