// Excel files. Reading gives one line per row, each value named by its cell, with the column totals added up for the
// model. A change writes the named cells only, so formatting, charts and other sheets stay. Macros are never run.

import { OfficeError, makeEntry, partText, readZip, setPart, writeZip } from "./zip.ts";
import type { ZipEntry } from "./zip.ts";
import { all, child, escapeXml, kids, parseXml, splice, textOf } from "./xml.ts";
import type { Splice, XmlNode } from "./xml.ts";

const MAX_CELLS = 200_000;
const DAY = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);

type Kind = "date" | "percent" | "money" | "plain";

export interface Cell {
  node: XmlNode;
  ref: string;
  col: number;
  row: number;
  style: number;
  value: string;
  number: number | null;
  formula: string | null;
  text: boolean;
}
interface Sheet {
  name: string;
  path: string;
  hidden: boolean;
  source: string;
  root: XmlNode;
  cells: Map<string, Cell>;
}
interface Book {
  sheets: Sheet[];
  styles: Kind[];
  date1904: boolean;
}

export const columnName = (col: number): string => (col > 26 ? columnName(Math.floor((col - 1) / 26)) : "") + String.fromCharCode(65 + ((col - 1) % 26));
export const columnNumber = (name: string): number => [...name].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);

function kindOf(id: number, code: string): Kind {
  if (id === 9 || id === 10) return "percent";
  if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return "date";
  if ((id >= 5 && id <= 8) || (id >= 41 && id <= 44)) return "money";
  const bare = code.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "");
  if (bare.includes("%")) return "percent";
  if (/[dmyhs]/i.test(bare) && !/general/i.test(bare)) return "date";
  return /[$\u20ac\u00a3]/.test(code) ? "money" : "plain";
}

function styleKinds(entries: readonly ZipEntry[]): Kind[] {
  const source = partText(entries, "xl/styles.xml");
  if (!source) return [];
  const sheet = child(parseXml(source), "styleSheet");
  const codes = new Map(kids(child(sheet, "numFmts"), "numFmt").map((f) => [Number(f.attrs.numFmtId), f.attrs.formatCode ?? ""]));
  return kids(child(sheet, "cellXfs"), "xf").map((xf) => {
    const id = Number(xf.attrs.numFmtId ?? 0);
    return kindOf(id, codes.get(id) ?? "");
  });
}

function relations(entries: readonly ZipEntry[], part: string): Map<string, string> {
  const slash = part.lastIndexOf("/");
  const source = partText(entries, `${part.slice(0, slash)}/_rels/${part.slice(slash + 1)}.rels`);
  const out = new Map<string, string>();
  if (!source) return out;
  for (const rel of all(parseXml(source), "Relationship")) {
    if (rel.attrs.TargetMode === "External") continue;
    const target = rel.attrs.Target ?? "";
    const path: string[] = target.startsWith("/") ? [] : part.slice(0, slash).split("/");
    for (const step of target.split("/")) {
      if (step === "..") path.pop();
      else if (step && step !== ".") path.push(step);
    }
    out.set(rel.attrs.Id, path.join("/"));
  }
  return out;
}

export function isoDate(serial: number, date1904: boolean): string {
  const at = new Date(EPOCH + Math.round((serial + (date1904 ? 1462 : 0)) * DAY));
  if (Number.isNaN(at.getTime())) return String(serial);
  const text = at.toISOString();
  if (serial > 0 && serial < 1) return text.slice(11, 16);
  return serial % 1 === 0 ? text.slice(0, 10) : `${text.slice(0, 10)} ${text.slice(11, 16)}`;
}

const tidy = (n: number): number => Number(n.toPrecision(12));
const richText = (source: string, node: XmlNode): string => [...kids(node, "t"), ...kids(node, "r").flatMap((r) => kids(r, "t"))].map((t) => textOf(source, t)).join("");

function load(entries: readonly ZipEntry[]): Book {
  const workbookSource = partText(entries, "xl/workbook.xml");
  const workbook = workbookSource === null ? undefined : child(parseXml(workbookSource), "workbook");
  if (!workbook) throw new OfficeError("This is not an Excel file, or it is damaged.");
  const links = relations(entries, "xl/workbook.xml");
  const sharedSource = partText(entries, "xl/sharedStrings.xml") ?? "";
  const shared = kids(child(parseXml(sharedSource), "sst"), "si").map((si) => richText(sharedSource, si));
  const styles = styleKinds(entries);
  const date1904 = /^(1|true)$/.test(child(workbook, "workbookPr")?.attrs.date1904 ?? "");
  let count = 0;
  const sheets = kids(child(workbook, "sheets"), "sheet").flatMap((listed) => {
    const path = links.get(listed.attrs["r:id"]);
    const source = path ? partText(entries, path) : null;
    if (!path || source === null) return [];
    const root = parseXml(source);
    const cells = new Map<string, Cell>();
    let row = 0;
    // Chart sheets have no sheetData, and nothing to read.
    for (const tr of kids(child(child(root, "worksheet"), "sheetData"), "row")) {
      row = Number(tr.attrs.r) || row + 1;
      let col = 0;
      for (const c of kids(tr, "c")) {
        col = columnNumber(/^[A-Z]+/.exec(c.attrs.r ?? "")?.[0] ?? "") || col + 1;
        if (++count > MAX_CELLS) throw new OfficeError(`This spreadsheet has more than ${MAX_CELLS.toLocaleString("en-US")} cells, which is more than Faraday opens.`);
        const style = Number(c.attrs.s ?? 0);
        const stored = textOf(source, child(c, "v"));
        const f = child(c, "f");
        const formula = f ? (textOf(source, f) ? `=${textOf(source, f)}` : "=(same pattern as above)") : null;
        const type = c.attrs.t ?? "n";
        let value = stored;
        let number: number | null = null;
        if (type === "s") value = shared[Number(stored)] ?? "";
        else if (type === "inlineStr") value = richText(source, child(c, "is") ?? c);
        else if (type === "b") value = stored === "1" ? "TRUE" : "FALSE";
        else if (type === "n" && stored !== "") {
          const n = Number(stored);
          const kind = styles[style] ?? "plain";
          if (kind === "date") value = isoDate(n, date1904);
          else {
            number = n;
            value = kind === "percent" ? `${tidy(n * 100)}%` : String(tidy(n));
          }
        }
        const ref = `${columnName(col)}${row}`;
        cells.set(ref, { node: c, ref, col, row, style, value, number, formula, text: type === "s" || type === "inlineStr" });
      }
    }
    return [{ name: listed.attrs.name ?? "Sheet", path, hidden: (listed.attrs.state ?? "visible") !== "visible", source, root, cells }];
  });
  if (sheets.length === 0) throw new OfficeError("This Excel file has no sheet that Faraday can read.");
  return { sheets, styles, date1904 };
}

