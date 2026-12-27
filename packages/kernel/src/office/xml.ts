// A small XML reader for the parts of Word and Excel files. It keeps where each element stands in the source, so a
// change splices the original text and leaves everything else as it was. It reads no DTD and follows no reference,
// so nothing is ever loaded from another file or from the internet.

import { OfficeError } from "./zip.ts";

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
  children: XmlNode[];
}

const MAX_NODES = 1_000_000;
const MAX_DEPTH = 200;
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const BAD = "The file holds XML that Faraday cannot read.";

export const decodeXml = (text: string): string =>
  text.includes("&")
    ? text.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(lt|gt|amp|quot|apos));/g, (all, hex: string, dec: string, named: string) => {
        if (named) return NAMED[named];
        const code = parseInt(hex ?? dec, hex ? 16 : 10);
        return code <= 0x10ffff ? String.fromCodePoint(code) : all;
      })
    : text;

/** Drops the characters XML cannot hold, then escapes. */
export const escapeXml = (text: string): string =>
  text
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** Where the tag that opens at `from` ends. A ">" inside an attribute value does not end it. */
function tagEnd(source: string, from: number): number {
  let quote = "";
  for (let i = from; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  throw new OfficeError(BAD);
}

export function parseXml(source: string): XmlNode {
  const root: XmlNode = { name: "", attrs: {}, start: 0, end: source.length, innerStart: 0, innerEnd: source.length, children: [] };
  const stack = [root];
  let count = 0;
  let at = 0;
  const skipPast = (marker: string, from: number): number => {
    const found = source.indexOf(marker, from);
    if (found < 0) throw new OfficeError(BAD);
    return found + marker.length;
  };
  while ((at = source.indexOf("<", at)) >= 0) {
    if (source.startsWith("<!--", at)) at = skipPast("-->", at + 4);
    else if (source.startsWith("<![CDATA[", at)) at = skipPast("]]>", at + 9);
    else if (source.startsWith("<?", at)) at = skipPast("?>", at + 2);
    // Office files never carry a DTD; one is how a file asks for outside entities.
    else if (source.startsWith("<!", at)) throw new OfficeError(BAD);
    else if (source[at + 1] === "/") {
      const end = tagEnd(source, at + 2);
      const node = stack.pop();
      if (!node || stack.length === 0 || node.name !== source.slice(at + 2, end).trim()) throw new OfficeError(BAD);
      node.innerEnd = at;
      node.end = end + 1;
      at = end + 1;
    } else {
      const end = tagEnd(source, at + 1);
      const empty = source[end - 1] === "/";
      const body = source.slice(at + 1, empty ? end - 1 : end);
      const name = /^[^\s]+/.exec(body)?.[0];
      if (!name || ++count > MAX_NODES || stack.length > MAX_DEPTH) throw new OfficeError(BAD);
      const attrs: Record<string, string> = {};
      for (const found of body.slice(name.length).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[found[1]] = decodeXml(found[2] ?? found[3]);
      const node: XmlNode = { name, attrs, start: at, end: end + 1, innerStart: end + 1, innerEnd: end + 1, children: [] };
      stack[stack.length - 1].children.push(node);
      if (!empty) stack.push(node);
      at = end + 1;
    }
  }
  if (stack.length !== 1) throw new OfficeError(BAD);
  return root;
}

export const child = (node: XmlNode | undefined, name: string): XmlNode | undefined => node?.children.find((c) => c.name === name);
export const kids = (node: XmlNode | undefined, name: string): XmlNode[] => node?.children.filter((c) => c.name === name) ?? [];
export function all(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    all(c, name, out);
  }
  return out;
}
/** The character data of an element that holds only text. */
export function textOf(source: string, node: XmlNode | undefined): string {
  if (!node) return "";
  const raw = source.slice(node.innerStart, node.innerEnd);
  return raw.includes("<![CDATA[") ? raw.split(/<!\[CDATA\[([\s\S]*?)\]\]>/).map((part, i) => (i % 2 ? part : decodeXml(part))).join("") : decodeXml(raw);
}

export interface Splice {
  start: number;
  end: number;
  text: string;
}
/** Applies changes that do not overlap. Two at the same spot go in the order given. */
export function splice(source: string, changes: readonly Splice[]): string {
  const sorted = changes.map((c, i) => ({ ...c, i })).sort((a, b) => a.start - b.start || a.end - b.end || a.i - b.i);
  let out = "";
  let from = 0;
  for (const change of sorted) {
    out += source.slice(from, change.start) + change.text;
    from = Math.max(from, change.end);
  }
  return out + source.slice(from);
}
