import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { afterCommand, beforeCommand, finishJob, looksThrowaway, scratchDir, startJob, strayRefusal } from "../packages/kernel/src/workFolder.ts";
import { createFakeServer } from "./helpers/fakeServer.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";

function box(t: TestContext) {
  const tmp = tempDir("faraday-tidy-");
  t.after(tmp.cleanup);
  return tmp.dir;
}

/** Runs `work` the way a command does: looked at before and after. */
function command(data: string, work: (dir: string) => void): string {
  const dir = scratchDir(data, "sess_1");
  beforeCommand(data, "sess_1");
  work(dir);
  afterCommand(data, "sess_1");
  return dir;
}

test("what a job's commands made in its scratch folder is removed, and the folder with it", (t) => {
  const data = box(t);
  const dir = command(data, (d) => {
    mkdirSync(join(d, "copy", "deep"), { recursive: true });
    writeFileSync(join(d, "copy", "deep", "a.txt"), "a");
  });
  assert.equal(dir, join(data, "work", "sess_1"));
  finishJob(data, "sess_1");
  assert.deepEqual(readdirSync(join(data, "work")), []);
});

test("files Faraday cannot prove it made, or that changed since, stay", (t) => {
  const data = box(t);
  const old = join(data, "old.db");
  writeFileSync(old, "the owner's");
  utimesSync(old, new Date(2020, 0, 1), new Date(2020, 0, 1));
  const dir = command(data, (d) => {
    writeFileSync(join(d, "edited.txt"), "a");
    writeFileSync(join(d, "made.txt"), "a");
    renameSync(old, join(d, "old.db"));
    mkdirSync(join(d, "clone", ".git"), { recursive: true });
    writeFileSync(join(d, "clone", "unsaved.ts"), "a");
  });
  writeFileSync(join(dir, "edited.txt"), "changed by someone else");
  writeFileSync(join(dir, "owners.txt"), "put here by hand");
  // A later command must not make them Faraday's own.
  command(data, () => {});
  finishJob(data, "sess_1");
  assert.deepEqual(readdirSync(dir).sort(), ["clone", "edited.txt", "old.db", "owners.txt"]);
  assert.ok(existsSync(join(dir, "clone", "unsaved.ts")));
});

