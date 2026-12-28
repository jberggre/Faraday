// PDF text through pdftotext. A PDF reader is a complicated program and the file may come from anyone, so it runs
// shut in Faraday's sandbox, on a copy, with no network. One at a time, in one folder. The text goes to a file,
// because a command's output keeps only its end.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confineWorkspace, runCommand } from "@faraday/sys";
import { OfficeError } from "./zip.ts";

export const PDF_MAX_PAGES = 300;
let queue: Promise<unknown> = Promise.resolve();

export function pdfText(dataDir: string, data: Buffer): Promise<{ text: string; pages: number; more: boolean }> {
  const next = queue.then(async () => {
    const workDir = join(dataDir, "attachments-work");
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true });
    confineWorkspace(workDir);
    try {
      writeFileSync(join(workDir, "in.pdf"), data);
      const result = await runCommand({ workspaceRoot: workDir, command: `${existsSync("/usr/bin/pdftotext") ? "/usr/bin/pdftotext" : "pdftotext"} -q -enc UTF-8 -l ${PDF_MAX_PAGES + 1} in.pdf out.txt`, timeoutMs: 30_000 });
      if (result.exitCode === 127) throw new OfficeError("Faraday needs the program pdftotext to read PDFs. On Ubuntu: sudo apt install poppler-utils");
      if (result.timedOut) throw new OfficeError("This PDF took too long to read.");
      if (result.exitCode !== 0 || !existsSync(join(workDir, "out.txt"))) throw new OfficeError("This PDF could not be read. It may be damaged or locked with a password.");
      const all = readFileSync(join(workDir, "out.txt"), "utf8").split("\f");
      if (all.at(-1)?.trim() === "") all.pop();
      const pages = all.slice(0, PDF_MAX_PAGES);
      if (!pages.some((page) => page.trim())) throw new OfficeError("This PDF has no text in it, so it is probably a scan. Faraday can't read scans yet.");
      return { text: pages.map((page, i) => `--- page ${i + 1} ---\n${page.trim()}`).join("\n"), pages: pages.length, more: all.length > pages.length };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
  queue = next.catch(() => undefined);
  return next;
}
