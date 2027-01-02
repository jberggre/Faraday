// PDF text through pdftotext. A PDF reader is a complicated program and the file may come from anyone, so it runs
// shut in Faraday's sandbox, on a copy, with no network. One at a time, in one folder. The text goes to a file,
// because a command's output keeps only its end.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "@faraday/sys";
import { OfficeError } from "./zip.ts";
import { confineForOcr, hasWriting, ocrFolder, ocrInstalled, readPicture, OCR_MAX_PAGES } from "./ocr.ts";

export const PDF_MAX_PAGES = 300;
let queue: Promise<unknown> = Promise.resolve();

export interface PdfRead {
  text: string;
  pages: number;
  more: boolean;
  /** Pages with no text that the scan reader read, and those it did not. */
  scanned: number;
  unread: number;
}

/** What to tell the model and the owner about scanned pages. Empty when there were none. */
export function scanNote({ scanned, unread }: Pick<PdfRead, "scanned" | "unread">): string {
  const read = scanned ? `${scanned} page(s) were scans, read by the scan reader, which can make mistakes: check names and numbers against the page` : "";
  const not = unread ? `${unread} scanned page(s) were not read` : "";
  return [read, not].filter(Boolean).join("; ");
}

/** The longest one PDF may keep the reader. Pages left over are reported as not read. */
const OCR_TOTAL_MS = 150_000;
// Reading a long file in parts asks for the same pages again, so the last few files' pages are remembered.
const remembered = new Map<string, Map<number, string>>();
function memory(data: Buffer): Map<number, string> {
  const key = `${ocrFolder()}:${createHash("sha256").update(data).digest("hex")}`;
  const pages = remembered.get(key) ?? new Map<number, string>();
  remembered.delete(key);
  remembered.set(key, pages);
  if (remembered.size > 4) remembered.delete(remembered.keys().next().value!);
  return pages;
}

const letters = (text: string): number => text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;

/** Reads the pages that have no writing to speak of (none at all, or just a stamp or page number), up to the limits. */
async function readScans(workDir: string, data: Buffer, pages: string[]): Promise<{ scanned: number; unread: number }> {
  const wanted = pages.flatMap((text, i) => (hasWriting(text) ? [] : [i]));
  const done = new Set<number>();
  // Pages the reader got through, whether or not it found more than was already there.
  const looked = new Set<number>();
  if (ocrInstalled()) {
    const known = memory(data);
    const until = Date.now() + OCR_TOTAL_MS;
    for (const i of wanted.slice(0, OCR_MAX_PAGES)) {
      let text: string | null | undefined = known.get(i);
      if (text === undefined) {
        if (Date.now() > until) break;
        const render = await runCommand({ workspaceRoot: workDir, command: `${existsSync("/usr/bin/pdftoppm") ? "/usr/bin/pdftoppm" : "pdftoppm"} -scale-to 2750 -png -singlefile -f ${i + 1} -l ${i + 1} in.pdf page${i}`, timeoutMs: 30_000 });
        if (render.exitCode !== 0) continue;
        text = await readPicture(workDir, `page${i}.png`);
        rmSync(join(workDir, `page${i}.png`), { force: true });
        if (text !== null) known.set(i, text);
      }
      if (text === null) continue;
      looked.add(i);
      if (letters(text) > letters(pages[i])) {
        pages[i] = text;
        done.add(i);
      }
    }
  }
  return { scanned: done.size, unread: wanted.filter((i) => (ocrInstalled() ? !looked.has(i) : !pages[i].trim())).length };
}

export function pdfText(dataDir: string, data: Buffer, { ocr = true } = {}): Promise<PdfRead> {
  const next = queue.then(async () => {
    const workDir = join(dataDir, "attachments-work");
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true });
    confineForOcr(workDir);
    try {
      writeFileSync(join(workDir, "in.pdf"), data);
      const result = await runCommand({ workspaceRoot: workDir, command: `${existsSync("/usr/bin/pdftotext") ? "/usr/bin/pdftotext" : "pdftotext"} -q -enc UTF-8 -l ${PDF_MAX_PAGES + 1} in.pdf out.txt`, timeoutMs: 30_000 });
      if (result.exitCode === 127) throw new OfficeError("Faraday needs the program pdftotext to read PDFs. On Ubuntu: sudo apt install poppler-utils");
      if (result.timedOut) throw new OfficeError("This PDF took too long to read.");
      if (result.exitCode !== 0 || !existsSync(join(workDir, "out.txt"))) throw new OfficeError("This PDF could not be read. It may be damaged or locked with a password.");
      const all = readFileSync(join(workDir, "out.txt"), "utf8").split("\f");
      if (all.at(-1)?.trim() === "") all.pop();
      const pages = all.slice(0, PDF_MAX_PAGES);
      const scans = ocr ? await readScans(workDir, data, pages) : { scanned: 0, unread: pages.filter((page) => !page.trim()).length };
      if (!pages.some((page) => page.trim())) {
        const why = !ocr ? "Scans are read only by a model on this computer. Switch the route to Private and ask again." : ocrInstalled() ? "No words could be read from it." : "Faraday's scan reader is not installed.";
        throw new OfficeError(`This PDF has no text in it, so it is probably a scan. ${why}`);
      }
      return { text: pages.map((page, i) => `--- page ${i + 1} ---\n${page.trim()}`).join("\n"), pages: pages.length, more: all.length > pages.length, ...scans };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
  queue = next.catch(() => undefined);
  return next;
}
