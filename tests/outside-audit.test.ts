// Fixes from an outside review: ports a shut-in program may open here, the key in addresses, what plugins can read,
// a socket left behind, and damaged copies of the keys file.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, chmodSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loopbackPorts, openWayOut } from "../apps/sys/src/wayOut.ts";
import { mcpSandboxArgs, spawnMcpProcess } from "../apps/sys/src/mcpProcess.ts";
import { dataDirDenyPaths, probeSandbox, spawnCommand } from "../apps/sys/src/index.ts";
import { approvalFacts } from "../packages/kernel/src/mcpPolicy.ts";
import { SecretStore } from "../packages/kernel/src/secrets/secretStore.ts";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { tempDir } from "./helpers.ts";

const PROOF = await probeSandbox();
const SKIP = PROOF.proven ? false : "bubblewrap is not proven on this machine";
type T = { after(fn: () => unknown): void };

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
const answers = (port: number) =>
  new Promise<boolean>((done) => {
    const socket = connect(port, "127.0.0.1", () => (socket.destroy(), done(true)));
    socket.on("error", () => done(false));
  });

/** Stands where the relay inside the sandbox stands, and names the ports "the program" listens on. */
async function relay(t: T, options: Parameters<typeof openWayOut>[0], ports: number[]) {
  const way = openWayOut({ inbound: true, ...options });
  const control = connect(join(way.args[1], "in.sock"));
  t.after(() => (control.destroy(), way.close()));
  let said = "";
  control.on("data", (chunk) => (said += chunk));
  control.on("error", () => {});
  await new Promise((done) => control.once("connect", done));
  control.write(`ctl\nports ${ports.join(",")}\n`);
  await wait(150);
  return { said: () => said };
}

test("a port that a model engine or Faraday uses is not opened for a sandboxed program", async (t) => {
  const engine = await freePort();
  const own = await freePort();
  const out = await relay(t, { keep: [engine] }, [engine, own]);
  assert.equal(await answers(engine), false);
  assert.equal(await answers(own), true);
  assert.match(out.said(), new RegExp(`^kept ${engine}$`, "m"));
});

test("Ollama's and ComfyUI's usual ports are kept without being named", async (t) => {
  const out = await relay(t, {}, [11434, 8188, 3210]);
  for (const port of [11434, 8188, 3210]) assert.match(out.said(), new RegExp(`^kept ${port}$`, "m"));
});

test("a caller the program never answers is dropped, and only so many wait", async (t) => {
  const port = await freePort();
  await relay(t, { waitMs: 300 }, [port]);
  const callers = Array.from({ length: 80 }, () => {
    const socket = connect(port, "127.0.0.1");
    const state = { socket, closed: false };
    socket.on("error", () => {});
    socket.on("close", () => (state.closed = true));
    socket.resume();
    return state;
  });
  t.after(() => callers.forEach((c) => c.socket.destroy()));
  await wait(150);
  assert.equal(callers.filter((c) => c.closed).length, 16);
  await wait(500);
  assert.equal(callers.filter((c) => c.closed).length, 80);
});

test("the key is read from an address only by the event stream, and the page needs no inline script", async (t) => {
  const tmp = tempDir();
  const web = join(tmp.dir, "web");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "<html><head></head><body></body></html>");
  const app = await createFaradayServer({ dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "the-key", webDist: web });
  t.after(async () => {
    const closed = app.close();
    app.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
  });
  assert.equal((await fetch(`${app.url}api/config?token=the-key`)).status, 401);
  assert.equal((await fetch(`${app.url}api/config`, { headers: { authorization: "Bearer the-key" } })).status, 200);
  assert.equal((await fetch(`${app.url}api/config`, { headers: { authorization: "Bearer the-kez" } })).status, 401);
  const stop = new AbortController();
  assert.equal((await fetch(`${app.url}api/events?token=the-key`, { signal: stop.signal })).status, 200);
  stop.abort();
  const page = await fetch(app.url);
  assert.doesNotMatch(await page.text(), /<script/);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self';/);
});