const oneLine = (text: string): string => text.replace(/\s*\r?\n\s*/g, " / ");
const shown = (cell: Cell): string => (cell.formula ? `${cell.formula}${cell.value !== "" ? ` (${oneLine(cell.value)})` : ""}` : oneLine(cell.value));
const filled = (cell: Cell): boolean => cell.value !== "" || cell.formula !== null;

function totals(sheet: Sheet, styles: readonly Kind[]): string[] {
  const columns = new Map<number, number[]>();
  for (const cell of sheet.cells.values()) {
    if (cell.number === null || cell.formula !== null || (styles[cell.style] ?? "plain") === "percent") continue;
    const numbers = columns.get(cell.col);
    if (numbers) numbers.push(cell.number);
    else columns.set(cell.col, [cell.number]);
  }
  return [...columns.entries()]
    .filter(([, numbers]) => numbers.length > 1)
    .sort(([a], [b]) => a - b)
    .slice(0, 12)
    .map(([col, numbers]) => {
      const head = sheet.cells.get(`${columnName(col)}1`);
      const label = head?.text ? ` (${oneLine(head.value).slice(0, 40)})` : "";
      return `Column ${columnName(col)}${label}: ${numbers.length} typed numbers, which add up to ${tidy(numbers.reduce((s, n) => s + n, 0))}.`;
    });
}

export function readXlsx(entries: readonly ZipEntry[]): string[] {
  const book = load(entries);
  const out: string[] = [];
  for (const sheet of book.sheets) {
    const rows = new Map<number, Cell[]>();
    for (const cell of sheet.cells.values()) if (filled(cell)) rows.set(cell.row, [...(rows.get(cell.row) ?? []), cell]);
    out.push(`## Sheet: ${sheet.name}${sheet.hidden ? " (hidden)" : ""}${rows.size === 0 ? " (empty)" : ""}`);
    out.push(...totals(sheet, book.styles));
    for (const [n, cells] of [...rows.entries()].sort(([a], [b]) => a - b)) out.push(`row ${n}: ${cells.sort((a, b) => a.col - b.col).map((c) => `${c.ref}=${shown(c)}`).join(" | ")}`);
  }
  return out;
}

// ---------- what a written value becomes ----------

interface Typed {
  value: string;
  /** A style the value needs to show as what it is. */
  kind: Kind;
  xml: (ref: string, style: number) => string;
}

