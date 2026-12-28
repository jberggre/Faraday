// A stand-in for Faraday's public repository, and small stand-in releases whose failures can be chosen. The update code
// itself is real: it downloads, unpacks, runs `npm ci` and the build, tries, stops, swaps and starts.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Flaws {
  install?: boolean;
  build?: boolean;
  crash?: boolean;
  /** Passes the trial and then will not start for real. */
  crashForReal?: boolean;
  /** Changes the owner's data and then will not start for real. */
  spoilData?: boolean;
  link?: boolean;
  wrongVersion?: string;
}

const DAEMON = (flaws: Flaws) => `
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const dir = process.env.FARADAY_HOME;
const real = process.env.FARADAY_TRIAL !== "1";
if (${Boolean(flaws.crash)} || (real && ${Boolean(flaws.crashForReal)})) process.exit(1);
if (real && ${Boolean(flaws.spoilData)}) {
  const db = new DatabaseSync(join(dir, "faraday.db"));
  db.exec("DELETE FROM sessions");
  db.close();
  process.exit(1);
}
writeFileSync(join(dir, "control.token"), "stand-in\\n", { mode: 0o600 });
const server = createServer((req, res) => {
  res.end(req.url === "/api/health" ? "{}" : "<title>Faraday</title>");
});
server.listen(Number(process.env.FARADAY_PORT), "127.0.0.1", () => {
  const port = server.address().port;
  writeFileSync(join(dir, "control.json"), JSON.stringify({ pid: process.pid, port, host: "127.0.0.1", url: "http://127.0.0.1:" + port + "/" }));
});
process.on("SIGTERM", () => {
  rmSync(join(dir, "control.json"), { force: true });
  process.exit(0);
});
`;

const BIN = `
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dir = process.env.FARADAY_HOME;
const control = () => { try { return JSON.parse(readFileSync(join(dir, "control.json"), "utf8")); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return !/\\) Z/.test(readFileSync("/proc/" + pid + "/stat", "utf8")); } catch { return false; } };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
if (process.argv[2] === "stop") {
  const now = control();
  if (now && alive(now.pid)) process.kill(now.pid, "SIGTERM");
  for (let i = 0; i < 50 && now && alive(now.pid); i++) await sleep(100);
  rmSync(join(dir, "control.json"), { force: true });
} else {
  rmSync(join(dir, "control.json"), { force: true });
  const child = spawn(process.execPath, [join(root, "apps/daemon/src/main.ts")], { detached: true, stdio: "ignore", env: process.env });
  let ended = false;
  child.once("exit", () => (ended = true));
  child.unref();
  for (let i = 0; i < 50 && !ended && !existsSync(join(dir, "control.json")); i++) await sleep(100);
  process.exit(existsSync(join(dir, "control.json")) ? 0 : 1);
}
`;

function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** Writes a stand-in release of `version` into `root`. */
export function writeRelease(root: string, version: string, flaws: Flaws = {}): void {
  const own = flaws.wrongVersion ?? version;
  put(root, "package.json", JSON.stringify({ name: "faraday", version: own, type: "module", engines: { node: ">=22.18" }, scripts: { "build:web": `node build.mjs` }, ...(flaws.install ? { dependencies: { "no-such-package": "1.0.0" } } : {}) }));
  // A lock file that does not match makes `npm ci` fail, as a damaged release would.
  const locked = { "": { name: "faraday", version: own } };
  put(root, "package-lock.json", JSON.stringify({ name: "faraday", version: own, lockfileVersion: 3, requires: true, packages: locked }));
  put(root, "build.mjs", flaws.build ? "process.exit(1);\n" : "process.exit(0);\n");
  put(root, "bin/faraday.mjs", BIN);
  put(root, "apps/daemon/src/main.ts", DAEMON(flaws));
  put(root, "NOTES.txt", `release ${version}\n`);
  if (flaws.link) symlinkSync("/etc/passwd", join(root, "way-out"));
}