function sandboxRun(t: T, script: (dir: string) => string, extra: Partial<Parameters<typeof mcpSandboxArgs>[0]> = {}) {
  const dir = mkdtempSync(join("/var/tmp", "faraday-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "ws"));
  mkdirSync(join(dir, "home"));
  writeFileSync(join(dir, "canary.txt"), "CANARY");
  return spawnSync("/usr/bin/bwrap", mcpSandboxArgs({ workspaceRoot: join(dir, "ws"), home: join(dir, "home"), file: "/bin/sh", args: ["-c", script(dir)], network: false, hiddenFiles: [], ...extra }), { encoding: "utf8" });
}

test("a plugin cannot read a file it was not given, on another disk or in a shared folder", { skip: SKIP }, (t) => {
  const run = sandboxRun(t, (dir) => `cat ${dir}/canary.txt; echo done; ls /srv /mnt /var 2>/dev/null`);
  assert.match(run.stdout, /done/, run.stderr);
  assert.doesNotMatch(run.stdout, /CANARY/);
});

test("a plugin's own script, its package and a folder named to it are there to read, and nothing can change them", { skip: SKIP }, (t) => {
  const dir = mkdtempSync(join("/var/tmp", "faraday-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const at of ["pkg/dist", "pkg/node_modules/dep", "data", "ws", "home"]) mkdirSync(join(dir, at), { recursive: true });
  writeFileSync(join(dir, "pkg/package.json"), "{}");
  writeFileSync(join(dir, "pkg/node_modules/dep/index.js"), "module.exports = 'dep-loaded';");
  writeFileSync(join(dir, "data/note.txt"), "named-folder");
  writeFileSync(join(dir, "pkg/dist/server.js"), `console.log(require("dep"), require("fs").readFileSync(process.argv[2] + "/note.txt", "utf8"));
try { require("fs").writeFileSync(__filename, ""); console.log("CHANGED"); } catch {}`);
  const run = spawnSync("/usr/bin/bwrap", mcpSandboxArgs({ workspaceRoot: join(dir, "ws"), home: join(dir, "home"), file: process.execPath, args: [join(dir, "pkg/dist/server.js"), join(dir, "data")], network: false, hiddenFiles: [] }), { encoding: "utf8" });
  assert.equal(run.stdout.trim(), "dep-loaded named-folder", run.stderr);
});

test("a hidden program named by a link is hidden where it really is", { skip: SKIP }, (t) => {
  const dir = mkdtempSync(join("/var/tmp", "faraday-hidden-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "ws"));
  writeFileSync(join(dir, "ws/real"), "PROGRAM");
  symlinkSync(join(dir, "ws/real"), join(dir, "link"));
  const run = spawnSync("/usr/bin/bwrap", mcpSandboxArgs({ workspaceRoot: join(dir, "ws"), home: join(dir, "home"), file: "/bin/sh", args: ["-c", `echo start; cat ${dir}/ws/real`], network: false, hiddenFiles: [join(dir, "link")] }), { encoding: "utf8" });
  assert.match(run.stdout, /start/, run.stderr);
  assert.doesNotMatch(run.stdout, /PROGRAM/);
});

const wayFolders = () => readdirSync(tmpdir()).filter((name) => name.startsWith("faraday-way-"));

test("a program that cannot be started leaves no way out behind", { skip: SKIP }, async (t) => {
  const dir = mkdtempSync(join("/var/tmp", "faraday-nostart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = wayFolders();
  const spec = { command: process.execPath, args: ["bad\0argument"], envNames: [] };
  assert.throws(() => spawnMcpProcess(spec, { workspaceRoot: dir, passEnv: {}, proof: PROOF, network: true, approvedHash: approvalFacts({ ...spec, network: true }).hash }), /null bytes/);
  await assert.rejects(spawnCommand({ workspaceRoot: dir, command: "bad\0command", network: true }), /null bytes/);
  assert.deepEqual(wayFolders(), before);
});

test("damaged copies of the keys file are locked down, and old ones do not pile up", (t) => {
  const tmp = tempDir();
  t.after(() => tmp.cleanup());
  const copies = () => readdirSync(tmp.dir).filter((name) => name.startsWith("secrets.json.corrupt-"));
  const damage = (text: string) => {
    writeFileSync(join(tmp.dir, "secrets.json"), text);
    chmodSync(join(tmp.dir, "secrets.json"), 0o644);
    assert.deepEqual(new SecretStore(tmp.dir).ids(), []);
  };
  damage("{first");
  damage("{second");
  assert.equal(copies().length, 1);
  assert.equal(readFileSync(join(tmp.dir, copies()[0]), "utf8"), "{second");
  assert.equal(statSync(join(tmp.dir, copies()[0])).mode & 0o777, 0o600);
  const old = new Date(Date.now() - 31 * 86_400_000);
  const stale = join(tmp.dir, "secrets.json.corrupt-1");
  writeFileSync(stale, "{stale");
  for (const name of copies()) if (name !== "secrets.json.corrupt-1") rmSync(join(tmp.dir, name));
  utimesSync(stale, old, old);
  new SecretStore(tmp.dir).ids();
  assert.equal(existsSync(stale), false);
});

test("damaged and half-written copies of the keys file are hidden from sandboxes like the file itself", (t) => {
  const tmp = tempDir();
  t.after(() => tmp.cleanup());
  for (const name of ["secrets.json.corrupt-12", "secrets.json.tmp"]) writeFileSync(join(tmp.dir, name), "{");
  const denied = dataDirDenyPaths(tmp.dir);
  for (const name of ["secrets.json", "secrets.json.corrupt-12", "secrets.json.tmp"]) assert.ok(denied.includes(join(tmp.dir, name)), name);
});

test("the ports the settings name on this computer are found", () => {
  const settings = { a: "http://127.0.0.1:8080/v1", b: { c: "http://localhost:9001" }, d: "https://api.example.com:443" };
  assert.deepEqual(loopbackPorts(settings), [8080, 9001]);
});

test("a folder named to a plugin does not show it Faraday's keys inside", { skip: SKIP }, (t) => {
  const dir = mkdtempSync(join("/var/tmp", "faraday-held-"));
  const before = process.env.FARADAY_HOME;
  t.after(() => {
    if (before === undefined) delete process.env.FARADAY_HOME;
    else process.env.FARADAY_HOME = before;
    rmSync(dir, { recursive: true, force: true });
  });
  for (const at of ["ws", "named/data"]) mkdirSync(join(dir, at), { recursive: true });
  writeFileSync(join(dir, "named/data/secrets.json"), "KEYS");
  writeFileSync(join(dir, "named/note.txt"), "note");
  process.env.FARADAY_HOME = join(dir, "named/data");
  const run = spawnSync("/usr/bin/bwrap", mcpSandboxArgs({ workspaceRoot: join(dir, "ws"), home: join(dir, "home"), file: "/bin/cat", args: [join(dir, "named/note.txt"), join(dir, "named"), join(dir, "named/data/secrets.json")], network: false, hiddenFiles: [] }), { encoding: "utf8" });
  assert.match(run.stdout, /note/, run.stderr);
  assert.doesNotMatch(run.stdout, /KEYS/);
});
