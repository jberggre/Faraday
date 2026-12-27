// Word files. Reading gives one line per paragraph and one per table row. A change rewrites only the words that differ,
// so fonts, pictures, headers and everything else in the file stay as they were. Macros are never run.

import { OfficeError, makeEntry, partText, setPart, writeZip } from "./zip.ts";
import type { ZipEntry } from "./zip.ts";
import { all, child, escapeXml, kids, parseXml, splice, textOf } from "./xml.ts";
import type { Splice, XmlNode } from "./xml.ts";

interface Segment {
  node: XmlNode;
  text: string;
  editable: boolean;
}
interface Para {
  kind: "para";
  node: XmlNode;
  segments: Segment[];
  text: string;
  prefix: string;
}
interface Row {
  kind: "row";
  node: XmlNode;
  table: XmlNode;
  cells: Para[][];
}
type Unit = Para | Row;

const MAIN = "word/document.xml";
const SKIP = new Set(["w:pPr", "w:rPr", "w:del", "w:moveFrom", "mc:Fallback", "w:instrText", "w:p"]);

function segmentsOf(source: string, node: XmlNode, out: Segment[] = []): Segment[] {
  for (const c of node.children) {
    if (SKIP.has(c.name)) continue;
    if (c.name === "w:t") out.push({ node: c, text: textOf(source, c), editable: true });
    else if (c.name === "w:tab" || c.name === "w:br" || c.name === "w:cr") out.push({ node: c, text: " ", editable: false });
    else if (c.name === "w:noBreakHyphen") out.push({ node: c, text: "-", editable: false });
    else segmentsOf(source, c, out);
  }
  return out;
}

function paraOf(source: string, node: XmlNode): Para {
  const segments = segmentsOf(source, node);
  const properties = child(node, "w:pPr");
  const style = child(properties, "w:pStyle")?.attrs["w:val"] ?? "";
  const level = /^heading ?([1-6])$/i.exec(style)?.[1];
  const prefix = level ? `${"#".repeat(Number(level))} ` : /^title$/i.test(style) ? "# " : child(properties, "w:numPr") || /^list/i.test(style) ? "- " : "";
  return { kind: "para", node, segments, text: segments.map((s) => s.text).join(""), prefix };
}

/** The paragraphs inside a node, those in text boxes included, but not the old-format copy Word keeps beside each. */
function parasIn(source: string, node: XmlNode, out: Para[] = []): Para[] {
  for (const c of node.children) {
    if (c.name === "mc:Fallback" || c.name === "w:del") continue;
    if (c.name === "w:p") out.push(paraOf(source, c));
    parasIn(source, c, out);
  }
  return out;
}

function unitsIn(source: string, node: XmlNode, out: Unit[] = []): Unit[] {
  for (const c of node.children) {
    if (c.name === "w:p") out.push(paraOf(source, c), ...parasIn(source, c));
    else if (c.name === "w:tbl") for (const tr of all(c, "w:tr")) out.push({ kind: "row", node: tr, table: c, cells: kids(tr, "w:tc").map((tc) => parasIn(source, tc).filter((p, _, list) => p.text.trim() || list.length === 1)) });
    else unitsIn(source, c, out);
  }
  return out;
}

const cellText = (cell: Para[]): string => cell.map((p) => p.text.trim()).filter(Boolean).join(" / ");
const plainLine = (u: Unit): string => (u.kind === "para" ? u.text.trim() : u.cells.every((c) => !cellText(c)) ? "" : `| ${u.cells.map(cellText).join(" | ")} |`);
const viewLine = (u: Unit): string => (u.kind === "para" && u.text.trim() ? u.prefix + u.text.trim() : plainLine(u));

function load(entries: readonly ZipEntry[]): { source: string; units: Unit[]; body: XmlNode } {
  const source = partText(entries, MAIN);
  if (source === null) throw new OfficeError("This is not a Word file, or it is damaged.");
  const body = child(child(parseXml(source), "w:document"), "w:body");
  if (!body) throw new OfficeError("This Word file has no text in it that Faraday can read.");
  return { source, units: unitsIn(source, body).filter((u) => plainLine(u)), body };
}

