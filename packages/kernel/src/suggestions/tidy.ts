// Tidying the Downloads folder, by code alone. No model is asked and no file is opened except to compare two copies.
// Nothing is ever deleted: files are moved into one folder inside Downloads, and can be moved back.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

const DAY_MS = 86_400_000;
/** Installers that are not the program itself: once installed they are not needed. AppImage and disc images are left alone. */
const INSTALLERS = new Set([".deb", ".rpm", ".exe", ".msi", ".dmg", ".pkg"]);
const PARTIAL = new Set([".part", ".crdownload", ".partial"]);
const INSTALLER_DAYS = 30;
const PARTIAL_DAYS = 7;
/** Below both of these it is not worth a word. */
export const MIN_FILES = 5;
export const MIN_BYTES = 200_000_000;
const MAX_ENTRIES = 5000;
const MAX_MOVES = 200;
const MAX_HASH_BYTES = 4_000_000_000;
export const ASIDE = "Set aside by Faraday";

export interface TidyMove {
  name: string;
  size: number;
  mtime: number;
  why: "copy" | "installer" | "unfinished";
  /** For a copy: the file that stays. */
  keep?: string;
}

export interface TidyPlan {
  folder: string;
  moves: TidyMove[];
  bytes: number;
}

/** The folder the desktop calls Downloads. */
export function downloadsFolder(home = homedir()): string {
  try {
    const found = /^XDG_DOWNLOAD_DIR="?(?:\$HOME\/)?([^"\n]+)"?/m.exec(readFileSync(join(home, ".config", "user-dirs.dirs"), "utf8"));
    const path = found ? resolve(home, found[1]) : home;
    if (path !== home) return path;
  } catch {
    // The usual name then.
  }
  return join(home, "Downloads");
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** The name people would keep: not "report (1).pdf" or "report - Copy.pdf", then the shorter one. */
const copyMark = (name: string) => Number(/(\(\d+\)|[ _-]copy( \d+)?)(\.[^.]+)?$/i.test(name));
const keepFirst = (a: { name: string }, b: { name: string }) => copyMark(a.name) - copyMark(b.name) || a.name.length - b.name.length || a.name.localeCompare(b.name);

/** What could be set aside, from the files at the top of the folder. Folders, links, hidden files and what `allowed` refuses are left alone. */
export async function planTidy(folder: string, now: number, allowed: (path: string) => boolean): Promise<TidyPlan> {
  const files: Array<{ name: string; size: number; mtime: number }> = [];
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.slice(0, MAX_ENTRIES)) {
    if (!entry.isFile() || entry.name.startsWith(".") || !allowed(join(folder, entry.name))) continue;
    const info = await stat(join(folder, entry.name)).catch(() => null);
    if (info) files.push({ name: entry.name, size: info.size, mtime: Math.round(info.mtimeMs) });
  }
  const moves = new Map<string, TidyMove>();
  const bySize = new Map<number, typeof files>();
  for (const file of files) if (file.size > 0) bySize.set(file.size, [...(bySize.get(file.size) ?? []), file]);
  let hashed = 0;
  for (const same of [...bySize.values()].filter((list) => list.length > 1)) {
    if (hashed + same[0].size * same.length > MAX_HASH_BYTES) continue;
    hashed += same[0].size * same.length;
    const byHash = new Map<string, typeof files>();
    for (const file of same) {
      const digest = await hashFile(join(folder, file.name)).catch(() => "");
      if (digest) byHash.set(digest, [...(byHash.get(digest) ?? []), file]);
    }
    for (const copies of byHash.values()) {
      const [kept, ...rest] = [...copies].sort(keepFirst);
      for (const file of rest) moves.set(file.name, { ...file, why: "copy", keep: kept.name });
    }
  }
  const kept = new Set([...moves.values()].map((m) => m.keep));
  for (const file of files) {
    if (moves.has(file.name) || kept.has(file.name)) continue;
    const ext = extname(file.name).toLowerCase();
    const days = (now - file.mtime) / DAY_MS;
    if (INSTALLERS.has(ext) && days >= INSTALLER_DAYS) moves.set(file.name, { ...file, why: "installer" });
    else if (PARTIAL.has(ext) && days >= PARTIAL_DAYS) moves.set(file.name, { ...file, why: "unfinished" });
  }
  const list = [...moves.values()].sort((a, b) => b.size - a.size).slice(0, MAX_MOVES);
  return { folder, moves: list, bytes: list.reduce((sum, m) => sum + m.size, 0) };
}

