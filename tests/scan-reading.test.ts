// Scanned pages: PDFs and pictures with no text in them, read by the scan reader on this computer. Here the reader is a
// stand-in script laid out like the real install (venv/bin/lit), run in the same sandbox.

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderAttachments, bindAttachments, saveAttachment } from "../packages/kernel/src/attachments.ts";
import { readOfficeLines } from "../packages/kernel/src/office/index.ts";
import { OCR_MAX_PAGES } from "../packages/kernel/src/office/ocr.ts";
import { PERSONAL_MARK } from "../packages/kernel/src/reach.ts";
import { strictReach } from "../packages/kernel/src/reachRun.ts";
import { createTools, type ToolContext } from "../packages/kernel/src/tools.ts";
import { tempDir } from "./helpers.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpK8wAAAABJRU5ErkJggg==", "base64");

/** A PDF with one page per entry. An empty entry is a page with no text, as a scan is. */
function pdf(...words: string[]): Buffer {
  const pages = words.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages}] /Count ${words.length} >>`];
  const font = 3 + words.length * 2;
  words.forEach((text, i) => {
    const stream = text ? `BT /F1 12 Tf 72 720 Td (${text}) Tj ET` : "";
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const at = objects.map((body, i) => {
    const offset = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Installs a stand-in reader that "reads" the given words from any picture. Returns its folder. */
function reader(words: string): string {
  const tmp = tempDir("faraday-ocr-");
  const bin = join(tmp.dir, "venv", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "lit"), `#!/bin/sh\n[ "$1" = parse ] && [ -s "$2" ] || exit 2\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\nprintf -- '--- Page 1 ---\\n%s\\n\\n\\n\\n' '${words}' > "$out"\n`);
  chmodSync(join(bin, "lit"), 0o755);
  process.env.FARADAY_OCR_DIR = tmp.dir;
  return tmp.dir;
}
const noReader = () => void (process.env.FARADAY_OCR_DIR = join(tempDir("faraday-noocr-").dir, "none"));

const SEEN = "Invoice 2026-001 total 42.50";

function context(dir: string, local: boolean): ToolContext {
  const reach = strictReach();
  const current = reach.current;
  reach.current = () => ({ ...current(), local });
  return { workspace: { id: "w", name: "w", path: dir }, reach } as unknown as ToolContext;
}
const run = (name: string, args: Record<string, unknown>, ctx: ToolContext) => createTools().find((tool) => tool.name === name)!.run(args, ctx);

test("an attached scanned PDF is read and stays on this computer", async () => {
  reader(SEEN);
  const data = tempDir().dir;
  const meta = await saveAttachment(data, "scan.pdf", pdf(""));
  assert.match(readFileSync(join(data, "attachments", meta.id, "text.txt"), "utf8"), /--- page 1 ---\nInvoice 2026-001 total 42\.50/);
  assert.match(meta.cut!, /1 page\(s\) were scans/);
  const sent = renderAttachments(data, [], bindAttachments(data, [meta], "s"), { window: 32_000, canSee: false, model: "m" });
  assert.ok(sent.current.text.startsWith(PERSONAL_MARK));
  assert.match(sent.current.text, /total 42\.50/);
});

test("only the pages without text are read by the scan reader", async () => {
  reader(SEEN);
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "mixed.pdf"), pdf("This page already has its own typed words on it", ""));
  const { lines, scanned } = await readOfficeLines(join(tmp.dir, "mixed.pdf"), { ocr: true });
  assert.equal(scanned, 1);
  assert.deepEqual(lines, ["--- page 1 ---", "This page already has its own typed words on it", "--- page 2 ---", SEEN]);
});

test("no more than the page limit is read, and the rest is said", async () => {
  reader(SEEN);
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "long.pdf"), pdf(...Array<string>(OCR_MAX_PAGES + 2).fill("")));
  const read = await readOfficeLines(join(tmp.dir, "long.pdf"), { ocr: true });
  assert.equal(read.scanned, OCR_MAX_PAGES);
  assert.match(read.note, /2 scanned page\(s\) were not read/);
});

test("without the scan reader a scan is refused in plain words", async () => {
  noReader();
  await assert.rejects(saveAttachment(tempDir().dir, "scan.pdf", pdf("")), /scan reader is not installed/);
});

test("fs_read reads a scan for a local model and marks it", async () => {
  reader(SEEN);
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "scan.pdf"), pdf(""));
  writeFileSync(join(tmp.dir, "page.png"), PNG);
  for (const path of ["scan.pdf", "page.png"]) {
    const ctx = context(tmp.dir, true);
    const result = await run("fs_read", { path }, ctx);
    assert.ok(result.output.startsWith(PERSONAL_MARK), path);
    assert.match(result.output, /total 42\.50/, path);
    assert.equal(ctx.reach!.personal.reads, 1, path);
  }
});

