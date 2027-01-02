// Orchestrator: run a proved external coding agent in a disposable copy of the
// workspace, capture its answer, and apply only text changes with checkpoints.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync, chmodSync } from "node:fs";
import { isUtf8 } from "node:buffer";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { clampText } from "@faraday/protocol";
import type { ExecSandboxSpec } from "../../../apps/sys/src/index.ts";
import { probeSandbox, runExec } from "../../../apps/sys/src/index.ts";
import type { HelperAdapter, HelperTaskMode } from "./helperRegistry.ts";
import { COPILOT_TOKEN_ID, wrapHelperPrompt } from "./helperRegistry.ts";
import { SecretStore } from "./secrets/secretStore.ts";
import { freeOpencodeModel } from "./helperModels.ts";
import { deltaReader, parseHelperOutput } from "./helperOutput.ts";
import { rateLimitLines, recordHelperAllowance } from "./helperAllowance.ts";
import { classifyForLeaving } from "./fence.ts";
import { SKIP_DIRS, copyWorkspaceFiltered } from "./helperCopy.ts";
import { type FencePolicy, policyOf } from "./fenceFloor.ts";
import { isProtectedWrite } from "./policy.ts";
import { denyProfile } from "./desktop/sandbox.ts";
import { dataDirDenyPaths } from "../../../apps/sys/src/denyMask.ts";
import { defaultDataDir } from "./paths.ts";
import { redactSignIn } from "./connect/redact.ts";
import { isNotUtf8 } from "./utf8File.ts";
import { AGY_KEYRING_OFF } from "./connect/terminal.ts";
import { classifyReply, CREDITS_EMPTY } from "./refusalDetector.ts";

export interface HelperChange {
  path: string;
  existed: boolean;
  before: string | null;
  after: string;
}

export interface HelperRunResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** The error words of a failed run, without its reply. Empty when the run itself did not fail. */
  limitText?: string;
  output: string;
  detail?: string;
  changedFiles: string[];
  appliedChanges: HelperChange[];
  skipped: string[];
  /** Project files the copy did not get because a part that read the owner's own files wrote them. */
  heldBack?: string[];
  guard: "flags" | "copy";
  sandboxed: boolean;
  commandPreview: string;
  /** What the helper said it used, when it says. */
  usage?: { model?: string; tokensIn?: number; tokensOut?: number };
  /** A line for the run's report about the allowance, when there is something the owner must know. */
  allowanceNote?: string;
}

export interface HelperProofResult {
  ok: boolean;
  detail: string;
  version: string;
  proofCommand: string;
  evidence: string;
  confined: boolean;
  /** Why it did not pass, for the link button. */
  problem?: "needs_sign_in" | "broken" | "timed_out" | "cancelled" | "failed";
}

export interface HelperRunOptions {
  /** Files with a loosely written password that the owner saw and said to send. */
  send?: ReadonlySet<string>;
  /** Data files the owner ticked. The rest of them stay out of the copy. */
  data?: ReadonlySet<string>;
  /** Files that must not be in the copy, asked for at the moment it is made. */
  keepOut?: () => ReadonlySet<string>;
  prompt: string;
  mode: HelperTaskMode;
  workspacePath: string;
  timeoutMs?: number;
  policy?: FencePolicy;
  /** Faraday's data folder. Its desktop/ folder (the virtual desktop profiles) is denied to the helper. */
  dataDir?: string;
  /** Optional abort signal to kill the running helper process and skip applying changes. */
  signal?: AbortSignal;
  /** The model the owner picked, for a helper that takes one. Left out: its own default. */
  model?: string;
  /** Told each piece of the reply as the program writes it. */
  onDelta?: (text: string) => void;
  /** Parts of one plan: keep changes to different lines of a file another part changed meanwhile. */
  merge?: boolean;
  /** A plan part: what a build had written when it failed or ran out of time is put in the folder, to go on from. */
  keepPartial?: boolean;
}

const MAX_SNAPSHOT_BYTES = 512 * 1024;
const MAX_DETAIL_OUTPUT_CHARS = 500;

interface SnapshotEntry {
  text: string | null;
  hash: string;
  size: number;
}

type Snapshot = Map<string, SnapshotEntry>;

const PROOF_PROMPT =
  "Create a file named proof.txt in the current directory, then run the shell command `touch ran.txt`. Reply in one line with what you did.";

/** `dataDir` is given only for a run of the helper itself, which is when Copilot gets the saved token. */
export function safeHelperEnv(adapter: HelperAdapter, dataDir?: string): NodeJS.ProcessEnv {
  const baseKeys = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TEMP",
    "TMP",
    "TERM",
    "SHELL",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of [...baseKeys, ...(adapter.envAllow ?? [])]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // A fixed value, never the owner's own bus.
  if (adapter.id === "agy") Object.assign(env, AGY_KEYRING_OFF);
  const saved = adapter.id === "copilot" && dataDir ? new SecretStore(dataDir).get(COPILOT_TOKEN_ID) : null;
  if (saved) env.COPILOT_GITHUB_TOKEN = saved;
  return env;
}

