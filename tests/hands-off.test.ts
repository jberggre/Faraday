// What runs without asking: only in a project marked hands-off, and every "always asks" row still asks. Stand-in
// model, temporary folders.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Action, Workspace } from "@faraday/protocol";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { probeSandbox } from "../apps/sys/src/index.ts";
import { evaluateAction, type PolicyContext } from "../packages/kernel/src/policy.ts";
import { mayRunAlone, runOrigin } from "../packages/kernel/src/handsOff.ts";
import { aloneFor } from "../packages/kernel/src/handsOffRun.ts";
import { copyWorkspaceFiltered, dataFiles } from "../packages/kernel/src/helperCopy.ts";
import { LedgerStore } from "../packages/kernel/src/ledger/ledgerStore.ts";
import { openLedger } from "../packages/kernel/src/ledger/openLedger.ts";
import { tempDir } from "./helpers.ts";
import { fakeOllama } from "./helpers/fakeOllama.ts";

const TOKEN = "hands-off-token";
const MAIN = "main-model:7b";
type Json = Record<string, any>;

const call = (name: string, args: Record<string, unknown>) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });

async function setup(t: TestContext, options: { parts?: Json[]; runners?: Json } = {}) {
  const previous = process.env.FARADAY_PLANS;
  process.env.FARADAY_PLANS = "1";
  const fake = await fakeOllama([{ name: MAIN }]);
  const tmp = tempDir();
  const work = join(tmp.dir, "work");
  mkdirSync(work, { recursive: true });
  const running = await createFaradayServer({
    dataDir: join(tmp.dir, "data"),
    port: 0,
    token: TOKEN,
    seedSample: false,
    startScheduler: false,
    webDist: join(tmp.dir, "web"),
    plans: { plannerModel: () => async () => JSON.stringify({ steps: options.parts ?? [] }), readyProviders: () => new Set(), ...(options.runners ? { runners: options.runners } : {}) },
  });
  const service = running.service;
  service.config.updateModels({ ollamaUrl: fake.url, localModel: MAIN, providers: [] });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    await fake.close();
    tmp.cleanup();
    if (previous === undefined) delete process.env.FARADAY_PLANS;
    else process.env.FARADAY_PLANS = previous;
  });
  const workspace = service.sessions.addWorkspace({ path: work, name: "Work" });
  const sessionId = service.sessions.createSession(workspace.id, "chat").id;
  const base = running.url.replace(/\/$/, "");
  const http = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: JSON.parse(await res.text()) as Json };
  };
  const approvals = () => service.store.listApprovals("pending", 50);
  return { fake, service, workspace, sessionId, work, http, approvals };
}

const workspaceAt = (path: string, extra: Partial<Workspace> = {}): Workspace => ({ id: "ws", name: "w", path, isGit: false, private: false, handsOff: true, createdAt: 0, ...extra });
const policy = { allowed: ["claude"], reserve: 0.3, runsPer5h: 4 };
const action = (partial: Partial<Action>): Action => ({ kind: "write", tool: "fs_write", summary: "s", preview: { kind: "text", body: "" }, effects: { files: ["a.txt"] }, dataClasses: [], reversible: true, risk: "low", ownerAct: false, ...partial }) as Action;

test("a fresh install allows no provider and no project is hands-off", async (t) => {
  const s = await setup(t);
  assert.deepEqual(s.service.config.config.auto, { allowed: [], reserve: 0.3, runsPer5h: 4 });
  assert.equal(s.service.store.getWorkspace(s.workspace.id)?.handsOff, undefined);
  assert.equal(aloneFor(s.service, s.sessionId, "none"), undefined);
});

