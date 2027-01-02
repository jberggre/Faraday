// What makes a command that runs alone undoable. The project is read before it runs and compared after, so its changes
// can be put back like any edit. .git and the files that run or give orders are mounted read-only, and new ones are
// taken away again, so nothing is left that would later run outside the sandbox.

import { isUtf8 } from "node:buffer";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, type Stats } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { dataDirs } from "../../../apps/sys/src/denyMask.ts";
import { keepRaw } from "./office/index.ts";

/** Files that tell an agent, an app or a shell what to do, wherever in the project they sit. */
export const RULES_FILE = /(^|\/)(AGENTS|CLAUDE|GEMINI)\.md$|(^|\/)\.(faraday|claude|gemini|agents|cursor|githooks|husky)(\/|$)|(^|\/)(\.envrc|\.mcp\.json|\.vscode\/(tasks|settings)\.json)$/i;

/** A project past any of these is not read in full before a command, so the command asks. */
const MAX_FILES = 5000;
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_LOCKED = 500;

export interface Change {
  path: string;
  existed: boolean;
  before: string | null;
  after: string | null;
}

export interface Shot {
  /** Paths the sandbox mounts read-only. */
  lock: string[];
  /** Takes away what may not stay and says what changed. */
  finish(): { changes: Change[]; notes: string[] };
}

interface Tree {
  files: Map<string, Buffer | null>;
  links: Map<string, string>;
  dirs: Set<string>;
  /** .git and rules entries, by the file they are, so that one moved with its folder is not taken for a new one. */
  guarded: Map<string, string>;
  skipped: Set<string>;
}

const identity = (stat: Stats): string => `${stat.dev}:${stat.ino}`;

/** `before` is set for the second reading, which has no limit and goes past what it cannot read. */
function readTree(root: string, hooks: string | null, before?: Tree): Tree {
  const tree: Tree = { files: new Map(), links: new Map(), dirs: new Set(), guarded: new Map(), skipped: new Set() };
  const closed = new Set(dataDirs());
  let entries = 0;
  let bytes = 0;
  /** `bare`: inside an environment the command made, where only what may not stay is looked for. */
  const walk = (dir: string, bare = false): void => {
    let names: string[];
    try {
      names = readdirSync(join(root, dir));
    } catch (error) {
      if (!before) throw error;
      // The command shut the folder: open it, so nothing in it goes unseen.
      try {
        chmodSync(join(root, dir), 0o700);
        names = readdirSync(join(root, dir));
      } catch {
        return;
      }
    }
    for (const name of names) {
      const rel = dir ? `${dir}/${name}` : name;
      const full = join(root, rel);
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!before && (entries += 1) > MAX_ENTRIES) throw new Error("too many files");
      const guard = name.toLowerCase() === ".git" || RULES_FILE.test(rel) || rel === hooks;
      if (guard) tree.guarded.set(rel, identity(stat));
      if (name === ".git") continue;
      if (bare) {
        if (stat.isDirectory()) walk(rel, true);
      } else if (stat.isSymbolicLink()) tree.links.set(rel, readlinkSync(full));
      else if (stat.isDirectory()) {
        if (closed.has(full)) continue;
        // A folder that was there before is read again even if the command made it look installed.
        if (name === "node_modules" || (!before?.dirs.has(rel) && existsSync(join(full, "pyvenv.cfg")))) {
          tree.skipped.add(rel);
          if (before && name !== "node_modules") walk(rel, true);
          continue;
        }
        tree.dirs.add(rel);
        walk(rel);
      } else if (stat.isFile()) {
        bytes += stat.size;
        if (!before && (tree.files.size >= MAX_FILES || bytes > MAX_BYTES)) throw new Error("too many files");
        let data: Buffer | null = null;
        try {
          if (stat.size <= MAX_BYTES) data = readFileSync(full);
        } catch (error) {
          if (!before) throw error;
        }
        tree.files.set(rel, data);
      }
    }
  };
  walk("");
  return tree;
}

