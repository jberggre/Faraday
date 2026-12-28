// Installing and building a new copy, trying it, and stopping and starting the Faraday that is running.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyData } from "./data.mjs";
import { readJson, versionOf } from "./folder.mjs";
import { UpdateError } from "./source.mjs";

const NODE_ARGS = ["--disable-warning=ExperimentalWarning"];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Runs a command to its end, keeping what it says for the log. */
export function run(command, args, { cwd, env, log, timeoutMs = 20 * 60_000 }) {
  return new Promise((done) => {
    let output = "";
    const keep = (chunk) => {
      output = (output + chunk).slice(-20_000);
      log?.(String(chunk));
    };
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (error) => done({ ok: false, output: error.message }));
    child.on("close", (code) => done({ ok: code === 0, output }));
  });
}

function npm(env) {
  const beside = join(dirname(process.execPath), "npm");
  return existsSync(beside) ? beside : env.npm_execpath_bin || "npm";
}

/** `npm ci` and the web page build, inside the new copy. The old copy is not touched. */
export async function install(folder, { env, log }) {
  const needs = /(\d+)\.(\d+)/.exec(readJson(join(folder, "package.json"))?.engines?.node ?? "");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (needs && (major < Number(needs[1]) || (major === Number(needs[1]) && minor < Number(needs[2])))) {
    throw new UpdateError(`The new version needs Node.js ${needs[1]}.${needs[2]} or newer, and this computer runs ${process.versions.node}. Update Node.js first.`);
  }
  const path = `${dirname(process.execPath)}:${env.PATH ?? "/usr/bin:/bin"}`;
  const clean = { ...env, PATH: path };
  delete clean.NODE_ENV;
  const why = (output) => (/ENOSPC/.test(output) ? "The disk is full." : /ENOTFOUND|EAI_AGAIN|ECONNRE|ETIMEDOUT|ENETUNREACH/.test(output) ? "The internet connection failed." : "");
  const installed = await run(npm(env), ["ci", "--include=dev", "--no-audit", "--no-fund"], { cwd: folder, env: clean, log });
  if (!installed.ok) throw new UpdateError(`Installing the new version's parts failed. ${why(installed.output)}`.trim());
  const built = await run(npm(env), ["run", "build:web"], { cwd: folder, env: clean, log });
  if (!built.ok) throw new UpdateError(`Building the new version's page failed. ${why(built.output)}`.trim());
}

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

