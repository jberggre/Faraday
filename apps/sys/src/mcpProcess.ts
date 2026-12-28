// Starts an owner-approved MCP tool server as a bubblewrap child process. This is the only place
// that writes to an MCP server's stdin. It refuses to run unless the spec passes checkSpec and the
// sandbox proof passes. It never falls back to an unsandboxed shell.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { McpProcess, McpSpec } from "../../../packages/kernel/src/mcpClient.ts";
import { checkSpec, resolveCommand, specHash, wrapperInstallPaths } from "../../../packages/kernel/src/mcpPolicy.ts";
import { cachedSandboxProbe, dataDirDenyPaths, dataDirs, denyMaskArgs, minimalEnv, signInPlaces, type SandboxProbe } from "./index.ts";
import { trackStarted } from "./keyGuard.ts";
import { openWayOut } from "./wayOut.ts";

export interface McpSpawnOptions {
  workspaceRoot: string;
  network?: boolean;
  localAddresses?: string[];
  // Values for the names listed in spec.envNames. Other entries are never passed on.
  passEnv: Record<string, string>;
  // The approval fingerprint the owner saw. The spawn recomputes it and refuses on any difference.
  approvedHash: string;
  // Test seam and explicit proof. Defaults to the last probeSandbox result.
  proof?: SandboxProbe;
  // The owner's home, hidden from the server under a tmpfs. Defaults to the real home.
  home?: string;
  // Faraday's mcp-servers folder. A program under home must sit here; the folder is bound back in read-only.
  serversDir?: string;
  // Extra host programs to hide with an empty file. Connector programs are always hidden.
  hiddenFiles?: string[];
  // Paths the server must never read, such as the virtual desktop's profile root.
  denyPaths?: string[];
}

const BWRAP = "/usr/bin/bwrap";

