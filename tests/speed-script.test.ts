// scripts/model-check/speed.mjs runs a model's jobs with a switch off and on, and reports the two side by side.
import { execFile } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeServer } from "./helpers/fakeServer.ts";
import { tempDir } from "./helpers.ts";

test("speed.mjs runs a switch off and on and reports passes and both times", async () => {
  const described: boolean[] = [];
  const server = createFakeServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: [{ name: "stand:latest", capabilities: ["tools"] }] }));
    if (req.url !== "/api/chat") return void res.end(JSON.stringify({ capabilities: ["tools"] }));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Array<{ content: string }> };
    described.push(/\n- fs_read: /.test(body.messages[0]!.content));
    res.end(`${JSON.stringify({ message: { content: "Done." }, done: true, prompt_eval_count: 10, eval_count: 3 })}\n`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}`;
  const work = tempDir("faraday-speed-script-");
  try {
    const args = ["scripts/model-check/speed.mjs", "--model", "stand", "--switch", "tools-once", "--reps", "1", "--sets", "check", "--only", "a", "--work", work.dir, "--ollama", url, "--comfy", "http://127.0.0.1:1"];
    const out = await new Promise<string>((done, fail) => execFile(process.execPath, args, { timeout: 200_000 }, (error, stdout, stderr) => (error ? fail(new Error(stderr || stdout)) : done(stdout))));
    assert.match(out, /set\s+switch\s+passed\s+first word\s+total time/);
    assert.match(out, /check\s+off\s+\d+ of \d+/);
    assert.match(out, /check\s+tools-once\s+\d+ of \d+/);
    assert.ok(described.includes(true) && described.includes(false), "one arm described the tools and the other did not");
  } finally {
    work.cleanup();
    server.closeAllConnections?.();
    server.close();
  }
});

test("the switches the jobs cannot show are measured by a probe of their own", async () => {
  const models: string[] = [];
  const server = createFakeServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: ["stand:latest", "gemma4:12b"].map((name) => ({ name, capabilities: ["tools"] })) }));
    if (req.url !== "/api/chat") return void res.end(JSON.stringify({ capabilities: ["tools"] }));
    models.push((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string }).model);
    res.end(`${JSON.stringify({ message: { content: "ready" }, done: true, prompt_eval_count: 10, eval_count: 3 })}\n`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const { port } = server.address() as { port: number };
  const work = tempDir("faraday-speed-probe-");
  const probe = (name: string, arm: string) =>
    new Promise<{ passed: number; runs: number; ms: number }>((done, fail) => {
      const args = ["scripts/model-check/probe.mjs", "--model", "stand", "--switch", name, "--arm", arm, "--reps", "1", "--work", work.dir, "--ollama", `http://127.0.0.1:${port}`, "--comfy", "http://127.0.0.1:1"];
      execFile(process.execPath, args, { timeout: 100_000 }, (error, stdout, stderr) => (error ? fail(new Error(stderr || stdout)) : done(JSON.parse(stdout.trim().split("\n").at(-1)!))));
    });
  try {
    assert.equal((await probe("helper-model", "off")).passed, 1);
    assert.ok(models.includes("gemma4:12b"));
    models.length = 0;
    assert.equal((await probe("helper-model", "helper-model")).passed, 1);
    assert.ok(!models.includes("gemma4:12b"), "with the switch on only the main model is used");
    assert.equal((await probe("library-last", "library-last")).runs, 1);
    assert.equal((await probe("subagent-trim", "off")).runs, 1);
  } finally {
    work.cleanup();
    server.closeAllConnections?.();
    server.close();
  }
});
