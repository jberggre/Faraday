// After a change to code that nothing tested, Faraday runs the project's own tests, within the usual permission rules.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeServer } from "./helpers/fakeServer.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";
import { projectTestCommand } from "../packages/kernel/src/autoCheck.ts";
import type { FaradayService } from "../packages/kernel/src/index.ts";

const text = (content: string) => [{ message: { content }, done: false }, { done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 }];
const write = (body: string) => [{ message: { content: "", tool_calls: [{ function: { name: "fs_write", arguments: { path: "src/calc.mjs", content: body } } }] }, done: false }, { done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 }];
const RIGHT = "export function add(a, b) {\n  return a + b;\n}\n\nexport function multiply(a, b) {\n  return a * b;\n}\n";
const WRONG = RIGHT.replace("a + b", "a * b");

async function run(replies: object[][], options: { access?: "auto" | "ask"; deny?: boolean; testScript?: string; unwatched?: boolean } = {}) {
  const requests: Array<Array<{ role: string; content?: string }>> = [];
  const server = createFakeServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "fake:latest", size: 1_000_000, capabilities: ["tools"], details: { parameter_size: "1B" } }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Array<{ role: string }> }).messages);
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end(replies[Math.min(requests.length - 1, replies.length - 1)].map((line) => JSON.stringify(line)).join("\n") + "\n");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const made = await makeService();
  const service: FaradayService = made.service;
  await service.connections.setLocalModel({ localModel: "fake:latest", ollamaUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, localContextWindow: 32768, localTimeoutMs: 30_000 });
  const folder = copyFixture().dir;
  if (options.testScript) writeFileSync(join(folder, "package.json"), JSON.stringify({ type: "module", scripts: { test: options.testScript } }));
  const session = service.sessions.createSession(service.sessions.addWorkspace({ path: folder, name: "calc" }).id);
  // A yes given earlier for this project, which a phone's or a watch's run must not use.
  if (options.unwatched) service.store.addGrant({ id: "grant_1", kind: "execute", tool: "run_check", scope: "project", workspaceId: service.store.getSession(session.id)!.workspaceId, createdAt: 1, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const approvals: string[] = [];
  const runId = service.runControl.startTurn(session.id, { text: "Fix add", mode: "build", access: options.access ?? "auto", route: "private" }, {
    ...(options.unwatched ? { autonomous: true, noGrants: true } : {}),
    approve: async (action) => {
      approvals.push(action.summary);
      return options.deny && action.tool === "run_check" ? "deny" : "once";
    },
  }).runId;
  const result = await service.runControl.waitForRun(runId);
  const checks = service.store.listEvents(session.id).filter((event) => event.type === "check.finished");
  made.cleanup();
  await new Promise<void>((done) => server.close(() => done()));
  return { result, requests, checks, approvals };
}

test("a change nothing tested is tested by Faraday, without another model call", async () => {
  const out = await run([write(RIGHT), text("Fixed add.")]);
  assert.equal(out.result.status, "done", out.result.error);
  assert.equal(out.checks.length, 1);
  assert.equal(out.checks[0].data.passed, true);
  assert.equal(out.result.text, "Fixed add.\n\nFaraday ran `npm test` after the last change, and it passed.");
  assert.equal(out.requests.length, 2);
});

test("a failing test goes back to the model, and the fixed change is tested again", async () => {
  const out = await run([write(WRONG), text("Fixed add."), write(RIGHT), text("Now it is fixed.")]);
  assert.deepEqual(out.checks.map((check) => check.data.passed), [false, true]);
  assert.match(out.requests[2].at(-1)?.content ?? "", /after your changes, and it failed[\s\S]*add returns the sum/);
  assert.match(out.result.text ?? "", /^Now it is fixed\.\n\nFaraday ran `npm test`/);
});

test("a model that gives up on a failing test still ends with the failure said plainly", async () => {
  const out = await run([write(WRONG), text("Fixed add.")]);
  assert.equal(out.checks.length, 1);
  assert.match(out.result.text ?? "", /the last check failed \(`npm test`\)/);
});

test("Ask first still asks, and a no leaves the change marked untested", async () => {
  const out = await run([write(RIGHT), text("Fixed add.")], { access: "ask", deny: true });
  assert.ok(out.approvals.includes("Run check: npm test"));
  assert.equal(out.checks.length, 0);
  assert.equal(out.result.text, "Fixed add.\n\nFaraday's note: not tested. No test or command ran the code after its last change.");
  assert.equal(out.requests.length, 2, "it does not ask the model to run what the person refused");
});

test("tests that cannot run leave the change untested, not failed", async () => {
  const out = await run([write(RIGHT), text("Fixed add.")], { testScript: "no-such-test-tool" });
  assert.match(out.result.text ?? "", /not tested/);
});

test("only a command the project declares counts as its tests", () => {
  const dir = tempDir();
  try {
    assert.equal(projectTestCommand(dir.dir), null);
    writeFileSync(join(dir.dir, "pyproject.toml"), "[project]\nname='x'\n");
    writeFileSync(join(dir.dir, "package.json"), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
    assert.equal(projectTestCommand(dir.dir), null);
    writeFileSync(join(dir.dir, "pytest.ini"), "[pytest]\n");
    assert.equal(projectTestCommand(dir.dir), "python3 -m pytest -q");
  } finally {
    dir.cleanup();
  }
});

test("in a run from a phone or a watch, the automatic test asks even with a yes given for the project", async () => {
  const out = await run([write(RIGHT), text("Fixed add.")], { access: "ask", unwatched: true, deny: true });
  assert.ok(out.approvals.includes("Run check: npm test"), out.approvals.join());
  assert.equal(out.checks.length, 0);
});