export function makeData(dir: string): void {
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(join(dir, "config", "faraday.json"), '{"mine":true}');
  writeFileSync(join(dir, "config", "secrets.json"), "{}");
  const db = new DatabaseSync(join(dir, "faraday.db"));
  db.exec("CREATE TABLE sessions (id TEXT, title TEXT); CREATE TABLE runs (status TEXT); CREATE TABLE workspaces (path TEXT, removed_at INTEGER)");
  db.exec("INSERT INTO sessions VALUES ('s1', 'My chat')");
  db.close();
}

export function sql(dataDir: string, statement: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(join(dataDir, "faraday.db"));
  try {
    return db.prepare(statement).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

export interface Repo {
  releases: Array<{ tag_name: string; draft: boolean; prerelease: boolean; published_at: string; body: string }>;
  /** Tags whose download breaks off. */
  cut: Set<string>;
  down: number | null;
  asked: Array<{ path: string; headers: Record<string, string | string[] | undefined> }>;
  publish: (version: string, flaws?: Flaws, notes?: string) => void;
  /** A fetch that reaches this stand-in when asked for GitHub. */
  fetchImpl: typeof fetch;
  close: () => Promise<void>;
}

export async function standInRepo(): Promise<Repo> {
  const base = mkdtempSync(join(tmpdir(), "update-repo-"));
  const archives = new Map<string, Buffer>();
  const repo = { releases: [], cut: new Set<string>(), down: null, asked: [] } as unknown as Repo;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    repo.asked.push({ path: url.pathname, headers: req.headers });
    if (repo.down) return void res.writeHead(repo.down).end("no");
    if (url.pathname.endsWith("/releases")) return void res.end(JSON.stringify(repo.releases));
    const tag = /\/tarball\/(.+)$/.exec(url.pathname)?.[1];
    // GitHub sends a download on to another of its hosts.
    if (tag) return void res.writeHead(302, { location: `https://codeload.github.com/archive/${tag}` }).end();
    const wanted = /^\/archive\/(.+)$/.exec(url.pathname)?.[1] ?? "";
    const bytes = archives.get(wanted);
    if (!bytes) return void res.writeHead(404).end();
    res.end(repo.cut.has(wanted) ? bytes.subarray(0, bytes.length / 2) : bytes);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  repo.publish = (version, flaws = {}, notes = `Changes in ${version}`) => {
    const tag = `v${version}`;
    const top = join(base, tag, `Faraday-${version}`);
    writeRelease(top, version, flaws);
    const file = join(base, `${tag}.tar.gz`);
    spawnSync("tar", ["-czf", file, "-C", join(base, tag), `Faraday-${version}`]);
    archives.set(tag, readFileSync(file));
    repo.releases.push({ tag_name: tag, draft: false, prerelease: version.includes("-"), published_at: "2026-01-01T00:00:00Z", body: notes });
  };
  repo.fetchImpl = ((input: string, init: RequestInit) => {
    const url = new URL(input);
    return fetch(origin + url.pathname + url.search, init);
  }) as typeof fetch;
  repo.close = async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(base, { recursive: true, force: true });
  };
  return repo;
}

/** An installed copy of `version` with its data, ready to update. */
export function installed(version: string): { base: string; root: string; dataDir: string; env: NodeJS.ProcessEnv; remove: () => void } {
  const base = mkdtempSync(join(tmpdir(), "update-copy-"));
  const root = join(base, "Faraday");
  writeRelease(root, version);
  const dataDir = join(base, "data");
  makeData(dataDir);
  const env = { PATH: process.env.PATH, HOME: join(base, "home"), npm_config_offline: "true", npm_config_cache: join(base, "npm"), FARADAY_UPDATE_SETTLE_MS: "300" };
  return { base, root, dataDir, env, remove: () => rmSync(base, { recursive: true, force: true }) };
}

export { cpSync, existsSync };