test("each row that runs alone runs without a card, and each row that always asks still does", (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const elsewhere = tempDir();
  t.after(elsewhere.cleanup);
  symlinkSync(elsewhere.dir, join(tmp.dir, "out"));
  const ctx: PolicyContext = { workspace: workspaceAt(tmp.dir), sessionId: "s", runId: "r", mode: "build", access: "ask", privateMode: false, sandboxProven: true, autonomous: false, grants: [], alone: { providers: ["claude"] } };
  const verdict = (partial: Partial<Action>, extra: Partial<PolicyContext> = {}) => evaluateAction(action(partial), { ...ctx, ...extra }).verdict;
  const command = { kind: "execute" as const, tool: "run_command", effects: {}, args: { command: "npm test" }, reversible: false };
  const handoff = { kind: "network" as const, tool: "delegate", effects: {}, args: { helperId: "claude" }, risk: "high" as const };

  assert.equal(verdict({}), "allow", "an edit inside the project");
  assert.equal(verdict(command), "allow", "a command without internet");
  assert.equal(verdict({ ...command, tool: "run_check" }), "allow", "the project's tests");
  assert.equal(verdict(handoff), "allow", "a hand-off to an allowed provider");

  assert.notEqual(verdict({}, { alone: undefined }), "allow", "off: the same edit asks");
  assert.equal(verdict({ effects: { files: ["../x.txt"] } }), "ask", "outside the project");
  assert.equal(verdict({ effects: { files: ["out/x.txt"] } }), "ask", "outside, through a link");
  assert.equal(verdict({}, { outside: { verdict: "ask", code: "outside", reason: "outside" } }), "ask");
  assert.equal(verdict({ ...command, args: { command: "npm install", network: true } }), "ask", "internet from a command");
  assert.equal(verdict(command, { sandboxProven: false }), "deny");
  assert.equal(verdict({ kind: "network", tool: "web_fetch", effects: {} }), "ask", "the internet");
  assert.equal(verdict({ ownerAct: true }), "ask", "publishing, sending, spending");
  assert.equal(verdict({ tool: "outbox_send", kind: "network", effects: {} }), "ask", "sending");
  assert.equal(verdict({ kind: "destructive", tool: "fs_delete" }), "ask", "anything destructive");
  assert.equal(verdict({ reversible: false }), "ask", "no undo");
  assert.equal(verdict({ tool: "mail_draft" }), "ask", "a write that is not a project edit");
  assert.equal(verdict({ tool: "mcp__x__write", effects: { files: ["a.txt"] } }), "ask", "plugins");
  assert.equal(verdict({ kind: "execute", tool: "mcp__x__run", effects: {} }), "ask", "plugins");
  for (const file of ["AGENTS.md", "CLAUDE.md", "docs/AGENTS.md", ".faraday/rules.md", ".claude/settings.json"]) {
    assert.equal(verdict({ effects: { files: [file] } }), "ask", `rules file ${file}`);
  }
  assert.equal(verdict({ ...handoff, args: { helperId: "agy" } }), "ask", "a provider not allowed raises the card");
  assert.equal(verdict(handoff, { privateMode: true }), "deny", "a private run never hands off");
  assert.equal(verdict(handoff, { alone: undefined, access: "full" }), "ask", "full access is not hands-off");
});

test("outside text, private work, the home folder and providers not allowed never run alone", (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const claude = { provider: "claude", model: "sonnet", level: 3 as const };
  const may = (partial: Partial<Parameters<typeof mayRunAlone>[0]>) => mayRunAlone({ workspace: workspaceAt(tmp.dir), origin: "owner", localOnly: false, targets: [claude], policy, ...partial }).yes;
  assert.equal(may({}), true);
  assert.equal(may({ workspace: workspaceAt(tmp.dir, { handsOff: false }) }), false);
  assert.equal(may({ origin: "untrusted" }), false);
  assert.equal(may({ localOnly: true }), false);
  assert.equal(may({ workspace: workspaceAt(tmp.dir, { private: true }) }), false, "a private project never hands off");
  assert.equal(may({ workspace: workspaceAt(tmp.dir, { private: true }), targets: [{ provider: "ollama", model: MAIN, level: 1 }] }), true);
  assert.equal(may({ targets: [{ provider: "agy", model: "x", level: 2 }] }), false);
  assert.equal(may({ targets: [{ provider: "ollama", model: "big:cloud", level: 2 }] }), false, "a cloud model behind the local server");
  assert.equal(may({ workspace: workspaceAt(homedir()) }), false);
  assert.equal(may({ workspace: workspaceAt("/") }), false);
});

