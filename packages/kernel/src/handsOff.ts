// What may happen without asking. Only in a project the owner marked hands-off, and never once text from outside
// the owner (a web page, mail, a plugin, a job nobody watches) is in play.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Action, AutoPolicy, RoleTarget, Workspace } from "@faraday/protocol";
import { RULES_FILE } from "./aloneCommand.ts";
import { unattendedRuns } from "./askWords.ts";
import { MAIL_TOOL_NAMES } from "./mail/tools.ts";
import { isLocalModel, PERSONAL_MARK } from "./reach.ts";
import { commandView } from "./reachRun.ts";
import type { Store } from "./store.ts";
import { BROWSER_TOOL_NAMES } from "./webBrowser/tools.ts";

const OUTSIDE_TOOLS = new Set<string>(["web_search", "web_fetch", "browser_check", ...BROWSER_TOOL_NAMES, ...MAIL_TOOL_NAMES]);
const NETWORK_COMMANDS = new Set(["run_command", "run_background"]);

/** This chat and every chat it carried on from, whose report can repeat what they read. */
export function chatsOf(store: Store, sessionId: string): Set<string> {
  const chats = new Set([sessionId]);
  for (const chat of chats) {
    for (const event of store.listEvents(chat)) {
      if (event.type !== "note" || event.data.kind !== "resume" || !Array.isArray(event.data.fromRunIds)) continue;
      for (const id of event.data.fromRunIds) {
        const earlier = store.getRun(String(id));
        if (earlier) chats.add(earlier.sessionId);
      }
    }
  }
  return chats;
}

/** "untrusted" once the run or its chat has taken in words the owner did not write. */
export function runOrigin(store: Store, sessionId: string, runId?: string): "owner" | "untrusted" {
  if (runId && unattendedRuns.has(runId)) return "untrusted";
  for (const chat of chatsOf(store, sessionId)) {
    for (const event of store.listEvents(chat)) {
      if (event.type === "note" && event.data.kind === "helper" && event.data.mode === "research") return "untrusted";
      // A job nobody watched took in what it was given, and an attached file is rarely the owner's own words.
      if (event.type === "turn.started" && (event.data.unattended === true || event.data.attachments !== undefined || String(event.data.prompt ?? "").includes(PERSONAL_MARK))) return "untrusted";
      if (event.type !== "tool.started") continue;
      const name = String(event.data.name);
      const online = NETWORK_COMMANDS.has(name) && (event.data.arguments as { network?: unknown } | undefined)?.network === true;
      if (online || name.startsWith("mcp__") || OUTSIDE_TOOLS.has(name)) return "untrusted";
    }
  }
  return "owner";
}

const EDIT_TOOLS = new Set(["fs_write", "fs_patch", "fs_edit_lines"]);
// Not run_background: it goes on changing files after the project has been compared.
const COMMAND_TOOLS = new Set(["run_command", "run_check"]);
/** .git is read-only to a command that runs alone, so one that changes it asks. */
const GIT_CHANGES = /\bgit\b(\s+-\S+(\s+[^\s;&|-]\S*)?)*\s+(add|am|apply|branch|checkout|cherry-pick|clean|clone|commit|config|fetch|gc|init|merge|mv|pull|push|rebase|reset|restore|revert|rm|stash|submodule|switch|tag|worktree)\b/;

/** The real place a path leads to, for a file that may not exist yet. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
}

const within = (folder: string, path: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** The project's own choice, else the main switch. */
export const isHandsOff = (workspace: Workspace, policy: AutoPolicy): boolean => workspace.handsOff ?? policy.handsOffAll === true;

export function mayRunAlone(input: { workspace: Workspace; origin: "owner" | "untrusted"; localOnly: boolean; targets: RoleTarget[]; policy: AutoPolicy }): { yes: boolean; reason: string } {
  const no = (reason: string) => ({ yes: false, reason });
  const { workspace, policy } = input;
  if (!isHandsOff(workspace, policy)) return no("This project is not hands-off.");
  // Commands there could change the files that run when you sign in.
  if (within(real(workspace.path), real(homedir()))) return no("This project holds your home folder, so it always asks.");
  if (input.origin === "untrusted") return no("This has read text from outside, so it asks.");
  for (const target of input.targets) {
    if (target.provider === "ollama" && isLocalModel({ kind: "local", model: target.model })) continue;
    if (workspace.private || input.localOnly) return no("Private work is never handed off.");
    if (!policy.allowed.includes(target.provider)) return no(`You have not allowed ${target.provider} to be used without asking.`);
  }
  return { yes: true, reason: "This project is hands-off." };
}

/**
 * Whether this one action is in the left-hand column of the hands-off rules: an edit inside the project that can be
 * undone, or a command shut in the sandbox without internet. Everything else asks as it always did.
 */
export function runsAlone(action: Action, workspacePath: string, sandboxProven: boolean): boolean {
  if (action.kind === "write") {
    const files = action.effects.files ?? [];
    if (!EDIT_TOOLS.has(action.tool) || !action.reversible || action.risk === "high" || files.length === 0) return false;
    const root = real(workspacePath);
    return files.every((file) => {
      const full = real(resolve(workspacePath, file));
      return within(root, full) && !RULES_FILE.test(relative(root, full).replaceAll("\\", "/"));
    });
  }
  if (action.kind !== "execute" || !COMMAND_TOOLS.has(action.tool) || !sandboxProven || action.args?.network === true) return false;
  // Only the project view: a wider one reads the owner's files, which asks.
  return commandView(action.args ?? {}) === "project" && !GIT_CHANGES.test(String(action.args?.command ?? ""));
}