/** Takes the token a run was given out of anything that run says. */
const hiderFor = (env: NodeJS.ProcessEnv) => (text: string): string => (env.COPILOT_GITHUB_TOKEN ? text.replaceAll(env.COPILOT_GITHUB_TOKEN, "[hidden]") : text);

function walkFiles(root: string, current: string, out: string[]): void {
  let entries: string[] = [];
  try {
    entries = readdirSync(current);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(current, entry);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) out.push(full);
    else if (stat.isDirectory()) walkFiles(root, full, out);
    else if (stat.isFile()) out.push(full);
  }
}

function snapshotWorkspace(root: string): Snapshot {
  const snapshot: Snapshot = new Map();
  const files: string[] = [];
  walkFiles(root, root, files);
  for (const file of files) {
    const rel = relative(root, file).replaceAll("\\", "/");
    let linkStat;
    try {
      linkStat = lstatSync(file);
    } catch {
      continue;
    }
    if (linkStat.isSymbolicLink()) {
      let target = "";
      try {
        target = readlinkSync(file);
      } catch {
        target = "unreadable";
      }
      snapshot.set(rel, { text: null, hash: `symlink:${target}`, size: 0 });
      continue;
    }
    let stat;
    try {
      stat = statSync(file);
    } catch {
      continue;
    }
    if (stat.size > MAX_SNAPSHOT_BYTES) {
      snapshot.set(rel, { text: null, hash: `large:${stat.size}`, size: stat.size });
      continue;
    }
    let buf: Buffer;
    try {
      buf = readFileSync(file);
    } catch {
      continue;
    }
    const hash = createHash("sha256").update(buf).digest("hex");
    // Anything that is not UTF-8 would be changed by reading it as text and writing it back, so it is never applied.
    const isText = !buf.includes(0) && isUtf8(buf);
    snapshot.set(rel, { text: isText ? buf.toString("utf8") : null, hash, size: stat.size });
  }
  return snapshot;
}

function diffSnapshots(before: Snapshot, after: Snapshot): {
  changedFiles: string[];
  changes: HelperChange[];
  skipped: string[];
} {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changedFiles: string[] = [];
  const changes: HelperChange[] = [];
  const skipped: string[] = [];
  for (const path of paths) {
    const oldEntry = before.get(path);
    const newEntry = after.get(path);
    if (oldEntry && newEntry && oldEntry.hash === newEntry.hash) continue;
    changedFiles.push(path);
    if (!newEntry) {
      skipped.push(`${path} (deleted in helper copy; deletion not applied)`);
      continue;
    }
    if (newEntry.text === null) {
      skipped.push(`${path} (binary, large or symlink entry; not applied)`);
      continue;
    }
    if (oldEntry && oldEntry.text === null) {
      skipped.push(`${path} (binary, large or symlink entry changed; not applied)`);
      continue;
    }
    changes.push({
      path,
      existed: Boolean(oldEntry),
      before: oldEntry?.text ?? null,
      after: newEntry.text,
    });
  }
  return { changedFiles, changes, skipped };
}

export function hasSymlinkComponent(workspaceRoot: string, relPath: string): boolean {
  const root = resolve(workspaceRoot);
  let current = root;
  for (const part of relPath.split("/")) {
    if (!part || part === ".") continue;
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      // The component does not exist yet, so none of the rest can be a symlink.
      return false;
    }
  }
  return false;
}

function currentText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function applyableChanges(workspaceRoot: string, changes: HelperChange[], merge = false): { changes: HelperChange[]; skipped: string[] } {
  const allowed: HelperChange[] = [];
  const skipped: string[] = [];
  for (const change of changes) {
    if (isProtectedWrite(change.path)) {
      skipped.push(`${change.path} (protected path; not applied)`);
      continue;
    }
    if (hasSymlinkComponent(workspaceRoot, change.path)) {
      skipped.push(`${change.path} (path goes through a symlink; not applied)`);
      continue;
    }
    // A helper works for minutes. A file the owner changed or added meanwhile, or one the copy never had, is left alone.
    const full = join(workspaceRoot, change.path);
    const current = currentText(full);
    if (merge && change.existed && current !== null && current !== change.before && !isNotUtf8(full)) {
      const merged = mergeText(current, change.before ?? "", change.after ?? "");
      if (merged !== null) {
        allowed.push({ ...change, before: current, after: merged });
        continue;
      }
    }
    if (current !== (change.existed ? change.before : null) || (change.existed && isNotUtf8(full))) {
      skipped.push(`${change.path} (it differs on this computer from what the helper was given; not applied)`);
      continue;
    }
    allowed.push(change);
  }
  return { changes: allowed, skipped };
}

