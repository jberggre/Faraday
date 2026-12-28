// Glitches found by running the command line by hand (Dec 26).

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline/promises";
import { renderConsole } from "../apps/cli/src/tui/render.ts";
import type { ConsoleRenderState } from "../apps/cli/src/tui/render.ts";
import { createKeyReader } from "../apps/cli/src/tui/input.ts";
import { LineInput } from "../apps/cli/src/tui/lineInput.ts";
import { folderPath } from "../apps/cli/src/tui/client.ts";
import { cleanText, showHidden } from "../apps/cli/src/tui/text.ts";
import { visibleWidth } from "../apps/cli/src/tui/theme.ts";
import { tempDir } from "./helpers.ts";

function state(over: Partial<ConsoleRenderState> = {}): ConsoleRenderState {
  return {
    width: 80, height: 24, depth: "plain", reducedMotion: true, time: 0, mood: "idle",
    sessionId: "ses_12345678", sessionTitle: "New session", workspaceName: "w", mode: "build", access: "ask",
    route: "private", model: "standin:latest", busy: false, liveText: "", items: [], composer: "", overlay: null,
    ...over,
  };
}

function fits(lines: string[], s: ConsoleRenderState): void {
  assert.equal(lines.length, s.height);
  for (const line of lines) {
    assert.ok(!line.includes("\n"), `a row holds a line break: ${JSON.stringify(line)}`);
    assert.ok(visibleWidth(line) <= s.width, `${visibleWidth(line)} columns: ${line}`);
  }
}

test("every row fits the window: plans, wide characters, narrow windows, long input", () => {
  for (const width of [40, 80]) {
    const s = state({
      width,
      items: [
        { id: "1", role: "plan", text: "[plan] Plan\n  [pending] Understand the request\n  [pending] Read" },
        { id: "2", role: "faraday", text: `${"日本語のテキスト".repeat(10)} 😀🚀 a\tb` },
      ],
      composer: `${"日本語テキスト".repeat(10)}\nsecond`,
      mood: "speaking",
    });
    fits(renderConsole(s), s);
  }
});

test("text from a model cannot clear or retitle the terminal", () => {
  const nasty = "a\x1b[2J\x1b]0;title\x07b\rc\u202e";
  assert.equal(cleanText(nasty), "ab\nc");
  assert.match(showHidden("rm\x1b[2K x"), /\\u001b\[2K/);
  const shown = renderConsole(state({ items: [{ id: "1", role: "faraday", text: nasty }], liveText: nasty })).join("\n");
  assert.ok(!shown.includes("\x1b"), shown);
});

test("Esc, paste and split paste reach the console as keys", () => {
  const read = createKeyReader();
  assert.deepEqual(read("\x1b"), [{ name: "escape" }]);
  assert.deepEqual(read("\x1b[200~one\rtw"), []);
  assert.deepEqual(read("o\x1b[201~\r"), [{ name: "paste", text: "one\ntwo" }, { name: "enter" }]);
});

test("older lines can be scrolled to, and the cursor sits where it was moved", () => {
  const items = [{ id: "1", role: "faraday" as const, text: Array.from({ length: 80 }, (_, i) => `Line ${i + 1}.`).join("\n") }];
  assert.ok(renderConsole(state({ items, scroll: 500 })).join("\n").includes("Line 1."));
  assert.ok(renderConsole(state({ composer: "abc", cursor: 1 })).join("\n").includes("> a▌bc"));
});

test("a long question is wrapped, and a small window still shows where to answer", () => {
  const question = { id: "q", sessionId: "s", runId: "r", question: "Which colour should the header be, given that there are many options to choose from today?", options: ["red", "blue"], status: "pending" as const, createdAt: 0 };
  const overlay = { kind: "question" as const, title: "Question", question, input: "" };
  const wide = renderConsole(state({ overlay })).join(" ").replace(/[│ ]+/g, " ");
  assert.ok(wide.includes("to choose from today?"), wide);
  const small = state({ width: 40, height: 15, overlay });
  assert.ok(renderConsole(small).join("\n").includes("Answer:"));
  fits(renderConsole(small), small);
});

test("piped lines are all kept; an approval takes only what is typed after it appears", async () => {
  const input = new PassThrough();
  const rl = createInterface({ input, output: new PassThrough() });
  const lines = new LineInput(rl, false);
  input.write("one\ntwo\n");
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(await lines.message("> "), "one");
  const answer = lines.answer("Approve? ");
  input.write("n\n");
  assert.equal(await answer, "n", "the queued line 'two' was not taken as the answer");
  input.end();
  assert.equal(await lines.message("> "), null);
});

test("a folder is made absolute before the running Faraday sees it", () => {
  assert.equal(folderPath("."), resolve("."));
  assert.notEqual(folderPath("~/x"), resolve("~/x"));
});

test("commands answer mistakes plainly", (t) => {
  const home = tempDir("faraday-cli-glitch-");
  const env = { ...process.env, FARADAY_HOME: join(home.dir, "data"), FARADAY_WORK_DIR: join(home.dir, "work"), FARADAY_FORCE_DEMO: "1", FARADAY_NO_HELPER_PROBE: "1" };
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "apps/cli/src/main.ts", ...args], { env, encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  t.after(home.cleanup);
  for (const [args, want] of [
    [["library", "skills", "create"], /Usage: faraday library skills create/],
    [["automate", "outbox", "draft"], /Usage: faraday automate outbox draft/],
    [["missions", "create", "x", "--mode", "bogus"], /--mode must be one of/],
    [["missions", "delete", "nope"], /not found/],
    [["control", "fence", "check"], /Usage/],
    [["control", "sandbox", "bogus"], /Usage/],
    [["apps", "input"], /Usage/],
    [["work", "build", "--session", "nope"], /Session not found/],
    [["missions", "bogus"], /Unknown mission action/],
    [["work", "run", "hi", "--bogus"], /Unknown option --bogus/],
    [["fleet", "set-local", "m", "--context", "abc"], /--context needs/],
  ] as const) {
    const r = cli(...args);
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.out}`);
    assert.match(r.out, want);
  }
  const help = cli("control", "init", "--help");
  assert.match(help.out, /Usage:/);
  cli("connect", "devices", "revoke", "nope");
  assert.doesNotMatch(cli("control", "audit").out, /Revoked device nope/);
  const job = cli("automate", "jobs", "create", "Tidy", "Say hello");
  const run = cli("automate", "jobs", "run", /job_\w+/.exec(job.out)![0]);
  assert.doesNotMatch(run.out, /database is not open/);
  assert.match(run.out, /Job run (done|failed)/);
});
