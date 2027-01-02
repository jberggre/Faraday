// A picture attached to a chat whose model cannot see: the Picture Reader looks first, and its description goes on.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFaradayServer, type FaradayServer } from "../apps/daemon/src/server.ts";
import { PERSONAL_MARK } from "../packages/kernel/src/index.ts";
import { copyFixture, tempDir } from "./helpers.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpphwAAAABJRU5ErkJggg==", "base64");
interface Chat {
  model: string;
  messages: Array<{ role: string; content: string; images?: string[] }>;
}

test("the Picture Reader describes a picture, and only its description reaches the model that cannot see", async (t) => {
  const tmp = tempDir();
  const project = copyFixture();
  const chats: Chat[] = [];
  const ollama = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: [{ name: "blind:latest" }, { name: "seer:latest" }] }));
    if (req.url === "/api/show") return void res.end(JSON.stringify({ capabilities: body.includes("seer") ? ["completion", "vision"] : ["completion", "tools"] }));
    if (req.url === "/api/ps") return void res.end(JSON.stringify({ models: [] }));
    const chat = JSON.parse(body) as Chat;
    if (req.url === "/api/chat") chats.push(chat);
    const content = chat.model === "seer:latest" ? "A single grey dot." : "It is a dot.";
    res.end(`${JSON.stringify({ message: { role: "assistant", content }, done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: 3 })}\n`);
  });
  const ollamaUrl = await new Promise<string>((done) => ollama.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(ollama.address() as { port: number }).port}`)));
  const webDist = join(tmp.dir, "web");
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, "index.html"), "<html><head></head></html>");
  const running: FaradayServer = await createFaradayServer({ dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "tok", webDist });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    ollama.close();
    project.cleanup();
    tmp.cleanup();
  });
  running.service.config.updateModels({ ...running.service.config.config.models, ollamaUrl, localModel: "blind:latest", providers: [] });
  const base = running.url.replace(/\/$/, "");
  const auth = { authorization: "Bearer tok" };
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...auth, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const workspaceId = (running.service.store.listWorkspaces()[0] ?? (await json("POST", "/api/workspaces", { path: project.dir, name: "p" })).body).id as string;
  const session = (await json("POST", "/api/sessions", { workspaceId })).body.id as string;
  const photo = (await (await fetch(`${base}/api/attachments?name=dot.png`, { method: "POST", headers: { ...auth, "content-type": "application/octet-stream" }, body: new Uint8Array(PNG) })).json()) as { id: string };
  const finished = async (turns: number) => {
    for (let i = 0; i < 300; i++) {
      const detail = (await json("GET", `/api/sessions/${session}`)).body;
      if (detail.runs.filter((run: { status: string }) => ["done", "failed"].includes(run.status)).length >= turns) return detail;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error("run did not finish");
  };

  assert.deepEqual((await json("GET", `/api/attachments/can-see?route=auto&workspaceId=${workspaceId}`)).body, { model: "blind:latest", seesImages: false, instead: false, reader: "seer:latest" });
  const sent = await json("POST", `/api/sessions/${session}/messages`, { text: "What is this?", mode: "ask", attachments: [photo.id] });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const detail = await finished(1);
  assert.equal(detail.runs.at(-1).status, "done", detail.runs.at(-1).error);

  assert.equal(chats[0]!.model, "seer:latest", "the Picture Reader goes first");
  assert.deepEqual(chats[0]!.messages.at(-1)!.images, [PNG.toString("base64")]);
  const main = chats.filter((chat) => chat.model === "blind:latest").at(-1)!;
  assert.ok(main.messages.every((message) => !message.images), "the picture itself does not go on");
  const asked = main.messages.at(-1)!.content;
  assert.ok(asked.includes("A single grey dot.") && asked.includes(PERSONAL_MARK));

  // A follow-up has the description without the picture being looked at again.
  await json("POST", `/api/sessions/${session}/messages`, { text: "What colour?", mode: "ask" });
  await finished(2);
  assert.equal(chats.filter((chat) => chat.model === "seer:latest").length, 1);
  assert.ok(chats.at(-1)!.messages.some((message) => message.content.includes("A single grey dot.")));
});
