// Pages that are only a picture are read by a small text reader on this computer (LiteParse with OCRia-nano, on the
// processor, not the graphics card). It is installed apart from Faraday; without it a scan is simply not read. It runs
// in the same kind of closed folder as pdftotext, with no network.

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { confineWorkspace, runCommand } from "@faraday/sys";

/** About a second a page on the processor. */
export const OCR_MAX_PAGES = 30;
const PAGE_MS = 60_000;

/** The real place, because that is what the closed folder is given: a link would lead nowhere inside it. */
const folder = (): string => {
  const set = process.env.FARADAY_OCR_DIR || join(homedir(), ".local", "share", "faraday", "ocr");
  return existsSync(set) ? realpathSync(set) : set;
};
const program = (): string => join(folder(), "venv", "bin", "lit");
export const ocrInstalled = (): boolean => existsSync(program());

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** Fewer letters and digits than this is a picture or a blank page, not a page of writing. */
export const hasWriting = (text: string): boolean => (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 12;

export const ocrFolder = folder;

/** Lets commands in a work folder see the reader, which may sit in the home folder. */
export function confineForOcr(workDir: string): void {
  confineWorkspace(workDir, ocrInstalled() ? [folder()] : []);
}

// One at a time: each takes some 400 MB of memory.
let queue: Promise<unknown> = Promise.resolve();

/** The words in one picture file in a folder prepared by confineForOcr. Empty for a blank one, null when it failed. */
export function readPicture(workDir: string, name: string): Promise<string | null> {
  const next = queue.then(() => readNow(workDir, name));
  queue = next.catch(() => undefined);
  return next;
}

async function readNow(workDir: string, name: string): Promise<string | null> {
  // The installed program's first line names the folder as it was at install time. Naming its Python here does not.
  const python = join(folder(), "venv", "bin", "python");
  const lit = `${existsSync(python) ? `${quote(python)} ` : ""}${quote(program())}`;
  const out = `${name}.txt`;
  const result = await runCommand({
    workspaceRoot: workDir,
    command: `HOME=${quote(join(folder(), "home"))} ${lit} parse ${name} --format text -o ${out}`,
    timeoutMs: PAGE_MS,
  });
  if (result.exitCode !== 0 || !existsSync(join(workDir, out))) return null;
  // The reader heads its text with a page line of its own and can leave long runs of empty lines.
  return readFileSync(join(workDir, out), "utf8").replace(/^--- Page \d+ ---$/gm, "").replace(/\n\s*\n(\s*\n)+/g, "\n\n").replace(/^(\s*\n)+/, "").trimEnd();
}

/** The words in a PNG or JPEG. */
export async function pictureText(data: Buffer, extension: "png" | "jpg"): Promise<string> {
  const workDir = mkdtempSync(join(tmpdir(), "faraday-ocr-"));
  try {
    confineForOcr(workDir);
    writeFileSync(join(workDir, `in.${extension}`), data);
    const text = (await readPicture(workDir, `in.${extension}`)) ?? "";
    return hasWriting(text) ? text : "";
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
