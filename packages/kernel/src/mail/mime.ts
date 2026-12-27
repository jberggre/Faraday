// Reads the parts of a mail that a person would see: who, what about, when, and the words. Attachments are only
// named, never opened. Everything here was written by a stranger.

export interface Address {
  name: string;
  address: string;
}

export interface Mail {
  from: Address;
  replyTo: Address | null;
  to: string;
  subject: string;
  date: number;
  /** A newsletter, receipt or other machine-made mail. */
  automated: boolean;
  text: string;
  attachments: string[];
}

// Controls, direction marks and "tag" letters that a person cannot see but a model can read.
const UNSEEN = /(?![\n\t\u200C\u200D])[\p{Cc}\p{Cf}\u{E0000}-\u{E0FFF}\u115F\u1160\u3164\uFFA0]/gu;
export const visible = (text: string): string => text.replace(UNSEEN, "");
const oneLine = (text: string): string => visible(text.replace(/\s+/g, " ")).trim();

function decode(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset.toLowerCase() || "utf-8").decode(bytes);
  } catch {
    return bytes.toString("latin1");
  }
}

function quotedPrintable(text: string): Buffer {
  return Buffer.from(text.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), "latin1");
}

/** "=?utf-8?B?...?=" words in a header. */
function headerText(value: string): string {
  return value
    .replace(/(\?=)\s+(=\?)/g, "$1$2")
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bq])\?([^?]*)\?=/gi, (_, charset: string, kind: string, body: string) => decode(kind.toLowerCase() === "b" ? Buffer.from(body, "base64") : quotedPrintable(body.replace(/_/g, " ")), charset));
}

/** Splits a message into its headers (lower-case names) and the rest. Bytes stay as latin1 until a charset is known. */
function split(raw: string): { headers: Map<string, string>; body: string } {
  const gap = /\r?\n\r?\n/.exec(raw);
  const head = gap ? raw.slice(0, gap.index) : raw;
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) {
      const name = line.slice(0, at).toLowerCase();
      if (!headers.has(name)) headers.set(name, Buffer.from(line.slice(at + 1).trim(), "latin1").toString("utf8"));
    }
  }
  return { headers, body: gap ? raw.slice(gap.index + gap[0].length) : "" };
}

const param = (value: string, name: string): string => new RegExp(`${name}\\*?=(?:"([^"]*)"|([^;\\s]*))`, "i").exec(value)?.slice(1).find((part) => part !== undefined) ?? "";

const ADDRESS = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/;

/** Where the first "<" and the ">" after it are, leaving out any inside a quoted display name. One pass. */
function angles(value: string): [number, number] {
  let quoted = false;
  let open = -1;
  for (let at = 0; at < value.length; at++) {
    const char = value[at];
    if (quoted && char === "\\") at++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === "<" && open < 0) open = at;
    else if (!quoted && char === ">" && open >= 0) return [open, at];
  }
  return [open, -1];
}

/** The first address of a header. An address that is not plain is left empty, so a reply can never be made to it. */
export function parseAddress(value: string): Address {
  const [open, close] = angles(value);
  const address = (close >= 0 ? value.slice(open + 1, close) : (value.split(",")[0] ?? "")).trim();
  // No brackets or bars in a name: the lists put it next to the real address.
  const name = close >= 0 ? oneLine(headerText(value.slice(0, open))).replace(/^"|"$/g, "").replace(/[<>|]/g, "") : "";
  return { name, address: ADDRESS.test(address) ? address : "" };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

const SKIPPED = /^(script|style|head|title|template)$/;
const HIDDEN_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d])/i;
const BREAKS = /^(br|\/p|\/div|\/tr|\/li|\/h\d)$/;