test("a link never leads deletion outside the work folder", (t) => {
  const data = box(t);
  const outside = join(data, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep");
  const dir = command(data, (d) => {
    symlinkSync(outside, join(d, "link"));
    mkdirSync(join(d, "sub"));
    writeFileSync(join(d, "sub", "keep.txt"), "made");
  });
  // Swapped for a link after it was recorded.
  rmSync(join(dir, "sub"), { recursive: true });
  symlinkSync(outside, join(dir, "sub"));
  finishJob(data, "sess_1");
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep");
});

test("a folder Faraday did not make, or that was replaced, is never emptied", (t) => {
  const data = box(t);
  mkdirSync(join(data, "work", "sess_2"), { recursive: true });
  writeFileSync(join(data, "work", "sess_2", "mine.txt"), "x");
  assert.throws(() => scratchDir(data, "sess_2"), /not made by Faraday/);
  finishJob(data, "sess_2");
  assert.ok(existsSync(join(data, "work", "sess_2", "mine.txt")));

  const dir = command(data, (d) => writeFileSync(join(d, "a.txt"), "a"));
  renameSync(dir, join(data, "moved"));
  mkdirSync(dir);
  renameSync(join(data, "moved", "a.txt"), join(dir, "a.txt"));
  finishJob(data, "sess_1");
  assert.ok(existsSync(join(dir, "a.txt")));
  assert.throws(() => scratchDir(data, "../x"), /name/);
});

test("the finishing check names stray files, branches and worktrees the job left, and deletes none", (t) => {
  const data = box(t);
  const project = join(data, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: project, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(project, "old.bak"), "was here before");
  git("add", ".");
  git("commit", "-qm", "one");
  startJob(data, "sess_1", project);
  git("branch", "fix/try-2");
  git("worktree", "add", "-q", join(data, "wt"), "-b", "side");
  mkdirSync(join(project, "test-copy"));
  writeFileSync(join(project, "notes.tmp"), "x");
  writeFileSync(join(project, "README.md"), "wanted");
  // A second attempt at the same job keeps the first look.
  startJob(data, "sess_1", project);
  const note = finishJob(data, "sess_1");
  for (const name of ["test-copy", "notes.tmp", "fix/try-2", "side", "wt"]) assert.match(note, new RegExp(name));
  assert.doesNotMatch(note, /README|old\.bak|\bmain\b/);
  assert.ok(existsSync(join(project, "test-copy")) && existsSync(join(project, "notes.tmp")));
  assert.equal(finishJob(data, "sess_1"), "");
});

test("in a project that is the Desktop, every new folder is reported", (t) => {
  const home = box(t);
  const desktop = join(home, "Desktop");
  mkdirSync(desktop);
  startJob(home, "sess_1", desktop);
  mkdirSync(join(desktop, "nativity-build"));
  writeFileSync(join(desktop, "letter.txt"), "x");
  const note = finishJob(home, "sess_1", home);
  assert.match(note, /nativity-build/);
  assert.doesNotMatch(note, /letter/);
});

test("a scratch folder that cannot be used does not stop commands or the job", async (t) => {
  const env = await job(t, [shell('echo "in-$TMPDIR"'), { text: "Finished." }]);
  mkdirSync(env.scratch, { recursive: true });
  writeFileSync(join(env.scratch, "mine.txt"), "x");
  assert.equal((await env.run()).status, "done");
  assert.match(env.outputs()[0], /in-\/tmp$/m);
  assert.ok(existsSync(join(env.scratch, "mine.txt")));
});

test("names that look thrown away", () => {
  for (const name of ["tmp", "temp2", "scratch-x", "test-copy", "test_build", "project-copy", "app.bak", "main.py~", "build-2", "old.orig"]) assert.ok(looksThrowaway(name), name);
  for (const name of ["src", "tests", "templates", "test_calc.py", "build", "debug.ts", "README.md", "deep-copy.ts", "temperature.py"]) assert.ok(!looksThrowaway(name), name);
});

test("no new folder straight in the home folder or on the Desktop, and no scratch in a project's top level", (t) => {
  const home = box(t);
  const desktop = join(home, "Desktop");
  const project = join(home, "code", "app");
  mkdirSync(join(desktop, "Photos"), { recursive: true });
  mkdirSync(project, { recursive: true });
  const no = (path: string, words = "") => strayRefusal(path, project, words, home);
  assert.match(no(join(desktop, "nativity-build", "a.scad")) ?? "", /TMPDIR/);
  assert.ok(no(join(home, "my-work", "deep", "a.txt")));
  assert.ok(no(join(desktop, "scratch.txt")));
  assert.ok(no(join(project, "test-copy", "a.ts")));
  assert.equal(no(join(desktop, "Trip", "plan.txt"), "make a Trip folder on my Desktop"), null);
  assert.equal(no(join(desktop, "Photos", "list.txt")), null);
  assert.equal(no(join(desktop, "report.pdf")), null);
  assert.equal(no(join(project, "src", "a.ts")), null);
  // A short name is not "named" just because its letters turn up in the request.
  assert.ok(no(join(desktop, "ab", "x"), "make a table"));
});

type Reply = { text?: string; calls?: Array<{ name: string; arguments: Record<string, unknown> }> };
const shell = (cmd: string): Reply => ({ calls: [{ name: "run_command", arguments: { command: cmd } }] });

async function job(t: TestContext, replies: Reply[]) {
  const demo = process.env.FARADAY_FORCE_DEMO;
  delete process.env.FARADAY_FORCE_DEMO;
  let asked = 0;
  const server = createFakeServer(async (req, res) => {
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: [{ name: "fake:latest", size: 1_000_000, capabilities: ["tools"], details: { parameter_size: "1B" } }] }));
    if (req.url !== "/api/chat") return void res.end(JSON.stringify({ models: [] }));
    const reply = replies[Math.min(asked++, replies.length - 1)];
    res.write(`${JSON.stringify({ message: { content: reply.text ?? "", tool_calls: (reply.calls ?? []).map((call) => ({ function: call })) }, done: false })}\n`);
    res.end(`${JSON.stringify({ done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 })}\n`);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", () => ready()));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const fixture = copyFixture();
  const env = await makeService();
  const { service } = env;
  t.after(async () => {
    env.cleanup();
    fixture.cleanup();
    server.closeAllConnections?.();
    await new Promise<void>((done) => server.close(() => done()));
    if (demo !== undefined) process.env.FARADAY_FORCE_DEMO = demo;
  });
  await service.connections.setLocalModel({ localModel: "fake:latest", ollamaUrl: url, localContextWindow: 16_384, localTimeoutMs: 30_000 });
  const workspace = service.sessions.addWorkspace({ path: fixture.dir });
  const session = service.sessions.createSession(workspace.id).id;
  const run = async () => {
    const handle = service.runControl.startTurn(session, { text: "Try the change on a copy.", mode: "build", access: "ask", route: "private" }, { approve: async () => "once" });
    return service.runControl.waitForRun(handle.runId);
  };
  const outputs = () => service.store.listEvents(session).filter((event) => event.type === "tool.finished").map((event) => String(event.data.output ?? ""));
  const notes = () => service.store.listEvents(session).filter((event) => event.type === "note" && event.data.kind === "tidy").map((event) => String(event.data.text));
  return { service, run, session, outputs, notes, project: fixture.dir, scratch: join(env.dataDir, "work", session) };
}

test("scratch files last from one command to the next and go when the job succeeds", async (t) => {
  const env = await job(t, [shell('cp -r . "$TMPDIR/copy"'), shell('ls "$TMPDIR/copy" && echo "in-$TMPDIR"'), { text: "Finished." }]);
  const result = await env.run();
  assert.equal(result.status, "done");
  assert.match(env.outputs()[1], /in-\/tmp\/job/);
  assert.match(env.outputs()[1], /package\.json/);
  assert.ok(!existsSync(env.scratch), "the scratch folder is gone");
});

test("a job that failed keeps its scratch files until it finishes", async (t) => {
  const env = await job(t, [shell('echo kept > "$TMPDIR/half-done"'), { calls: [{ name: "run_command", arguments: { command: "sleep 20" } }] }, { text: "Finished." }]);
  env.service.updateHarness({ turnTimeoutMs: 5000 });
  assert.equal((await env.run()).status, "failed");
  assert.ok(lstatSync(join(env.scratch, "half-done")).isFile());
  assert.equal((await env.run()).status, "done");
  assert.ok(!existsSync(env.scratch));
});

test("the model cannot add a scratch folder to the project with fs_write, and a stray one made by a command is reported", async (t) => {
  const env = await job(t, [{ calls: [{ name: "fs_write", arguments: { path: "test-copy/a.txt", content: "x" } }] }, shell("mkdir -p tmp-build && echo x > tmp-build/x"), { text: "Finished." }]);
  await env.run();
  assert.match(env.outputs()[0], /TMPDIR/);
  assert.ok(!existsSync(join(env.project, "test-copy")));
  assert.match(env.notes().join(), /tmp-build/);
  assert.ok(existsSync(join(env.project, "tmp-build", "x")));
});
