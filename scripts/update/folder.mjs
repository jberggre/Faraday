// The program folder: whether this copy may be updated at all, what the owner changed in it, and unpacking a release.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { UpdateError } from "./source.mjs";

/** Marks a folder that an update set aside, so nothing else is ever deleted or swapped in. */
export const PREVIOUS_MARK = ".faraday-previous.json";
/** Made by installing, not by anyone's hand. */
const BUILT = new Set(["node_modules", "dist"]);
/** `npm install` may rewrite the lock file, so a difference there is not the owner's doing. */
const UNIMPORTANT = new Set(["package-lock.json", PREVIOUS_MARK]);
const OFFICIAL_REMOTE = /^\s*url\s*=\s*(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)jberggre\/(agent-faraday|faraday)(?:\.git)?\/?\s*$/im;

export const inside = (path, folder) => path === folder || path.startsWith(folder + sep);

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export const versionOf = (root) => String(readJson(join(root, "package.json"))?.version ?? "");

/** The official repository's name in this checkout's remotes, or null. */
export function officialRemote(root) {
  try {
    return OFFICIAL_REMOTE.exec(readFileSync(join(root, ".git", "config"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Why this copy can't be updated this way, or null when it can. Nothing is changed by asking. */
export function refusal({ root, dataDir, env = process.env, platform = process.platform }) {
  if (platform !== "linux") return "Updating this way has been built for Linux only.";
  const home = env.HOME || homedir();
  const shared = resolve(env.XDG_DATA_HOME || join(home, ".local", "share"), "faraday");
  const own = resolve(dataDir);
  if (inside(root, shared) || inside(root, own)) {
    return "This copy of Faraday is installed another way: it runs from inside Faraday's data area, where something else puts it. It was left as it is. Update it the way it was installed.";
  }
  if (inside(own, root)) return "Faraday's data folder is inside the program folder, and an update would move it. Nothing was changed.";
  if (readJson(join(root, "package.json"))?.name !== "faraday") return "This folder does not look like a copy of Faraday.";
  // Also what a command inside Faraday's sandbox sees when the project is this folder.
  if (existsSync(root) && statSync(root).dev !== statSync(dirname(root)).dev) return "The program folder is mounted on its own, so it can't be swapped safely from here. It was left as it is.";
  const git = join(root, ".git");
  if (existsSync(git)) {
    if (!statSync(git).isDirectory()) return "This copy is a git worktree, which is for working on Faraday. Update it with git.";
    if (!officialRemote(root)) return "This copy is a git checkout of something other than Faraday's public repository, so it was left as it is.";
  }
  return null;
}

function files(root, rel = "", out = new Map()) {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (BUILT.has(entry.name) || (!rel && entry.name === ".git")) continue;
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files(root, path, out);
    else out.set(path, entry);
  }
  return out;
}

/** What differs between the installed folder and the release it came from. */
export function localChanges(root, pristine) {
  const have = files(root);
  const shipped = files(pristine);
  const changes = [];
  for (const [path, entry] of have) {
    if (UNIMPORTANT.has(path)) continue;
    if (!shipped.has(path)) changes.push({ path, what: "added" });
    else if (!entry.isFile() || !readFileSync(join(root, path)).equals(readFileSync(join(pristine, path)))) changes.push({ path, what: "changed" });
  }
  for (const path of shipped.keys()) if (!have.has(path) && !UNIMPORTANT.has(path)) changes.push({ path, what: "removed" });
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * In a git checkout, a difference from the release is the owner's only if git also sees it as uncommitted: a clone of
 * the main branch can be ahead of the release, and committed work stays in the history. Without git, all of them count.
 */
export function ownerChanges(root, changes, env) {
  if (!changes.length || !existsSync(join(root, ".git"))) return changes;
  const status = spawnSync("git", ["-C", root, "-c", "core.fsmonitor=false", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored"], { env, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (status.status !== 0) return changes;
  const uncommitted = new Set(status.stdout.split("\0").filter(Boolean).map((line) => line.slice(3)));
  return changes.filter((change) => uncommitted.has(change.path));
}

/** Unpacks a release into an empty folder. Anything but plain files and folders is refused. */
export function unpack(archive, into) {
  const file = `${into}.tar.gz`;
  writeFileSync(file, archive, { mode: 0o600 });
  const never = "The release holds a link or a special file, which Faraday's releases never do. It was not installed.";
  // Looked at before anything is written: a link could send a later file outside the folder.
  const listing = spawnSync("tar", ["-tvzf", file], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (listing.status === 0 && listing.stdout.split("\n").some((line) => line && !/^[-d]/.test(line))) throw new UpdateError(never);
  const result = spawnSync("tar", ["-xzf", file, "-C", into, "--strip-components=1", "--no-same-owner"], { encoding: "utf8" });
  if (result.status !== 0) {
    if (/No space left/i.test(result.stderr ?? "")) throw new UpdateError("The disk is full.");
    throw new UpdateError("The download is damaged and could not be unpacked. Try again.");
  }
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (!stat.isFile()) throw new UpdateError(never);
    }
  };
  walk(into);
}

/** Bytes the program folder takes, without its git history. */
export function folderSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += folderSize(path);
    else if (entry.isFile()) total += lstatSync(path).size;
  }
  return total;
}

export const sibling = (root, suffix) => join(dirname(root), `${root.slice(dirname(root).length + 1)}${suffix}`);