export const worthTidying = (plan: TidyPlan): boolean => plan.moves.length >= MIN_FILES || plan.bytes >= MIN_BYTES;

export const sizeText = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);

const WHY = { copy: "Exact copies of a file that stays", installer: `Installers older than ${INSTALLER_DAYS} days`, unfinished: "Downloads that never finished" };

/** A file name on one line, so it cannot pretend to be part of the page. */
const shown = (name: string) => name.replace(/[\p{Cc}\p{Cf}]/gu, "?");

export function describeTidy(plan: TidyPlan): string {
  const groups = (["copy", "installer", "unfinished"] as const).flatMap((why) => {
    const moves = plan.moves.filter((m) => m.why === why);
    if (moves.length === 0) return [];
    return [`## ${WHY[why]}`, ...moves.map((m) => `- ${shown(m.name)} (${sizeText(m.size)})${m.keep ? `, same as ${shown(m.keep)}` : ""}`), ""];
  });
  return [`# Tidy ${basename(plan.folder)}`, "", `${plan.moves.length} file(s), ${sizeText(plan.bytes)}, would move into a folder called "${ASIDE}" inside ${basename(plan.folder)}. Nothing is deleted, so this frees no space until you delete that folder yourself.`, "", ...groups].join("\n");
}

export interface Moved {
  from: string;
  to: string;
}

const free = (path: string) => !existsSync(path) && !lstatExists(path);
function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function unchanged(path: string, move: TidyMove): boolean {
  try {
    const info = lstatSync(path);
    return info.isFile() && info.size === move.size && Math.round(info.mtimeMs) === move.mtime;
  } catch {
    return false;
  }
}

/** Moves exactly what the plan lists. A file that changed since, or whose other copy is gone, stays where it is. */
export async function applyTidy(plan: TidyPlan, today: string, allowed: (path: string) => boolean): Promise<{ moved: Moved[]; left: number; into: string }> {
  const into = join(plan.folder, `${ASIDE} ${today}`);
  if (lstatExists(into) && !lstatSync(into).isDirectory()) throw new Error("Something else already has the name of the folder to move files into.");
  const moved: Moved[] = [];
  let left = 0;
  const moving = new Set(plan.moves.map((m) => m.name));
  for (const move of plan.moves) {
    // A plain name only: a plan can never reach outside its folder.
    const plain = basename(move.name) === move.name && move.name !== "." && move.name !== "..";
    const from = join(plan.folder, move.name);
    let fine = plain && unchanged(from, move) && allowed(from);
    if (fine && move.why === "copy") {
      const keep = join(plan.folder, basename(move.keep ?? ""));
      fine = Boolean(move.keep) && !moving.has(move.keep as string) && existsSync(keep) && (await hashFile(keep).catch(() => "a")) === (await hashFile(from).catch(() => "b"));
    }
    const to = join(into, move.name);
    if (fine && free(to)) {
      mkdirSync(into, { recursive: true });
      renameSync(from, to);
      moved.push({ from, to });
    } else left += 1;
  }
  return { moved, left, into };
}

/** Puts moved files back. One whose old name is taken again, or that is gone, is left alone. */
export function undoTidy(moved: Moved[]): { back: number; left: number } {
  let back = 0;
  for (const { from, to } of moved) {
    if (lstatExists(to) && free(from)) {
      renameSync(to, from);
      back += 1;
    }
  }
  for (const folder of new Set(moved.map((m) => dirname(m.to)))) {
    try {
      rmdirSync(folder);
    } catch {
      // Not empty, or already gone.
    }
  }
  return { back, left: moved.length - back };
}