export function readDocx(entries: readonly ZipEntry[]): string[] {
  const lines = load(entries).units.map(viewLine);
  const around = entries.filter((e) => /^word\/(header|footer)\d*\.xml$|^word\/footnotes\.xml$/.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
  const extra = new Set<string>();
  for (const part of around.slice(0, 12)) {
    const source = partText(entries, part.name) ?? "";
    const label = part.name.includes("header") ? "header" : part.name.includes("footer") ? "footer" : "footnote";
    for (const p of parasIn(source, parseXml(source))) if (p.text.trim()) extra.add(`[${label}] ${p.text.trim()}`);
  }
  return [...lines, ...extra];
}

// ---------- changing ----------

/** Quote marks and hard spaces as a model retypes them. Each is one character for one, so positions still hold. */
const plain = (text: string): string => text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\u00a0/g, " ");

/** New words in a paragraph that uses curly quotes get curly ones too. */
function curled(old: string, next: string, from: number): string {
  const [double, single] = [/[\u201c\u201d]/.test(old), /[\u2018\u2019]/.test(old)];
  return [...next].map((c, i) => {
    const opens = i === 0 || /[\s([{\u2014-]/.test(next[i - 1]!);
    if (c === '"' && double) return opens ? "\u201c" : "\u201d";
    if (c === "'" && single) return opens ? "\u2018" : "\u2019";
    return c;
  }).join("").slice(from);
}

const textTag = (text: string): string => `<w:t xml:space="preserve">${escapeXml(text)}</w:t>`;
const raw = (source: string, node: XmlNode | undefined): string => (node ? source.slice(node.start, node.end) : "");
const runProperties = (source: string, para: Para): string => raw(source, child(all(para.node, "w:r").find((r) => child(r, "w:t")), "w:rPr"));
const paraProperties = (source: string, para: Para): string => raw(source, child(para.node, "w:pPr")).replace(/<w:sectPr[\s\S]*?<\/w:sectPr>|<w:sectPr[^>]*\/>/g, "");

/** Gives a paragraph new words, touching only the stretch that differs. */
function retext(source: string, para: Para, next: string): Splice[] {
  const old = para.text;
  // Straight quotes typed for the file's curly ones are not a change, so the file keeps its own.
  const [was, now] = [plain(old), plain(next)];
  if (now === was) return [];
  let head = 0;
  while (head < old.length && head < next.length && was[head] === now[head]) head++;
  let tail = 0;
  while (tail < old.length - head && tail < next.length - head && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  const [from, to] = [head, old.length - tail];
  const middle = curled(old, next.slice(0, next.length - tail), head);
  const changes: Splice[] = [];
  let at = 0;
  let placed = false;
  for (const segment of para.segments) {
    const [start, end] = [at, at + segment.text.length];
    at = end;
    const overlaps = start < to && end > from;
    const takes: boolean = !placed && segment.editable && (from === to ? start <= from && end >= from : overlaps);
    if (!takes && !overlaps) continue;
    if (!segment.editable) {
      changes.push({ start: segment.node.start, end: segment.node.end, text: "" });
      continue;
    }
    const kept = segment.text.slice(0, Math.max(0, from - start)) + (takes ? middle : "") + segment.text.slice(Math.max(0, to - start));
    placed ||= takes;
    changes.push({ start: segment.node.start, end: segment.node.end, text: textTag(kept) });
  }
  if (!placed && middle) {
    const run = `<w:r>${runProperties(source, para)}${textTag(middle)}</w:r>`;
    const node = para.node;
    if (node.end === node.innerStart) changes.push({ start: node.start, end: node.end, text: `<w:p>${run}</w:p>` });
    else changes.push({ start: node.innerEnd, end: node.innerEnd, text: run });
  }
  return changes;
}

const splitRow = (line: string): string[] | null => (/^\s*\|.*\|\s*$/.test(line) ? line.trim().slice(1, -1).split("|").map((c) => c.trim()) : null);

function newParagraph(source: string, line: string, near: Unit, units: readonly Unit[], styles: string): string {
  const level = /^(#{1,6}) (.*)$/.exec(line);
  const bullet = /^- (.*)$/.exec(line);
  const text = level?.[2] ?? bullet?.[1] ?? line;
  const paras = units.filter((u): u is Para => u.kind === "para");
  const wanted = level ? `${level[1]} ` : bullet ? "- " : "";
  const model = near.kind === "para" && near.prefix === wanted ? near : paras.find((p) => p.prefix === wanted);
  let properties = model ? paraProperties(source, model) : "";
  let run = model ? runProperties(source, model) : "";
  let shown = text;
  if (!model && level) {
    if (styles.includes(`w:styleId="Heading${level[1].length}"`)) properties = `<w:pPr><w:pStyle w:val="Heading${level[1].length}"/></w:pPr>`;
    else run = "<w:rPr><w:b/></w:rPr>";
  } else if (!model && bullet) shown = `\u2022 ${text}`;
  return `<w:p>${properties}<w:r>${run}${textTag(shown)}</w:r></w:p>`;
}

function newRow(source: string, cells: string[], model: Row): string {
  if (cells.length !== model.cells.length) throw new OfficeError(`A new row needs ${model.cells.length} cells, like the rows of that table.`);
  const boxes = kids(model.node, "w:tc").map((tc, i) => {
    const para = model.cells[i][0];
    return `<w:tc>${raw(source, child(tc, "w:tcPr"))}<w:p>${para ? paraProperties(source, para) : ""}<w:r>${para ? runProperties(source, para) : ""}${textTag(cells[i])}</w:r></w:p></w:tc>`;
  });
  return `<w:tr>${raw(source, child(model.node, "w:trPr"))}${boxes.join("")}</w:tr>`;
}

function changeUnit(source: string, unit: Unit, line: string): Splice[] {
  if (unit.kind === "para") {
    const next = unit.prefix && line.startsWith(unit.prefix) ? line.slice(unit.prefix.length) : line;
    const lead = unit.text.length - unit.text.trimStart().length;
    return retext(source, unit, unit.text.slice(0, lead) + next.trim() + unit.text.slice(unit.text.trimEnd().length));
  }
  const cells = splitRow(line);
  if (!cells || cells.length !== unit.cells.length) throw new OfficeError(`That line is a table row with ${unit.cells.length} cells. Write the new row the same way: | cell | cell |`);
  return unit.cells.flatMap((cell, i) => {
    if (plain(cells[i]) === plain(cellText(cell))) return [];
    if (cell.length !== 1) throw new OfficeError("That table cell holds several paragraphs. Change the words of one of them at a time, not the whole row.");
    return retext(source, cell[0], cells[i]);
  });
}

function removeUnit(source: string, unit: Unit, body: XmlNode): Splice[] {
  if (unit.kind === "row") return [{ start: unit.node.start, end: unit.node.end, text: "" }];
  // A table cell must keep a paragraph, and one that ends a section keeps its page settings: those are only emptied.
  // A paragraph that holds a picture or a drawing keeps it: only its words go.
  if (!body.children.includes(unit.node) || child(child(unit.node, "w:pPr"), "w:sectPr") || /<(w:drawing|w:pict|w:object)\b/.test(source.slice(unit.node.start, unit.node.end))) return retext(source, unit, "");
  return [{ start: unit.node.start, end: unit.node.end, text: "" }];
}

const linesOf = (text: string): string[] => text.split("\n").map((l) => l.trim()).filter(Boolean);
const same = (line: string, unit: Unit): boolean => plain(line) === plain(viewLine(unit)) || plain(line) === plain(plainLine(unit));

function places(units: readonly Unit[], lines: readonly string[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + lines.length <= units.length; i++) if (lines.every((line, k) => same(line, units[i + k]))) out.push(i);
  return out;
}

/** Replaces whole lines, or one stretch of words inside a line. Lines added after a line become new paragraphs or rows. */
export function patchDocx(entries: ZipEntry[], oldString: string, newString: string): Buffer {
  const { source, units, body } = load(entries);
  const styles = partText(entries, "word/styles.xml") ?? "";
  const oldLines = linesOf(oldString);
  const newLines = linesOf(newString);
  if (oldLines.length === 0) throw new OfficeError("oldString must hold some text from the file.");
  const found = places(units, oldLines);
  if (found.length > 1) throw new OfficeError(`That text occurs ${found.length} times. Include the line before or after it as well.`);
  let changes: Splice[] = [];
  const addAfter = (anchor: Unit, lines: string[], before: boolean): Splice[] => {
    let previous = anchor;
    return lines.map((line) => {
      const cells = splitRow(line);
      if (cells && previous.kind !== "row") throw new OfficeError("A table row can only be added next to a row of that table.");
      let at = before ? previous.node.start : previous.node.end;
      if (!cells && previous.kind === "row") at = before ? previous.table.start : previous.table.end;
      const text = cells ? newRow(source, cells, previous as Row) : newParagraph(source, line, previous, units, styles);
      return { start: at, end: at, text };
    });
  };
  if (found.length === 1) {
    let old = units.slice(found[0], found[0] + oldLines.length);
    let next = newLines;
    let kept = 0;
    while (kept < old.length && kept < next.length && same(next[kept], old[kept])) kept++;
    const anchorBefore = old[kept - 1];
    old = old.slice(kept);
    next = next.slice(kept);
    let tail = 0;
    while (tail < old.length && tail < next.length && same(next[next.length - 1 - tail], old[old.length - 1 - tail])) tail++;
    const anchorAfter = old[old.length - tail] ?? units[found[0] + oldLines.length - tail];
    old = old.slice(0, old.length - tail);
    next = next.slice(0, next.length - tail);
    const paired = Math.min(old.length, next.length);
    for (let i = 0; i < paired; i++) changes.push(...changeUnit(source, old[i], next[i]));
    for (const unit of old.slice(paired)) changes.push(...removeUnit(source, unit, body));
    const added = next.slice(paired);
    if (added.length > 0) {
      const anchor = old[paired - 1] ?? anchorBefore;
      changes.push(...(anchor ? addAfter(anchor, added, false) : addAfter(anchorAfter, added, true)));
    }
  } else {
    if (oldLines.length > 1) throw new OfficeError("Those lines were not found together in the file. Read it again and copy whole lines, in order.");
    const needle = plain(oldString.trim().replace(/^(#{1,6}|-) /, ""));
    const hits: Array<{ unit: Unit; para: Para; at: number }> = [];
    for (const unit of units) {
      for (const para of unit.kind === "para" ? [unit] : unit.cells.flat()) {
        for (let at = plain(para.text).indexOf(needle); at >= 0 && needle; at = plain(para.text).indexOf(needle, at + needle.length)) hits.push({ unit, para, at });
      }
    }
    if (hits.length === 0) throw new OfficeError("The exact text to replace was not found in the file. Read it first and copy it as shown.");
    if (hits.length > 1) throw new OfficeError(`That text occurs ${hits.length} times. Use a longer stretch of it, so it matches once.`);
    const { unit, para, at } = hits[0];
    const [first = "", ...rest] = newString.replace(/^(#{1,6}|-) /, "").split("\n");
    const atEnd = !para.text.slice(at + needle.length).trim();
    if (rest.length > 0 && !atEnd) throw new OfficeError("To add a paragraph, give a whole line of the file as oldString, and that line plus the new one as newString.");
    changes = retext(source, para, para.text.slice(0, at) + first + para.text.slice(at + needle.length));
    const added = rest.map((l) => l.trim()).filter(Boolean);
    if (added.length > 0) changes.push(...addAfter(unit, added, false));
  }
  if (changes.length === 0) throw new OfficeError("newString says the same as the file does already, so nothing was changed.");
  const next = splice(source, changes);
  parseXml(next);
  setPart(entries, MAIN, next);
  return writeZip(entries);
}

// ---------- making ----------

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml";

const style = (id: string, name: string, paragraph: string, run: string): string =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:qFormat/><w:pPr>${paragraph}</w:pPr><w:rPr>${run}</w:rPr></w:style>`;
const list = (id: number, format: string, mark: string): string =>
  `<w:abstractNum w:abstractNumId="${id}"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${mark}"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>`;

/** **bold** and *italic* inside a line. */
function runs(text: string, bold = false): string {
  return text
    .split(/(\*\*[^*]+\*\*|(?<![\w*])\*[^*\s][^*]*\*(?![\w*]))/)
    .filter(Boolean)
    .map((part) => {
      const strong = part.startsWith("**") && part.endsWith("**") && part.length > 4;
      const slanted = !strong && part.length > 2 && part.startsWith("*") && part.endsWith("*");
      const marks = `${bold || strong ? "<w:b/>" : ""}${slanted ? "<w:i/>" : ""}`;
      return `<w:r>${marks ? `<w:rPr>${marks}</w:rPr>` : ""}${textTag(strong ? part.slice(2, -2) : slanted ? part.slice(1, -1) : part)}</w:r>`;
    })
    .join("");
}

function table(rows: string[][]): string {
  const columns = Math.max(...rows.map((r) => r.length));
  const side = (name: string) => `<w:${name} w:val="single" w:sz="4" w:color="808080"/>`;
  const borders = ["top", "left", "bottom", "right", "insideH", "insideV"].map(side).join("");
  const body = rows.map((row, i) => `<w:tr>${Array.from({ length: columns }, (_, c) => `<w:tc><w:p>${runs(row[c] ?? "", i === 0)}</w:p></w:tc>`).join("")}</w:tr>`).join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${borders}</w:tblBorders></w:tblPr><w:tblGrid>${"<w:gridCol/>".repeat(columns)}</w:tblGrid>${body}</w:tbl><w:p/>`;
}

/** A new Word file from simple Markdown: headings, lists, tables, bold and italic. */
export function makeDocx(markdown: string): Buffer {
  const out: string[] = [];
  let rows: string[][] = [];
  let numbered = 0;
  let inNumbers = false;
  const lists: string[] = [];
  const endTable = () => {
    if (rows.length > 0) out.push(table(rows));
    rows = [];
  };
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const cells = splitRow(line);
    if (cells) {
      if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
      continue;
    }
    endTable();
    if (!line.trim()) continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const number = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    // Each numbered list counts from one again.
    if (number && !inNumbers) lists.push(`<w:num w:numId="${2 + ++numbered}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`);
    inNumbers = Boolean(number);
    const properties = heading
      ? `<w:pStyle w:val="Heading${Math.min(heading[1].length, 3)}"/>`
      : bullet || number
        ? `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${number ? 2 + numbered : 1}"/></w:numPr>`
        : "";
    out.push(`<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}${runs((heading?.[2] ?? bullet?.[1] ?? number?.[1] ?? line).trim())}</w:p>`);
  }
  endTable();
  const styles = [
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120"/></w:pPr></w:pPrDefault></w:docDefaults>`,
    style("Heading1", "heading 1", '<w:keepNext/><w:spacing w:before="240"/><w:outlineLvl w:val="0"/>', '<w:b/><w:sz w:val="32"/>'),
    style("Heading2", "heading 2", '<w:keepNext/><w:spacing w:before="200"/><w:outlineLvl w:val="1"/>', '<w:b/><w:sz w:val="28"/>'),
    style("Heading3", "heading 3", '<w:keepNext/><w:outlineLvl w:val="2"/>', '<w:b/><w:sz w:val="24"/>'),
    style("ListParagraph", "List Paragraph", '<w:spacing w:after="40"/>', ""),
  ].join("");
  const part = (name: string, xml: string) => makeEntry(name, DECLARATION + xml);
  return writeZip([
    part("[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${TYPE}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${TYPE}.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${TYPE}.numbering+xml"/></Types>`),
    part("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`),
    part("word/document.xml", `<w:document ${W}><w:body>${out.join("")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`),
    part("word/styles.xml", `<w:styles ${W}>${styles}</w:styles>`),
    part("word/numbering.xml", `<w:numbering ${W}>${list(0, "bullet", "\u2022")}${list(1, "decimal", "%1.")}<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>${lists.join("")}</w:numbering>`),
    part("word/_rels/document.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/></Relationships>`),
  ]);
}