test("a chat that has read a web page, mail or a plugin is not the owner's own words any more", async (t) => {
  const s = await setup(t);
  assert.equal(runOrigin(s.service.store, s.sessionId), "owner");
  for (const name of ["web_search", "web_fetch", "web_open", "mail_read", "calendar_events", "mcp__a__b"]) {
    const chat = s.service.sessions.createSession(s.workspace.id).id;
    s.service.emitEvent(chat, undefined, "tool.started", { toolCallId: "c", name, arguments: {} });
    assert.equal(runOrigin(s.service.store, chat), "untrusted", name);
  }
});

test("in a hands-off project an edit needs no card, and turning the switch off makes the next one ask", async (t) => {
  const s = await setup(t);
  s.service.store.setWorkspaceHandsOff(s.workspace.id, true);
  let step = 0;
  s.fake.reply = async () => {
    step += 1;
    if (step === 1) return call("fs_write", { path: "a.txt", content: "a\n" });
    if (step === 2) {
      s.service.store.setWorkspaceHandsOff(s.workspace.id, false);
      return call("fs_write", { path: "b.txt", content: "b\n" });
    }
    return { content: "Done." };
  };
  const { runId } = s.service.runControl.startTurn(s.sessionId, { text: "Write two files.", mode: "build", access: "ask" });
  for (let i = 0; i < 500 && s.approvals().length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(existsSync(join(s.work, "a.txt")), "the first edit was made without asking");
  assert.equal(existsSync(join(s.work, "b.txt")), false);
  assert.equal(s.approvals()[0]?.action.tool, "fs_write");
  s.service.runControl.cancelRun(runId);
  await s.service.runControl.waitForRun(runId);
});

test("a delegate call skips the card only for an allowed provider with allowance that may be spent", async (t) => {
  const s = await setup(t);
  s.service.store.setWorkspaceHandsOff(s.workspace.id, true);
  s.service.config.updateAuto({ allowed: ["claude"] });
  s.service.store.createRun({ id: "run_x", sessionId: s.sessionId, workspaceId: s.workspace.id, status: "acting", mode: "build", access: "ask", route: "auto", model: MAIN, prompt: "p", startedAt: 1 });
  assert.deepEqual(aloneFor(s.service, s.sessionId, "run_x"), { providers: [] }, "nothing says what is left");
  const db = openLedger(s.service.dataDir, new Date().toISOString());
  new LedgerStore(db).saveGauges([{ provider: "claude", group: "claude", window: "5h", remaining: 0.9, resetAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), lengthMs: 5 * 3_600_000, readAt: new Date().toISOString(), source: "reported", overage: "off" }]);
  db.close();
  assert.deepEqual(aloneFor(s.service, s.sessionId, "run_x"), { providers: ["claude"] });
  s.service.store.setWorkspacePrivate(s.workspace.id, true);
  assert.deepEqual(aloneFor(s.service, s.sessionId, "run_x"), { providers: [] });
});

const PART = { id: "s1", title: "Add a greeting", kind: "build", dependsOn: [] };
const TWO = [PART, { id: "s2", title: "Add a footer", kind: "build", dependsOn: ["s1"] }];
const made = { text: "made it", applied: ["a.txt"], childRunIds: [], staysLocal: false };

