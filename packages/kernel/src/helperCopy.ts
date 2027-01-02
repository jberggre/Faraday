// The disposable copy that cloud helpers and lanes work in. What is left out or changed depends
// on the privacy policy: secret file names are always left out; with checks on the classic fence
// also drops private paths and files that trip the checks; with checks off key values are redacted.
import { closeSync, cpSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, readdirSync, readFileSync } from "node:fs";
import { dataDirs, isSignInPath } from "@faraday/sys";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { isFencePrivatePath } from "./fence.ts";
import { looseLines } from "./loosePasswords.ts";
import { holdsSecret } from "./secretValues.ts";
import { type FencePolicy, isFloorSecretName, redactTree } from "./fenceFloor.ts";
import { isProtectedWrite } from "./policy.ts";

export const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", ".pytest_cache", ".faraday", "dist"]);

const MAX_FENCE_BYTES = 512 * 1024;
/** Files that hold records or documents: a helper gets one only when the owner ticks it. */
const DATA_FILE = /\.(sqlite3?|db|csv|xlsx|docx|pdf)(-wal|-shm|-journal)?$/i;

function fileHasFencedContent(path: string, name: string, size: number, keywords: string[], unclearToo: boolean): boolean {
  if (size <= 0) return false;
  const length = Math.min(size, MAX_FENCE_BYTES);
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(length);
    const bytes = readSync(fd, buf, 0, length, 0);
    const slice = buf.subarray(0, bytes);
    if (slice.includes(0)) return false;
    return holdsSecret(name, slice.toString("utf8"), keywords, unclearToo);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

export interface HelperCopy {
  dest: string;
  // Paths (relative to the copy) whose key values were replaced. Their edits are never applied back.
  redacted: string[];
  /** Files that were not copied because they are, or seem to hold, a secret or private content. */
  leftOut: string[];
  /** Files left out because a plan part that read the owner's own files wrote them. Their names are not for outside. */
  heldBack: string[];
}

// fenceContent: helper copies also run the content checks (when checks are on); lane copies never did.
// redact: false keeps the staging copy verbatim; the helper run that sends it still redacts its own copy.
export function copyWorkspaceFiltered(source: string, policy: FencePolicy, options: { fenceContent: boolean; redact?: boolean; send?: ReadonlySet<string>; data?: ReadonlySet<string>; keepOut?: ReadonlySet<string> }): HelperCopy {
  const dest = mkdtempSync(join(tmpdir(), "faraday-helper-copy-"));
  // Only a data folder inside what is copied: a copy taken from within one is left whole.
  const keptFromCopy = dataDirs().map((data) => join(source, relative(realpathSync(source), data))).filter((data) => data.startsWith(join(source, "/")));
  const realSource = realpathSync(source);
  const leftOut: string[] = [];
  const heldBack: string[] = [];
  const leave = (rel: string): false => (leftOut.push(rel), false);
  cpSync(source, dest, {
    recursive: true,
    filter: (src) => {
      if (SKIP_DIRS.has(basename(src))) return false;
      // A project that holds Faraday's data folder does not hand its key and records to a helper.
      if (keptFromCopy.some((data) => src === data)) return false;
      const rel = relative(source, src).replaceAll("\\", "/");
      if (!rel || rel === ".") return true;
      // Ahead of every other rule, so nothing the owner ticks or is asked about lets one through.
      if (options.keepOut?.has(rel)) return (heldBack.push(rel), false);
      if (isProtectedWrite(rel) || isFloorSecretName(rel) || isSignInPath(join(realSource, rel))) return leave(rel);
      if (policy.checks && isFencePrivatePath(rel)) return leave(rel);
      let stat;
      try {
        stat = lstatSync(src);
      } catch {
        return false;
      }
      if (stat.isSymbolicLink()) return false;
      if (!stat.isFile()) return true;
      // Lane copies stay on this computer; the helper run that sends one makes its own copy, with this rule.
      if (options.fenceContent && DATA_FILE.test(rel) && !options.data?.has(rel)) return leave(rel);
      if (policy.checks && options.fenceContent && fileHasFencedContent(src, rel, stat.size, policy.keywords, !options.send?.has(rel))) return leave(rel);
      return true;
    },
  });
  const redacted = policy.checks || options.redact === false ? [] : redactTree(dest);
  return { dest, redacted, leftOut, heldBack };
}

/** Files a copy would leave out only because a password may be written loosely in them, with the lines that say so. */
export function unclearLines(source: string, policy: FencePolicy): { path: string; at: string; text: string; word: string }[] {
  const found: { path: string; at: string; text: string; word: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(source, full).replaceAll("\\", "/");
      if (SKIP_DIRS.has(entry.name) || found.length >= 200 || isProtectedWrite(rel) || isFloorSecretName(rel) || isFencePrivatePath(rel)) continue;
      if (entry.isDirectory()) walk(full);
      if (!entry.isFile()) continue;
      let text: string;
      try {
        const bytes = readFileSync(full);
        if (bytes.length > MAX_FENCE_BYTES || bytes.includes(0)) continue;
        text = bytes.toString("utf8");
      } catch {
        continue;
      }
      const lines = looseLines(text);
      // A file that stays back for another reason as well is not worth a question.
      if (lines.length === 0 || holdsSecret(rel, text, policy.keywords, false)) continue;
      found.push(...lines.map((line) => ({ path: rel, at: `${rel}:${line.line}`, text: line.text, word: line.word })));
    }
  };
  if (policy.checks) walk(source);
  return found;
}

/** The data files a helper's copy leaves out unless ticked. Those that never go at all are not listed. */
export function dataFiles(source: string, policy: FencePolicy): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(source, full).replaceAll("\\", "/");
      if (SKIP_DIRS.has(entry.name) || found.length >= 200 || isProtectedWrite(rel) || isFloorSecretName(rel) || (policy.checks && isFencePrivatePath(rel))) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && DATA_FILE.test(rel)) found.push(rel);
    }
  };
  try {
    walk(source);
  } catch {
    // What cannot be read is not copied either.
  }
  return found.sort();
}
