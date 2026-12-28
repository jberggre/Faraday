// In the console, Enter while a job runs adds the message to that job.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { Console } from "../apps/cli/src/tui/console.ts";
import { createFakeServer } from "./helpers/fakeServer.ts";
import { copyFixture, tempDir } from "./helpers.ts";

test("a message typed while a job runs is added to it, and stays in the box if it cannot be", async () => {
  const added: Array<[string, string]> = [];
  let fail = false;
  const backend = {
    addToRun: async (runId: string, text: string) => {
      if (fail) throw new Error("That job has already finished. Send this as a new message.");
      added.push([runId, text]);
    },
    sendMessage: async () => assert.fail("not a new message"),
  };
  const console_ = new Console(backend as never, {} as never) as unknown as { busy: boolean; activeRunId: string; composer: string; message: string; setComposer(text: string): void; submitComposer(): Promise<void> };
  console_.busy = true;
  console_.activeRunId = "run_1";
  console_.setComposer("and also this");
  await console_.submitComposer();
  assert.deepEqual(added, [["run_1", "and also this"]]);
  assert.equal(console_.composer, "");
  fail = true;
  console_.setComposer("too late");
  await console_.submitComposer();
  assert.equal(console_.composer, "too late");
  assert.match(console_.message, /already finished/);
});

test("work run in the terminal shows the tests Faraday runs by itself after a change", async (t) => {
  const reply = (message: object) => [{ message, done: false }, { done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 }].map((line) => JSON.stringify(line)).join("\n") + "\n";
  const right = "export function add(a, b) {\n  return a + b;\n}\n\nexport function multiply(a, b) {\n  return a * b;\n}\n";
  let asked = 0;
  const server = createFakeServer(async (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.method === "GET") return void res.end(JSON.stringify({ models: [{ name: "fake:latest", size: 1000, capabilities: ["tools"], details: {} }] }));
    for await (const _ of req);
    res.end(reply(++asked === 1 ? { content: "", tool_calls: [{ function: { name: "fs_write", arguments: { path: "src/calc.mjs", content: right } } }] } : { content: "Fixed add." }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const home = tempDir();
  const project = copyFixture();
  t.after(() => {
    server.close();
    home.cleanup();
    project.cleanup();
  });
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["--disable-warning=ExperimentalWarning", resolve("apps/cli/src/main.ts"), ...args], { env: { ...process.env, FARADAY_HOME: home.dir, FARADAY_NO_HELPER_PROBE: "1" }, timeout: 90_000 });
  await cli("fleet", "set-local", "fake:latest", "--url", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  const out = await cli("work", "run", "Fix add", "--workspace", project.dir, "--mode", "build", "--access", "auto", "--route", "private");
  assert.match(out.stdout, /Faraday ran `npm test` after the last change, and it passed\./, out.stdout + out.stderr);
});
