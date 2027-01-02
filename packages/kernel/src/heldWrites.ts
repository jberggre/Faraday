// Notes which project files a run writes while it has something of the owner's in view. Its own file tools say what
// they wrote; a command, a plugin or a subagent does not, so around those the folder is compared before and after.
import { lstatSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { holdFiles } from "./heldFiles.ts";
import { SKIP_DIRS } from "./helperCopy.ts";
import { hasReadMail } from "./mail/tools.ts";
import { PERSONAL_MARK } from "./reach.ts";
import { isPersonalChat } from "./reachRun.ts";
import type { Store } from "./store.ts";

/** Every file a copy of the project could take, with what changes when it is written. */
export function fileStamps(root: string): Map<string, string> {
  const stamps = new Map<string, string>();
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      if (!entry.isFile()) continue;
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (stat) stamps.set(relative(root, full).replaceAll("\\", "/"), `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`);
    }
  };
  walk(root);
  return stamps;
}

export const changedSince = (root: string, before: Map<string, string>): string[] => [...fileStamps(root)].filter(([path, stamp]) => before.get(path) !== stamp).map(([path]) => path);

const inView = (store: Store, sessionId: string): boolean =>
  isPersonalChat(store, sessionId) || hasReadMail(store, sessionId) || store.listEvents(sessionId).some((event) => JSON.stringify(event.data).includes(PERSONAL_MARK));

const OWN_WRITES = new Set(["fs_write", "fs_patch", "fs_edit_lines"]);
/** Commands left running, by run, with the folder as it was before the first of them. */
const running = new Map<string, Map<string, string>>();

/** Call before a tool runs; call what it returns afterwards, with the files the tool says it wrote. */
export function watchWrites(store: Store, root: string, sessionId: string, runId: string, tool: string, effect: string): (wrote: string[]) => void {
  const unseen = tool === "subagent" || tool.startsWith("mcp__") || ((effect === "process" || effect === "workspace") && !OWN_WRITES.has(tool));
  const before = unseen ? fileStamps(root) : null;
  return (wrote) => {
    if (tool === "run_background" && before && !running.has(runId)) running.set(runId, before);
    if (!inView(store, sessionId)) return;
    const since = running.get(runId) ?? before;
    holdFiles(store, root, [...wrote, ...(since ? changedSince(root, since) : [])]);
  };
}

/** At the end of a run: what commands it left running have written meanwhile. */
export function settleWrites(store: Store, root: string, sessionId: string, runId: string): void {
  const before = running.get(runId);
  running.delete(runId);
  if (before && inView(store, sessionId)) holdFiles(store, root, changedSince(root, before));
}