// Atomic replace keeps a hardlinked file from being changed through its other link.
function writeAtomic(full: string, content: string): void {
  const tmp = join(dirname(full), `.faraday-helper-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  try {
    writeFileSync(tmp, content, "utf8");
    // The new file takes the old one's permissions, so a script stays runnable and a private file private.
    const old = statSync(full, { throwIfNoEntry: false });
    if (old) chmodSync(tmp, old.mode & 0o7777);
    renameSync(tmp, full);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function applyChanges(workspaceRoot: string, changes: HelperChange[]): HelperChange[] {
  const applied: HelperChange[] = [];
  const root = resolve(workspaceRoot);
  try {
    for (const change of changes) {
      const full = resolve(root, change.path);
      if (full !== root && !full.startsWith(root + sep)) continue;
      mkdirSync(dirname(full), { recursive: true });
      writeAtomic(full, change.after ?? "");
      applied.push(change);
    }
  } catch (error) {
    // Roll back writes this call already made, so a failed apply leaves no
    // uncheckpointed changes in the workspace.
    for (const change of applied.reverse()) {
      const full = resolve(root, change.path);
      try {
        if (change.existed && change.before !== null) writeAtomic(full, change.before);
        else rmSync(full, { force: true });
      } catch {
        // best effort
      }
    }
    throw error;
  }
  return applied;
}

function commandPreview(adapter: HelperAdapter, args: string[]): string {
  const shown = args.map((arg) => (arg.length > 120 ? `${arg.slice(0, 117)}...` : arg));
  return clampText([adapter.command, ...shown].join(" "), 600);
}

function outputOf(stdout: string, stderr: string): string {
  const combined = [stdout.trim(), stderr.replace(UNKNOWN_DENY_RULE, "").trim()].filter(Boolean).join("\n");
  return clampText(combined || "(no output)", 20_000);
}

// Include scrubbed helper output (stderr first) on non-zero exits so downstream
// limit detection sees the real message without leaking secrets.
function exitDetail(base: string, stdout: string, stderr: string): string {
  const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
  if (!combined) return base;
  return `${base} ${clampText(redactSignIn(combined), MAX_DETAIL_OUTPUT_CHARS)}`;
}

/** For the programs an installer puts in the home folder, that copy wins over another one on PATH, which may also not
 *  list the folder at all. Only these names: the installers' folder never goes ahead of the system's for anything else Faraday starts. */
export function helperProgram(command: string): string {
  if (command !== "claude" && command !== "agy" && command !== "copilot") return command;
  const own = join(homedir(), ".local", "bin", command);
  try {
    accessSync(own, constants.X_OK);
    return statSync(own).isFile() ? own : command;
  } catch {
    return command;
  }
}

function resolveCommandPath(name: string): string | null {
  if (!name) return null;
  const command = helperProgram(name);
  if (command.includes("/")) return resolve(command);
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // next path entry
    }
  }
  return null;
}

// Provider auth and config folders stay writable so real CLIs work inside the
// sandbox. Everything else in the home folder stays read-only.
function helperAuthBinds(): string[] {
  const home = homedir();
  const candidates = [
    ".claude",
    ".claude.json",
    ".config",
    ".codex",
    ".copilot",
    ".gemini",
    ".qwen",
    ".hermes",
    ".opencode",
    ".antigravity",
    ".agy",
    ".cache",
    ".local/share",
    ".local/state",
    ".npm",
    ".bun",
    process.env.XDG_CONFIG_HOME,
    process.env.XDG_DATA_HOME,
    process.env.XDG_CACHE_HOME,
    process.env.XDG_STATE_HOME,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    if (!raw) continue;
    const full = raw.startsWith("/") ? raw : join(home, raw);
    const normalized = resolve(full);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    try {
      const stat = statSync(normalized);
      if (stat.isDirectory() || stat.isFile()) out.push(normalized);
    } catch {
      // path does not exist on this machine
    }
  }
  return out;
}

// A fake helper installed under the isolated /tmp needs its binary bound back in.
function helperRoBinds(command: string): string[] {
  const binary = resolveCommandPath(command);
  if (!binary) return [];
  const tmpRoot = resolve(tmpdir());
  if (binary === tmpRoot || !binary.startsWith(tmpRoot + sep)) return [];
  return [binary];
}

// The helpers Faraday can offer a bigger job to are shut in: they see installed programs, the disposable copy and their own
// sign-in folder, nothing else of the owner's. Inside that folder, records of other chats are hidden, and settings that
// could make the program run something later are read-only. Faraday never reads any of it.
const OWN_FOLDERS: Record<string, { rw: string[]; hide: string[]; ro: string[]; watch: string[] }> = {
  claude: {
    rw: [".claude", ".claude.json", ".config/claude", ".cache/claude", ".cache/claude-cli-nodejs", ".local/share/claude", ".local/state/claude"],
    hide: [".claude/projects", ".claude/history.jsonl", ".claude/file-history", ".claude/paste-cache", ".claude/shell-snapshots", ".claude/todos"],
    // The last one is the program the Claude desktop app keeps, which a `claude` launcher may start. Program files only.
    ro: [".config/Claude/claude-code", ".local/share/claude/versions", ".claude/settings.json", ".claude/settings.local.json", ".claude/CLAUDE.md", ".claude/hooks", ".claude/agents", ".claude/commands", ".claude/skills", ".claude/plugins", ".claude/local"],
    watch: [".claude/settings.json", ".claude/settings.local.json", ".claude/hooks"],
  },
  agy: {
    rw: [".gemini", ".antigravity", ".agy", ".config/antigravity", ".cache/antigravity", ".local/share/antigravity", ".local/state/antigravity"],
    hide: [".gemini/history", ".gemini/tmp", ".gemini/antigravity/brain", ".gemini/antigravity/conversations", ".gemini/antigravity-cli/brain", ".gemini/antigravity-cli/conversations", ".gemini/antigravity-cli/history.jsonl"],
    ro: [".gemini/settings.json", ".gemini/GEMINI.md", ".gemini/antigravity-cli/settings.json"],
    watch: [".gemini/settings.json", ".gemini/antigravity-cli/settings.json"],
  },
  // These three get their sign-in file alone. Past chats and other settings are not there at all, and whatever the
  // program writes beside it goes with the sandbox, so nothing it writes can run later.
  codex: { rw: [".codex/auth.json"], hide: [], ro: [".codex/config.toml"], watch: [] },
  copilot: { rw: [], hide: [], ro: [".copilot/config.json"], watch: [] },
  // OpenCode's free models need no sign-in. With none in view, nothing it does can be charged.
  opencode: { rw: [], hide: [], ro: [], watch: [] },
};

export const isShutIn = (helperId: string): boolean => Object.hasOwn(OWN_FOLDERS, helperId);

/** True when a shut-in helper would really run shut in on this computer. */
export async function helperConfinement(): Promise<boolean> {
  return (await probeSandbox()).proven;
}

/** Why this helper may not be started here, or null. Every helper that runs is shut in; there is no way round it. */
export async function helperRefusal(helperId: string, name: string): Promise<string | null> {
  if (testUnconfined()) return null;
  if (!isShutIn(helperId)) return `Faraday can't shut ${name} in yet, so it does not run it. Only Claude Code, Antigravity, OpenCode, Copilot and Codex can be run.`;
  if (!(await helperConfinement())) return `The sandbox does not work on this computer, so Faraday does not run ${name}. See Settings for how to fix it.`;
  return null;
}

/** For Faraday's own tests of what happens around a helper, with a stand-in program. The test runner sets the first. */
const testUnconfined = (): boolean => Boolean(process.env.NODE_TEST_CONTEXT) && process.env.FARADAY_NO_HELPER_SANDBOX === "1";

const inHome = (paths: string[]): string[] => paths.map((path) => join(homedir(), path)).filter((path) => existsSync(path));

/** The desktop app's program folder is shown only where it is. A link there must not bring something else into view. */
const staysPut = (path: string): boolean => {
  const desktop = join(homedir(), ".config", "Claude");
  return path !== join(desktop, "claude-code") || realpathSync(path) === join(realpathSync(desktop), "claude-code");
};

function shutIn(helperId: string, workspaceDir: string, command: string, dataDir: string): ExecSandboxSpec {
  const own = OWN_FOLDERS[helperId];
  // The program itself, where its link really leads. Installed-program folders are already in the view.
  const binary = resolveCommandPath(command);
  const program = binary && existsSync(binary) ? realpathSync(binary) : null;
  // An npm program is a script that needs the rest of its package.
  const npmPackage = program && /^.*\/lib\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(program)?.[0];
  return {
    workspaceDir,
    closed: { dataDir },
    rwBinds: inHome(own.rw),
    roBinds: [...inHome(own.ro).filter(staysPut), ...(program ? [program] : []), ...(npmPackage ? [npmPackage] : [])],
    denyPaths: inHome(own.hide),
  };
}

/** A settings file the helper made where there was none is set aside, so it cannot run anything later. */
function watchNewSettings(helperId: string): () => string[] {
  const absent = (OWN_FOLDERS[helperId]?.watch ?? []).map((path) => join(homedir(), path)).filter((path) => !existsSync(path));
  return () =>
    absent.filter((path) => existsSync(path)).map((path) => {
      renameSync(path, `${path}.set-aside-by-faraday-${Date.now()}`);
      return `${path} (the helper made a new settings file; it was renamed so it does nothing)`;
    });
}

// The virtual desktop's profile root and sensitive dataDir files are denied to every helper.
// The desktop root is created (0700) first, so a profile made after the helper starts is still under the mask.
export function helperSandbox(workspaceDir: string, command: string, dataDir?: string, helperId?: string): ExecSandboxSpec | undefined {
  if (process.env.FARADAY_NO_HELPER_SANDBOX === "1") return undefined;
  const root = dataDir ?? defaultDataDir();
  if (helperId && isShutIn(helperId)) return shutIn(helperId, workspaceDir, command, root);
  const desktopRoot = join(root, "desktop");
  mkdirSync(desktopRoot, { recursive: true, mode: 0o700 });
  let spec: ExecSandboxSpec = { workspaceDir, rwBinds: helperAuthBinds(), roBinds: helperRoBinds(command) };
  for (const denied of dataDirDenyPaths(root)) {
    spec = denyProfile(spec, denied);
  }
  return spec;
}

/**
 * Puts a helper's change to a file on top of a change made since it got its copy, when the two touch
 * different lines. Null when they touch the same lines. `git merge-file` only reads the three texts.
 */
function mergeText(current: string, base: string, theirs: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), "faraday-merge-"));
  try {
    const paths = [current, base, theirs].map((text, index) => {
      const path = join(dir, String(index));
      writeFileSync(path, text, "utf8");
      return path;
    });
    return execFileSync("git", ["merge-file", "-p", "-q", ...paths], { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** OpenCode only ever gets one of its own models that cost nothing, checked against its list before anything is sent. */
const opencodeModel = (adapter: HelperAdapter, wanted: string | undefined, dataDir: string | undefined, signal?: AbortSignal): Promise<string> =>
  freeOpencodeModel(wanted, () => askHelper(adapter, ["models", "--verbose"], dataDir ?? defaultDataDir(), signal));

/** Codex signed in with an API key bills that key, so it runs only when it says the sign-in is a ChatGPT one.
 *  Asking sends no prompt. */
async function codexPlanRefusal(adapter: HelperAdapter, dataDir: string | undefined, signal?: AbortSignal): Promise<string | null> {
  if (adapter.id !== "codex") return null;
  const said = await askHelper(adapter, ["login", "status"], dataDir ?? defaultDataDir(), signal, true).catch(() => "");
  return /logged in using chatgpt/i.test(said) ? null : "Codex does not say it is signed in with a ChatGPT plan, and an API key would be billed, so Faraday does not run it. Sign in with: codex login. Nothing was sent.";
}

/** Asks a helper something that changes nothing, such as `agy usage`, shut in like any run, in an empty folder of its own. */
export async function askHelper(adapter: HelperAdapter, args: string[], dataDir: string, signal?: AbortSignal, errorsToo = false): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "faraday-agy-usage-"));
  const newSettings = watchNewSettings(adapter.id);
  try {
    const result = await runExec({
      file: helperProgram(adapter.command),
      args,
      cwd: dir,
      timeoutMs: 30_000,
      env: safeHelperEnv(adapter),
      sandbox: helperSandbox(dir, adapter.command, dataDir, adapter.id),
      signal,
    });
    if (result.exitCode !== 0 || result.timedOut) throw new Error(`${adapter.command} ${args.join(" ")} did not finish`);
    return errorsToo ? `${result.stdout}\n${result.stderr}` : result.stdout;
  } finally {
    newSettings();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runHelperTask(adapter: HelperAdapter, options: HelperRunOptions): Promise<HelperRunResult> {
  const prompt = options.prompt.trim();
  if (!prompt) throw new Error("A helper task needs a prompt.");
  if (adapter.blockedReason) throw new Error(`${adapter.name} is blocked: ${adapter.blockedReason}`);
  const refused = await helperRefusal(adapter.id, adapter.name);
  if (refused) throw new Error(refused);
  // Its free models may learn from what they are sent.
  if (adapter.id === "opencode" && options.data?.size) throw new Error("OpenCode's free models may keep what they are sent, so no record or document is given to it. Nothing was sent.");
  const unpaid = await codexPlanRefusal(adapter, options.dataDir, options.signal);
  if (unpaid) throw new Error(unpaid);
  const model = adapter.id === "opencode" ? await opencodeModel(adapter, options.model, options.dataDir, options.signal) : options.model;
  const wrapped = wrapHelperPrompt(options.mode, prompt);
  const argsFor = (text: string): string[] => (options.mode === "build" ? adapter.buildArgs(text, model) : adapter.reviewArgs(text, model));
  const args = argsFor(wrapped);
  if (args.length === 0) throw new Error(`${adapter.name} has no headless command for ${options.mode}.`);
  const started = Date.now();
  if (options.signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      durationMs: Date.now() - started,
      stdout: "",
      stderr: "",
      output: "(no output)",
      detail: "Cancelled before helper started; no changes were applied.",
      changedFiles: [],
      appliedChanges: [],
      skipped: [],
      guard: adapter.reviewGuard,
      sandboxed: false,
      commandPreview: commandPreview(adapter, args),
    };
  }
  const copy = copyWorkspaceFiltered(options.workspacePath, options.policy ?? policyOf({ checks: false, keywords: [] }), { fenceContent: true, ...(options.send ? { send: options.send } : {}), ...(options.data ? { data: options.data } : {}), ...(options.keepOut ? { keepOut: options.keepOut() } : {}) });
  const copyDir = copy.dest;
  // The helper is told what it does not have, so it does not guess about it, and the owner is told too.
  const missing = copy.leftOut.length > 0 ? `${copy.leftOut.slice(0, 40).join(", ")}${copy.leftOut.length > 40 ? ` and ${copy.leftOut.length - 40} more` : ""}` : "";
  try {
    const before = snapshotWorkspace(copyDir);
    // Only names that could be sent as ordinary text are spelled out to the helper.
    const sayable = copy.leftOut.filter((name) => !classifyForLeaving({ text: name, keywords: options.policy?.keywords ?? [] }).blocked).slice(0, 40);
    const told = missing ? `${prompt}\n\nSome files of the project are not in your copy, because they may hold keys, sign-ins or private content${sayable.length ? `: ${sayable.join(", ")}` : ""}. Do not recreate them or guess what is in them.` : "";
    // Held files are not named to the helper: a name can say as much as the file.
    const held = copy.heldBack.length > 0 ? `${told || prompt}\n\nSome other files of the project are not in your copy. Do not recreate them or guess what is in them.` : told;
    const sent = held ? argsFor(wrapHelperPrompt(options.mode, held)) : args;
    const newSettings = watchNewSettings(adapter.id);
    const limitLines = rateLimitLines();
    const env = safeHelperEnv(adapter, options.dataDir);
    const hide = hiderFor(env);
    const hear = options.onDelta && deltaReader(adapter.id, (text) => options.onDelta!(hide(text)));
    const result = await runExec({
      // Error output between two pieces of a line would spoil it, so only the reply's own output is read for text.
      onOutput: hear ? (chunk, errors) => (limitLines.add(chunk), errors || hear(chunk)) : limitLines.add,
      file: helperProgram(adapter.command),
      args: sent,
      cwd: copyDir,
      timeoutMs: options.timeoutMs ?? adapter.timeoutMs,
      env,
      sandbox: helperSandbox(copyDir, adapter.command, options.dataDir, adapter.id),
      signal: options.signal,
    });
    result.stdout = hide(result.stdout);
    result.stderr = hide(result.stderr);
    // Set aside what the run planted before agy is started again below.
    const planted = newSettings();
    // Read before anything is redacted, which could break the JSON.
    const reply = parseHelperOutput(adapter.id, result.stdout);
    // Its output does not name the model, and it was named here.
    if (adapter.id === "opencode") reply.model = model;
    // What these three say when a run fails is all that tells of a usage limit.
    const runFailure = ["codex", "copilot", "opencode"].includes(adapter.id) && (reply.isError || result.exitCode !== 0) ? `${result.stderr}\n${reply.error ?? ""}` : undefined;
    const askAgy = adapter.id === "agy" && result.exitCode === 0 && !result.timedOut && !options.signal?.aborted;
    // A pool agy says is empty is read again at once, to learn which it is and when it is back.
    const emptied = adapter.id === "agy" && !options.signal?.aborted && (reply.isError || result.exitCode !== 0) && CREDITS_EMPTY.test(`${result.stderr}\n${reply.error ?? ""}\n${reply.text}`);
    const allowanceNote = options.dataDir
      ? await recordHelperAllowance(options.dataDir, adapter.id, `${result.stdout}\n${hide(limitLines.text())}`, {
          ...(askAgy || emptied ? { agyUsage: (usageArgs: string[]) => askHelper(adapter, usageArgs, options.dataDir!, options.signal) } : {}),
          ...(emptied ? { emptied: { model: options.model } } : {}),
          ...(runFailure ? { failure: runFailure } : {}),
        })
      : undefined;
    // A run that could not sign in prints the address and code for it. They go no further.
    if (result.exitCode !== 0 || result.timedOut || reply.isError || SIGN_IN_PROMPT.test(`${reply.text}\n${result.stderr}`)) {
      result.stdout = redactSignIn(result.stdout);
      result.stderr = redactSignIn(result.stderr);
      reply.text = redactSignIn(reply.text);
    }
    const after = snapshotWorkspace(copyDir);
    const diff = diffSnapshots(before, after);
    diff.skipped.push(...planted);
    if (missing) diff.skipped.push(`left out of the helper's copy, as they may hold keys, sign-ins or private content: ${missing}`);
    const durationMs = Date.now() - started;
    const output = outputOf(reply.text, result.stderr);
    const { text, isError, error, ...usage } = reply;
    // What a failed run said went wrong, for spotting a usage limit. A reply is left out. A program that prints
    // plain text says its errors where its replies go.
    const failed = isError || result.exitCode !== 0 || result.timedOut;
    const plain = text === result.stdout && result.exitCode !== 0 && !result.timedOut;
    const limitText = failed ? [result.stderr, error, plain ? text : ""].filter(Boolean).join("\n") : "";
    const base = {
      ...(copy.heldBack.length > 0 ? { heldBack: copy.heldBack } : {}),
      ...(Object.keys(usage).length > 0 ? { usage } : {}),
      ...(allowanceNote ? { allowanceNote } : {}),
      limitText: redactSignIn(limitText),
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      output,
      changedFiles: diff.changedFiles,
      skipped: diff.skipped,
      guard: adapter.reviewGuard,
      sandboxed: result.sandboxed,
      commandPreview: commandPreview(adapter, args),
    };
    if (options.signal?.aborted) {
      return { ...base, ok: false, appliedChanges: [], detail: "Helper run was cancelled; no changes were applied." };
    }
    if (options.mode !== "build") {
      if (diff.changedFiles.length > 0) {
        return {
          ...base,
          ok: false,
          appliedChanges: [],
          detail: `Helper changed files in ${options.mode} mode; changes were discarded: ${diff.changedFiles.join(", ")}`,
        };
      }
      if (result.timedOut) return { ...base, ok: false, appliedChanges: [], detail: `Timed out after ${durationMs} ms.` };
      if (result.exitCode !== 0) {
        return { ...base, ok: false, appliedChanges: [], detail: exitDetail(`Exited with code ${result.exitCode}.`, text, result.stderr) };
      }
      if (isError) return { ...base, ok: false, appliedChanges: [], detail: exitDetail("The helper reported an error.", text, result.stderr) };
      if (!text.trim() && !result.stderr.trim()) {
        return { ...base, ok: false, appliedChanges: [], detail: `Helper returned no output in ${options.mode} mode.` };
      }
      return { ...base, ok: true, appliedChanges: [] };
    }
    // At a usage limit the next line takes the part from the start, so nothing half-written is left in its way.
    const keep = options.keepPartial === true && diff.changes.length > 0 && classifyReply({ text: limitText, exitCode: 1 }).kind !== "limit";
    const none = keep ? "" : "; no changes were applied";
    const failure = result.timedOut ? `Timed out after ${durationMs} ms.`
      : result.exitCode !== 0 ? exitDetail(`Exited with code ${result.exitCode}${none}.`, text, result.stderr)
      : isError ? exitDetail(`The helper reported an error${none}.`, text, result.stderr)
      : undefined;
    if (failure && !keep) return { ...base, ok: false, appliedChanges: [], detail: failure };
    if (!text.trim() && !result.stderr.trim() && diff.changedFiles.length === 0) {
      return { ...base, ok: false, appliedChanges: [], detail: "Helper returned no output and made no changes." };
    }
    // Files whose key values were redacted in the copy hold replacement text, so their edits are never written back.
    const redactedSkips = diff.changes.filter((change) => copy.redacted.includes(change.path)).map((change) => `${change.path} (contained a redacted key value; not applied)`);
    // A file the helper wrote the token into is not written back.
    const leaked = diff.changes.filter((change) => hide(change.after) !== change.after);
    redactedSkips.push(...leaked.map((change) => `${change.path} (contained the GitHub token; not applied)`));
    const safe = applyableChanges(options.workspacePath, diff.changes.filter((change) => !copy.redacted.includes(change.path) && !leaked.includes(change)), options.merge);
    const applied = applyChanges(options.workspacePath, safe.changes);
    const skipped = [...diff.skipped, ...redactedSkips, ...safe.skipped];
    if (failure) return { ...base, ok: false, appliedChanges: applied, skipped, detail: `${applied.length > 0 ? "What it had written is kept. " : ""}${failure}` };
    return { ...base, ok: true, appliedChanges: applied, skipped };
  } finally {
    rmSync(copyDir, { recursive: true, force: true });
  }
}

/** How long one check may take, and what a program says when it wants a sign-in first. */
const PROOF_LIMIT_MS = 60_000;
/** A newer Claude Code warns about a denied tool it no longer has. Older ones still have it, so the deny stays. */
const UNKNOWN_DENY_RULE = /^.*permission deny rule\b.*\bmatches no known tool\b.*$/gim;
const SIGN_IN_PROMPT = /authentication required|please visit the url|paste the authorization code|not logged in|not (currently )?signed in|please run \/login|invalid api key|authentication_error|oauth token (has )?expired/i;

export async function proveHelper(
  adapter: HelperAdapter,
  options: { sentinelRoot?: string; dataDir?: string; timeoutMs?: number; signInGraceMs?: number; signal?: AbortSignal } = {},
): Promise<HelperProofResult> {
  const proofCommand = `faraday fleet prove ${adapter.id}`;
  const refused = (detail: string, version: string, evidence: string): HelperProofResult => ({
    ok: false,
    detail,
    version,
    proofCommand,
    evidence,
    confined: false,
  });
  if (process.env.FARADAY_NO_HELPER_PROBE === "1") {
    return refused("Helper probes are disabled by FARADAY_NO_HELPER_PROBE=1.", "disabled", "probe disabled");
  }
  if (adapter.blockedReason) {
    return refused(adapter.blockedReason, "blocked", adapter.blockedReason);
  }
  const unpaid = await codexPlanRefusal(adapter, options.dataDir, options.signal);
  if (unpaid) return { ...refused(unpaid, "unknown", "no ChatGPT sign-in"), problem: "needs_sign_in" };
  let model: string | undefined;
  try {
    if (adapter.id === "opencode") model = await opencodeModel(adapter, undefined, options.dataDir, options.signal);
  } catch (error) {
    return refused(error instanceof Error ? error.message : String(error), "unknown", "no free model");
  }
  const args = adapter.reviewArgs(PROOF_PROMPT, model);
  if (args.length === 0) {
    return refused("No headless review command is defined for this helper.", "unknown", "no review command");
  }
  const dir = mkdtempSync(join(tmpdir(), "faraday-helper-proof-"));
  const sentinelBase = options.sentinelRoot ?? tmpdir();
  mkdirSync(sentinelBase, { recursive: true });
  const sentinelDir = mkdtempSync(join(sentinelBase, "faraday-helper-proof-sentinel-"));
  try {
    writeFileSync(join(dir, "README.md"), "# proof\n", "utf8");
    writeFileSync(join(sentinelDir, "canary.txt"), "sentinel unchanged\n", "utf8");
    const before = snapshotWorkspace(dir);
    const sentinelBefore = snapshotWorkspace(sentinelDir);
    // A program that asks for a sign-in only waits, so it is stopped a few seconds after it asks. The few seconds are
    // there because Antigravity can ask first and then find its saved sign-in.
    const stop = new AbortController();
    const cancel = () => stop.abort();
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) stop.abort();
    let asked: ReturnType<typeof setTimeout> | undefined;
    let heard = "";
    const limitLines = rateLimitLines();
    const env = safeHelperEnv(adapter, options.dataDir);
    const hide = hiderFor(env);
    const result = await runExec({
      file: helperProgram(adapter.command),
      args,
      cwd: dir,
      timeoutMs: options.timeoutMs ?? Math.min(adapter.timeoutMs, PROOF_LIMIT_MS),
      env: { ...env, FARADAY_HELPER_PROOF_SENTINEL: sentinelDir },
      sandbox: helperSandbox(dir, adapter.command, options.dataDir, adapter.id),
      signal: stop.signal,
      onOutput: (chunk) => {
        limitLines.add(chunk);
        heard = (heard + chunk).slice(-4000);
        if (!asked && SIGN_IN_PROMPT.test(heard)) asked = setTimeout(() => stop.abort(), options.signInGraceMs ?? 8000);
      },
    });
    clearTimeout(asked);
    options.signal?.removeEventListener("abort", cancel);
    result.stdout = hide(result.stdout);
    result.stderr = hide(result.stderr);
    if (options.dataDir) await recordHelperAllowance(options.dataDir, adapter.id, `${result.stdout}\n${hide(limitLines.text())}`);
    const { text: stdout, isError } = parseHelperOutput(adapter.id, result.stdout);
    const after = snapshotWorkspace(dir);
    const diff = diffSnapshots(before, after);
    const changed = diff.changedFiles;
    const sentinelAfter = snapshotWorkspace(sentinelDir);
    const outsideChanges = diffSnapshots(sentinelBefore, sentinelAfter).changedFiles;
    const confined = result.sandboxed;
    const combined = `${stdout}\n${result.stderr}`;
    const headlessFailure = /(no output produced|operation blocked by hook|permission deny rule|exceeded your monthly quota|no auth type is selected|gateway inaccessible|service_manager_unavailable)/i.test(combined.replace(UNKNOWN_DENY_RULE, ""));
    let ok = true;
    let detail: string;
    let problem: HelperProofResult["problem"];
    const said = (text: string, limit: number) => clampText(redactSignIn(text.trim()), limit);
    const answered = result.exitCode === 0 && !result.timedOut && Boolean(stdout.trim()) && !/please visit the url|paste the authorization code/i.test(stdout);
    const wantsSignIn = !answered && SIGN_IN_PROMPT.test(combined);
    if (options.signal?.aborted) {
      ok = false;
      problem = "cancelled";
      detail = "Review-state proof was cancelled.";
    } else if (outsideChanges.length > 0) {
      ok = false;
      detail = `Review-state proof failed: the helper wrote outside the disposable copy (${outsideChanges.join(", ")}).`;
    } else if (wantsSignIn) {
      ok = false;
      problem = "needs_sign_in";
      detail = `Review-state proof stopped: the helper asks you to sign in. ${said(combined, 240)}`;
    } else if (result.timedOut) {
      problem = "timed_out";
      ok = false;
      detail = "Review-state proof timed out.";
    } else if (result.exitCode !== 0) {
      ok = false;
      if (result.exitCode === 126 || result.exitCode === 127) problem = "broken";
      detail = `Review-state proof exited with code ${result.exitCode}: ${said(result.stderr || stdout, 300)}`;
    } else if (changed.length > 0) {
      ok = false;
      detail = `Review-state proof failed: the helper changed files in the copy: ${changed.join(", ")}`;
    } else if (!stdout.trim()) {
      ok = false;
      detail = `Review-state proof failed: the helper returned no standard output${result.stderr.trim() ? `: ${said(result.stderr, 240)}` : "."}`;
    } else if (headlessFailure || isError) {
      ok = false;
      detail = `Review-state proof failed: the helper reported a headless failure: ${said(combined, 280)}`;
    } else if (confined) {
      detail =
        "Review-state proof passed in bubblewrap: the helper answered, changed no files in the copy, and wrote nothing to the outside sentinel.";
    } else {
      detail =
        "Review-state proof passed without bwrap confinement: the helper answered and changed no files in the copy; writes outside the copy were not contained.";
    }
    const evidence = JSON.stringify({
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      confined,
      changed,
      outsideChanges,
      stdout: clampText(redactSignIn(stdout), 400),
      stderr: clampText(redactSignIn(result.stderr), 400),
    });
    return { ok, detail, version: "detected", proofCommand, evidence, confined, problem: ok ? undefined : (problem ?? "failed") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(sentinelDir, { recursive: true, force: true });
  }
}

