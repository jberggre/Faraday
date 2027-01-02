// A plan's build and web parts done by a model on this computer: it changes files, can be stopped and undone, keeps
// what it read on this computer, and takes one part at a time. Stand-in model, temporary folders.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { tempDir } from "./helpers.ts";
import { fakeOllama } from "./helpers/fakeOllama.ts";

const TOKEN = "local-build-token";
const MAIN = "main-model:7b";
type Json = Record<string, any>;
interface Part { id: string; title: string; kind: string; dependsOn: string[] }

const build = (id: string, title: string, dependsOn: string[] = []): Part => ({ id, title, kind: "build", dependsOn });
const call = (name: string, args: Record<string, unknown>) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });

/** The title of the part a request is for, and whether a tool has answered in it yet. */
function asked(body: Json): { part: string; answered: boolean; text: string } {
  const messages = body.messages as Array<{ role: string; content: string }>;
  const text = messages.map((m) => m.content).join("\n");
  return { part: /^Step: (.*)$/m.exec(text)?.[1] ?? "", answered: messages.some((m) => m.role === "tool"), text };
}

async function setup(t: TestContext, parts: Part[], options: { ready?: string[] } = {}) {
  const previous = process.env.FARADAY_PLANS;
  process.env.FARADAY_PLANS = "1";
  const fake = await fakeOllama([{ name: MAIN }]);
  const tmp = tempDir();
  const work = join(tmp.dir, "work");
  mkdirSync(work, { recursive: true });
  const helped: Array<{ id: string; step: string }> = [];
  const running = await createFaradayServer({
    dataDir: join(tmp.dir, "data"),
    port: 0,
    token: TOKEN,
    seedSample: false,
    startScheduler: false,
    webDist: join(tmp.dir, "web"),
    plans: {
      plannerModel: () => async () => JSON.stringify({ steps: parts }),
      readyProviders: () => new Set(options.ready ?? []),
      runners: {
        helper: async (id, _mode, ctx) => {
          helped.push({ id, step: ctx.step.id });
          return "read it\nVERDICT: DONE";
        },
      },
    },
  });
  running.service.config.updateModels({ ollamaUrl: fake.url, localModel: MAIN, providers: [] });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    await fake.close();
    tmp.cleanup();
    if (previous === undefined) delete process.env.FARADAY_PLANS;
    else process.env.FARADAY_PLANS = previous;
  });
  const service = running.service;
  const workspace = service.sessions.addWorkspace({ path: work, name: "Work" });
  const sessionId = service.sessions.createSession(workspace.id, "plan").id;
  const base = running.url.replace(/\/$/, "");
  const http = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return JSON.parse(await res.text()) as Json;
  };
  const make = async (): Promise<Json> => (await http("POST", "/api/plans", { task: "do the parts", sessionId })).plan;
  const run = async (id: string): Promise<Json> => {
    await http("POST", `/api/plans/${id}/approve`, {});
    return settle(id);
  };
  const settle = async (id: string): Promise<Json> => {
    for (let i = 0; i < 500; i += 1) {
      const got = await http("GET", `/api/plans/${id}`);
      if (got.lastRun !== undefined) return got;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`plan ${id} never finished`);
  };
  const planRun = (id: string) => service.store.listSessionRuns(sessionId).find((entry) => entry.model === `plan:${id}`)!;
  const children = () => service.store.listAudit(500).filter((entry) => entry.kind === "plan.local").map((entry) => service.store.getRun(String(entry.data?.childRunId))!);
  return { fake, service, work, tmp, helped, http, make, run, settle, planRun, children };
}

test("a local build step changes a file, records its child run, and undoing the plan puts it back", async (t) => {
  const s = await setup(t, [build("s1", "Add a greeting")]);
  writeFileSync(join(s.work, "hello.txt"), "old\n");
  s.fake.reply = async (body) => (asked(body).answered ? { content: "Done." } : call("fs_write", { path: "hello.txt", content: "new\n" }));
  const plan = await s.make();
  assert.equal(plan.steps[0].provider, "local");
  assert.equal(plan.steps[0].role, "builder");
  assert.deepEqual(plan.steps[0].target, { provider: "ollama", model: "@main", level: 1 });
  const done = await s.run(plan.id);
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.equal(readFileSync(join(s.work, "hello.txt"), "utf8"), "new\n");
  const [child] = s.children();
  assert.equal(child.status, "done");
  assert.equal(child.mode, "build");
  assert.equal(child.access, "auto");
  s.service.runControl.revertRun(s.planRun(plan.id).id);
  assert.equal(readFileSync(join(s.work, "hello.txt"), "utf8"), "old\n");
});

