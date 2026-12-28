// Raw terminal key parser. No dependency; handles the keys the console uses.

export type KeyName =
  | "enter"
  | "backspace"
  | "delete"
  | "tab"
  | "shift+tab"
  | "escape"
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageup"
  | "pagedown"
  | "ctrl+a"
  | "ctrl+b"
  | "ctrl+c"
  | "ctrl+d"
  | "ctrl+e"
  | "ctrl+j"
  | "ctrl+k"
  | "ctrl+l"
  | "ctrl+n"
  | "ctrl+o"
  | "ctrl+p"
  | "ctrl+q"
  | "ctrl+r"
  | "ctrl+u"
  | "ctrl+w"
  | "ctrl+x"
  | "ctrl+z"
  | "alt+enter"
  | "paste";

export interface Key {
  name: KeyName | "text";
  text?: string;
}

const CTRL_MAP: Record<string, KeyName> = {
  "\x01": "ctrl+a",
  "\x02": "ctrl+b",
  "\x03": "ctrl+c",
  "\x04": "ctrl+d",
  "\x05": "ctrl+e",
  "\x0a": "ctrl+j",
  "\x0b": "ctrl+k",
  "\x0c": "ctrl+l",
  "\x0e": "ctrl+n",
  "\x0f": "ctrl+o",
  "\x10": "ctrl+p",
  "\x11": "ctrl+q",
  "\x12": "ctrl+r",
  "\x15": "ctrl+u",
  "\x17": "ctrl+w",
  "\x18": "ctrl+x",
  "\x1a": "ctrl+z",
};

const ESCAPE_MAP: Record<string, KeyName> = {
  "\x1b[A": "up",
  "\x1b[B": "down",
  "\x1b[C": "right",
  "\x1b[D": "left",
  "\x1b[H": "home",
  "\x1b[F": "end",
  "\x1b[1~": "home",
  "\x1b[4~": "end",
  "\x1b[3~": "delete",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[Z": "shift+tab",
  "\x1bOA": "up",
  "\x1bOB": "down",
  "\x1bOC": "right",
  "\x1bOD": "left",
  "\x1bOH": "home",
  "\x1bOF": "end",
  "\x1b\r": "alt+enter",
  "\x1b\n": "alt+enter",
};

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** Keys from successive input chunks. Pasted text arrives as one "paste" key, so its line breaks do not send it. */
export function createKeyReader(): (chunk: string) => Key[] {
  let pasting: string | null = null;
  const read = (chunk: string): Key[] => {
    if (pasting !== null) {
      pasting += chunk;
      const end = pasting.indexOf(PASTE_END);
      if (end < 0) return [];
      const text = pasting.slice(0, end);
      const rest = pasting.slice(end + PASTE_END.length);
      pasting = null;
      return [{ name: "paste", text: text.replace(/\r\n?/g, "\n") }, ...read(rest)];
    }
    const start = chunk.indexOf(PASTE_START);
    if (start < 0) return parseKeys(chunk);
    pasting = "";
    return [...parseKeys(chunk.slice(0, start)), ...read(chunk.slice(start + PASTE_START.length))];
  };
  return read;
}

export function parseKeys(chunk: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < chunk.length) {
    const ch = chunk[i];
    if (ch === "\x1b") {
      let matched = false;
      for (const len of [6, 5, 4, 3, 2]) {
        const seq = chunk.slice(i, i + len);
        if (ESCAPE_MAP[seq]) {
          keys.push({ name: ESCAPE_MAP[seq] });
          i += len;
          matched = true;
          break;
        }
      }
      if (!matched && chunk[i + 1] !== "[" && chunk[i + 1] !== "O") {
        keys.push({ name: "escape" });
        i += 1;
        continue;
      }
      if (!matched) {
        // Unknown escape sequence: skip CSI until its final byte.
        if (chunk[i + 1] === "[") {
          let j = i + 2;
          while (j < chunk.length && !/[A-Za-z~]/.test(chunk[j])) j++;
          i = Math.min(chunk.length, j + 1);
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "\r") {
      keys.push({ name: "enter" });
      i++;
      continue;
    }
    if (ch === "\n") {
      keys.push({ name: "ctrl+j" });
      i++;
      continue;
    }
    if (ch === "\t") {
      keys.push({ name: "tab" });
      i++;
      continue;
    }
    if (ch === "\x7f" || ch === "\b") {
      keys.push({ name: "backspace" });
      i++;
      continue;
    }
    if (CTRL_MAP[ch]) {
      keys.push({ name: CTRL_MAP[ch] });
      i++;
      continue;
    }
    if (ch < " ") {
      i++;
      continue;
    }
    // Collect printable text until the next control character.
    let text = "";
    while (i < chunk.length && chunk[i] >= " " && chunk[i] !== "\x7f") {
      text += chunk[i];
      i++;
    }
    if (text) keys.push({ name: "text", text });
  }
  return keys;
}
