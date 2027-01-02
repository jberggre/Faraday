// Reviewed defects in routing and hands-off: what a failed local part keeps here, and what runs alone without an
// undo. Stand-in model, temporary folders.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RoutedPlan, RoutedStep } from "@faraday/protocol";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { realRunners } from "../apps/daemon/src/planWiring.ts";
import { probeSandbox } from "../apps/sys/src/index.ts";
import { runsAlone, runOrigin } from "../packages/kernel/src/handsOff.ts";
import { handoffPrompt } from "../packages/kernel/src/handoff.ts";
import { makeRunStep, type StepContext, type StepRunners } from "../packages/kernel/src/planner/planRunStep.ts";
import { tempDir } from "./helpers.ts";
import { fakeOllama } from "./helpers/fakeOllama.ts";

const MAIN = "main-model:7b";
const call = (name: string, args: Record<string, unknown>) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
const proven = (await probeSandbox()).proven;

async function setup(t: TestContext) {
  const fake = await fakeOllama([{ name: MAIN }]);
  const tmp = tempDir();
  const work = join(tmp.dir, "work");
  mkdirSync(work, { recursive: true });
  const running = await createFaradayServer({ dataDir: join(tmp.dir, "data"), port: 0, token: "t", seedSample: false, startScheduler: false, webDist: join(tmp.dir, "web") });
  const service = running.service;
  service.config.updateModels({ ollamaUrl: fake.url, localModel: MAIN, providers: [] });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    await fake.close();
    tmp.cleanup();
  });
  const workspace = service.sessions.addWorkspace({ path: work, name: "Work" });
  const sessionId = service.sessions.createSession(workspace.id, "chat").id;
  const approvals = () => service.store.listApprovals("pending", 50);
  /** One turn in which the model makes these calls in order. A card is refused and counted. */
  const turn = async (calls: Array<ReturnType<typeof call>>) => {
    let step = 0;
    fake.reply = async () => calls[step++] ?? { content: "Done." };
    const { runId } = service.runControl.startTurn(sessionId, { text: "Do it.", mode: "build", access: "ask" });
    let done = false;
    const ended = service.runControl.waitForRun(runId).finally(() => (done = true));
    const cards: string[] = [];
    while (!done) {
      const card = approvals()[0];
      if (card) {
        cards.push(card.action.tool);
        service.runControl.cancelRun(runId);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await ended;
    const outputs = service.store.listEvents(sessionId).filter((event) => event.runId === runId && event.type === "tool.finished").map((event) => String(event.data.output ?? event.data.reason ?? ""));
    return { runId, cards, outputs };
  };
  return { fake, service, workspace, sessionId, work, tmp: tmp.dir, turn };
}

const step = (id: string, provider: string, dependsOn: string[] = []): RoutedStep =>
  ({ id, title: id, kind: "build", dependsOn, provider, model: provider === "local" ? "local" : "m", reason: "", estimate: "", reservedUnits: { requests: 1, tokensIn: 0, tokensOut: 0, usd: 0 } }) as unknown as RoutedStep;

test("a local part that read a personal file and failed keeps the rest of the job here", async () => {
  const ran: string[] = [];
  const steps = [step("a", "local"), step("b", "agy")];
  const run = makeRunStep({
    plan: { id: "p", task: "t", steps, private: false } as unknown as RoutedPlan,
    sessionId: "s",
    runId: "r",
    ready: new Set(["agy"]),
    now: new Date(0).toISOString(),
    runners: {
      autonomyStopped: () => false,
      local: async (ctx: StepContext) => {
        ran.push(`local ${ctx.step.id}`);
        if (ctx.step.id === "a") throw Object.assign(new Error("boom"), { applied: ["a.txt"], staysLocal: true });
        return { text: "made", applied: ["b.txt"], childRunIds: [], staysLocal: false };
      },
      helper: async () => {
        ran.push("outside");
        return "made";
      },
    } as unknown as StepRunners,
  });
  const failed = await run(steps[0]);
  assert.equal(failed.ok, false);
  assert.equal(failed.staysLocal, true);
  assert.equal(failed.keepsAll, true);
  await run(steps[1]);
  assert.deepEqual(ran, ["local a", "local b"]);
});

test("the local runner says a failed part stays here, and marks the chat of the job", async (t) => {
  const s = await setup(t);
  let n = 0;
  const stop = new AbortController();
  s.fake.reply = async () => {
    n += 1;
    // As if it had just read one of the owner's files: that is noted in the part's own chat.
    if (n === 1) s.service.emitEvent(s.service.store.listSessions().find((chat) => chat.title === "Plan part: a")!.id, undefined, "note", { kind: "personal" });
    if (n === 1) return call("fs_write", { path: "copy.txt", content: "my own words\n" });
    stop.abort();
    return { content: "Done." };
  };
  s.service.store.createRun({ id: "run_plan", sessionId: s.sessionId, workspaceId: s.workspace.id, status: "acting", mode: "build", access: "ask", route: "auto", model: "plan:p", prompt: "p", startedAt: 1 });
  const ctx = { plan: { id: "p", private: false, steps: [] }, step: step("a", "local"), sessionId: s.sessionId, runId: "run_plan", prompt: "Copy my file.", signal: stop.signal } as unknown as StepContext;
  const error = await realRunners(s.service).local(ctx).then(() => null, (e: unknown) => e as { staysLocal?: boolean; applied?: string[] });
  assert.equal(error?.staysLocal, true);
  assert.deepEqual(error?.applied, ["copy.txt"]);
  assert.ok(s.service.store.listEvents(s.sessionId).some((event) => event.type === "note" && event.data.kind === "personal"));
});

test("rules and startup files always ask, and a command that reads more than the project never runs alone", (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const edit = (file: string) => runsAlone({ kind: "write", tool: "fs_write", effects: { files: [file] }, reversible: true, risk: "low" } as never, tmp.dir, true);
  for (const file of [".husky/pre-commit", ".envrc", "a/.envrc", ".mcp.json", ".vscode/tasks.json", ".vscode/settings.json", ".claude/x", ".faraday/x"]) assert.equal(edit(file), false, file);
  assert.equal(edit(".vscode/notes.md"), true);
  const command = (args: Record<string, unknown>, tool = "run_command") => runsAlone({ kind: "execute", tool, args, effects: {} } as never, tmp.dir, true);
  assert.equal(command({ command: "ls" }), true);
  assert.equal(command({ command: "ls", reach: "computer" }), false);
  assert.equal(command({ command: "ls", reach: "services" }), false);
  assert.equal(command({ command: "git commit -m x" }), false, "git is read-only to a command that runs alone");
  assert.equal(command({ command: "git -C sub reset --hard" }), false);
  assert.equal(command({ command: "git status && git diff" }), true);
  assert.equal(command({ command: "npm start" }, "run_background"), false, "it outlives the snapshot, so it asks");
});

test("a chat with an unattended run or an attached file is not the owner's own words", async (t) => {
  const s = await setup(t);
  for (const data of [{ prompt: "p", unattended: true }, { prompt: "p", attachments: [{ id: "a" }] }]) {
    const chat = s.service.sessions.createSession(s.workspace.id).id;
    s.service.emitEvent(chat, undefined, "turn.started", data);
    s.service.emitEvent(chat, undefined, "turn.started", { prompt: "and then?" });
    assert.equal(runOrigin(s.service.store, chat), "untrusted", JSON.stringify(data));
  }
  s.fake.reply = async () => ({ content: "Done." });
  const chat = s.service.sessions.createSession(s.workspace.id).id;
  const { runId } = s.service.runControl.startTurn(chat, { text: "look", mode: "ask", access: "ask" }, { autonomous: true });
  await s.service.runControl.waitForRun(runId);
  assert.equal(runOrigin(s.service.store, chat), "untrusted");
});

test("a hand-off prompt leaves out a last reply that used a fact kept on this computer", async (t) => {
  const s = await setup(t);
  s.service.store.createRun({ id: "run_l", sessionId: s.sessionId, workspaceId: s.workspace.id, status: "failed", mode: "build", access: "ask", route: "auto", model: MAIN, prompt: "do it", startedAt: 1 });
  s.service.emitEvent(s.sessionId, "run_l", "turn.started", { prompt: "do it" });
  s.service.emitEvent(s.sessionId, "run_l", "note", { kind: "context", localFacts: true });
  s.service.emitEvent(s.sessionId, "run_l", "assistant.message", { text: "your code word is heron" });
  const prompt = handoffPrompt(s.service, s.sessionId, s.service.store.getRun("run_l")!);
  assert.doesNotMatch(prompt, /heron/);
  assert.match(prompt, /kept on this computer/);
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

test("a command that runs alone can be undone, and cannot touch .git or rules files", { skip: !proven }, async (t) => {
  const s = await setup(t);
  s.service.store.setWorkspaceHandsOff(s.workspace.id, true);
  git(s.work, "init", "-q");
  const binary = Buffer.from([0, 255, 254, 1, 2]);
  writeFileSync(join(s.work, "keep.txt"), "old\n");
  writeFileSync(join(s.work, "data.bin"), binary);
  mkdirSync(join(s.work, "sub", "node_modules"), { recursive: true });
  writeFileSync(join(s.work, "sub", "gone.txt"), "here\n");
  writeFileSync(join(s.work, "sub", "node_modules", "dep.js"), "dep\n");
  writeFileSync(join(s.work, ".envrc"), "safe\n");
  symlinkSync("keep.txt", join(s.work, "link"));
  const config = readFileSync(join(s.work, ".git", "config"), "utf8");

  const script = [
    "echo new > keep.txt", "rm data.bin link", "rm -rf sub", "echo made > made.txt",
    "echo bad > .git/hooks/pre-commit", "echo bad >> .git/config", "rm -rf .git", "echo bad > .envrc",
    "mkdir -p .husky x/.git/hooks", "echo bad > .husky/pre-commit", "echo bad > x/.git/config", "ln -s /usr/bin/env planted", "true",
  ].join("; ");
  const got = await s.turn([call("run_command", { command: script })]);
  assert.deepEqual(got.cards, []);
  assert.equal(readFileSync(join(s.work, "keep.txt"), "utf8"), "new\n");
  assert.equal(readFileSync(join(s.work, ".git", "config"), "utf8"), config);
  assert.equal(existsSync(join(s.work, ".git", "hooks", "pre-commit")), false);
  assert.equal(readFileSync(join(s.work, ".envrc"), "utf8"), "safe\n");
  assert.equal(readFileSync(join(s.work, "sub", "node_modules", "dep.js"), "utf8"), "dep\n");
  assert.equal(existsSync(join(s.work, ".husky")), false, "a new hook folder is removed");
  assert.equal(existsSync(join(s.work, "x", ".git")), false, "a new repository is removed");
  assert.equal(existsSync(join(s.work, "planted")), false, "a new link is removed");
  assert.equal(readlinkSync(join(s.work, "link")), "keep.txt", "a removed link is put back");

  s.service.runControl.revertRun(got.runId);
  assert.equal(readFileSync(join(s.work, "keep.txt"), "utf8"), "old\n");
  assert.deepEqual(readFileSync(join(s.work, "data.bin")), binary);
  assert.equal(readFileSync(join(s.work, "sub", "gone.txt"), "utf8"), "here\n");
  assert.equal(existsSync(join(s.work, "made.txt")), false);
});

test("in a folder with no git, a new repository is removed; a project too big to snapshot asks", { skip: !proven }, async (t) => {
  const s = await setup(t);
  s.service.store.setWorkspaceHandsOff(s.workspace.id, true);
  const made = await s.turn([call("run_command", { command: "mkdir -p .git/hooks && echo x > .git/config; echo y > HEAD; mkdir objects refs; mkdir -p env/.husky; touch env/pyvenv.cfg env/.husky/pre-commit; chmod 500 env/.husky" })]);
  assert.deepEqual(made.cards, []);
  assert.equal(existsSync(join(s.work, ".git")), false);
  assert.equal(existsSync(join(s.work, "HEAD")), false);
  assert.equal(existsSync(join(s.work, "env", ".husky")), false);
  writeFileSync(join(s.work, "big.dat"), Buffer.alloc(60 * 1024 * 1024));
  const big = await s.turn([call("run_command", { command: "rm big.dat" })]);
  assert.deepEqual(big.cards, ["run_command"]);
  assert.ok(existsSync(join(s.work, "big.dat")));
  rmSync(join(s.work, "big.dat"));
});