test("fs_read does not read a scan for an online model", async () => {
  reader(SEEN);
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "scan.pdf"), pdf(""));
  writeFileSync(join(tmp.dir, "page.png"), PNG);
  await assert.rejects(run("fs_read", { path: "scan.pdf" }, context(tmp.dir, false)), /only by a model on this computer/);
  assert.match((await run("fs_read", { path: "page.png" }, context(tmp.dir, false))).output, /binary file/);
});

test("a picture with hardly any words is still just a picture", async () => {
  reader("ok");
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "art.png"), PNG);
  const ctx = context(tmp.dir, true);
  assert.match((await run("fs_read", { path: "art.png" }, ctx)).output, /binary file/);
  assert.equal(ctx.reach!.personal.reads, 0);
});

test("an attached picture of a page carries the words read from it", async () => {
  reader(SEEN);
  const data = tempDir().dir;
  const meta = await saveAttachment(data, "photo.png", PNG);
  const sent = renderAttachments(data, [], bindAttachments(data, [meta], "s"), { window: 32_000, canSee: false, model: "m" });
  assert.match(sent.current.text, /scan reader[\s\S]*total 42\.50/);
  assert.ok(sent.current.text.startsWith(PERSONAL_MARK));
});

test("fs_outline of a scan says the same as fs_read would", async () => {
  reader(SEEN);
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "scan.pdf"), pdf(""));
  const ctx = context(tmp.dir, true);
  assert.match((await run("fs_outline", { path: "scan.pdf" }, ctx)).output, /--- page 1 ---/);
  assert.equal(ctx.reach!.personal.reads, 1);
});

test("a reader folder reached through a link still works", async () => {
  const real = reader(SEEN);
  const link = join(tempDir("faraday-link-").dir, "ocr");
  symlinkSync(real, link);
  process.env.FARADAY_OCR_DIR = link;
  const meta = await saveAttachment(tempDir().dir, "scan.pdf", pdf(""));
  assert.equal(meta.kind, "pdf");
});

test("a scan with only a page number on it is still read", async () => {
  reader(SEEN);
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "stamped.pdf"), pdf("3"));
  const read = await readOfficeLines(join(tmp.dir, "stamped.pdf"), { ocr: true });
  assert.equal(read.scanned, 1);
  assert.deepEqual(read.lines, ["--- page 1 ---", SEEN]);
});

test("a short typed page keeps its own text when the reader finds no more", async () => {
  reader("x");
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "short.pdf"), pdf("The End"));
  const read = await readOfficeLines(join(tmp.dir, "short.pdf"), { ocr: true });
  assert.equal(read.scanned, 0);
  assert.deepEqual(read.lines, ["--- page 1 ---", "The End"]);
});

test("the reader runs one page at a time and does not read the same file twice", async () => {
  const dir = reader(SEEN);
  // The stand-in cannot share a file between runs, so it writes when it started and ended into its own output.
  writeFileSync(join(dir, "venv", "bin", "lit"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\nprintf '%s at %s\\n' '${SEEN}' "$(date +%s%N)" > "$out"\nsleep 0.3\nprintf 'done %s\\n' "$(date +%s%N)" >> "$out"\n`);
  const data = tempDir().dir;
  const [a, b] = await Promise.all([saveAttachment(data, "a.png", PNG), saveAttachment(data, "b.png", PNG)]);
  const times = [a, b].map((meta) => readFileSync(join(data, "attachments", meta.id, "words.txt"), "utf8").match(/\d{15,}/g)!.map(BigInt));
  times.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  assert.ok(times[1][0] >= times[0][1], "the second reading started before the first ended");
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "scan.pdf"), pdf(""));
  const first = await readOfficeLines(join(tmp.dir, "scan.pdf"), { ocr: true });
  const again = await readOfficeLines(join(tmp.dir, "scan.pdf"), { ocr: true });
  assert.deepEqual(again.lines, first.lines); // the time in the text would differ if it had been read again
});

test("stamped scans left over past the limit are reported, not passed off as read", async () => {
  reader(SEEN);
  const tmp = tempDir();
  writeFileSync(join(tmp.dir, "stamped.pdf"), pdf(...Array<string>(OCR_MAX_PAGES + 2).fill("3")));
  const read = await readOfficeLines(join(tmp.dir, "stamped.pdf"), { ocr: true });
  assert.match(read.note, /2 scanned page\(s\) were not read/);
});