// A formula is written by a model that may have read a hostile file, and it runs when the owner opens the result.
const REACHES_OUT = /\b(WEBSERVICE|FILTERXML|HYPERLINK|RTD|DDE|IMAGE|CALL|REGISTER(\.ID)?|EXEC|IMPORT\w*)\s*\(/i;

type Area = { at: string; cols: [number, number]; rows: [number, number] };

/** The cells of its own sheet that a formula reads. */
function areasOf(formula: string): Area[] {
  const here = formula.toUpperCase().replace(/"[^"]*"/g, '""').replace(/('[^']*'|[\p{L}\d_.]+)!\$?[A-Z]*\$?\d*(:\$?[A-Z]*\$?\d*)?/gu, "0");
  const pair = (a: number, b: number): [number, number] => [Math.min(a, b), Math.max(a, b)];
  const every: [number, number] = [0, Number.MAX_SAFE_INTEGER];
  const areas: Area[] = [];
  for (const m of here.matchAll(/(?<![A-Z\d_.])\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?(?![A-Z\d_(])/g)) areas.push({ at: m[0], cols: pair(columnNumber(m[1]!), columnNumber(m[3] ?? m[1]!)), rows: pair(Number(m[2]), Number(m[4] ?? m[2])) });
  for (const m of here.matchAll(/(?<![A-Z\d_.])\$?([A-Z]{1,3}):\$?([A-Z]{1,3})(?![A-Z\d_(])/g)) areas.push({ at: m[0], cols: pair(columnNumber(m[1]!), columnNumber(m[2]!)), rows: every });
  for (const m of here.matchAll(/(?<![A-Z\d_.$])\$?(\d+):\$?(\d+)(?![A-Z\d_])/g)) areas.push({ at: m[0], cols: every, rows: pair(Number(m[1]), Number(m[2])) });
  return areas;
}

const holds = (area: Area, col: number, row: number): boolean => col >= area.cols[0] && col <= area.cols[1] && row >= area.rows[0] && row <= area.rows[1];

/** The part of a formula on this sheet that takes in the cell it stands in, or null. Excel cannot work such a one out. */
function includesItself(formula: string, ref: string): string | null {
  const own = /^([A-Z]+)(\d+)$/.exec(ref)!;
  return areasOf(formula).find((area) => holds(area, columnNumber(own[1]!), Number(own[2])))?.at ?? null;
}

/** For a new file, about to be written. */
export const refuseCirclesIn = (data: Buffer): void => refuseCircles(readZip(data));

/** Refuses formulas that read each other round in a circle through one of the cells just written. */
function refuseCircles(data: readonly ZipEntry[], written?: ReadonlyArray<{ sheet: string; ref: string }>): void {
  for (const sheet of load(data).sheets) {
    const formulas = [...sheet.cells.values()].filter((cell) => cell.formula !== null);
    const reads = new Map(formulas.map((cell) => [cell.ref, areasOf(cell.formula!.slice(1)).flatMap((area) => formulas.filter((other) => holds(area, other.col, other.row)).map((other) => other.ref))]));
    const starts = written ? written.filter((w) => w.sheet === sheet.name && reads.has(w.ref)).map((w) => w.ref) : [...reads.keys()];
    for (const ref of starts) {
      const from = new Map<string, string>();
      const queue = [ref];
      for (let i = 0; i < queue.length; i++) {
        for (const next of reads.get(queue[i]!) ?? []) {
          if (next === ref) {
            const path = [queue[i]!];
            while (path[0] !== ref) path.unshift(from.get(path[0]!)!);
            throw new OfficeError(`The formula for ${ref} goes round in a circle: ${[...path, ref].slice(0, 12).join(" reads ")}. It can never be worked out, so nothing was written. Change one of these so it no longer reads the next.`);
          }
          if (!from.has(next)) (from.set(next, queue[i]!), queue.push(next));
        }
      }
    }
  }
}

/** The sum that was meant when a column total takes itself in: the numbers directly above it. Null when not that case. */
function meantSum(formula: string, ref: string, isNumber: (ref: string) => boolean): string | null {
  const own = /^([A-Z]+)(\d+)$/.exec(ref)!;
  const sum = /^\s*SUM\(\s*\$?([A-Z]+)\$?\d*\s*:\s*\$?([A-Z]+)\$?\d*\s*\)\s*$/i.exec(formula);
  if (!sum || sum[1]!.toUpperCase() !== own[1] || sum[2]!.toUpperCase() !== own[1]) return null;
  const last = Number(own[2]) - 1;
  let first = last + 1;
  while (first > 1 && isNumber(`${own[1]}${first - 1}`)) first--;
  return first <= last ? `=SUM(${own[1]}${first}:${own[1]}${last})` : null;
}

const NUMBER = /^-?[$\u20ac\u00a3]?[\d,]*\.?\d+%?$/;

function typed(value: string, date1904: boolean, isNumber: (ref: string) => boolean = () => false): Typed {
  const open = (ref: string, style: number, type = "") => `<c r="${ref}"${style ? ` s="${style}"` : ""}${type}`;
  const number = (n: number, kind: Kind): Typed => ({ value, kind, xml: (ref, style) => `${open(ref, style)}><v>${n}</v></c>` });
  if (value === "") return { value, kind: "plain", xml: (ref, style) => `${open(ref, style)}/>` };
  if (value.startsWith("=") && value.length > 1 && !value.startsWith("==")) {
    const bare = value.replace(/"[^"]*"/g, '""');
    if (REACHES_OUT.test(bare) || /[|[\]]|\\\\/.test(bare) || value.includes("://")) throw new OfficeError(`Faraday does not write formulas that reach outside the file: ${value.slice(0, 80)}`);
    const xml = (ref: string, style: number): string => {
      const loop = includesItself(value.slice(1), ref);
      const meant = loop ? meantSum(value.slice(1), ref, isNumber) : null;
      if (loop) throw new OfficeError(`The formula for ${ref}, ${value.slice(0, 80)}, includes ${ref} itself (${loop}), so it can never be worked out. ${meant ? `Write it again with exactly ${meant} in ${ref}.` : `Leave ${ref} out of it, for example by ending the range one cell earlier.`}`);
      return `${open(ref, style)}><f>${escapeXml(value.slice(1))}</f></c>`;
    };
    return { value, kind: "plain", xml };
  }
  if (/^(TRUE|FALSE)$/.test(value)) return { value, kind: "plain", xml: (ref, style) => `${open(ref, style, ' t="b"')}><v>${value === "TRUE" ? 1 : 0}</v></c>` };
  // Phone numbers, codes with a leading zero and very long digit strings stay text.
  const found = /^(-)?([$\u20ac\u00a3])?((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d+)?)(%)?$/.exec(value);
  if (found && found[3].replace(/\D/g, "").length <= 15) {
    const n = Number(found[3].replaceAll(",", "")) * (found[1] ? -1 : 1);
    return number(found[4] ? tidy(n / 100) : n, found[4] ? "percent" : found[2] ? "money" : "plain");
  }
  const date = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value);
  if (date) {
    const at = Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
    if (new Date(at).toISOString().startsWith(value) && at > Date.UTC(1904, 0, 1)) return number((at - EPOCH) / DAY - (date1904 ? 1462 : 0), "date");
  }
  return { value, kind: "plain", xml: (ref, style) => `${open(ref, style, ' t="inlineStr"')}><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>` };
}

const FORMATS: Record<Exclude<Kind, "plain">, number> = { date: 14, percent: 10, money: 8 };

/** The style to write a value with: the cell's own when it already shows that kind, else one added to the file. */
function styleFor(entries: ZipEntry[], styles: Kind[], own: number, kind: Kind): number {
  if (kind === "plain" || styles[own] === kind) return own;
  const found = styles.indexOf(kind);
  if (found >= 0 && own === 0) return found;
  const source = partText(entries, "xl/styles.xml");
  const xfs = source === null ? undefined : child(child(parseXml(source), "styleSheet"), "cellXfs");
  if (source === null || !xfs) return own;
  const xf = `<xf numFmtId="${FORMATS[kind]}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`;
  const next = splice(source, [{ start: xfs.innerEnd, end: xfs.innerEnd, text: xf }]).replace(/(<cellXfs[^>]*?\bcount=")\d+/, `$1${styles.length + 1}`);
  setPart(entries, "xl/styles.xml", next);
  styles.push(kind);
  return styles.length - 1;
}

// ---------- changing ----------

export interface Assignment {
  sheet: string | null;
  ref: string;
  col: number;
  row: number;
  value: string;
}

const CELL = String.raw`(?:'[^'\n]{1,31}'!|[^!|=\n]{1,31}!)?[A-Z]{1,3}[1-9]\d{0,6}=`;

/** "B3=120 | C3==B3*2", one or more to a line, as fs_read shows them. Null when the text is not of that shape. */
export function parseCells(text: string): Assignment[] | null {
  const parts = text
    .split("\n")
    .map((line) => line.replace(/^\s*row \d+:\s*/i, "").trim())
    .filter((line) => line && !line.startsWith("## Sheet:"))
    .flatMap((line) => line.split(new RegExp(String.raw`\s*\|\s*(?=${CELL})`)));
  const out: Assignment[] = [];
  for (const part of parts) {
    const found = /^(?:'([^'\n]+)'!|([^!|=\n]+)!)?([A-Z]{1,3})([1-9]\d{0,6})=([\s\S]*)$/.exec(part.trim());
    if (!found) return null;
    const col = columnNumber(found[3]);
    const row = Number(found[4]);
    if (col > 16_384 || row > 1_048_576) return null;
    let value = found[5].replace(/\s*\|\s*$/, "").trim();
    // A formula copied from fs_read with its result still after it.
    if (value.startsWith("=")) value = value.replace(/\s+\([^()]*\)$/, "");
    out.push({ sheet: found[1] ?? found[2] ?? null, ref: `${found[3]}${row}`, col, row, value });
  }
  return out.length > 0 ? out : null;
}

const sameValue = (cell: Cell | undefined, value: string): boolean => {
  const current = cell ? (cell.formula ?? oneLine(cell.value)) : "";
  if (current === value) return true;
  const bare = (t: string) => t.replace(/^(-?)[$\u20ac\u00a3]/, "$1").replaceAll(",", "");
  return value !== "" && current !== "" && !Number.isNaN(Number(bare(value))) && Number(bare(value)) === Number(bare(current));
};

function sheetNamed(book: Book, name: string): Sheet {
  const found = book.sheets.find((s) => s.name.toLowerCase() === name.trim().toLowerCase());
  if (!found) throw new OfficeError(`There is no sheet "${name}". The sheets are: ${book.sheets.map((s) => s.name).join(", ")}.`);
  return found;
}

/** Which cells a patch changes, checked against what the file holds now. */
function planPatch(book: Book, oldString: string, newString: string): Array<{ sheet: Sheet; change: Assignment; before: string }> {
  const olds = parseCells(oldString);
  let news = parseCells(newString);
  let home: Sheet;
  if (!olds) {
    // Only a value was given: it must stand in exactly one cell.
    const wanted = oldString.trim();
    const hits = book.sheets.flatMap((s) => [...s.cells.values()].filter((c) => filled(c) && sameValue(c, wanted)).map((c) => ({ s, c })));
    if (hits.length !== 1) throw new OfficeError(`${hits.length === 0 ? "No cell holds" : `${hits.length} cells hold`} "${wanted.slice(0, 60)}". Name the cell, for example oldString "B3=120" and newString "B3=130".`);
    home = hits[0].s;
    news ??= [{ sheet: null, ref: hits[0].c.ref, col: hits[0].c.col, row: hits[0].c.row, value: newString.trim() }];
  } else {
    const fits = (sheet: Sheet) => olds.every((o) => (o.sheet ? sheetNamed(book, o.sheet) === sheet || sameValue(sheetNamed(book, o.sheet).cells.get(o.ref), o.value) : sameValue(sheet.cells.get(o.ref), o.value)));
    const candidates = book.sheets.filter(fits);
    if (candidates.length === 0) {
      const now = olds.map((o) => `${o.ref}=${shownAt(o.sheet ? sheetNamed(book, o.sheet) : book.sheets[0], o.ref)}`);
      throw new OfficeError(`oldString does not match the file. It holds: ${now.join(" | ")}`);
    }
    if (candidates.length > 1 && news?.some((n) => !n.sheet) && olds.some((o) => !o.sheet)) throw new OfficeError(`Several sheets match. Write the sheet name before each cell, like ${candidates[0].name}!${olds[0].ref}=...`);
    home = olds[0].sheet ? sheetNamed(book, olds[0].sheet) : candidates[0];
  }
  if (!news) throw new OfficeError('newString must name cells, for example "B3=130 | A9=Total | B9==SUM(B2:B8)".');
  return news.map((change) => {
    const sheet = change.sheet ? sheetNamed(book, change.sheet) : home;
    const cell = sheet.cells.get(change.ref);
    return { sheet, change, before: cell ? (cell.formula ?? oneLine(cell.value)) : "" };
  });
}
const shownAt = (sheet: Sheet, ref: string): string => {
  const cell = sheet.cells.get(ref);
  return cell ? shown(cell) : "(empty)";
};

export function describePatch(entries: readonly ZipEntry[], oldString: string, newString: string): string[] {
  const plan = planPatch(load(entries), oldString, newString);
  const several = new Set(plan.map((p) => p.sheet.name)).size > 1;
  return plan.filter((p) => p.before !== p.change.value).map((p) => `${several ? `${p.sheet.name}!` : ""}${p.change.ref}: ${p.before || "(empty)"} -> ${p.change.value || "(empty)"}`);
}

function inRange(range: string, col: number, row: number): { inside: boolean; first: boolean; top: number } {
  const [a, b = a] = range.split(":").map((r) => /^\$?([A-Z]+)\$?(\d+)$/.exec(r));
  if (!a || !b) return { inside: false, first: false, top: 0 };
  const [c1, r1, c2, r2] = [columnNumber(a[1]), Number(a[2]), columnNumber(b[1]), Number(b[2])];
  return { inside: col >= c1 && col <= c2 && row >= r1 && row <= r2, first: col === c1 && row === r1, top: r1 };
}

function guard(entries: readonly ZipEntry[], sheet: Sheet, change: Assignment): void {
  const worksheet = child(sheet.root, "worksheet");
  const lock = child(worksheet, "sheetProtection");
  if (/^(1|true)$/.test(lock?.attrs.sheet ?? "")) throw new OfficeError(`The sheet "${sheet.name}" is protected, so Faraday leaves it as it is.`);
  for (const merged of kids(child(worksheet, "mergeCells"), "mergeCell")) {
    const at = inRange(merged.attrs.ref ?? "", change.col, change.row);
    if (at.inside && !at.first) throw new OfficeError(`${change.ref} is part of the merged cell ${merged.attrs.ref}. Write to its first cell.`);
  }
  const cell = sheet.cells.get(change.ref);
  if (cell && child(cell.node, "f")?.attrs.ref) throw new OfficeError(`${change.ref} holds a formula that other cells share, so changing it would break them.`);
  for (const path of relations(entries, sheet.path).values()) {
    if (!/\/tables\//.test(path)) continue;
    const table = child(parseXml(partText(entries, path) ?? ""), "table");
    const at = inRange(table?.attrs.ref ?? "", change.col, change.row);
    if (at.inside && change.row === at.top) throw new OfficeError(`${change.ref} is a column heading of a table, which Faraday does not rename.`);
  }
}

function writeSheet(sheet: Sheet, changes: Array<{ change: Assignment; xml: string }>): string {
  const worksheet = child(sheet.root, "worksheet");
  const data = child(worksheet, "sheetData");
  if (!worksheet || !data) throw new OfficeError(`The sheet "${sheet.name}" has no cells to change.`);
  const source = sheet.source;
  const rows = new Map<number, XmlNode>();
  let n = 0;
  for (const tr of kids(data, "row")) rows.set((n = Number(tr.attrs.r) || n + 1), tr);
  const out: Splice[] = [];
  const fresh = new Map<number, string[]>();
  const added = new Map<number, string[]>();
  for (const { change, xml } of [...changes].sort((a, b) => a.change.row - b.change.row || a.change.col - b.change.col)) {
    const cell = sheet.cells.get(change.ref);
    const tr = rows.get(change.row);
    if (cell) out.push({ start: cell.node.start, end: cell.node.end, text: xml });
    else if (!tr) fresh.set(change.row, [...(fresh.get(change.row) ?? []), xml]);
    else if (tr.end === tr.innerStart) added.set(change.row, [...(added.get(change.row) ?? []), xml]);
    else {
      const after = kids(tr, "c").find((c) => (sheet.cells.get(c.attrs.r ?? "")?.col ?? 0) > change.col);
      const at = after ? after.start : tr.innerEnd;
      out.push({ start: at, end: at, text: xml });
    }
  }
  // "spans" is only a hint, and a wrong one is worse than none.
  const touched = new Set(changes.map((c) => c.change.row));
  for (const [row, tr] of rows) {
    if (!touched.has(row) || added.has(row)) continue;
    const open = source.slice(tr.start, tr.innerStart).replace(/\s+spans="[^"]*"/, "");
    out.push({ start: tr.start, end: tr.innerStart, text: open });
  }
  for (const [row, cells] of added) out.push({ start: rows.get(row)!.start, end: rows.get(row)!.end, text: `<row r="${row}">${cells.join("")}</row>` });
  let tail = "";
  for (const [row, cells] of fresh) {
    const made = `<row r="${row}">${cells.join("")}</row>`;
    const after = [...rows.entries()].find(([other]) => other > row)?.[1];
    if (after) out.push({ start: after.start, end: after.start, text: made });
    else tail += made;
  }
  if (tail) {
    if (data.end === data.innerStart) out.push({ start: data.start, end: data.end, text: `<sheetData>${tail}</sheetData>` });
    else out.push({ start: data.innerEnd, end: data.innerEnd, text: tail });
  }
  const dimension = child(worksheet, "dimension");
  if (dimension) {
    const cols = [...[...sheet.cells.values()].map((c) => c.col), ...changes.map((c) => c.change.col)];
    const lines = [...rows.keys(), ...changes.map((c) => c.change.row)];
    const low = (values: number[]) => values.reduce((a, b) => Math.min(a, b));
    const high = (values: number[]) => values.reduce((a, b) => Math.max(a, b));
    out.push({ start: dimension.start, end: dimension.end, text: `<dimension ref="${columnName(low(cols))}${low(lines)}:${columnName(high(cols))}${high(lines)}"/>` });
  }
  return splice(source, out);
}

/** Results saved beside formulas are now out of date. They are dropped, and Excel is told to work them out on opening. */
function recalculate(entries: ZipEntry[], sheetPaths: readonly string[]): void {
  for (const path of sheetPaths) {
    const source = partText(entries, path) ?? "";
    const cells = all(parseXml(source), "c").filter((c) => child(c, "f") && child(c, "v"));
    if (cells.length === 0) continue;
    setPart(entries, path, splice(source, cells.flatMap((c) => {
      const v = child(c, "v")!;
      return [{ start: c.start, end: c.innerStart, text: source.slice(c.start, c.innerStart).replace(/\s+t="[^"]*"/, "") }, { start: v.start, end: v.end, text: "" }];
    })));
  }
  const source = partText(entries, "xl/workbook.xml")!;
  const workbook = child(parseXml(source), "workbook")!;
  const calc = child(workbook, "calcPr");
  if (calc) {
    const tag = source.slice(calc.start, calc.end).replace(/\s+fullCalcOnLoad="[^"]*"/, "").replace("<calcPr", '<calcPr fullCalcOnLoad="1"');
    setPart(entries, "xl/workbook.xml", splice(source, [{ start: calc.start, end: calc.end, text: tag }]));
  } else {
    const before = child(workbook, "definedNames") ?? child(workbook, "externalReferences") ?? child(workbook, "sheets")!;
    setPart(entries, "xl/workbook.xml", splice(source, [{ start: before.end, end: before.end, text: '<calcPr fullCalcOnLoad="1"/>' }]));
  }
  // The list of formula cells would now be wrong; Excel rebuilds it.
  const chain = entries.findIndex((e) => e.name === "xl/calcChain.xml");
  if (chain < 0) return;
  entries.splice(chain, 1);
  for (const [part, pattern] of [["xl/_rels/workbook.xml.rels", /<Relationship [^>]*calcChain[^>]*\/>/], ["[Content_Types].xml", /<Override [^>]*calcChain[^>]*\/>/]] as const) {
    const text = partText(entries, part);
    if (text !== null) setPart(entries, part, text.replace(pattern, ""));
  }
}

export function patchXlsx(entries: ZipEntry[], oldString: string, newString: string): Buffer {
  const book = load(entries);
  const plan = planPatch(book, oldString, newString).filter((p) => p.before !== p.change.value);
  if (plan.length === 0) throw new OfficeError("newString says the same as the file does already, so nothing was changed.");
  if (plan.length > 2000) throw new OfficeError("Change at most 2,000 cells at once.");
  for (const { sheet, change } of plan) guard(entries, sheet, change);
  const bySheet = new Map<Sheet, Array<{ change: Assignment; xml: string }>>();
  for (const { sheet, change } of plan) {
    const made = typed(change.value, book.date1904, (ref) => {
      const cell = sheet.cells.get(ref);
      return Boolean(cell && (cell.formula || NUMBER.test(cell.value)));
    });
    const style = styleFor(entries, book.styles, sheet.cells.get(change.ref)?.style ?? 0, made.kind);
    const list = bySheet.get(sheet) ?? [];
    // The same cell named twice: the last one counts.
    bySheet.set(sheet, [...list.filter((c) => c.change.ref !== change.ref), { change, xml: made.xml(change.ref, style) }]);
  }
  for (const [sheet, changes] of bySheet) {
    const next = writeSheet(sheet, changes);
    parseXml(next);
    setPart(entries, sheet.path, next);
  }
  refuseCircles(entries, plan.map(({ sheet, change }) => ({ sheet: sheet.name, ref: change.ref })));
  recalculate(entries, book.sheets.map((s) => s.path));
  return writeZip(entries);
}

// ---------- making ----------

/** Comma or tab separated text, or a Markdown table. */
function tableRows(lines: string[]): string[][] {
  if (lines.every((l) => /^\s*\|.*\|\s*$/.test(l))) return lines.map((l) => l.trim().slice(1, -1).split("|").map((c) => c.trim())).filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c)));
  const text = lines.join("\n");
  const mark = lines[0]?.includes("\t") ? "\t" : ",";
  const rows: string[][] = [[]];
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') value += text[++i];
      else if (c === '"') quoted = false;
      else value += c;
    } else if (c === '"' && value.trim() === "") [quoted, value] = [true, ""];
    else if (c === mark || c === "\n") {
      rows[rows.length - 1].push(value.trim());
      value = "";
      if (c === "\n") rows.push([]);
    } else value += c;
  }
  rows[rows.length - 1].push(value.trim());
  return rows;
}

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml";

/** A new Excel file. Sheets start with a line "## Sheet: Name"; without one there is one sheet. */
export function makeXlsx(content: string): Buffer {
  const parts: Array<{ name: string; lines: string[] }> = [];
  for (const line of content.replace(/\r\n?/g, "\n").split("\n")) {
    const heading = /^#{1,3}\s*(?:Sheet:\s*)?(.+?)\s*$/i.exec(line);
    if (heading) parts.push({ name: heading[1], lines: [] });
    else if (line.trim()) {
      if (parts.length === 0) parts.push({ name: "Sheet1", lines: [] });
      parts[parts.length - 1].lines.push(line);
    }
  }
  if (parts.length === 0) parts.push({ name: "Sheet1", lines: [] });
  if (parts.length > 50) throw new OfficeError("Make at most 50 sheets at once.");
  const names = new Set<string>();
  const styles: Kind[] = ["plain", "plain", "date", "percent", "money"];
  const BOLD = 1;
  let count = 0;
  const sheets = parts.map((part, i) => {
    let name = part.name.replace(/[\][:*?/\\]/g, " ").trim().slice(0, 31) || `Sheet${i + 1}`;
    while (names.has(name.toLowerCase())) name = `${name.slice(0, 27)} (${i + 1})`;
    names.add(name.toLowerCase());
    const asCells = part.lines.every((l) => /^\s*row \d+:/i.test(l)) ? parseCells(part.lines.join("\n")) : null;
    let rows: string[][] = [];
    if (asCells) {
      for (const cell of asCells) {
        if (cell.row > 100_000 || cell.col > 200) throw new OfficeError("That cell is too far out for a new file.");
        (rows[cell.row - 1] ??= [])[cell.col - 1] = cell.value;
      }
      rows = Array.from(rows, (r) => Array.from(r ?? [], (v) => v ?? ""));
    } else if (part.lines.length > 0) rows = tableRows(part.lines);
    count += rows.reduce((n, r) => n + r.length, 0);
    if (count > MAX_CELLS) throw new OfficeError("That is more cells than Faraday writes at once.");
    const heading = rows.length > 1 && rows[0].every((v) => v !== "" && !v.startsWith("=") && typed(v, false).xml("A1", 0).includes("inlineStr"));
    const widths: number[] = [];
    const data = rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => {
      widths[c] = Math.min(60, Math.max(widths[c] ?? 8, value.startsWith("=") ? 12 : value.length + 2));
      if (value === "") return "";
      const made = typed(value, false, (ref) => {
        const at = /^([A-Z]+)(\d+)$/.exec(ref)!;
        const above = rows[Number(at[2]) - 1]?.[columnNumber(at[1]!) - 1] ?? "";
        return above.startsWith("=") || NUMBER.test(above);
      });
      const style = heading && r === 0 ? BOLD : made.kind === "plain" ? 0 : styles.indexOf(made.kind);
      return made.xml(`${columnName(c + 1)}${r + 1}`, style);
    }).join("")}</row>`).join("");
    const cols = widths.length ? `<cols>${Array.from(widths, (w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w ?? 8}" customWidth="1"/>`).join("")}</cols>` : "";
    return { name, xml: `<worksheet xmlns="${MAIN}">${cols}<sheetData>${data}</sheetData></worksheet>` };
  });
  const xf = (format: number, font = 0) => `<xf numFmtId="${format}" fontId="${font}" fillId="0" borderId="0" xfId="0"${format ? ' applyNumberFormat="1"' : ""}${font ? ' applyFont="1"' : ""}/>`;
  const font = (bold: string) => `<font>${bold}<sz val="11"/><name val="Calibri"/></font>`;
  const part = (name: string, xml: string) => makeEntry(name, DECLARATION + xml);
  const made = [
    part("[Content_Types].xml", `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${TYPE}.worksheet+xml"/>`).join("")}</Types>`),
    part("_rels/.rels", `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    part("xl/workbook.xml", `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${sheets.map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets><calcPr fullCalcOnLoad="1"/></workbook>`),
    part("xl/_rels/workbook.xml.rels", `<Relationships xmlns="${PACKAGE}/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`),
    part("xl/styles.xml", `<styleSheet xmlns="${MAIN}"><fonts count="2">${font("")}${font("<b/>")}</fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${styles.length}">${xf(0)}${xf(0, 1)}${xf(14)}${xf(10)}${xf(8)}</cellXfs></styleSheet>`),
    ...sheets.map((s, i) => part(`xl/worksheets/sheet${i + 1}.xml`, s.xml)),
  ];
  return writeZip(made);
}

