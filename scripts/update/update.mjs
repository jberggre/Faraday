// `faraday update` and `faraday update back`. The new version is downloaded, installed, built and tried beside the old
// one. Only then is the running Faraday stopped and the files exchanged, so the program folder stays where it is and the
// apps menu entry, the login service, `npm link` and an open terminal go on working. Any failure leaves the old version in place.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as data from "./data.mjs";
import { PREVIOUS_MARK, folderSize, localChanges, officialRemote, ownerChanges, readJson, refusal, sibling, unpack, versionOf } from "./folder.mjs";
import * as proc from "./process.mjs";
import { UpdateError, downloadRelease, listReleases, newerThan } from "./source.mjs";

const SPARE_BYTES = 300 * 1024 * 1024;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export const previousOf = (root) => sibling(root, ".previous");
export const updateDir = (dataDir) => join(dataDir, "update");

function writeJson(dataDir, name, value) {
  mkdirSync(updateDir(dataDir), { recursive: true, mode: 0o700 });
  const file = join(updateDir(dataDir), name);
  writeFileSync(`${file}.new`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

/** Looks for newer releases and remembers the answer for the Settings page. */
export async function check({ root, dataDir, fetchImpl, now = Date.now() }) {
  const current = versionOf(root);
  try {
    const releases = await listReleases({ fetchImpl });
    const result = { checkedAt: now, current, published: releases.some((r) => r.version === current), newer: newerThan(releases, current), error: null };
    writeJson(dataDir, "check.json", result);
    return { ...result, releases };
  } catch (error) {
    const before = readJson(join(updateDir(dataDir), "check.json"));
    writeJson(dataDir, "check.json", { checkedAt: now, current, published: before?.published ?? false, newer: before?.current === current ? before.newer : [], error: error.message });
    throw error;
  }
}

/** One update at a time per program folder. */
function lock(root) {
  const file = sibling(root, ".update-lock");
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return () => rmSync(file, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw new UpdateError(`Faraday can't write beside its own folder (${dirname(root)}), which an update needs. Nothing was changed.`);
      const holder = Number(readFileSync(file, "utf8"));
      try {
        if (holder > 0) process.kill(holder, 0);
        break;
      } catch {
        rmSync(file, { force: true });
      }
    }
  }
  throw new UpdateError("Another update of this copy is already under way.");
}

function checkSpace(root, statfs) {
  const space = statfs(dirname(root));
  const free = Number(space.bavail) * Number(space.bsize);
  const needed = folderSize(root) * 3 + SPARE_BYTES;
  if (free < needed) throw new UpdateError(`Not enough free disk space: the update needs about ${Math.ceil(needed / 1e6)} MB and ${Math.floor(free / 1e6)} MB is free. Nothing was changed.`);
}

async function idle(ctx, options) {
  const until = Date.now() + (options.waitMinutes ?? 120) * 60_000;
  let said = "";
  for (;;) {
    if (existsSync(join(updateDir(ctx.dataDir), "cancel"))) throw new UpdateError("The update was cancelled. Nothing was changed.");
    const busy = proc.running(ctx.dataDir) ? data.busyWith(ctx.dataDir) : "";
    if (!busy) return;
    if (busy !== said) ctx.progress("waiting", `Waiting for Faraday to finish: ${busy}. A turn that waits for your approval counts too.`);
    said = busy;
    if (Date.now() > until) throw new UpdateError("Faraday stayed busy, so nothing was changed. Try again when it is done.");
    await sleep(ctx.pollMs ?? 5000);
  }
}

/** Moves everything in `from` into `to`. On a failure, what was moved goes back and the failure is passed on. */
function moveAll(from, to) {
  const moved = [];
  try {
    for (const name of readdirSync(from)) {
      renameSync(join(from, name), join(to, name));
      moved.push(name);
    }
  } catch (error) {
    for (const name of moved) renameSync(join(to, name), join(from, name));
    throw error;
  }
}

/**
 * The files are exchanged and the program folder itself stays, so a terminal that is open in it sees the new version.
 * A note beside it says how to put things right should the power fail part way.
 */
function swap(root, incoming, outgoing) {
  const note = sibling(root, ".update-recovery.txt");
  writeFileSync(note, `If Faraday will not start after an update was cut off, put the old files back with:\n  cp -a "${outgoing}/." "${root}/"\n`);
  mkdirSync(outgoing, { recursive: true });
  moveAll(root, outgoing);
  try {
    moveAll(incoming, root);
  } catch (error) {
    moveAll(outgoing, root);
    throw error;
  }
  rmdirSync(incoming);
  rmSync(note, { force: true });
}

/** A checkout keeps its branches, stashes and history. Its index is moved to the new release when git can fetch it. */
function carryGit(from, to, tag, env, say) {
  if (!existsSync(join(from, ".git"))) return;
  cpSync(join(from, ".git"), join(to, ".git"), { recursive: true, verbatimSymlinks: true });
  const git = (...args) => spawnSync("git", ["-C", to, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { env: { ...env, GIT_TERMINAL_PROMPT: "0" }, stdio: "ignore", timeout: 120_000 }).status === 0;
  const url = `https://github.com/jberggre/${officialRemote(from)}.git`;
  if (tag && git("fetch", "--no-tags", url, `refs/tags/${tag}`) && git("update-ref", "--no-deref", "HEAD", "FETCH_HEAD") && git("reset", "-q")) return;
  say("The program folder is a git checkout and its history could not be moved to the new version, so `git status` will list the new files as changes.");
}

function setAside(ctx, changes, current) {
  const folder = join(updateDir(ctx.dataDir), `changes-${current}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const change of changes) {
    if (change.what !== "removed") cpSync(join(ctx.root, change.path), join(folder, change.path), { recursive: true, verbatimSymlinks: true });
  }
  writeFileSync(join(folder, "CHANGES.txt"), `${changes.map((c) => `${c.what}: ${c.path}`).join("\n")}\n`);
  ctx.say(`Your changes to the program folder were saved in ${folder}. They are not part of the new version.`);
}

/** Stops Faraday, swaps the folders, starts it, and swaps back if it does not answer. */
async function switchOver(ctx, { incoming, outgoing, label, restoreFrom, keep, after }) {
  const { root, dataDir, env, log } = ctx;
  const was = proc.running(dataDir);
  const ignore = () => {};
  process.on("SIGINT", ignore);
  process.on("SIGTERM", ignore);
  process.on("SIGHUP", ignore);
  try {
    if (was) {
      ctx.progress("switching", "Stopping Faraday for the switch.");
      await proc.stop(root, was, { dataDir, env, log });
    }
    let copy;
    try {
      copy = data.safetyCopy(dataDir, label, keep);
    } catch (error) {
      if (was) await proc.start(root, was, { dataDir, env, log });
      throw new UpdateError(`The safety copy of your chats and settings failed (${error.message}), so nothing was changed.`);
    }
    try {
      ctx.beforeSwitch?.();
      swap(root, incoming, outgoing);
    } catch (error) {
      if (was) await proc.start(root, was, { dataDir, env, log });
      throw new UpdateError(`The program folder could not be moved (${error.code ?? error.message}), so nothing was changed.`);
    }
    if (restoreFrom) {
      try {
        data.restoreData(dataDir, restoreFrom);
      } catch (error) {
        swap(root, outgoing, incoming);
        data.restoreData(dataDir, copy);
        if (was) await proc.start(root, was, { dataDir, env, log });
        throw new UpdateError(`Your chats and settings from before could not be put back (${error.code ?? error.message}), so nothing was changed.`);
      }
    }
    if (was) {
      ctx.progress("starting", "Starting Faraday.");
      if (!(await proc.start(root, was, { dataDir, env, log }))) {
        ctx.progress("undoing", "It did not start and answer, so the version you had is being put back.");
        if (proc.running(dataDir)) await proc.stop(root, proc.running(dataDir), { dataDir, env, log }).catch(() => {});
        swap(root, outgoing, incoming);
        // The version that failed never answered, and may have changed the chats on its way down. The copy was made just
        // before the switch, so putting it back loses nothing.
        data.restoreData(dataDir, copy);
        const back = await proc.start(root, was, { dataDir, env, log });
        throw new UpdateError(back ? "The other version did not start, so you are still on the one you had, and it is running." : `The other version did not start, and the one you had did not start again either. Run: node ${join(root, "bin", "faraday.mjs")} start`);
      }
    }
    after?.(copy);
    return { wasRunning: Boolean(was) };
  } finally {
    process.off("SIGINT", ignore);
    process.off("SIGTERM", ignore);
    process.off("SIGHUP", ignore);
  }
}

async function apply(ctx, options) {
  const { root, dataDir, env, fetchImpl, say, log } = ctx;
  const current = versionOf(root);
  const found = await check({ root, dataDir, fetchImpl });
  if (!found.published) throw new UpdateError(`This copy is version ${current}, which is not a published release of Faraday, so it was left as it is.`);
  if (found.newer.length === 0) {
    say(`Faraday ${current} is the newest version.`);
    return "current";
  }
  const target = options.version ? found.newer.find((r) => r.version === options.version) : found.newer[0];
  if (!target) throw new UpdateError(`Version ${options.version} is not a newer published release.`);
  say(`Faraday ${target.version} is ready. You have ${current}.`);
  for (const release of found.newer.filter((r) => found.newer.indexOf(r) >= found.newer.indexOf(target))) say(`\nNew in ${release.version}:\n${release.notes || "(no notes)"}`);
  if (!options.yes && !(await ctx.ask(`\nUpdate to ${target.version} now? [y/N] `))) {
    say("Nothing was changed.");
    return "declined";
  }

  const previous = previousOf(root);
  if (existsSync(previous) && !existsSync(join(previous, PREVIOUS_MARK))) throw new UpdateError(`There is already a folder at ${previous} that Faraday did not make. Move it away first.`);
  const projects = data.projectsInside(dataDir, root);
  if (projects.length) throw new UpdateError(`A project of yours is inside the program folder, and an update would move it: ${projects.join(", ")}. Move it out, add it again, then update.`);
  checkSpace(root, ctx.statfs ?? statfsSync);

  const work = mkdtempSync(`${root}.update-`);
  try {
    const pristine = join(work, "installed-release");
    const incoming = join(work, "new");
    mkdirSync(pristine);
    mkdirSync(incoming);
    ctx.progress("downloading", `Downloading Faraday ${target.version}.`, target.version);
    unpack(await downloadRelease(found.releases.find((r) => r.version === current), { fetchImpl }), pristine);
    const changes = ownerChanges(root, localChanges(root, pristine), env);
    const theirs = changes.filter((c) => !c.path.startsWith("fixtures/"));
    if (theirs.length && !options.setAside) {
      const list = theirs.slice(0, 20).map((c) => `  ${c.what}: ${c.path}`).join("\n");
      throw new UpdateError(`Files in the program folder were changed since it was installed:\n${list}${theirs.length > 20 ? `\n  and ${theirs.length - 20} more` : ""}\nNothing was changed. To save them aside and update anyway: faraday update --set-changes-aside`);
    }
    unpack(await downloadRelease(target, { fetchImpl }), incoming);
    if (readJson(join(incoming, "package.json"))?.name !== "faraday" || versionOf(incoming) !== target.version) throw new UpdateError(`The download is not Faraday ${target.version}, so it was not installed.`);

    ctx.progress("installing", "Installing and building it beside the version you have. This takes a few minutes.", target.version);
    await (ctx.install ?? proc.install)(incoming, { env, log });
    ctx.progress("trying", "Trying that it starts and answers, on a copy of your chats and settings.", target.version);
    await proc.trial(incoming, { dataDir, env, log });
    await idle(ctx, options);

    if (changes.length) setAside(ctx, changes, current);
    carryGit(root, incoming, target.tag, env, say);
    const older = join(work, "older");
    // Still needed if this attempt fails and the older version stays the one to go back to.
    const olderCopy = readJson(join(previous, PREVIOUS_MARK))?.copy;
    if (existsSync(previous)) renameSync(previous, older);
    try {
      const { wasRunning } = await switchOver(ctx, {
        incoming,
        outgoing: previous,
        label: `from-${current}`,
        keep: [olderCopy],
        after: (copy) => writeFileSync(join(previous, PREVIOUS_MARK), `${JSON.stringify({ version: current, copy })}\n`),
      });
      say(`Faraday is now ${target.version}${wasRunning ? " and running" : ". It was not running, so it was not started"}.`);
      say("To go back to the version you had: faraday update back");
      say(`If the new one will not run at all: node ${join(previous, "bin", "faraday.mjs")} update back`);
    } catch (error) {
      if (existsSync(older) && !existsSync(previous)) renameSync(older, previous);
      throw error;
    }
    writeJson(dataDir, "check.json", { checkedAt: Date.now(), current: target.version, published: true, newer: found.newer.filter((r) => found.newer.indexOf(r) < found.newer.indexOf(target)), error: null });
    return "updated";
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function goBack(ctx, options) {
  const { root, dataDir, env, say } = ctx;
  const previous = previousOf(root);
  const mark = readJson(join(previous, PREVIOUS_MARK));
  if (!mark?.version) throw new UpdateError("There is no earlier version to go back to.");
  const current = versionOf(root);
  const restoreFrom = options.restoreData ? mark.copy : null;
  if (options.restoreData && !(restoreFrom && existsSync(restoreFrom))) throw new UpdateError("The copy of chats and settings from before the update is gone.");
  const warning = restoreFrom ? " Chats and settings go back to how they were before the update, and anything since is left in a safety copy." : " Your chats and settings stay as they are.";
  if (!options.yes && !(await ctx.ask(`Go back from ${current} to ${mark.version}?${warning} [y/N] `))) {
    say("Nothing was changed.");
    return "declined";
  }
  await idle(ctx, options);
  const work = mkdtempSync(`${root}.update-`);
  try {
    const incoming = join(work, "back");
    const hadHead = existsSync(join(previous, ".git", "HEAD")) ? readFileSync(join(previous, ".git", "HEAD"), "utf8") : null;
    renameSync(previous, incoming);
    try {
      rmSync(join(incoming, PREVIOUS_MARK), { force: true });
      // The history may have grown since the update; the old folder gets today's, pointed where it pointed.
      if (hadHead && existsSync(join(root, ".git"))) {
        rmSync(join(incoming, ".git"), { recursive: true, force: true });
        cpSync(join(root, ".git"), join(incoming, ".git"), { recursive: true, verbatimSymlinks: true });
        writeFileSync(join(incoming, ".git", "HEAD"), hadHead);
        spawnSync("git", ["-C", incoming, "-c", "core.fsmonitor=false", "reset", "-q"], { env, stdio: "ignore", timeout: 60_000 });
      }
      await switchOver(ctx, {
        incoming,
        outgoing: previous,
        label: `from-${current}`,
        restoreFrom,
        keep: [mark.copy],
        after: (copy) => writeFileSync(join(previous, PREVIOUS_MARK), `${JSON.stringify({ version: current, copy })}\n`),
      });
    } catch (error) {
      if (existsSync(incoming) && !existsSync(previous)) {
        writeFileSync(join(incoming, PREVIOUS_MARK), `${JSON.stringify(mark)}\n`);
        renameSync(incoming, previous);
      }
      throw error;
    }
    say(`Faraday is back on ${mark.version}. To return to ${current}: faraday update back`);
    if (!restoreFrom) say("If something looks wrong with your chats or settings: faraday update back, then faraday update back --restore-data");
    return "back";
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Runs an update or a step back and records how it went for the Settings page.
 * `ctx`: root, dataDir, env, say, ask, log; tests also give fetchImpl, install, statfs and pollMs.
 */
export async function runUpdate(ctx, options = {}) {
  const state = (phase, message, version) => writeJson(ctx.dataDir, "state.json", { phase, message, version: version ?? null, at: Date.now(), pid: process.pid });
  let version = options.version;
  const full = {
    env: process.env,
    log: () => {},
    ...ctx,
    progress: (phase, message, next) => {
      version = next ?? version;
      ctx.say(message);
      state(phase, message, version);
    },
  };
  const no = refusal(full);
  if (no) {
    ctx.say(no);
    state("failed", no, version);
    return 2;
  }
  let release;
  try {
    release = lock(full.root);
    rmSync(join(updateDir(full.dataDir), "cancel"), { force: true });
    const outcome = options.back ? await goBack(full, options) : await apply(full, options);
    if (outcome === "updated" || outcome === "back") state("done", `Faraday is now ${versionOf(full.root)}.`, versionOf(full.root));
    return 0;
  } catch (error) {
    const message = error instanceof UpdateError ? error.message : error.code === "ENOSPC" ? "The disk is full. The version you had is in place." : `The update failed: ${error.message}`;
    ctx.say(message);
    // A second update must not write over the report of the one that is under way.
    if (release) state("failed", message, version);
    return 1;
  } finally {
    release?.();
  }
}