test("a local build step that changes nothing is not counted as done", async (t) => {
  const s = await setup(t, [build("s1", "Add a greeting")]);
  s.fake.reply = async () => ({ content: "I have added it." });
  const done = await s.run((await s.make()).id);
  assert.equal(done.lastRun.status, "stopped");
  assert.match(done.lastRun.reason, /changed no files/);
});

test("Stop on the plan stops the child run", async (t) => {
  const s = await setup(t, [build("s1", "Add a greeting")]);
  let reached = () => {};
  const started = new Promise<void>((resolve) => (reached = resolve));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  t.after(() => release());
  s.fake.reply = async () => {
    reached();
    await held;
    return call("fs_write", { path: "late.txt", content: "late\n" });
  };
  const plan = await s.make();
  await s.http("POST", `/api/plans/${plan.id}/approve`, {});
  await started;
  await s.http("POST", `/api/plans/${plan.id}/cancel`, {});
  const done = await s.settle(plan.id);
  release();
  assert.equal(done.lastRun.reason, "cancelled by owner");
  for (let i = 0; i < 200 && s.children()[0]?.status !== "cancelled"; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.children()[0].status, "cancelled");
  assert.equal(existsSync(join(s.work, "late.txt")), false);
});

test("a part that read a personal file keeps the parts that need it on this computer", async (t) => {
  const parts: Part[] = [build("s1", "Copy my note"), { id: "s2", title: "Sum it up", kind: "research", dependsOn: ["s1"] }, { id: "s3", title: "Look at the project", kind: "research", dependsOn: [] }];
  const s = await setup(t, parts, { ready: ["agy"] });
  // Only a file in the owner's home folder counts as theirs, so the test has a home of its own, outside /tmp.
  const home = process.env.HOME;
  const own = realpathSync(mkdtempSync("/var/tmp/faraday-home-"));
  process.env.HOME = own;
  t.after(() => {
    process.env.HOME = home;
    rmSync(own, { recursive: true, force: true });
  });
  const note = join(own, "Documents", "my-note.txt");
  mkdirSync(join(own, "Documents"), { recursive: true });
  writeFileSync(note, "dentist on Friday\n");
  let read = false;
  s.fake.reply = async (body) => {
    const { part, answered } = asked(body);
    if (part !== "Copy my note") return { content: "summed up" };
    if (!answered) return call("fs_read", { path: note });
    if (!read) {
      read = true;
      return call("fs_write", { path: "copy.txt", content: "copied\n" });
    }
    return { content: "Done." };
  };
  const plan = await s.make();
  assert.equal(plan.steps[1].provider, "agy");
  await s.http("POST", `/api/plans/${plan.id}/steps/s1`, { provider: "local" });
  const done = await s.run(plan.id);
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.deepEqual(s.helped.map((entry) => entry.step), ["s3"], "s2 needed the note's result, so it stayed here");
  assert.equal(done.plan.steps[1].private, true);
  assert.equal(done.plan.steps[2].private, undefined);
});

test("two local steps never run at once", async (t) => {
  const s = await setup(t, [build("s1", "Write one"), build("s2", "Write two")]);
  let busy = 0;
  let most = 0;
  s.fake.reply = async (body) => {
    most = Math.max(most, ++busy);
    await new Promise((resolve) => setTimeout(resolve, 30));
    busy -= 1;
    const { part, answered } = asked(body);
    return answered ? { content: "Done." } : call("fs_write", { path: `${part.replace(" ", "-")}.txt`, content: "x\n" });
  };
  const done = await s.run((await s.make()).id);
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.equal(most, 1);
  assert.equal(s.children().length, 2);
});
