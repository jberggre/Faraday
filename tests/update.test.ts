import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { restoreData, safetyCopy } from "../scripts/update/data.mjs";
import { refusal } from "../scripts/update/folder.mjs";
import { answers, running, serviceOf, start } from "../scripts/update/process.mjs";
import { compareVersions, listReleases, newerThan } from "../scripts/update/source.mjs";
import { previousOf, runUpdate } from "../scripts/update/update.mjs";
import { installed, sql, standInRepo, type Flaws } from "./helpers/updateRepo.ts";

async function setup(t: test.TestContext, next: Flaws = {}) {
  const repo = await standInRepo();
  repo.publish("1.0.0");
  repo.publish("1.1.0", next);
  const copy = installed("1.0.0");
  const said: string[] = [];
  const ctx = { ...copy, fetchImpl: repo.fetchImpl, say: (text: string) => said.push(text), ask: async () => true, log: () => {}, pollMs: 50 };
  const stopIt = () => spawnSync(process.execPath, [join(copy.root, "bin/faraday.mjs"), "stop"], { env: { ...copy.env, FARADAY_HOME: copy.dataDir } });
  t.after(async () => {
    stopIt();
    await repo.close();
    copy.remove();
  });
  const startIt = async () => assert.equal(await start(copy.root, { port: 0 } as never, { dataDir: copy.dataDir, env: copy.env }), true);
  const version = () => JSON.parse(readFileSync(join(copy.root, "package.json"), "utf8")).version as string;
  const state = () => JSON.parse(readFileSync(join(copy.dataDir, "update/state.json"), "utf8")) as { phase: string; message: string };
  const run = (options: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => runUpdate({ ...ctx, ...extra }, { yes: true, ...options });
  const text = () => said.join("\n");
  /** Nothing was switched and nothing was left lying about. */
  const untouched = () => {
    assert.equal(version(), "1.0.0");
    assert.deepEqual(readdirSync(copy.base).filter((name) => name.startsWith("Faraday")), ["Faraday"]);
  };
  return { repo, copy, ctx, run, said, text, startIt, stopIt, version, state, untouched };
}

test("updates, shows what is new, keeps the old version and goes back and forth", async (t) => {
  const { repo, copy, run, text, startIt, version, state } = await setup(t);
  await startIt();
  const port = running(copy.dataDir)!.port;
  const folder = statSync(copy.root).ino;
  assert.equal(await run(), 0, text());
  assert.equal(version(), "1.1.0");
  assert.match(text(), /New in 1\.1\.0:\nChanges in 1\.1\.0/);
  assert.equal(statSync(copy.root).ino, folder, "a terminal open in the program folder sees the new version");
  assert.equal(await answers(copy.dataDir), true);
  assert.equal(running(copy.dataDir)!.port, port, "it is back on the same port");
  assert.equal(state().phase, "done");
  const copies = join(copy.dataDir, "backups/before-update");
  const made = join(copies, readdirSync(copies)[0]);
  assert.deepEqual(readdirSync(join(made, "config")), ["faraday.json"], "settings without sign-in keys");
  assert.deepEqual(readdirSync(copy.base).filter((name) => name.startsWith("Faraday")).sort(), ["Faraday", "Faraday.previous"]);

  sql(copy.dataDir, "INSERT INTO sessions VALUES ('s2', 'After the update')");
  assert.equal(await run({ back: true }), 0, text());
  assert.equal(version(), "1.0.0");
  assert.equal(await answers(copy.dataDir), true);
  assert.equal(sql(copy.dataDir, "SELECT * FROM sessions").length, 2, "newer chats are kept");
  assert.equal(await run({ back: true }), 0, text());
  assert.equal(version(), "1.1.0");

  repo.publish("1.2.0");
  assert.equal(await run(), 0, text());
  assert.equal(version(), "1.2.0");
  assert.equal(JSON.parse(readFileSync(join(previousOf(copy.root), "package.json"), "utf8")).version, "1.1.0");
});

test("going back can also put the chats from before the update back", async (t) => {
  const { copy, run, text, version } = await setup(t);
  assert.equal(await run(), 0, text());
  assert.match(text(), /It was not running, so it was not started/);
  assert.equal(running(copy.dataDir), null);
  sql(copy.dataDir, "INSERT INTO sessions VALUES ('s2', 'After the update')");
  assert.equal(await run({ back: true, restoreData: true }), 0, text());
  assert.equal(version(), "1.0.0");
  assert.equal(sql(copy.dataDir, "SELECT * FROM sessions").length, 1);
});

test("nothing happens without a yes, and nothing about the person is sent", async (t) => {
  const { repo, run, untouched } = await setup(t);
  assert.equal(await run({ yes: false }, { ask: async () => false }), 0);
  untouched();
  assert.deepEqual(repo.asked.map((a) => a.path), ["/repositories/1474959299/releases"], "only a look: nothing downloaded");
  const { headers } = repo.asked[0];
  assert.equal(headers["user-agent"], "faraday-update");
  assert.deepEqual([headers.authorization, headers.cookie, headers.referer], [undefined, undefined, undefined]);
});

const failures: Array<[string, Flaws, RegExp]> = [
  ["installing fails", { install: true }, /Installing the new version's parts failed/],
  ["building fails", { build: true }, /Building the new version's page failed/],
  ["the new version will not start", { crash: true }, /did not start and answer when tried/],
  ["the release holds a link", { link: true }, /holds a link/],
  ["the download is another version", { wrongVersion: "9.9.9" }, /is not Faraday 1\.1\.0/],
];
for (const [name, flaws, message] of failures) {
  test(`when ${name}, the old version keeps running`, async (t) => {
    const { copy, run, text, startIt, state, untouched } = await setup(t, flaws);
    await startIt();
    const before = running(copy.dataDir)!.pid;
    assert.equal(await run(), 1);
    assert.match(text(), message);
    assert.equal(state().phase, "failed");
    untouched();
    assert.equal(running(copy.dataDir)!.pid, before, "it was never stopped");
    assert.equal(await answers(copy.dataDir), true);
  });
}

for (const [name, flaws] of [["does not start after the switch", { crashForReal: true }], ["spoils the data and dies", { spoilData: true }]] as const) {
  test(`when the new version ${name}, the old one is put back with the chats`, async (t) => {
    const { copy, run, text, startIt, version } = await setup(t, flaws);
    await startIt();
    assert.equal(await run(), 1);
    assert.match(text(), /still on the one you had, and it is running/);
    assert.equal(version(), "1.0.0");
    assert.equal(await answers(copy.dataDir), true);
    assert.equal(sql(copy.dataDir, "SELECT * FROM sessions").length, 1);
    assert.equal(existsSync(previousOf(copy.root)), false);
  });
}

test("if a file can't be moved during the switch, everything goes back and Faraday runs", async (t) => {
  const { copy, run, text, startIt, version } = await setup(t);
  await startIt();
  // A folder of the same name already in the way makes one of the moves fail part way.
  const jam = () => {
    mkdirSync(join(previousOf(copy.root), "bin/in-the-way"), { recursive: true });
    writeFileSync(join(previousOf(copy.root), ".faraday-previous.json"), "{}");
  };
  assert.equal(await run({}, { beforeSwitch: jam }), 1);
  assert.match(text(), /could not be moved/);
  assert.equal(version(), "1.0.0");
  assert.equal(await answers(copy.dataDir), true);
  assert.equal(existsSync(join(copy.root, "apps/daemon/src/main.ts")), true);
});

test("no internet, a GitHub error and a broken download change nothing", async (t) => {
  const { repo, run, text, untouched } = await setup(t);
  assert.equal(await run({}, { fetchImpl: async () => Promise.reject(new TypeError("fetch failed")) }), 1);
  assert.match(text(), /Could not reach GitHub/);
  repo.down = 500;
  assert.equal(await run(), 1);
  assert.match(text(), /error \(500\)/);
  repo.down = 403;
  assert.equal(await run(), 1);
  assert.match(text(), /Try again in an hour/);
  repo.down = null;
  repo.cut.add("v1.1.0");
  assert.equal(await run(), 1);
  assert.match(text(), /damaged/);
  untouched();
});

test("a full disk, an update already under way and a folder that is not ours stop it", async (t) => {
  const { copy, run, text, untouched } = await setup(t);
  assert.equal(await run({}, { statfs: () => ({ bavail: 10, bsize: 4096 }) }), 1);
  assert.match(text(), /Not enough free disk space/);
  writeFileSync(`${copy.root}.update-lock`, String(process.pid));
  assert.equal(await run(), 1);
  assert.match(text(), /already under way/);
  writeFileSync(`${copy.root}.update-lock`, "999999999");
  mkdirSync(previousOf(copy.root));
  assert.equal(await run(), 1);
  assert.match(text(), /did not make/);
  assert.equal(existsSync(`${copy.root}.update-lock`), false);
});

test("changes in the program folder are listed, and saved aside only when asked", async (t) => {
  const { copy, run, text, version, untouched } = await setup(t);
  writeFileSync(join(copy.root, "NOTES.txt"), "mine\n");
  writeFileSync(join(copy.root, "extra.txt"), "also mine\n");
  assert.equal(await run(), 1);
  assert.match(text(), /added: extra\.txt\n {2}changed: NOTES\.txt/);
  untouched();
  assert.equal(await run({ setAside: true }), 0, text());
  assert.equal(version(), "1.1.0");
  const kept = join(copy.dataDir, "update", readdirSync(join(copy.dataDir, "update")).find((name) => name.startsWith("changes-"))!);
  assert.equal(readFileSync(join(kept, "NOTES.txt"), "utf8"), "mine\n");
  assert.equal(readFileSync(join(kept, "extra.txt"), "utf8"), "also mine\n");
});

test("it waits for a running job, and can be cancelled while it waits", async (t) => {
  const { copy, run, text, startIt, version, untouched } = await setup(t);
  await startIt();
  sql(copy.dataDir, "INSERT INTO runs VALUES ('running')");
  const cancelled = run();
  const waiting = async () => {
    for (let i = 0; i < 400 && !/Waiting for Faraday to finish: 1 chat turn/.test(text()); i++) await new Promise((done) => setTimeout(done, 50));
  };
  await waiting();
  assert.equal(version(), "1.0.0");
  writeFileSync(join(copy.dataDir, "update/cancel"), "");
  assert.equal(await cancelled, 1);
  assert.match(text(), /cancelled/);
  untouched();
  assert.equal(await run({ waitMinutes: 0 }), 1);
  assert.match(text(), /stayed busy/);
  const later = run();
  setTimeout(() => sql(copy.dataDir, "UPDATE runs SET status = 'done'"), 1500);
  assert.equal(await later, 0, text());
  assert.equal(version(), "1.1.0");
});

test("a project kept inside the program folder stops the update", async (t) => {
  const { copy, run, text, untouched } = await setup(t);
  sql(copy.dataDir, `INSERT INTO workspaces VALUES ('${copy.root}/my-work', NULL)`);
  assert.equal(await run(), 1);
  assert.match(text(), /inside the program folder/);
  untouched();
});

test("a copy installed another way, or that is not a published release, is left alone", async (t) => {
  const { copy, run, text, untouched, repo } = await setup(t);
  const home = copy.env.HOME!;
  assert.match(refusal({ root: join(home, ".local/share/faraday/app"), dataDir: join(home, ".local/share/faraday/v2"), env: copy.env })!, /installed another way/);
  mkdirSync(join(copy.root, ".git"));
  writeFileSync(join(copy.root, ".git/config"), '[remote "origin"]\n\turl = https://github.com/somebody/fork.git\n');
  assert.equal(await run(), 2);
  assert.match(text(), /other than Faraday's public repository/);
  writeFileSync(join(copy.root, ".git/config"), "[core]\n\tbare = false\n");
  assert.equal(await run(), 2);
  writeFileSync(join(copy.root, ".git/config"), '[remote "origin"]\n\turl = https://github.com/jberggre/Agent-Faraday.git\n');
  assert.equal(refusal({ root: copy.root, dataDir: copy.dataDir, env: copy.env }), null);
  repo.releases.shift();
  assert.equal(await run(), 1);
  assert.match(text(), /not a published release/);
  assert.equal(readFileSync(join(copy.root, "NOTES.txt"), "utf8"), "release 1.0.0\n");
  assert.equal(JSON.parse(readFileSync(join(copy.root, "package.json"), "utf8")).version, "1.0.0");
  void untouched;
});

test("a git checkout keeps its branches and history", async (t) => {
  const { copy, run, text, version } = await setup(t);
  const git = (...args: string[]) => spawnSync("git", ["-C", copy.root, "-c", "user.email=a@example.com", "-c", "user.name=a", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "release 1.0.0");
  git("branch", "my-idea");
  git("remote", "add", "origin", "https://github.com/jberggre/Faraday.git");
  // No network in the test: fetching the new tag fails, which only leaves git's status out of date.
  assert.equal(await run({}, { env: { ...copy.env, GIT_ALLOW_PROTOCOL: "none" } }), 0, text());
  assert.equal(version(), "1.1.0");
  assert.match(git("branch").stdout, /my-idea/);
  assert.match(git("log", "--oneline").stdout, /release 1\.0\.0/);
  assert.match(text(), /git status/);
});

test("a clone that is ahead of its release updates, and only uncommitted edits hold it up", async (t) => {
  const { copy, run, text, version } = await setup(t);
  const git = (...args: string[]) => spawnSync("git", ["-C", copy.root, "-c", "user.email=a@example.com", "-c", "user.name=a", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(copy.root, "NOTES.txt"), "newer than the release\n");
  git("add", "-A");
  git("commit", "-qm", "ahead");
  git("remote", "add", "origin", "https://github.com/jberggre/Faraday.git");
  writeFileSync(join(copy.root, "build.mjs"), "// mine\n");
  assert.equal(await run(), 1);
  assert.match(text(), /changed: build\.mjs/);
  assert.doesNotMatch(text(), /NOTES/);
  git("checkout", "-q", "build.mjs");
  assert.equal(await run({}, { env: { ...copy.env, GIT_ALLOW_PROTOCOL: "none" } }), 0, text());
  assert.equal(version(), "1.1.0");
  assert.match(git("log", "--oneline", "main").stdout, /ahead/);
});

test("only published releases from GitHub's own hosts are offered", async (t) => {
  const { repo } = await setup(t);
  repo.releases.push({ tag_name: "v3.0.0", draft: true, prerelease: false, published_at: "2026-01-01", body: "" });
  repo.releases.push({ tag_name: "nightly", draft: false, prerelease: false, published_at: "2026-01-01", body: "" });
  repo.releases.push({ tag_name: "v1.2.0-beta.1", draft: false, prerelease: true, published_at: "2026-01-01", body: "\u001b[2Jsneaky\r\nline" });
  const all = await listReleases({ fetchImpl: repo.fetchImpl });
  assert.deepEqual(all.map((r) => r.version), ["1.2.0-beta.1", "1.1.0", "1.0.0"]);
  assert.equal(all[0].notes, "[2Jsneaky\nline");
  assert.deepEqual(newerThan(all, "1.0.0").map((r) => r.version), ["1.1.0"], "a finished version is not offered betas");
  assert.deepEqual(newerThan(all, "1.1.0-beta.1").map((r) => r.version), ["1.2.0-beta.1", "1.1.0"]);
  assert.ok(compareVersions("2.0.0-beta.2", "2.0.0-beta.10") < 0 && compareVersions("2.0.0", "2.0.0-rc.1") > 0);
  for (const location of ["http://api.github.com/x", "https://evil.example/x"]) {
    await assert.rejects(listReleases({ fetchImpl: (async () => new Response(null, { status: 302, headers: { location } })) as typeof fetch }), /Refused to fetch/);
  }
});

test("systemd is used only for a service whose own process Faraday is", () => {
  const read = () => "0::/user.slice/user-1000.slice/user@1000/app.slice/faraday-app.service\n";
  const main = (pid: number) => () => ({ status: 0, stdout: `${pid}\n` });
  assert.equal(serviceOf(42, { read, systemctl: main(42) }), "faraday-app.service");
  assert.equal(serviceOf(42, { read, systemctl: main(7) }), null, "a terminal's service that merely holds Faraday is never stopped");
  assert.equal(serviceOf(42, { read: () => "0::/user.slice/session-2.scope\n", systemctl: main(42) }), null);
});

test("later attempts do not prune the copy that going back is about to restore", async (t) => {
  const { repo, copy, run, text, startIt, version } = await setup(t);
  await startIt();
  assert.equal(await run(), 0, text());
  sql(copy.dataDir, "INSERT INTO sessions VALUES ('s2', 'After the update')");
  repo.publish("1.2.0", { crashForReal: true });
  assert.equal(await run(), 1, text());
  assert.equal(await run({ back: true, restoreData: true }), 0, text());
  assert.equal(version(), "1.0.0");
  assert.equal(sql(copy.dataDir, "SELECT * FROM sessions").length, 1, "the chats from before the update are back");
});

test("a copy that cannot be put back leaves the chats where they are", (t) => {
  const copy = installed("1.0.0");
  t.after(copy.remove);
  const broken = join(copy.base, "broken-copy");
  mkdirSync(join(broken, "faraday.db"), { recursive: true });
  assert.throws(() => restoreData(copy.dataDir, broken));
  assert.equal(sql(copy.dataDir, "SELECT * FROM sessions").length, 1);
  assert.throws(() => restoreData(copy.dataDir, join(copy.base, "not-there")), /gone/);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} while a version is tried removes the copy of the chats`, async (t) => {
    const copy = installed("1.0.0");
    const temp = mkdtempSync(join(tmpdir(), "update-signal-"));
    t.after(() => {
      copy.remove();
      rmSync(temp, { recursive: true, force: true });
    });
    // A stand-in that starts and never answers, so the trial is still under way when the signal comes.
    writeFileSync(join(copy.root, "apps/daemon/src/main.ts"), `console.log("trying " + process.pid);\nsetInterval(() => {}, 1000);\n`);
    const source = fileURLToPath(new URL("../scripts/update/process.mjs", import.meta.url));
    const script = `import { trial } from ${JSON.stringify(source)};\nawait trial(${JSON.stringify(copy.root)}, { dataDir: ${JSON.stringify(copy.dataDir)}, env: {}, log: (text) => process.stdout.write(text) });\n`;
    const updater = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: process.env.PATH, TMPDIR: temp }, stdio: ["ignore", "pipe", "ignore"] });
    const ended = new Promise((done) => updater.once("exit", done));
    const daemon = await new Promise<number>((done) => updater.stdout.on("data", (chunk) => {
      const pid = /trying (\d+)/.exec(String(chunk))?.[1];
      if (pid) done(Number(pid));
    }));
    updater.kill(signal);
    await ended;
    const alive = () => {
      try {
        return !/\) Z/.test(readFileSync(`/proc/${daemon}/stat`, "utf8"));
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 100 && alive(); i++) await new Promise((done) => setTimeout(done, 50));
    const left = alive();
    if (left) process.kill(daemon, "SIGKILL");
    assert.equal(left, false, "the tried version was stopped");
    assert.deepEqual(readdirSync(temp), []);
  });
}

test("going back with a copy that cannot be read changes nothing and Faraday keeps running", async (t) => {
  const { copy, run, text, startIt, version } = await setup(t);
  await startIt();
  assert.equal(await run(), 0, text());
  const made = JSON.parse(readFileSync(join(previousOf(copy.root), ".faraday-previous.json"), "utf8")).copy as string;
  rmSync(join(made, "faraday.db"));
  mkdirSync(join(made, "faraday.db"));
  assert.equal(await run({ back: true, restoreData: true }), 1, text());
  assert.match(text(), /could not be put back/);
  assert.equal(version(), "1.1.0");
  assert.equal(await answers(copy.dataDir), true);
  assert.equal(sql(copy.dataDir, "SELECT * FROM sessions").length, 1);
  assert.equal(await run({ back: true }), 0, text());
  assert.equal(version(), "1.0.0");
});

test("putting an old copy back does not let a removed phone in again", (t) => {
  const copy = installed("1.0.0");
  t.after(copy.remove);
  const phone = (revoked: boolean) => JSON.stringify([{ id: "device_local_browser", revoked: false }, { id: "device_phone", revoked }]);
  const set = (key: string, value: string) => sql(copy.dataDir, `INSERT INTO meta VALUES ('${key}', '${value}') ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const read = (key: string) => JSON.parse(String((sql(copy.dataDir, `SELECT value FROM meta WHERE key = '${key}'`)[0] as { value: string }).value));
  sql(copy.dataDir, "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  set("devices", phone(false));
  set("phone_access", JSON.stringify({ enabled: true, host: "pc.tail.ts.net" }));
  const before = safetyCopy(copy.dataDir, "1.0.0");
  set("devices", phone(true));
  set("phone_access", JSON.stringify({ enabled: false, host: "pc.tail.ts.net" }));
  restoreData(copy.dataDir, before);
  assert.deepEqual(read("devices").map((d: { revoked: boolean }) => d.revoked), [false, true]);
  assert.equal(read("phone_access").enabled, false);
});
