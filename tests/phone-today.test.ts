// What a paired phone may see and do on the Today screen, and what stays closed to it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { toolDetail } from "../apps/daemon/src/phoneDetail.ts";
import { SuggestionStore } from "../packages/kernel/src/suggestions/suggestionStore.ts";
import type { Suggestion } from "../packages/kernel/src/suggestions/types.ts";
import { tempDir } from "./helpers.ts";

interface Answer {
  status: number;
  body: Record<string, any>;
  text: string;
  headers: Record<string, unknown>;
}

async function setup(t: { after(fn: () => unknown): void }) {
  const tmp = tempDir();
  const web = join(tmp.dir, "web");
  const work = join(tmp.dir, "work");
  mkdirSync(web);
  mkdirSync(work);
  writeFileSync(join(web, "index.html"), "<html></html>");
  const app = await createFaradayServer({ dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "the-key", webDist: web });
  const store = new SuggestionStore(join(tmp.dir, "data", "suggestions.db"));
  t.after(async () => {
    store.close();
    const closed = app.close();
    app.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
  });
  const key = app.service.registry.createPairing("Pixel", "phone").token;
  const call = (method: string, path: string, body?: unknown, as = key): Promise<Answer> =>
    new Promise((done, fail) => {
      const req = request({ host: "127.0.0.1", port: app.port, path, method, headers: { authorization: `Bearer ${as}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          done({ status: res.statusCode ?? 0, body: JSON.parse(text), text, headers: res.headers });
        });
      });
      req.on("error", fail);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  let made = 0;
  const card = (id: string, over: Partial<Suggestion> = {}) =>
    store.add({ id, topic: `t:${id}`, area: "Work", title: `Title ${id}`, why: "Because.", offer: "I can help.", maker: "files", project: null, factKeys: ["fact:x"], facts: ["SECRETFACT"], score: 1, autoDraft: false, status: "proposed", note: "", draftDir: null, sessionId: null, createdAt: ++made, snoozedUntil: null, updatedAt: Date.now(), ...over });
  const workspace = app.service.sessions.addWorkspace({ path: work, name: "Work" });
  return { app, call, card, store, work, workspace };
}

test("today shows the brief and the waiting cards, and nothing behind them", async (t) => {
  const { app, call, card } = await setup(t);
  card("one");
  card("two", { status: "ready", draftDir: "/home/someone/draft", why: "See /home/someone/Documents/tax.pdf today." });
  card("gone", { status: "discarded" });
  card("three", { status: "failed", note: "ENOENT: no such file, open '/home/someone/My Documents/a.txt'" });
  const audited = app.service.store.listAudit(500).length;
  const out = await call("GET", "/api/phone/today");
  assert.equal(out.status, 200, out.text);
  assert.equal(out.headers["cache-control"], "no-store");
  assert.deepEqual(Object.keys(out.body).sort(), ["brief", "ok", "suggestions"]);
  assert.deepEqual(Object.keys(out.body.brief).sort(), ["generatedAt", "lines"]);
  assert.equal(out.body.brief.lines[0].label, "Waiting for you");
  assert.deepEqual(out.body.suggestions.map((s: { id: string }) => s.id), ["one", "two", "three"]);
  for (const s of out.body.suggestions) assert.deepEqual(Object.keys(s).sort(), ["id", "note", "offer", "status", "title", "why"]);
  for (const secret of ["SECRETFACT", "fact:x", "/home/someone", "Documents", "draftDir"]) assert.ok(!out.text.includes(secret), secret);
  assert.equal(app.service.store.listAudit(500).length, audited);
});

test("a phone can set a card aside or say no thanks, as the computer does", async (t) => {
  const { call, card, store } = await setup(t);
  card("one");
  card("two");
  const later = await call("POST", "/api/phone/suggestions/one/later");
  assert.equal(later.status, 200, later.text);
  assert.deepEqual(later.body, { ok: true });
  assert.equal(store.get("one")!.status, "snoozed");
  assert.ok(store.get("one")!.snoozedUntil! > Date.now());
  assert.deepEqual((await call("POST", "/api/phone/suggestions/two/discard")).body, { ok: true });
  assert.equal(store.get("two")!.status, "discarded");
  assert.equal((await call("POST", "/api/phone/suggestions/two/discard")).status, 409);
  assert.equal((await call("POST", "/api/phone/suggestions/nope/later")).status, 404);
});

test("everything else about suggestions and the picture stays closed to a phone", async (t) => {
  const { call, card, store } = await setup(t);
  card("one", { status: "ready" });
  const closed: Array<[string, string]> = [
    ...["accept", "use", "never", "change", "job", "undo", "close", "draft"].map((a): [string, string] => ["POST", `/api/phone/suggestions/one/${a}`]),
    ["GET", "/api/phone/suggestions/one/draft"],
    ["GET", "/api/phone/suggestions"],
    ["GET", "/api/phone/suggestions/one/later"],
    ["POST", "/api/phone/suggestions/one/later/more"],
    ["POST", "/api/phone/suggestions/one/discard/more"],
    ["POST", "/api/phone/suggestions/scan"],
    ["POST", "/api/phone/suggestions/sources"],
    ["POST", "/api/phone/suggestions/facts"],
    ["POST", "/api/phone/suggestions/auto-drafts"],
    ["POST", "/api/phone/today"],
    ["GET", "/api/phone/today/one"],
    ["GET", "/api/phone/picture"],
    ["POST", "/api/phone/picture"],
    ["DELETE", "/api/phone/picture"],
    ["PUT", "/api/phone/picture/one"],
    ["GET", "/api/suggestions"],
    ["POST", "/api/suggestions/one/later"],
    ["GET", "/api/faraday-picture"],
    ["PUT", "/api/faraday-picture"],
  ];
  for (const [method, path] of closed) assert.equal((await call(method, path, method === "GET" || method === "DELETE" ? undefined : { choice: "a" })).status, 403, `${method} ${path}`);
  assert.equal(store.get("one")!.status, "ready");
  assert.equal((await call("GET", "/api/phone/today", undefined, "not-a-key")).status, 401);
});

test("the line about the newest step names no command, prompt or folder", () => {
  const started = (name: string, args: Record<string, unknown>) => ({ type: "tool.started", data: { name, arguments: args } }) as never;
  assert.equal(toolDetail(started("run_command", { command: "curl SECRET" }), false), "Running a command");
  assert.equal(toolDetail(started("fs_read", { path: "/home/me/private/report.pdf" }), false), "Reading report.pdf");
  assert.equal(toolDetail(started("fs_read", { path: "a\\b\\report.pdf" }), false), "Reading report.pdf");
  assert.equal(toolDetail(started("fs_read", { path: "notes/report.pdf" }), true), "Reading a file");
  assert.equal(toolDetail(started("fs_write", { path: "x/\u202Eevil\n.txt" }), false), "Writing evil.txt");
  assert.equal(toolDetail(started("web_search", { query: "SECRET" }), false), "Searching the web");
  assert.equal(toolDetail(started("mcp__mail__SECRET", {}), false), "Using a tool");
  assert.equal(toolDetail(started("constructor", {}), false), "Using a tool");
  assert.ok(toolDetail(started("fs_read", { path: "n".repeat(300) }), false).length <= 80);
});

test("state carries the line, without the file name in a private chat", async (t) => {
  const { app, call, workspace } = await setup(t);
  const service = app.service;
  const start = (id: string, route: "auto" | "private") => {
    const session = service.sessions.createSession(workspace.id);
    service.store.createRun({ id, sessionId: session.id, workspaceId: workspace.id, status: "acting", mode: "ask", access: "ask", route, model: "m", prompt: "p", startedAt: 1 });
    return session;
  };
  const open = start("run_open", "auto");
  const shut = start("run_shut", "private");
  start("run_idle", "auto");
  for (const [session, runId] of [[open, "run_open"], [shut, "run_shut"]] as const) {
    service.emitEvent(session.id, runId, "tool.started", { name: "run_command", arguments: { command: "SECRET" } });
    service.emitEvent(session.id, runId, "tool.started", { name: "fs_read", arguments: { path: "/x/report.pdf" } });
  }
  const running = (await call("GET", "/api/phone/state")).body.running as Array<{ id: string; detail?: string }>;
  const detail = Object.fromEntries(running.map((run) => [run.id, run.detail]));
  assert.deepEqual(detail, { run_open: "Reading report.pdf", run_shut: "Reading a file", run_idle: undefined });
});