/** True when the Faraday that uses `dataDir` answers with its key and serves its page. */
export async function answers(dataDir, { pid, tries = 1 } = {}) {
  for (let i = 0; i < tries; i++) {
    const control = readJson(join(dataDir, "control.json"));
    if (control?.url && (pid === undefined || control.pid === pid)) {
      try {
        const token = readFileSync(join(dataDir, "control.token"), "utf8").trim();
        const health = await fetch(new URL("api/health", control.url), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
        const page = await fetch(control.url, { signal: AbortSignal.timeout(5000) });
        if (health.ok && page.ok && (await page.text()).includes("<title>Faraday")) return true;
      } catch {
        // Not yet.
      }
    }
    if (i + 1 < tries) await sleep(500);
  }
  return false;
}

/** Starts the new copy on a throwaway copy of the data, with the STOP switch on and nothing that acts by itself. */
export async function trial(folder, { dataDir, env, log }) {
  const scratch = mkdtempSync(join(tmpdir(), "faraday-update-trial-"));
  const home = join(scratch, "data");
  let child;
  // Ctrl+C or a shutdown part way must not leave a copy of the chats lying in the temporary folder.
  const stopped = (signal) => {
    child?.kill("SIGKILL");
    rmSync(scratch, { recursive: true, force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, stopped);
  try {
    mkdirSync(home, { mode: 0o700 });
    copyData(dataDir, home);
    writeFileSync(join(home, "STOP"), "Trying a new version.\n");
    const port = await freePort();
    child = spawn(process.execPath, [...NODE_ARGS, join(folder, "apps/daemon/src/main.ts")], {
      cwd: folder,
      env: { ...env, FARADAY_TRIAL: "1", FARADAY_HOME: home, FARADAY_WORK_DIR: join(scratch, "work"), FARADAY_PORT: String(port), FARADAY_HOST: "127.0.0.1", FARADAY_NO_OPEN: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => log?.(String(chunk)));
    child.stderr.on("data", (chunk) => log?.(String(chunk)));
    let ended = false;
    child.once("exit", () => (ended = true));
    child.once("error", () => (ended = true));
    for (let i = 0; i < 120 && !ended; i++) {
      if (await answers(home, { pid: child.pid })) return;
      await sleep(500);
    }
    throw new UpdateError("The new version did not start and answer when tried beside this one.");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((done) => child.once("exit", done));
      child.kill("SIGTERM");
      const forced = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await gone;
      clearTimeout(forced);
    }
    rmSync(scratch, { recursive: true, force: true });
    for (const signal of signals) process.off(signal, stopped);
  }
}

export function environOf(pid) {
  try {
    const pairs = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter((pair) => pair.startsWith("FARADAY_"));
    return Object.fromEntries(pairs.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
  } catch {
    return {};
  }
}

/** The user service whose main process is `pid`, or null. A service that only holds it (a terminal's) does not count. */
export function serviceOf(pid, { read = readFileSync, systemctl = spawnSync } = {}) {
  let cgroup;
  try {
    cgroup = String(read(`/proc/${pid}/cgroup`, "utf8"));
  } catch {
    return null;
  }
  const unit = /\/([^/\n]+\.service)\s*$/m.exec(cgroup)?.[1];
  if (!unit || /^user@\d+\.service$/.test(unit)) return null;
  const shown = systemctl("systemctl", ["--user", "show", "--property=MainPID", "--value", unit], { encoding: "utf8", timeout: 15_000 });
  return shown.status === 0 && Number(shown.stdout.trim()) === pid ? unit : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The running Faraday, or null. */
export function running(dataDir) {
  const control = readJson(join(dataDir, "control.json"));
  if (!control?.pid || !alive(control.pid)) return null;
  try {
    if (!/apps\/daemon\/src\/main/.test(readFileSync(`/proc/${control.pid}/cmdline`, "utf8"))) return null;
  } catch {
    return null;
  }
  return { pid: control.pid, port: control.port, host: control.host, unit: serviceOf(control.pid), environment: environOf(control.pid) };
}

/** Stops it, the way it was started. */
export async function stop(root, was, { dataDir, env, log }) {
  const result = was.unit
    ? await run("systemctl", ["--user", "stop", was.unit], { env, log, timeoutMs: 60_000 })
    : await run(process.execPath, [join(root, "bin", "faraday.mjs"), "stop"], { env: { ...env, FARADAY_HOME: dataDir }, log, timeoutMs: 60_000 });
  if (!result.ok || running(dataDir)) throw new UpdateError("Faraday would not stop.");
}

/** Starts it again and waits until it answers. */
export async function start(root, was, { dataDir, env, log }) {
  if (was.unit) {
    await run("systemctl", ["--user", "reset-failed", was.unit], { env, timeoutMs: 30_000 });
    if (!(await run("systemctl", ["--user", "start", was.unit], { env, log, timeoutMs: 60_000 })).ok) return false;
  } else {
    const settings = { ...env, ...was.environment, FARADAY_HOME: dataDir, FARADAY_PORT: String(was.port), FARADAY_HOST: was.host ?? "127.0.0.1", FARADAY_NO_OPEN: "1" };
    if (!(await run(process.execPath, [join(root, "bin", "faraday.mjs"), "start", "--no-open"], { env: settings, log, timeoutMs: 120_000 })).ok) return false;
  }
  if (!(await answers(dataDir, { tries: 60 }))) return false;
  // Still there a moment later: a version that falls over right after starting is not running.
  await sleep(Number(env.FARADAY_UPDATE_SETTLE_MS ?? 3000));
  return answers(dataDir);
}

export { versionOf };
