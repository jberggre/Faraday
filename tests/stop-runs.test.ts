// Stop ends a run wherever it is being worked on: in the running Faraday, or in a `faraday run` of its own.
// Stand-in model, temporary folders.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { FaradayService } from "../packages/kernel/src/index.ts";
import { copyFixture, tempDir } from "./helpers.ts";

const MODEL = "fake:latest";

/** A model that never answers, or one that asks to write a file, which then waits for an approval. */
async function setup(t: TestContext, reply: "never" | "write") {
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    const json = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(`${JSON.stringify(body)}\n`);
    if (req.url === "/api/tags") return void json({ models: [{ name: MODEL, size: 1000, capabilities: ["tools"], details: {} }] });
    if (req.url === "/api/show") return void json({ capabilities: ["tools"] });
    if (req.url !== "/api/chat") return void json({ models: [] });
    if (reply === "write") json({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "fs_write", arguments: { path: "new.txt", content: "one\n" } } }] }, done: true });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const home = tempDir();
  const project = copyFixture();
  const service = new FaradayService({ dataDir: home.dir, seedSample: false, startScheduler: false });
  await service.init();
  service.config.updateModels({ ollamaUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, localModel: MODEL, providers: [] });
  const workspace = service.sessions.addWorkspace({ path: project.dir });
  t.after(() => {
    service.close();
    server.closeAllConnections();
    server.close();
    home.cleanup();
    project.cleanup();
  });
  /** A command line job in a program of its own, as `faraday work run` is. */
  const command = (entry = "apps/cli/src/main.ts") => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", resolve(entry), "work", "run", "Write the file", "--workspace", project.dir, "--mode", "build", "--access", reply === "write" ? "ask" : "auto", "--route", "private"],
      { env: { ...process.env, FARADAY_HOME: home.dir, FARADAY_NO_HELPER_PROBE: "1" }, stdio: "ignore" },
    );
    t.after(() => void child.kill("SIGKILL"));
    const ended = new Promise<void>((done) => child.once("exit", () => done()));
    return { child, ended };
  };
  return { service, workspace, command, dataDir: home.dir, project: join(project.dir) };
}

async function until<T>(read: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1500; i += 1) {
    const got = read();
    if (got) return got;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`gave up waiting for ${what}`);
}

const working = (service: FaradayService) => service.store.listRuns(5).find((run) => run.status !== "planning" && run.model !== "resolving" && !["done", "failed", "cancelled"].includes(run.status));
const ended = (service: FaradayService, id: string) => until(() => ["done", "failed", "cancelled"].includes(service.store.getRun(id)!.status) && service.store.getRun(id)!, "the run to end");

test("Stop in the running Faraday ends a command line job that is waiting on the model", async (t) => {
  const s = await setup(t, "never");
  const job = s.command();
  const run = await until(() => s.service.store.listRuns(1)[0], "the job to start");
  await new Promise((done) => setTimeout(done, 500));
  s.service.runControl.cancelRun(run.id);
  assert.equal((await ended(s.service, run.id)).status, "cancelled");
  await job.ended;
});

test("Stop ends a command line job that is waiting for an approval", async (t) => {
  const s = await setup(t, "write");
  // With no terminal the command line answers no at once, so the wait is made here with a handler that never answers.
  const chat = s.service.sessions.createSession(s.workspace.id).id;
  const { runId } = s.service.runControl.startTurn(chat, { text: "Write the file", mode: "build", access: "ask", route: "private" }, { approve: () => new Promise(() => {}) });
  await until(() => s.service.store.listApprovals("pending", 5)[0], "the approval");
  s.service.runControl.cancelRun(runId);
  assert.equal((await ended(s.service, runId)).status, "cancelled");
  assert.equal(s.service.store.listApprovals("pending", 5).length, 0);
});

for (const [name, entry] of [["the command", "apps/cli/src/main.ts"], ["the launcher", "bin/faraday.mjs"]] as const) {
  test(`ending ${name} ends its job`, async (t) => {
    const s = await setup(t, "never");
    const job = s.command(entry);
    const run = await until(() => s.service.store.listRuns(1)[0], "the job to start");
    await new Promise((done) => setTimeout(done, 500));
    job.child.kill("SIGTERM");
    assert.equal((await ended(s.service, run.id)).status, "cancelled");
    await job.ended;
  });
}

test("a restart leaves a working command line job alone, and Stop closes one whose program has gone", async (t) => {
  const s = await setup(t, "never");
  const job = s.command();
  const run = await until(() => working(s.service) ?? s.service.store.listRuns(1)[0], "the job to start");
  await new Promise((done) => setTimeout(done, 500));
  const restarted = new FaradayService({ dataDir: s.dataDir, seedSample: false, startScheduler: false, recoverInterrupted: true });
  t.after(() => restarted.close());
  assert.notEqual(restarted.store.getRun(run.id)!.status, "failed");
  job.child.kill("SIGKILL");
  await job.ended;
  restarted.runControl.cancelRun(run.id);
  assert.equal(restarted.store.getRun(run.id)!.status, "cancelled");
});

test("Stop says so when there is nothing to stop or the job does not end", async (t) => {
  const s = await setup(t, "never");
  await assert.rejects(s.service.runControl.stopRun("run_none"), /no such job/);
  const job = s.command();
  const run = await until(() => s.service.store.listRuns(1)[0], "the job to start");
  await new Promise((done) => setTimeout(done, 500));
  job.child.kill("SIGSTOP");
  await assert.rejects(s.service.runControl.stopRun(run.id, 300), /has not stopped yet/);
  job.child.kill("SIGCONT");
  await ended(s.service, run.id);
  await assert.rejects(s.service.runControl.stopRun(run.id), /already finished/);
});

test("a page hears about a job that another program is doing", async (t) => {
  const s = await setup(t, "never");
  const heard: string[] = [];
  s.service.subscribe((event) => void heard.push(event.type));
  const job = s.command();
  await until(() => heard.includes("turn.started"), "the start to be passed on");
  await s.service.runControl.stopRun(s.service.store.listRuns(1)[0].id);
  await until(() => heard.some((type) => type === "turn.failed" || type === "turn.finished" || type === "turn.cancelled"), "the end to be passed on");
  await job.ended;
});
