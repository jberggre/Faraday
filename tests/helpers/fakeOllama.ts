// A stand-in Ollama and OpenAI-style server on this computer. It records what it was asked.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeModel {
  name: string;
  contextLength?: number;
}

export interface FakeServer {
  url: string;
  /** Request bodies sent to /api/chat or /v1/chat/completions, oldest first. */
  chats: Array<Record<string, any>>;
  /** When set, the next chat replies wait for it. */
  hold: Promise<void> | null;
  /** When set, decides each Ollama reply, so a test can ask for tool calls. */
  reply: ((body: Record<string, any>) => Promise<{ content: string; tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }> }>) | null;
  close(): Promise<void>;
}

export async function fakeOllama(models: FakeModel[], options: { hosted?: Array<Record<string, unknown>> } = {}): Promise<FakeServer> {
  const fake: FakeServer = { url: "", chats: [], hold: null, reply: null, close: async () => {} };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const send = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/tags") return send({ models: models.map((m) => ({ name: m.name, size: 1000, capabilities: ["tools"], details: { context_length: m.contextLength } })) });
    if (req.url === "/api/show") return send({ capabilities: ["tools"] });
    if (req.url === "/v1/models") return send({ data: options.hosted ?? [] });
    // Asked before a local model loads when ComfyUI answers on this computer. Not a chat.
    if (req.url === "/api/ps") return send({ models: [] });
    const body = JSON.parse(raw || "{}") as Record<string, any>;
    fake.chats.push(body);
    if (fake.hold) await fake.hold;
    const text = `reply from ${body.model}`;
    if (req.url === "/v1/chat/completions") return send({ choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
    const message = fake.reply ? await fake.reply(body) : { content: text };
    send({ message, done: true, done_reason: "stop", prompt_eval_count: 5, eval_count: 3 });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return fake;
}