// ---------- formula values ----------

const REF_RE = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})(?![A-Za-z0-9_.!(])/;
const COL_RANGE_RE = /^\$?([A-Za-z]{1,3})\s*:\s*\$?([A-Za-z]{1,3})(?![A-Za-z0-9_.!(])/;
const NUM_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;

function parseRef(m: RegExpExecArray): { ref: string; col: number; row: number } | null {
  const letters = m[1].toUpperCase();
  const [col, row] = [columnNumber(letters), Number(m[2])];
  return col <= 16_384 && row <= 1_048_576 ? { ref: `${letters}${row}`, col, row } : null;
}

function evalCell(sheet: Sheet, ref: string, inRange: boolean, visiting: Set<string>, memo: Map<string, number | null>): number | null {
  const cell = sheet.cells.get(ref);
  if (!cell) return 0;
  if (cell.formula !== null) {
    if (memo.has(ref)) return memo.get(ref)!;
    const ft = child(cell.node, "f")?.attrs.t;
    if (visiting.has(ref) || visiting.size > 200 || (ft && ft !== "normal" && ft !== "shared")) return null;
    visiting.add(ref);
    const value = evalFormula(sheet, cell.formula, visiting, memo);
    visiting.delete(ref);
    memo.set(ref, value);
    return value;
  }
  if (cell.text) return inRange ? 0 : null;
  return !filled(cell) ? 0 : cell.number !== null && Number.isFinite(cell.number) ? cell.number : null;
}

function evalRange(sheet: Sheet, c1: number, r1: number, c2: number, r2: number, visiting: Set<string>, memo: Map<string, number | null>): number | null {
  const [loC, hiC, loR, hiR] = [Math.min(c1, c2), Math.max(c1, c2), Math.min(r1, r2), Math.max(r1, r2)];
  let total = 0;
  const add = (ref: string) => { const v = evalCell(sheet, ref, true, visiting, memo); return v === null ? false : ((total += v), true); };
  if ((hiC - loC + 1) * (hiR - loR + 1) <= sheet.cells.size) {
    for (let r = loR; r <= hiR; r++) for (let c = loC; c <= hiC; c++) if (!add(`${columnName(c)}${r}`)) return null;
  } else {
    for (const cell of sheet.cells.values()) if (cell.col >= loC && cell.col <= hiC && cell.row >= loR && cell.row <= hiR && !add(cell.ref)) return null;
  }
  return Number.isFinite(total) ? total : null;
}

function evalFormula(sheet: Sheet, formula: string, visiting: Set<string>, memo: Map<string, number | null>): number | null {
  if (!formula.startsWith("=")) return null;
  const src = formula.slice(1);
  let [pos, depth] = [0, 0];
  const skip = () => { while (pos < src.length && /\s/.test(src[pos])) pos++; };
  const take = (re: RegExp) => { skip(); const m = re.exec(src.slice(pos)); if (m) pos += m[0].length; return m; };
  const binary = (next: () => number | null, ops: string): number | null => {
    let left = next();
    if (left === null) return null;
    while ((skip(), pos < src.length && ops.includes(src[pos]))) {
      const op = src[pos++];
      const right = next();
      if (right === null || (op === "/" && right === 0)) return null;
      left = op === "+" ? left + right : op === "-" ? left - right : op === "*" ? left * right : left / right;
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };
  const expr = (): number | null => binary(term, "+-");
  const term = (): number | null => binary(unary, "*/");
  const unary = (): number | null => {
    if (++depth > 64) return null;
    try {
      skip();
      if (src[pos] === "+" || src[pos] === "-") {
        const neg = src[pos++] === "-";
        const v = unary();
        return v === null ? null : neg ? -v : v;
      }
      return primary();
    } finally { depth--; }
  };
  const sum = (): number | null => {
    let total = 0;
    while (true) {
      skip();
      const saved = pos;
      let part: number | null;
      const cols = take(COL_RANGE_RE);
      if (cols) {
        const [c1, c2] = [columnNumber(cols[1].toUpperCase()), columnNumber(cols[2].toUpperCase())];
        part = c1 <= 16_384 && c2 <= 16_384 ? evalRange(sheet, c1, 1, c2, 1_048_576, visiting, memo) : null;
      } else {
        const first = take(REF_RE);
        if (first && (skip(), src[pos] === ":")) {
          pos++;
          const second = take(REF_RE);
          const [a, b] = [parseRef(first), second ? parseRef(second) : null];
          part = a && b ? evalRange(sheet, a.col, a.row, b.col, b.row, visiting, memo) : null;
        } else { pos = saved; part = expr(); }
      }
      if (part === null) return null;
      total += part;
      skip();
      if (src[pos] === ",") { pos++; continue; }
      if (src[pos] === ")") { pos++; return Number.isFinite(total) ? total : null; }
      return null;
    }
  };
  const primary = (): number | null => {
    skip();
    if (src[pos] === "(") { pos++; const v = expr(); skip(); return v !== null && src[pos] === ")" ? (pos++, v) : null; }
    if (take(/^SUM\s*\(/i)) return sum();
    const num = take(NUM_RE);
    if (num) return Number.isFinite(Number(num[0])) ? Number(num[0]) : null;
    const ref = take(REF_RE);
    const parsed = ref ? parseRef(ref) : null;
    return parsed ? evalCell(sheet, parsed.ref, false, visiting, memo) : null;
  };
  const out = expr();
  skip();
  return out !== null && pos === src.length && Number.isFinite(out) ? out : null;
}

/** Each written formula with its worked-out value, or "not calculated" when Faraday cannot be sure. */
export function xlsxFormulaValues(data: Buffer): string[] {
  const after = load(readZip(data));
  const multi = after.sheets.length > 1;
  const out: string[] = [];
  for (const sheet of after.sheets) {
    const memo = new Map<string, number | null>();
    const prefix = multi ? `${sheet.name}!` : "";
    for (const cell of [...sheet.cells.values()].sort((a, b) => a.row - b.row || a.col - b.col)) {
      if (cell.formula === null) continue;
      const val = evalCell(sheet, cell.ref, false, new Set(), memo);
      const clean = val === null ? null : tidy(val);
      out.push(`${prefix}${cell.ref} ${cell.formula} = ${clean === null ? "not calculated" : String(clean === 0 ? 0 : clean)}`);
    }
  }
  return out;
}
