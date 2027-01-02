// A question nobody answered is never a yes. The command line and the question timeout must say so to the model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
// The kernel is loaded through this first: loading the browser tools on their own trips an import cycle.
import { scriptedRun, type Call, type Sent } from "./helpers/scriptedRun.ts";
import { NOBODY_ANSWERED } from "../packages/protocol/src/index.ts";
import { createBrowserTools } from "../packages/kernel/src/webBrowser/tools.ts";
import { writeBrowserSettings } from "../packages/kernel/src/webBrowser/settings.ts";
import { tempDir } from "./helpers.ts";

const ASK: Call = { name: "ask_owner", arguments: { question: "May I delete the old reports?" } };
const SCRIPT = [{ calls: [ASK] }, { text: "I left the old reports alone." }];
const toolReplies = (sent: Sent) => sent.messages.filter((m) => m.role === "tool").map((m) => String(m.content));

test("the words say it is not approval", () => {
  assert.match(NOBODY_ANSWERED, /Nobody answered/);
  assert.match(NOBODY_ANSWERED, /not approval/);
  assert.match(NOBODY_ANSWERED, /Do not take the step that needed a yes/);
  assert.match(NOBODY_ANSWERED, /does not need it/);
  assert.match(NOBODY_ANSWERED, /left out/);
});

function cli(dataDir: string, args: string[], stdin = ""): Promise<string> {
  return new Promise((done, fail) => {
    const env: NodeJS.ProcessEnv = { ...process.env, FARADAY_HOME: dataDir };
    delete env.FARADAY_DAEMON_URL;
    delete env.FARADAY_FORCE_DEMO;
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", resolve("apps/cli/src/main.ts"), ...args], { env });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`The command did not end.\n${output}`)); }, 60_000);
    child.on("close", () => { clearTimeout(timer); done(output); });
    child.stdin.end(stdin);
  });
}

for (const [name, start] of [
  ["work run", (dataDir: string, dir: string) => cli(dataDir, ["work", "run", "Tidy up.", "--workspace", dir, "--mode", "build", "--access", "auto"])],
  ["piped line mode", (dataDir: string, dir: string) => cli(dataDir, ["work", "chat", "--no-tui", "--workspace", dir, "--mode", "build", "--access", "auto"], "Tidy up.\n/quit\n")],
] as const) {
  test(`${name}: a question with nobody there is answered as not approved`, async (t) => {
    const { dir, dataDir, service, script } = await scriptedRun(t);
    const seen: string[] = [];
    let turn = 0;
    // The stand-in model asks once, then records what it was told.
    script(((sent: Sent) => (turn++ === 0 ? SCRIPT[0] : (seen.push(...toolReplies(sent)), SCRIPT[1]))) as never);
    const output = await start(dataDir, dir);
    assert.deepEqual(seen.slice(0, 1), [NOBODY_ANSWERED], output);
    assert.doesNotMatch(output, /best judg/i);
    assert.equal(service.store.listQuestions(10)[0]?.status, "cancelled");
  });
}

test("a scheduled job run from the command line: a question is answered as not approved", async (t) => {
  const { dataDir, service, workspace, script } = await scriptedRun(t);
  const seen: string[] = [];
  let turn = 0;
  script(((sent: Sent) => (turn++ === 0 ? SCRIPT[0] : (seen.push(...toolReplies(sent)), SCRIPT[1]))) as never);
  const job = service.scheduler.createJob({ title: "Tidy", prompt: "Tidy up.", workspaceId: workspace.id, mode: "build", route: "private", access: "auto" });
  const output = await cli(dataDir, ["automate", "jobs", "run", job.id]);
  assert.deepEqual(seen.slice(0, 1), [NOBODY_ANSWERED], output);
});

test("a question that times out is not approval either", async (t) => {
  const previous = process.env.FARADAY_QUESTION_TIMEOUT_MS;
  process.env.FARADAY_QUESTION_TIMEOUT_MS = "5000";
  t.after(() => { if (previous === undefined) delete process.env.FARADAY_QUESTION_TIMEOUT_MS; else process.env.FARADAY_QUESTION_TIMEOUT_MS = previous; });
  const { run } = await scriptedRun(t);
  const { requests } = await run(SCRIPT);
  assert.deepEqual(toolReplies(requests.at(-1)!), [NOBODY_ANSWERED]);
});

test("handing over the browser with nobody there is not reported as done", async (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  writeBrowserSettings(tmp.dir, { enabled: true } as never);
  const browser = { isPersonal: () => false, currentUrl: () => "https://example.com/", handOver: async (_id: string, wait: () => Promise<unknown>) => { await wait(); return "The page"; } };
  const tool = createBrowserTools(browser as never, tmp.dir).find((entry) => entry.name === "web_hand_over")!;
  const ctx = { sessionId: "s", privateMode: false, reach: { current: () => ({ local: true }), personal: { note() {} } }, callbacks: { askOwner: async () => NOBODY_ANSWERED } };
  assert.deepEqual(await tool.run({ reason: "Sign in." }, ctx as never), { ok: false, output: NOBODY_ANSWERED });
});
