// PDF, Word and Excel files as the file tools see them: text to read, and for Word and Excel a way to make and change
// them. Nothing in a file is run, and nothing it points to is fetched.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fromXml } from "../suggestions/documents.ts";
import { OfficeError, partText, readZip } from "./zip.ts";
import { makeDocx, patchDocx, readDocx } from "./docx.ts";
import { describePatch, makeXlsx, patchXlsx, readXlsx } from "./xlsx.ts";
import { pdfText, scanNote, PDF_MAX_PAGES } from "./pdf.ts";

export { OfficeError };

export type OfficeKind = "word" | "excel" | "pdf" | "odt";

export const OFFICE_LIMITS = {
  readBytes: 20_000_000,
  /** A changed file is kept whole, before and after, for undo. */
  changeBytes: 5_000_000,
  /** The most one call to read gives back: far less than a 32K model's window. */
  pageChars: 20_000,
  pageLines: 250,
};

const KINDS: Record<string, OfficeKind> = { ".docx": "word", ".docm": "word", ".xlsx": "excel", ".xlsm": "excel", ".pdf": "pdf", ".odt": "odt" };
const OLD: Record<string, string> = { ".doc": ".docx", ".xls": ".xlsx" };

export const officeKind = (path: string): OfficeKind | null => KINDS[extname(path).toLowerCase()] ?? null;
export const oldOfficeNote = (path: string): string | null => {
  const ext = extname(path).toLowerCase();
  return OLD[ext] ? `This is an old-style ${ext} file, which Faraday cannot read. Ask the owner to save it as ${OLD[ext]}.` : null;
};

function load(path: string, limit: number): Buffer {
  const stat = statSync(path);
  if (!stat.isFile()) throw new OfficeError("That is not a file.");
  if (stat.size > limit) throw new OfficeError(`The file is ${Math.ceil(stat.size / 1_000_000)} MB. The limit is ${limit / 1_000_000} MB.`);
  return readFileSync(path);
}

/** The text of a Word or Excel file, line by line. */
export function officeLines(path: string): string[] {
  const kind = officeKind(path);
  const entries = readZip(load(path, OFFICE_LIMITS.readBytes));
  if (kind === "word") return readDocx(entries);
  if (kind === "excel") return readXlsx(entries);
  const content = partText(entries, "content.xml");
  if (content === null) throw new OfficeError("This file is damaged, or not the kind its name says.");
  return fromXml(content).split("\n").map((l) => l.trim()).filter(Boolean);
}

export async function readOfficeLines(path: string, { ocr = false } = {}): Promise<{ lines: string[]; note: string; scanned: number }> {
  if (officeKind(path) !== "pdf") return { lines: officeLines(path), note: "", scanned: 0 };
  const data = load(path, OFFICE_LIMITS.readBytes);
  const work = mkdtempSync(join(tmpdir(), "faraday-pdf-"));
  try {
    const read = await pdfText(work, data, { ocr });
    const note = [`${read.pages} page(s)${read.more ? `, only the first ${PDF_MAX_PAGES} were read` : ""}`, scanNote(read)].filter(Boolean).join("; ");
    return { lines: read.text.split("\n"), note, scanned: read.scanned };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** One part of a long file, cut at line ends, with where to carry on. */
export function page(lines: readonly string[], offset: number, limit: number, chars = OFFICE_LIMITS.pageChars): { body: string; first: number; last: number } {
  const first = Math.max(0, Math.min(Math.floor(offset) - 1, Math.max(0, lines.length - 1)));
  let used = 0;
  let last = first;
  const out: string[] = [];
  while (last < lines.length && out.length < limit) {
    let line = lines[last];
    if (used + line.length > chars) {
      if (out.length > 0) break;
      line = `${line.slice(0, chars)} [line cut]`;
    }
    out.push(line);
    used += line.length + 1;
    last++;
  }
  return { body: out.join("\n"), first: first + 1, last };
}

function changeable(path: string): "word" | "excel" {
  const ext = extname(path).toLowerCase();
  if (ext === ".docm" || ext === ".xlsm") throw new OfficeError(`${ext} files carry macros, so Faraday reads them but does not change or make them.`);
  if (ext === ".docx") return "word";
  if (ext === ".xlsx") return "excel";
  if (OLD[ext]) throw new OfficeError(`Faraday does not write old-style ${ext} files. Use ${OLD[ext]}.`);
  throw new OfficeError(`Faraday reads ${ext} files but cannot write them.`);
}

/** The bytes of a new file, or of one written over. */
export function makeOffice(path: string, content: string): Buffer {
  return changeable(path) === "word" ? makeDocx(content) : makeXlsx(content);
}

/** The bytes of an existing file with one change made. */
export function patchOffice(path: string, oldString: string, newString: string): Buffer {
  const kind = changeable(path);
  if (!existsSync(path)) throw new OfficeError("File does not exist.");
  const entries = readZip(load(path, OFFICE_LIMITS.changeBytes));
  return kind === "word" ? patchDocx(entries, oldString, newString) : patchXlsx(entries, oldString, newString);
}

/** What a change would do, in words for the approval card. Null when it cannot be told in advance. */
export function patchPreview(path: string, oldString: string, newString: string): string | null {
  if (officeKind(path) !== "excel") return null;
  return describePatch(readZip(load(path, OFFICE_LIMITS.changeBytes)), oldString, newString).join("\n") || null;
}

// ---------- undo ----------
// The undo records hold text, so a Word or Excel file is kept in them as marked base64.

const MARK = "\u0001faraday-bytes\u0001";
export const keepBytes = (data: Buffer): string => MARK + data.toString("base64");
/** A file a command changed that is not text, kept whatever its name. */
const RAW = "\u0001faraday-raw\u0001";
export const keepRaw = (data: Buffer): string => RAW + data.toString("base64");
export const keptBytes = (path: string, saved: string | null): Buffer | null => {
  if (saved?.startsWith(RAW)) return Buffer.from(saved.slice(RAW.length), "base64");
  return saved !== null && officeKind(path) && saved.startsWith(MARK) ? Buffer.from(saved.slice(MARK.length), "base64") : null;
};