/** Takes the tags out in one pass. A stranger wrote this, so nothing here may take more than a moment on any input. */
function untag(html: string): string {
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const unclosed = new Set<string>();
  let out = "";
  let at = 0;
  for (;;) {
    const open = html.indexOf("<", at);
    if (open < 0) break;
    out += html.slice(at, open);
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const close = html.indexOf(">", open + 1);
    if (close < 0) {
      at = open;
      break;
    }
    const tag = lower.slice(open + 1, close);
    const name = /^\/?\w+/.exec(tag)?.[0] ?? "";
    at = close + 1;
    const skipped = SKIPPED.test(name);
    // Text a person is not shown. This catches the simple cases only.
    if (skipped || (name && !name.startsWith("/") && HIDDEN_STYLE.test(tag))) {
      let end = unclosed.has(name) ? -1 : lower.indexOf(`</${name}`, at);
      while (end >= 0 && /\w/.test(lower[end + name.length + 2] ?? "")) end = lower.indexOf(`</${name}`, end + 1);
      const last = end < 0 ? -1 : html.indexOf(">", end);
      if (last >= 0) at = last + 1;
      else {
        unclosed.add(name);
        if (skipped) at = html.length;
      }
      continue;
    }
    out += BREAKS.test(name) ? "\n" : " ";
  }
  return out + html.slice(at);
}

function htmlText(html: string): string {
  return untag(html)
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, code: string) => {
      if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
      const point = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    });
}

interface Found {
  plain: string[];
  html: string[];
  attachments: string[];
}

function walk(headers: Map<string, string>, body: string, found: Found, depth: number): void {
  const type = headers.get("content-type") ?? "text/plain";
  const disposition = headers.get("content-disposition") ?? "";
  const boundary = param(type, "boundary");
  if (/^multipart\//i.test(type) && boundary && depth < 6) {
    for (const piece of body.split(`--${boundary}`).slice(1, 40)) {
      if (piece.startsWith("--")) break;
      const part = split(piece.replace(/^\r?\n/, ""));
      walk(part.headers, part.body, found, depth + 1);
    }
    return;
  }
  const file = oneLine(headerText(param(disposition, "filename") || param(type, "name")));
  if (/^attachment/i.test(disposition) || (file && !/^text\//i.test(type))) {
    if (found.attachments.length < 10) found.attachments.push(file || "unnamed file");
    return;
  }
  if (!/^text\/(plain|html)/i.test(type)) return;
  const encoding = (headers.get("content-transfer-encoding") ?? "").toLowerCase();
  const bytes = encoding === "base64" ? Buffer.from(body, "base64") : encoding === "quoted-printable" ? quotedPrintable(body) : Buffer.from(body, "latin1");
  const text = decode(bytes, param(type, "charset"));
  if (/^text\/html/i.test(type)) found.html.push(htmlText(text));
  else found.plain.push(text);
}

export function parseMail(raw: Buffer): Mail {
  const { headers, body } = split(raw.toString("latin1"));
  const found: Found = { plain: [], html: [], attachments: [] };
  walk(headers, body, found, 0);
  const from = parseAddress(headers.get("from") ?? "");
  const reply = headers.has("reply-to") ? parseAddress(headers.get("reply-to") ?? "") : null;
  const date = Date.parse(headers.get("date") ?? "");
  const words = found.plain.join("\n").trim() || found.html.join("\n").trim();
  return {
    from,
    replyTo: reply?.address && reply.address.toLowerCase() !== from.address.toLowerCase() ? reply : null,
    to: oneLine(headerText(headers.get("to") ?? "")),
    subject: oneLine(headerText(headers.get("subject") ?? "")),
    date: Number.isFinite(date) ? date : 0,
    automated:
      headers.has("list-unsubscribe") ||
      /^(?!no\b)/i.test(headers.get("auto-submitted") ?? "no") ||
      /bulk|list|junk/i.test(headers.get("precedence") ?? "") ||
      /^(no-?reply|do-?not-?reply|notifications?)@/i.test(from.address),
    text: visible(words.replace(/\r\n?/g, "\n")).replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n"),
    attachments: found.attachments,
  };
}
