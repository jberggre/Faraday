// Phone use: off until the owner turns it on, reachable only through the owner's Tailscale network, and a paired
// device's key opens the phone routes and nothing else.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import type { Action, Approval } from "../packages/protocol/src/index.ts";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { tailscaleState } from "../apps/daemon/src/phoneAccess.ts";
import { computerOnly } from "../apps/daemon/src/phoneApproval.ts";
import { isPushEndpoint, pushToPhones } from "../apps/daemon/src/phonePush.ts";
import { qrMatrix } from "../apps/web/src/phone/qr.ts";
import { tempDir } from "./helpers.ts";

const HOST = "desk.tail1234.ts.net";
// What `tailscale serve` adds to each request it hands on.
const SERVE = { host: HOST, "x-forwarded-host": HOST, "x-forwarded-for": "100.64.0.7", "x-forwarded-proto": "https", "tailscale-user-login": "owner@example.com" };

const read = async (args: string[]) =>
  args[0] === "status" ? JSON.stringify({ BackendState: "Running", Self: { DNSName: `${HOST}.` } }) : JSON.stringify({ Web: {} });

interface Answer {
  status: number;
  body: Record<string, any>;
  text: string;
}

async function setup(t: { after(fn: () => unknown): void }) {
  const tmp = tempDir();
  const web = join(tmp.dir, "web");
  const work = join(tmp.dir, "work");
  mkdirSync(web);
  mkdirSync(work);
  writeFileSync(join(web, "index.html"), "<html><head></head><body></body></html>");
  const app = await createFaradayServer({ dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "the-key", webDist: web, tailscale: read });
  t.after(async () => {
    const closed = app.close();
    app.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
  });
  const call = (method: string, path: string, options: { key?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> =>
    new Promise((done, fail) => {
      const req = request({ host: "127.0.0.1", port: app.port, path, method, headers: { ...(options.key ? { authorization: `Bearer ${options.key}` } : {}), ...options.headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: Record<string, any> = {};
          try {
            body = JSON.parse(text);
          } catch {
            // a page
          }
          done({ status: res.statusCode ?? 0, body, text });
        });
      });
      req.on("error", fail);
      req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
    });
  const owner = (method: string, path: string, body?: unknown) => call(method, path, { key: "the-key", body });
  const far = (method: string, path: string, options: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    call(method, path, { ...options, headers: { ...SERVE, ...options.headers } });
  const pairPhone = async (name = "Pixel") => {
    await owner("PUT", "/api/phone-access", { enabled: true });
    const link: string = (await owner("POST", "/api/phone-access/code")).body.link;
    const made = await far("POST", "/api/phone/pair", { body: { code: link.split("#pair=")[1], name } });
    assert.equal(made.status, 200, made.text);
    return { key: made.body.key as string, id: made.body.device.id as string, link };
  };
  const workspace = app.service.sessions.addWorkspace({ path: work, name: "Work" });
  const session = app.service.sessions.createSession(workspace.id, "A chat");
  return { app, call, owner, far, pairPhone, workspace, session };
}

const action = (over: Partial<Action> = {}): Action => ({
  kind: "execute",
  tool: "run_command",
  summary: "Run a command",
  preview: { kind: "command", body: "rm -r build\n".repeat(200) },
  effects: {},
  dataClasses: [],
  reversible: false,
  risk: "high",
  ownerAct: false,
  ...over,
});

test("phone access is off at first, and nothing comes in from outside", async (t) => {
  const { far, call, owner } = await setup(t);
  for (const path of ["/", "/api/health", "/api/bootstrap"]) assert.equal((await far("GET", path, { key: "the-key" })).status, 403, path);
  assert.equal((await far("POST", "/api/phone/pair", { body: { code: "0".repeat(32) } })).status, 403);
  assert.equal((await owner("POST", "/api/phone-access/code")).status, 409);
  assert.equal((await call("GET", "/api/health", { key: "the-key" })).status, 200);
});

test("when on, this computer's own key and entry codes still never work from another device", async (t) => {
  const { app, far, call, owner } = await setup(t);
  await owner("PUT", "/api/phone-access", { enabled: true });
  assert.equal((await far("GET", "/")).status, 200);
  assert.equal((await far("GET", "/api/health", { key: "the-key" })).status, 401);
  assert.equal((await far("GET", "/api/health?token=the-key")).status, 401);
  const code = app.entryLink().split("#enter=")[1];
  assert.equal((await far("POST", "/api/enter", { body: { code } })).status, 403);
  // A loopback name does not make a request from the network local.
  assert.equal((await far("GET", "/api/health", { key: "the-key", headers: { host: "127.0.0.1" } })).status, 403);
  assert.equal((await call("GET", "/api/health", { key: "the-key", headers: { "x-forwarded-for": "100.64.0.9" } })).status, 403);
});

test("Funnel, a missing login and another name are all turned away", async (t) => {
  const { far, call, pairPhone } = await setup(t);
  const { key } = await pairPhone();
  assert.equal((await far("GET", "/api/phone/state", { key })).status, 200);
  assert.equal((await far("GET", "/api/phone/state", { key, headers: { "tailscale-funnel-request": "?1" } })).status, 403);
  assert.equal((await call("GET", "/api/phone/state", { key, headers: { host: HOST } })).status, 403);
  assert.equal((await far("GET", "/api/phone/state", { key, headers: { host: "evil.example", "x-forwarded-host": "evil.example" } })).status, 403);
  assert.equal((await far("GET", "/api/phone/state", { key, headers: { "x-forwarded-host": "other.tail1234.ts.net" } })).status, 403);
  // Another account on the same network cannot use a copied key.
  assert.equal((await far("GET", "/api/phone/state", { key, headers: { "tailscale-user-login": "guest@example.com" } })).status, 401);
});

test("a pairing code works once, for ten minutes, and a new one replaces it", async (t) => {
  const { far, owner } = await setup(t);
  await owner("PUT", "/api/phone-access", { enabled: true });
  const code = async () => ((await owner("POST", "/api/phone-access/code")).body.link as string).split("#pair=")[1];
  const pair = async (value: string) => (await far("POST", "/api/phone/pair", { body: { code: value, name: "x" } })).status;
  const first = await code();
  const second = await code();
  assert.equal(await pair(first), 401);
  assert.equal(await pair("0".repeat(32)), 401);
  assert.equal(await pair(second), 200);
  assert.equal(await pair(second), 401);
  const third = await code();
  const real = Date.now;
  Date.now = () => real() + 11 * 60_000;
  try {
    assert.equal(await pair(third), 401);
  } finally {
    Date.now = real;
  }
});

test("a paired device's key opens the phone routes and nothing else", async (t) => {
  const { app, far, call, pairPhone, workspace, session } = await setup(t);
  const { key } = await pairPhone();
  const closed: Array<[string, string]> = [
    ["GET", "/api/bootstrap"], ["GET", "/api/config"], ["GET", "/api/audit"], ["GET", "/api/grants"], ["GET", `/api/sessions/${session.id}`],
    ["PUT", "/api/preferences"], ["PUT", "/api/harness"], ["PUT", "/api/privacy"], ["POST", "/api/workspaces"], ["POST", `/api/workspaces/${workspace.id}/terminal`],
    ["POST", "/api/devices/pair"], ["POST", "/api/devices/x/revoke"], ["GET", "/api/phone-access"], ["PUT", "/api/phone-access"], ["POST", "/api/phone-access/code"],
    ["POST", "/api/enter/code"], ["POST", "/api/autonomy/stop"], ["POST", `/api/sessions/${session.id}/messages`], ["POST", "/api/approvals/x"], ["POST", "/api/jobs"],
    ["POST", "/api/mcp/servers"], ["POST", "/api/memory/export"], ["GET", "/api/ledger/pools"], ["PUT", "/api/models/local"], ["GET", "/api/anything-added-later"],
  ];
  for (const [method, path] of closed) {
    assert.equal((await far(method, path, { key, body: method === "GET" ? undefined : {} })).status, 403, `${method} ${path}`);
    // The same from this computer: the limit is on the key, not on where it is used.
    assert.equal((await call(method, path, { key, body: method === "GET" ? undefined : {} })).status, 403, `local ${method} ${path}`);
  }
  assert.equal(app.service.registry.listDevices().filter((d) => !d.revoked && d.id !== "device_local_browser").length, 1);
  const state = await far("GET", "/api/phone/state", { key });
  assert.doesNotMatch(state.text, /tokenHash|the-key/);
});

test("a phone sees the whole action, may allow once or deny, and never for longer", async (t) => {
  const { app, far, pairPhone, session } = await setup(t);
  const { key } = await pairPhone();
  const verdict = { verdict: "ask" as const, code: "ask", reason: "Commands ask first." };
  const waiting = app.service.runControl.proposeApproval(action(), verdict, session.id, "run_x");
  const [item] = (await far("GET", "/api/phone/state", { key })).body.approvals;
  assert.equal(item.preview.body, action().preview.body);
  assert.equal(item.reason, "Commands ask first.");
  assert.equal(item.canAllow, true);
  for (const decision of ["session", "project", "", "always"]) assert.equal((await far("POST", `/api/phone/approvals/${item.id}`, { key, body: { decision } })).status, 403, decision);
  assert.equal(app.service.store.getApproval(item.id)?.status, "pending");
  assert.equal((await far("POST", `/api/phone/approvals/${item.id}`, { key, body: { decision: "once" } })).status, 200);
  assert.equal(await waiting, true);
  assert.equal(app.service.store.listGrants().length, 0);
  assert.equal((await far("POST", `/api/phone/approvals/${item.id}`, { key, body: { decision: "deny" } })).status, 409);
});

test("owner acts, settings and anything going online can only be denied from a phone", async (t) => {
  const { app, far, pairPhone, session } = await setup(t);
  const { key } = await pairPhone();
  const held = [action({ ownerAct: true }), action({ kind: "config" }), action({ kind: "desktop" }), action({ kind: "network", tool: "delegate" }), action({ kind: "network", tool: "cloud_fence" }), action({ kind: "destructive" })];
  for (const one of held) assert.ok(computerOnly({ action: one } as Approval), `${one.kind} ${one.tool}`);
  const waiting = app.service.runControl.proposeApproval(held[4], { verdict: "ask", code: "cloud_fence", reason: "" }, session.id, "run_x");
  const [item] = (await far("GET", "/api/phone/state", { key })).body.approvals;
  assert.equal(item.canAllow, false);
  assert.equal((await far("POST", `/api/phone/approvals/${item.id}`, { key, body: { decision: "once" } })).status, 403);
  assert.equal(app.service.store.getApproval(item.id)?.status, "pending");
  assert.equal((await far("POST", `/api/phone/approvals/${item.id}`, { key, body: { decision: "deny" } })).status, 200);
  assert.equal(await waiting, false);
});

test("a message from a phone asks first, whatever the computer's setting, and takes no other choices", async (t) => {
  const { app, far, pairPhone, session } = await setup(t);
  const { key } = await pairPhone();
  app.service.updatePreferences({ access: "auto" });
  // A model engine running on the test computer must not count.
  app.service.config.updateModels({ ollamaUrl: "http://127.0.0.1:9" });
  app.service.gateway.invalidateLocalProbe();
  // With no model chosen it says so, as the computer does.
  assert.equal((await far("POST", `/api/phone/chats/${session.id}/messages`, { key, body: { text: "hello" } })).status, 409);
  app.service.gateway.isUnaskedDemo = () => false;
  const started: unknown[] = [];
  app.service.runControl.startTurn = ((id: string, input: unknown) => (started.push([id, input]), { runId: "run_1", sessionId: id })) as typeof app.service.runControl.startTurn;
  const sent = await far("POST", `/api/phone/chats/${session.id}/messages`, { key, body: { text: " hello ", access: "full", confirmFull: "x", route: "best", mode: "build", skills: ["a"], allowDemo: true } });
  assert.equal(sent.status, 202, sent.text);
  assert.deepEqual(started, [[session.id, { text: "hello", access: "ask" }]]);
});

test("removing a phone shuts it out at once, and closes its open connection", async (t) => {
  const { app, far, owner, pairPhone } = await setup(t);
  const { key, id } = await pairPhone();
  const stream = await fetch(`${app.url}api/events`, { headers: { authorization: `Bearer ${key}` } });
  const reader = stream.body!.getReader();
  await reader.read();
  assert.equal((await owner("POST", `/api/devices/${id}/revoke`)).status, 200);
  const rest = async () => {
    for (;;) if ((await reader.read()).done) return "ended";
  };
  assert.equal(await rest().catch(() => "ended"), "ended");
  assert.equal((await far("GET", "/api/phone/state", { key })).status, 401);
});

test("turning phone access off, or unpairing from the phone, ends it", async (t) => {
  const { far, owner, pairPhone } = await setup(t);
  const { key } = await pairPhone();
  await owner("PUT", "/api/phone-access", { enabled: false });
  assert.equal((await far("GET", "/api/phone/state", { key })).status, 403);
  await owner("PUT", "/api/phone-access", { enabled: true });
  assert.equal((await far("POST", "/api/phone/forget", { key, body: {} })).status, 200);
  assert.equal((await far("GET", "/api/phone/state", { key })).status, 401);
});

test("only a .ts.net name is taken", async (t) => {
  const { owner } = await setup(t);
  for (const host of ["example.com", "10.0.0.5", "a.ts.net.evil.com", "*.ts.net"]) {
    assert.equal((await owner("PUT", "/api/phone-access", { enabled: true, host })).status, 400, host);
  }
});

test("Tailscale's state is read, and Funnel on Faraday's port is noticed", async () => {
  const serve = { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3210" } } } }, AllowFunnel: { [`${HOST}:443`]: true } };
  const found = await tailscaleState(3210, async (args) => (args[0] === "serve" ? JSON.stringify(serve) : read(args)));
  assert.deepEqual(found, { installed: true, running: true, host: HOST, serving: true, funnel: true });
  assert.equal((await tailscaleState(32, async (args) => (args[0] === "serve" ? JSON.stringify(serve) : read(args)))).serving, false);
  assert.deepEqual(await tailscaleState(3210, async () => null), { installed: false, running: false, host: "", serving: false, funnel: false });
});

test("a phone notice carries nothing, and goes only to a real push service", async (t) => {
  const { app, far, pairPhone } = await setup(t);
  const { key, id } = await pairPhone();
  for (const endpoint of ["http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://evil.example/fcm.googleapis.com", "https://fcm.googleapis.com:8443/x", "https://a@fcm.googleapis.com/x"]) {
    assert.equal(isPushEndpoint(endpoint), false, endpoint);
    assert.equal((await far("PUT", "/api/phone/push", { key, body: { endpoint } })).status, 400, endpoint);
  }
  const endpoint = "https://fcm.googleapis.com/fcm/send/abc";
  assert.equal((await far("PUT", "/api/phone/push", { key, body: { endpoint } })).status, 200);
  const sent: Array<[string, RequestInit]> = [];
  const post = async (to: string, init: RequestInit) => (sent.push([to, init]), { status: 201 });
  await pushToPhones(app.service, post);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], endpoint);
  assert.equal(sent[0][1].body, undefined);
  assert.match(String((sent[0][1].headers as Record<string, string>).authorization), /^vapid t=[\w-]+\.[\w-]+\.[\w-]{86}, k=[\w-]{87}$/);
  app.service.registry.revokeDevice(id);
  await pushToPhones(app.service, post);
  assert.equal(sent.length, 1);
});

test("the QR code has its three corners and grows with the link", () => {
  const grid = qrMatrix(`https://${HOST}/#pair=${"a".repeat(32)}`);
  assert.equal(grid.length, 37);
  for (const [x, y] of [[0, 0], [30, 0], [0, 30]]) assert.ok(grid[y][x] && grid[y + 3][x + 3] && !grid[y + 1][x + 1]);
  assert.throws(() => qrMatrix("x".repeat(400)));
});

test("a phone sees the picker's choices and picks a model, but not an agent app", async (t) => {
  const { far, pairPhone, session, app } = await setup(t);
  app.service.config.updateModels({ ollamaUrl: "http://127.0.0.1:1", providers: [] });
  const { key } = await pairPhone();
  const models = await far("GET", "/api/phone/models", { key });
  assert.equal(models.status, 200, models.text);
  assert.ok((models.body as unknown as Array<{ id: string }>).some((resource) => resource.id === "ollama"));
  const target = `/api/phone/chats/${session.id}/target`;
  assert.equal((await far("PUT", target, { key, body: { provider: "claude", model: "sonnet" } })).status, 403);
  assert.equal((await far("PUT", target, { key, body: { provider: "ollama", model: "main:7b" } })).status, 200);
  const chat = await far("GET", `/api/phone/chats/${session.id}`, { key });
  assert.deepEqual(chat.body.target, { provider: "ollama", model: "main:7b" });
  assert.equal(chat.body.staysLocal, false);
});