export function spawnMcpProcess(spec: McpSpec, opts: McpSpawnOptions): McpProcess {
  const home = opts.home ?? homedir();
  const resolvedAtStart = resolveCommand(spec.command);
  const verdict = checkSpec(spec, 0, resolvedAtStart, { home, serversDir: opts.serversDir ?? "" });
  if (!verdict.ok) throw new Error(verdict.reason);
  const proof = opts.proof ?? cachedSandboxProbe();
  if (proof === null) throw new Error("The sandbox has not been checked yet; run probeSandbox first. Nothing was started.");
  if (!proof.proven) throw new Error(`The bubblewrap sandbox is not proven (${proof.detail}). Nothing was started.`);
  const network = opts.network === true;
  // The file that runs is the one the owner approved: the real path, resolved again here.
  const resolved = resolveCommand(spec.command);
  if (resolved === null) throw new Error(`The command "${spec.command}" was not found. Nothing was started.`);
  if (specHash({ ...spec, network, localAddresses: opts.localAddresses, resolvedPath: resolved }) !== opts.approvedHash) {
    throw new Error("This command is not the approved command: its file or settings changed. Nothing was started.");
  }

  const workspaceRoot = resolve(opts.workspaceRoot);
  const env = mcpEnv(workspaceRoot, pickEnv(spec.envNames, opts.passEnv));
  const hidden = [...(opts.hiddenFiles ?? []), ...wrapperInstallPaths()];
  const args = mcpSandboxArgs({
    workspaceRoot,
    home,
    file: resolved,
    args: spec.args,
    network,
    hiddenFiles: hidden,
    serversDir: opts.serversDir,
    denyPaths: opts.denyPaths,
  });
  // With network on it still shares none of this computer's: it goes out through Faraday's way out.
  const way = network ? openWayOut({ allow: opts.localAddresses }) : null;
  if (way) {
    const end = args.lastIndexOf("--");
    args.splice(end, args.length - end, ...way.args, "--", ...way.run(resolved, spec.args));
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(BWRAP, args, {
      cwd: workspaceRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
  } catch (error) {
    way?.close();
    throw error;
  }
  child.once("close", trackStarted(child.pid));
  if (way) child.once("close", way.close);
  return wrapChild(child);
}

export interface McpSandboxInput {
  workspaceRoot: string;
  home: string;
  file: string;
  args: string[];
  network: boolean;
  hiddenFiles: string[];
  serversDir?: string;
  denyPaths?: string[];
}

// What a server sees of this computer: the system's programs and settings, and nothing else of the owner's.
const SYSTEM_FOLDERS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/opt"];
/** Never shown whole, though one folder or file inside them may be named. */
const TOO_WIDE = new Set(["/", "/home", "/mnt", "/media", "/srv", "/var", "/var/tmp", "/var/lib", "/root"]);

// The MCP sandbox. It starts from an empty root: the system folders, the program and the files and folders named in
// its arguments are there to read, the workspace is the only writable place, the owner's home is a tmpfs, and the
// listed programs are covered with an empty file. It is a separate function on purpose, so the run_command arguments
// never change.
export function mcpSandboxArgs(input: McpSandboxInput): string[] {
  const workspace = input.workspaceRoot;
  const home = input.home;
  const out = ["--die-with-parent", "--unshare-pid", "--new-session"];
  for (const folder of SYSTEM_FOLDERS) {
    if (isLink(folder)) out.push("--symlink", readlinkSync(folder), folder);
    else if (existsSync(folder)) out.push("--ro-bind", folder, folder);
  }
  out.push("--ro-bind-try", "/sys", "/sys", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/var/tmp");
  // /run holds sockets that lead back to this computer (the desktop's message bus, for one), so it starts empty.
  out.push("--tmpfs", "/run", "--symlink", "/run", "/var/run");
  const named = namedPaths(input);
  for (const [at, real] of named) out.push("--ro-bind", real, at);
  if (home !== "/" && home !== "") out.push("--tmpfs", home);
  // Faraday's mcp-servers folder, read-only, so programs in it run and nothing can change them. Only when it exists.
  const toolsDir = existingDir(input.serversDir);
  if (toolsDir !== null) out.push("--ro-bind", toolsDir, toolsDir);
  out.push("--bind", workspace, workspace, "--chdir", workspace);
  const shown = [...SYSTEM_FOLDERS, ...named.keys(), workspace, ...(toolsDir === null ? [] : [toolsDir])];
  // Under home or /tmp a path is already gone, unless a bind brought it back.
  const inside = (p: string) => shown.some((dir) => isUnder(p, dir)) && !(isUnder(p, home) && !isUnder(p, workspace) && !(toolsDir !== null && isUnder(p, toolsDir)));
  // A link is covered where it leads, which is what would be read.
  for (const file of input.hiddenFiles) {
    const real = realOf(file);
    if (inside(real)) out.push("--ro-bind", "/dev/null", real);
  }
  // Masks go after every bind.
  // Faraday's own key and records stay out of sight, also when a named folder holds them.
  out.push(...denyMaskArgs([...(input.denyPaths ?? []), ...(home ? signInPlaces(home) : []), ...dataDirs().flatMap(dataDirDenyPaths)], inside));
  out.push("--unshare-net");
  out.push("--", input.file, ...input.args);
  return out;
}

/** What the approved command names outside the system folders: its program, and each file or folder in its arguments.
 *  A script inside a package brings the package, so that its own modules load. Where it appears, then what it is. */
function namedPaths(input: McpSandboxInput): Map<string, string> {
  const found = new Map<string, string>();
  const home = realOf(input.home);
  for (const value of [input.file, ...input.args]) {
    const given = value.startsWith("--") && value.includes("=") ? value.slice(value.indexOf("=") + 1) : value;
    if (!isAbsolute(given) || !existsSync(given)) continue;
    const real = realOf(given);
    let show = real;
    if (statSync(real).isFile()) {
      let up = dirname(real);
      while (!TOO_WIDE.has(up) && !existsSync(join(up, "package.json"))) up = dirname(up);
      show = !TOO_WIDE.has(up) ? up : TOO_WIDE.has(dirname(real)) ? real : dirname(real);
    }
    // Home is hidden whatever is named in it, and so is any folder that holds it. The system folders are there already.
    if (TOO_WIDE.has(show) || isUnder(show, "/tmp") || isUnder(show, home) || isUnder(home, show) || SYSTEM_FOLDERS.some((dir) => isUnder(show, dir))) continue;
    found.set(show, show);
    // Named through a link: it is found under that name too.
    const path = resolve(given);
    if (path !== real) found.set(path, real);
  }
  return found;
}

// The MCP server's environment: its HOME is its workspace, so no default path points at the owner's home.
export function mcpEnv(workspaceRoot: string, passEnv: Record<string, string>): NodeJS.ProcessEnv {
  return minimalEnv(workspaceRoot, { ...passEnv, HOME: workspaceRoot });
}

function existingDir(path: string | undefined): string | null {
  if (path === undefined || path === "") return null;
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isUnder(path: string, dir: string): boolean {
  if (dir === "" || dir === "/") return false;
  return path === dir || path.startsWith(`${dir}/`);
}

function pickEnv(names: string[], passEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = passEnv[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

function wrapChild(child: ChildProcessWithoutNullStreams): McpProcess {
  // A write that races the child's exit is expected; the client already marks the server stopped.
  child.stdin.on("error", () => {});
  let exitCallbacks: Array<(code: number | null) => void> = [];
  let finished = false;
  const finish = (code: number | null): void => {
    if (finished) return;
    finished = true;
    for (const cb of exitCallbacks) cb(code);
    exitCallbacks = [];
  };
  child.on("exit", (code) => finish(code));
  child.on("error", () => finish(null));

  return {
    send(data: string): void {
      if (!finished && child.stdin.writable) child.stdin.write(data);
    },
    closeInput(): void {
      if (child.stdin.writable) child.stdin.end();
    },
    onStdout(cb): void {
      child.stdout.on("data", (chunk: Buffer) => cb(chunk));
    },
    onStderr(cb): void {
      child.stderr.on("data", (chunk: Buffer) => cb(chunk));
    },
    onExit(cb): void {
      if (finished) cb(null);
      else exitCallbacks.push(cb);
    },
    kill(): void {
      killGroup(child);
    },
  };
}

// The child leads its own process group (detached), so a negative pid signals the whole tree.
function killGroup(child: ChildProcessWithoutNullStreams): void {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}
