// A daemon with a paired phone and a stand-in model, for the phone tests.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { createFaradayServer } from "../../apps/daemon/src/server.ts";
import { FaradayService } from "../../packages/kernel/src/index.ts";
import { tempDir } from "../helpers.ts";
import { fakeOllama } from "./fakeOllama.ts";

export const HOST = "desk.tail1234.ts.net";
export const SERVE = { host: HOST, "x-forwarded-host": HOST, "x-forwarded-for": "100.64.0.7", "x-forwarded-proto": "https", "tailscale-user-login": "owner@example.com" };
const read = async (args: string[]) => args[0] === "status" ? JSON.stringify({ BackendState: "Running", Self: { DNSName: `${HOST}.` } }) : JSON.stringify({ Web: {} });

export interface Answer { status: number; body: any; text: string; headers: any }
export const until = async (what: string, ok: () => unknown, ms = 8000) => {
  for (const end = Date.now() + ms; !(await ok()); ) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

export async function setup(t: { after(fn: () => unknown): void }, options: { handsOff?: boolean } = {}) {
  const tmp = tempDir();
  const web = join(tmp.dir, "web"), work = join(tmp.dir, "work"), data = join(tmp.dir, "data"), priv = join(tmp.dir, "priv");
  for (const d of [web, work, priv]) mkdirSync(d);
  writeFileSync(join(web, "index.html"), "<html><head></head><body></body></html>");
  writeFileSync(join(work, "a.txt"), "hello\n");
  const fake = await fakeOllama([{ name: "main:7b" }], { hosted: [{ id: "far-model", context_length: 90_000 }] });
  process.env.FARADAY_TEST_KEY = "test-key-not-real";
  const models = { ollamaUrl: fake.url, localModel: "main:7b", localContextWindow: 48_000, comfyUrl: "http://127.0.0.1:9",
    providers: [{ id: "far", label: "Far", kind: "openai" as const, baseUrl: `${fake.url}/v1`, model: "far-model", apiKeyEnv: "FARADAY_TEST_KEY", private: false }] };
  const pre = new FaradayService({ dataDir: data, seedSample: false, startScheduler: false });
  await pre.init();
  pre.config.updateModels(models);
  pre.close();
  const start = () => createFaradayServer({ dataDir: data, port: 0, seedSample: false, startScheduler: false, token: "the-key", webDist: web, tailscale: read });
  let app = await start();
  const shut = async () => { const c = app.close(); app.server.closeAllConnections?.(); await c; };
  t.after(async () => { await shut(); await fake.close(); tmp.cleanup(); });
  const call = (method: string, path: string, o: { key?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> =>
    new Promise((done, fail) => {
      const req = request({ host: "127.0.0.1", port: app.port, path, method, headers: { ...(o.key ? { authorization: `Bearer ${o.key}` } : {}), ...o.headers } }, (res) => {
        const chunks: Buffer[] = [];
        const finish = () => { const text = Buffer.concat(chunks).toString("utf8"); let body: any = {}; try { body = JSON.parse(text); } catch {} done({ status: res.statusCode ?? 0, body, text, headers: res.headers }); };
        res.on("data", (c) => chunks.push(c));
        if (String(res.headers["content-type"]).startsWith("text/event-stream")) setTimeout(() => { finish(); req.destroy(); }, 60);
        else res.on("end", finish);
      });
      req.on("error", fail);
      req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
    });
  /** Bytes exactly as written, so nothing normalizes them. */
  const raw = (head: string): Promise<string> => new Promise((done) => {
    let out = "";
    const s = connect(app.port, "127.0.0.1", () => s.write(head));
    s.on("data", (d) => (out += d));
    const end = () => { s.destroy(); done(out); };
    s.on("close", end); s.on("error", end); setTimeout(end, 500);
  });
  const owner = (method: string, path: string, body?: unknown) => call(method, path, { key: "the-key", body });
  const far = (method: string, path: string, o: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) => call(method, path, { ...o, headers: { ...SERVE, ...o.headers } });
  const pairPhone = async (name = "Pixel") => {
    await owner("PUT", "/api/phone-access", { enabled: true });
    const link: string = (await owner("POST", "/api/phone-access/code")).body.link;
    const made = await far("POST", "/api/phone/pair", { body: { code: link.split("#pair=")[1], name } });
    assert.equal(made.status, 200, made.text);
    return { key: made.body.key as string, id: made.body.device.id as string };
  };
  const workspace = app.service.sessions.addWorkspace({ path: work, name: "Work" });
  const chat = (title = "A chat", ws = workspace.id) => app.service.sessions.createSession(ws, title).id;
  const privWs = () => app.service.sessions.addWorkspace({ path: priv, name: "SecretProject", private: true });
  const done = async (runId: string) => { await until(`run ${runId}`, () => ["done", "failed", "cancelled"].includes(app.service.store.getRun(runId)!.status)); return app.service.store.getRun(runId)!; };
  const restart = async () => { await shut(); app = await start(); };
  return { get app() { return app; }, fake, data, work, tmp, call, raw, owner, far, pairPhone, workspace, privWs, chat, done, restart };
}

/** Makes the local pretend ask for one tool, then finish. */
export const toolOnce = (fake: { reply: any }, name: string, args: Record<string, unknown>) => {
  fake.reply = async (body: any) => body.messages.some((m: any) => m.role === "tool") ? { content: "finished" } : { content: "", tool_calls: [{ function: { name, arguments: args } }] };
};
