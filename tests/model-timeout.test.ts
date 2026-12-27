import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { OllamaAdapter } from "../packages/kernel/src/models.ts";
import { noAnswerInTime } from "../packages/kernel/src/thinking.ts";

const request = { messages: [{ role: "user" as const, content: "Hi" }], tools: [], workspace: { id: "w", name: "w", path: "/tmp", createdAt: 0, isGit: false, private: false }, mode: "ask" as const, privateMode: false };

async function engine(reply: (send: () => void) => void): Promise<{ url: string; close: () => void }> {
  const server = createServer((_req, res) => reply(() => res.end(`${JSON.stringify({ message: { content: "slow but here" }, done: true })}\n`)));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

test("a limit past 300 s does not go through fetch, which gives up at 300 s", async () => {
  const slow = await engine((send) => send());
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError("fetch failed", { cause: new Error("Headers Timeout Error") }); }) as typeof fetch;
  try {
    const adapter = new OllamaAdapter(slow.url, "fake:latest", { timeoutMs: 900_000 });
    assert.equal((await adapter.chat(request)).text, "slow but here");
    let streamed = "";
    await adapter.chat(request, (delta) => { streamed += delta; });
    assert.equal(streamed, "slow but here");
  } finally {
    globalThis.fetch = original;
    slow.close();
  }
});

test("the long wait still ends when its own time or the caller ends it, and says it timed out", async () => {
  const silent = await engine(() => undefined);
  try {
    const adapter = new OllamaAdapter(silent.url, "fake:latest", { timeoutMs: 900_000 });
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped by the owner")), 100);
    await assert.rejects(adapter.chat({ ...request, signal: stop.signal }), /stopped by the owner/);
    await assert.rejects(new OllamaAdapter(silent.url, "fake:latest", { timeoutMs: 200 }).chat(request), /aborted due to timeout/);
    const message = noAnswerInTime(adapter, 900_000);
    assert.match(message, /timed out.*within 15 minutes/);
    assert.doesNotMatch(message, /Ollama is running/);
  } finally {
    silent.close();
  }
});