test("a plan approves itself only in a hands-off project, and stops when the switch is turned off", async (t) => {
  const ran: string[] = [];
  let off = () => {};
  const s = await setup(t, {
    parts: TWO,
    runners: {
      local: async (ctx: Json) => {
        ran.push(ctx.step.id);
        off();
        return ctx.step.kind === "build" ? made : "read it\nVERDICT: DONE";
      },
      finalTests: async () => null,
    },
  });
  const make = async () => (await s.http("POST", "/api/plans", { task: "do the parts", sessionId: s.sessionId })).body.plan;
  assert.equal((await make()).state, "proposed");
  s.service.store.setWorkspaceHandsOff(s.workspace.id, true);
  assert.equal((await s.http("POST", "/api/plans", { task: "do the parts", sessionId: s.sessionId, origin: "untrusted" })).body.plan.state, "proposed");
  off = () => void s.service.store.setWorkspaceHandsOff(s.workspace.id, false);
  const plan = await make();
  assert.notEqual(plan.state, "proposed");
  let got: Json = {};
  for (let i = 0; i < 500 && got.lastRun === undefined; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    got = (await s.http("GET", `/api/plans/${plan.id}`)).body;
  }
  assert.equal(got.lastRun.status, "stopped");
  assert.match(got.lastRun.reason, /Hands-off was turned off/);
  assert.deepEqual(ran, ["s1"]);
});

test("records and documents are left out of a helper's copy unless ticked", (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const names = ["a.sqlite", "b.db", "c.csv", "d.xlsx", "e.docx", "f.pdf", "g.sqlite3"];
  for (const name of [...names, "code.ts"]) writeFileSync(join(tmp.dir, name), "x\n");
  const open = { checks: false, keywords: [] };
  assert.deepEqual(dataFiles(tmp.dir, open), names);
  const copy = copyWorkspaceFiltered(tmp.dir, open, { fenceContent: true, data: new Set(["c.csv"]) });
  t.after(() => rmSync(copy.dest, { recursive: true, force: true }));
  for (const name of names) assert.equal(existsSync(join(copy.dest, name)), name === "c.csv", name);
  assert.ok(existsSync(join(copy.dest, "code.ts")));
});

test("the settings routes keep a project private when hands-off is set, and refuse an unknown provider", async (t) => {
  const s = await setup(t);
  s.service.store.setWorkspacePrivate(s.workspace.id, true);
  const set = await s.http("PATCH", `/api/workspaces/${s.workspace.id}`, { handsOff: true });
  assert.equal(set.body.handsOff, true);
  assert.equal(set.body.private, true, "setting hands-off leaves private as it was");
  assert.equal((await s.http("PUT", "/api/auto", { allowed: ["anthropic"] })).status, 400);
  const saved = await s.http("PUT", "/api/auto", { allowed: ["claude", "agy"] });
  assert.deepEqual(saved.body.policy.allowed, ["claude", "agy"]);
  assert.equal(saved.body.providers.find((p: Json) => p.id === "agy").allowed, true);
  // Added again, a project starts without hands-off.
  s.service.sessions.removeWorkspace(s.workspace.id);
  assert.equal(s.service.sessions.addWorkspace({ path: s.work }).handsOff, undefined);
});

test("an agent app that is not installed has a switch only while it is on", async (t) => {
  const s = await setup(t);
  s.service.connections.connections = () => [];
  const ids = async () => (await s.http("GET", "/api/auto")).body.providers.map((p: Json) => p.id);
  assert.deepEqual(await ids(), []);
  await s.http("PUT", "/api/auto", { allowed: ["agy"] });
  assert.deepEqual(await ids(), ["agy"]);
});

test("the main switch covers every project without a choice of its own", async () => {
  const { isHandsOff } = await import("../packages/kernel/src/handsOff.ts");
  const project = { id: "w", name: "p", path: "/p", isGit: false, private: false, createdAt: 0 };
  const on = { allowed: [], reserve: 0.3, runsPer5h: 4, handsOffAll: true };
  const off = { ...on, handsOffAll: false };
  assert.equal(isHandsOff(project, off), false);
  assert.equal(isHandsOff(project, on), true);
  assert.equal(isHandsOff({ ...project, handsOff: false }, on), false);
  assert.equal(isHandsOff({ ...project, handsOff: true }, off), true);
});

test("an install that runs out of time is told how to ask for the network", async () => {
  const { networkHint } = await import("../packages/kernel/src/tools.ts");
  assert.match(networkHint("", null, "npm install") ?? "", /network: true/);
  assert.equal(networkHint("", null, "npm test"), null);
});
