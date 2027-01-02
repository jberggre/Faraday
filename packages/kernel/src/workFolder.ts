// Tidiness. Each job has one scratch folder, work/<chat id> in Faraday's data folder, which its commands get as
// TMPDIR. Faraday keeps a record beside it of what those commands made, and removes only that, and only while it is
// unchanged. Anything else stays. The same record holds what the project looked like when the job began.
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

type Seen = [ino: number, size: number, mtimeMs: number];
interface Look { project: string; top: string[]; branches: string[]; worktrees: string[] }
interface WorkRecord {
  /** The scratch folder Faraday made. Left out until a command needs one. */
  folder?: { dev: number; ino: number; since: number };
  files: Record<string, Seen>;
  /** Paths someone other than the job's commands wrote. Never removed. */
  foreign: string[];
  look?: Look;
}

const MAX_ENTRIES = 50_000;
const workRoot = (dataDir: string): string => join(dataDir, "work");

function paths(dataDir: string, id: string): { dir: string; record: string } {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Not a usable work folder name: ${id}`);
  return { dir: join(workRoot(dataDir), id), record: join(workRoot(dataDir), `${id}.json`) };
}

const stat = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

function load(dataDir: string, id: string): WorkRecord {
  try {
    return JSON.parse(readFileSync(paths(dataDir, id).record, "utf8")) as WorkRecord;
  } catch {
    return { files: {}, foreign: [] };
  }
}

function save(dataDir: string, id: string, record: WorkRecord): void {
  mkdirSync(workRoot(dataDir), { recursive: true, mode: 0o700 });
  const path = paths(dataDir, id).record;
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.new`;
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, path);
}

/** True while the folder at `dir` is the very one the record says Faraday made, reached through no link. */
function isOurs(dataDir: string, dir: string, record: WorkRecord): boolean {
  const now = stat(dir);
  if (!record.folder || !now?.isDirectory() || now.dev !== record.folder.dev || now.ino !== record.folder.ino) return false;
  try {
    return realpathSync(dir) === join(realpathSync(workRoot(dataDir)), basename(dir));
  } catch {
    return false;
  }
}

/** The job's scratch folder, made if need be. */
export function scratchDir(dataDir: string, id: string): string {
  const { dir } = paths(dataDir, id);
  const record = load(dataDir, id);
  mkdirSync(workRoot(dataDir), { recursive: true, mode: 0o700 });
  if (!stat(dir)) {
    mkdirSync(dir, { mode: 0o700 });
    const made = lstatSync(dir);
    save(dataDir, id, { ...record, folder: { dev: made.dev, ino: made.ino, since: made.birthtimeMs }, files: {}, foreign: [] });
  } else if (!isOurs(dataDir, dir, record)) {
    throw new Error(`${dir} was not made by Faraday, so it is not used.`);
  }
  return dir;
}

/** The same, or nothing when it cannot be used. */
export function usableScratch(dataDir: string, id: string): string | undefined {
  try {
    return scratchDir(dataDir, id);
  } catch {
    // Without it a command gets a private /tmp, which is gone when it ends.
    return undefined;
  }
}

/** Everything under `dir`, without following links. A folder that holds a git repository is not looked into. */
function walk(dir: string): Map<string, Stats> {
  const found = new Map<string, Stats>();
  const visit = (folder: string): void => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    // A repository may hold work that is nowhere else. Asking git would run what the job wrote, so it stays.
    if (names.includes(".git")) return;
    for (const name of names) {
      if (found.size >= MAX_ENTRIES) return;
      const full = join(folder, name);
      const entry = stat(full);
      if (!entry) continue;
      found.set(relative(dir, full), entry);
      if (entry.isDirectory()) visit(full);
    }
  };
  visit(dir);
  return found;
}

const seen = (entry: Stats): Seen => (entry.isDirectory() ? [entry.ino, 0, 0] : [entry.ino, entry.size, entry.mtimeMs]);
const same = (entry: Stats, was: Seen | undefined): boolean => Boolean(was) && seen(entry).every((value, at) => value === was![at]);

/** Call before a command: what appeared or changed since the last one was not the job's doing. */
export function beforeCommand(dataDir: string, id: string): void {
  const record = load(dataDir, id);
  const { dir } = paths(dataDir, id);
  if (!isOurs(dataDir, dir, record)) return;
  const foreign = new Set(record.foreign);
  for (const [path, entry] of walk(dir)) if (!same(entry, record.files[path])) foreign.add(path);
  save(dataDir, id, { ...record, foreign: [...foreign] });
}

/** Call after a command: records what is there as the job's own. */
export function afterCommand(dataDir: string, id: string): void {
  const record = load(dataDir, id);
  const { dir } = paths(dataDir, id);
  if (!isOurs(dataDir, dir, record)) return;
  const foreign = new Set(record.foreign);
  const files: Record<string, Seen> = {};
  for (const [path, entry] of walk(dir)) {
    // Older than the folder: moved in from somewhere else, where it may have mattered. A move keeps the time.
    const older = !record.folder!.since || entry.birthtimeMs < record.folder!.since || (!entry.isDirectory() && entry.mtimeMs < record.folder!.since);
    if (!foreign.has(path) && !older) files[path] = seen(entry);
  }
  save(dataDir, id, { ...record, files });
}