/** The hooks folder git is told to use, when it is inside the project. */
function hooksFolder(root: string): string | null {
  try {
    const set = /^\s*hookspath\s*=\s*"?([^"\n]+?)"?\s*$/im.exec(readFileSync(join(root, ".git", "config"), "utf8"))?.[1];
    const full = set ? resolve(root, set) : "";
    return full.startsWith(root + sep) ? full.slice(root.length + 1) : null;
  } catch {
    return null;
  }
}

const encode = (data: Buffer | null | undefined): string | null => (!data ? null : isUtf8(data) ? data.toString("utf8") : keepRaw(data));
const same = (a: Buffer | null | undefined, b: Buffer | null | undefined): boolean => (a && b ? a.equals(b) : a === b);

/** Reads the project before a command. A sentence instead when it cannot be, and the command then asks. */
export function takeShot(folder: string): Shot | string {
  try {
    const root = realpathSync(folder);
    const hooks = hooksFolder(root);
    const before = readTree(root, hooks);
    // Installed packages are not read, so they cannot be undone: they are locked instead.
    const lock = [...new Set([...before.guarded.keys(), ...before.skipped].flatMap((rel) => {
      try {
        const target = realpathSync(join(root, rel));
        return target.startsWith(root + sep) ? [target] : [];
      } catch {
        return [];
      }
    }))];
    if (lock.length > MAX_LOCKED) throw new Error("too many to lock");
    return { lock, finish: () => finish(root, hooks, before) };
  } catch {
    return "This project is too big or cannot be read in full, so what this command changes could not be undone.";
  }
}

function openUp(path: string): void {
  chmodSync(dirname(path), 0o700);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) openUp(join(path, name));
}

function finish(root: string, hooks: string | null, before: Tree): { changes: Change[]; notes: string[] } {
  const after = readTree(root, hooks, before);
  const removed: string[] = [];
  const restored: string[] = [];
  const drop = (rel: string): void => {
    try {
      rmSync(join(root, rel), { recursive: true, force: true });
    } catch {
      // Made unwritable by the command.
      openUp(join(root, rel));
      rmSync(join(root, rel), { recursive: true, force: true });
    }
    removed.push(rel);
    for (const map of [after.files, after.links]) {
      for (const path of map.keys()) if (path === rel || path.startsWith(`${rel}/`)) map.delete(path);
    }
  };
  const known = new Set(before.guarded.values());
  for (const [rel, id] of after.guarded) if (!known.has(id)) drop(rel);
  // A folder with HEAD, objects and refs is a repository to git, whatever it is called.
  for (const path of [...after.files.keys()]) {
    const [, dir = "", name] = /^(.*\/)?([^/]+)$/.exec(path)!;
    if (name === "HEAD" && !before.files.has(path) && (after.dirs.has(`${dir}objects`) || after.dirs.has(`${dir}refs`))) drop(path);
  }
  for (const [rel, target] of after.links) if (before.links.get(rel) !== target) drop(rel);
  for (const [rel, target] of before.links) {
    if (after.links.get(rel) === target) continue;
    const full = join(root, rel);
    if (lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) continue;
    rmSync(full, { force: true });
    after.files.delete(rel);
    mkdirSync(dirname(full), { recursive: true });
    symlinkSync(target, full);
    restored.push(rel);
  }
  const changes: Change[] = [];
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    const [was, is] = [before.files.get(path), after.files.get(path)];
    if (before.files.has(path) === after.files.has(path) && same(was, is)) continue;
    changes.push({ path, existed: before.files.has(path), before: encode(was), after: encode(is) });
  }
  const notes = [
    ...(removed.length ? [`Faraday removed what this command made, because it can run or give orders later: ${removed.join(", ")}`] : []),
    ...(restored.length ? [`Faraday put back the links this command changed: ${restored.join(", ")}`] : []),
  ];
  return { changes, notes };
}