/** Removes what the record proves the job made. Returns true when the folder is gone. */
function clean(dataDir: string, id: string, record: WorkRecord): boolean {
  const { dir } = paths(dataDir, id);
  if (!stat(dir)) return true;
  if (!isOurs(dataDir, dir, record)) return false;
  const root = realpathSync(dir);
  const now = walk(dir);
  // Deepest first, so a folder is empty by the time it is reached. One with anything left in it stays.
  for (const path of Object.keys(record.files).sort((a, b) => b.split(sep).length - a.split(sep).length)) {
    const entry = now.get(path);
    const full = join(dir, path);
    if (!entry || !same(entry, record.files[path])) continue;
    try {
      // Never through a link, whatever has been swapped in since the walk.
      if (realpathSync(dirname(full)) !== join(root, dirname(path))) continue;
      if (entry.isDirectory()) rmdirSync(full);
      else if (entry.nlink === 1) unlinkSync(full);
    } catch {
      // not empty, or not removable: it stays
    }
  }
  try {
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

const THROWAWAY = [
  /^\.?(tmp|temp|scratch|junk)([-_ .0-9].*)?$/i,
  /^(test|copy|backup)[-_ ](copy|run|build|dir|folder|project|of)\b/i,
  /^build[-_ ]?\d+$/i,
  /[-_ .](tmp|temp|bak|orig|rej|old|copy|backup|scratch)([-_ .]?\d+)?$/i,
  /~$/,
];
/** A name someone gives a thing they mean to throw away. */
export const looksThrowaway = (name: string): boolean => THROWAWAY.some((pattern) => pattern.test(name));

/** Why a file tool may not make a new file at `full`, or null. `words` is what the owner wrote: what they name is fine. */
export function strayRefusal(full: string, project: string, words: string, home: string = homedir()): string | null {
  const target = resolve(full);
  if (stat(target)) return null;
  // The first thing on the way that would be new.
  let first = target;
  while (dirname(first) !== first && !stat(dirname(first))) first = dirname(first);
  const name = basename(first);
  if (new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(words)) return null;
  const parent = dirname(first);
  const loose = isLoose(parent, home);
  const where = loose ? (parent === resolve(home) ? "the home folder" : "the Desktop") : parent === resolve(project) ? "the project's top level" : null;
  if (!where || !((loose && first !== target) || looksThrowaway(name))) return null;
  return `Not made: ${name} would be a new ${first === target ? "file" : "folder"} left in ${where}. Test copies, builds and scratch files go in $TMPDIR (use run_command). If the owner wants this kept there, ask them for its name first.`;
}

const isLoose = (folder: string, home: string): boolean => folder === resolve(home) || folder === join(resolve(home), "Desktop");

const names = (folder: string): string[] => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/** What the project holds now, read from the files. Running git in a folder a model writes to is not safe. */
function lookAt(project: string): Look {
  const top = names(project);
  const branches = new Set<string>();
  const worktrees: string[] = [];
  try {
    let git = join(project, ".git");
    if (statSync(git).isFile()) git = resolve(project, readFileSync(git, "utf8").replace(/^gitdir:/, "").trim());
    if (stat(join(git, "commondir"))) git = resolve(git, readFileSync(join(git, "commondir"), "utf8").trim());
    const heads = join(git, "refs", "heads");
    for (const [path, entry] of walk(heads)) if (entry.isFile()) branches.add(path.split(sep).join("/"));
    if (stat(join(git, "packed-refs"))) for (const line of readFileSync(join(git, "packed-refs"), "utf8").split("\n")) {
      const found = /^[0-9a-f]+ refs\/heads\/(.+)$/.exec(line);
      if (found) branches.add(found[1]);
    }
    worktrees.push(...names(join(git, "worktrees")));
  } catch {
    // not a repository
  }
  return { project, top, branches: [...branches], worktrees };
}

/** Notes what the project holds before a job. A job that is carried on keeps its first look. */
export function startJob(dataDir: string, id: string, project: string): void {
  const record = load(dataDir, id);
  if (record.look?.project !== project) save(dataDir, id, { ...record, look: lookAt(resolve(project)) });
}

/** For a job that ended well, or was given up: removes its scratch files and says what it left in the project. */
export function finishJob(dataDir: string, id: string, home: string = homedir()): string {
  const record = load(dataDir, id);
  const lines: string[] = [];
  if (record.look) {
    const before = record.look;
    const now = lookAt(before.project);
    const added = (key: "top" | "branches" | "worktrees"): string[] => now[key].filter((name) => !before[key].includes(name));
    const list = (what: string, items: string[]): void => void (items.length > 0 && lines.push(`${what}: ${items.slice(0, 10).join(", ")}${items.length > 10 ? ` and ${items.length - 10} more` : ""}`));
    // In the home folder or on the Desktop every new folder is clutter, whatever it is called.
    const stray = (name: string): boolean => looksThrowaway(name) || (isLoose(before.project, home) && Boolean(stat(join(before.project, name))?.isDirectory()));
    list("files or folders at the top of the project", added("top").filter(stray));
    list("git branches", added("branches"));
    list("git worktrees", added("worktrees"));
  }
  if (clean(dataDir, id, record)) rmSync(paths(dataDir, id).record, { force: true });
  else save(dataDir, id, { ...record, look: undefined });
  return lines.length > 0 ? `Faraday's note: new since this job began, and left in place for you to check: ${lines.join("; ")}.` : "";
}
