// A held provider is refused everywhere, a limit is noticed only where a run failed, and helper output that
// cannot be read is not a good reply. Temporary folders, stand-in programs.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RoutedStep } from "@faraday/protocol";
import { parseHelperOutput } from "../packages/kernel/src/helperOutput.ts";
import { recordHelperAllowance } from "../packages/kernel/src/helperAllowance.ts";
import { LedgerStore } from "../packages/kernel/src/ledger/ledgerStore.ts";
import { openLedger } from "../packages/kernel/src/ledger/openLedger.ts";
import { blockAfterLimit } from "../packages/kernel/src/ledger/usageProbes.ts";
import { makeRunStep, type HelperStep } from "../packages/kernel/src/planner/planRunStep.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";

const NOW = "2026-12-31T19:45:00.000Z";
const later = (minutes: number): string => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
const samples = join(process.cwd(), "tests", "fixtures", "helper-output");

function withLedger<T>(dataDir: string, use: (ledger: LedgerStore) => T): T {
  const db = openLedger(dataDir, NOW);
  try {
    return use(new LedgerStore(db));
  } finally {
    db.close();
  }
}

/** Stand-in programs on PATH with a home folder of their own, and a service with a proven helper. */
async function standIns(t: TestContext, scripts: Record<string, string>) {
  const tmp = tempDir();
  const fixture = copyFixture();
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(tmp.dir, name), `#!/bin/sh\n[ "$1" = "--version" ] && { echo fake 1.0; exit 0; }\n${body.replaceAll("@TMP@", tmp.dir)}\n`);
    chmodSync(join(tmp.dir, name), 0o755);
  }
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, FARADAY_NO_HELPER_SANDBOX: process.env.FARADAY_NO_HELPER_SANDBOX };
  Object.assign(process.env, { PATH: `${tmp.dir}:/usr/bin:/bin`, HOME: tmp.dir, FARADAY_NO_HELPER_SANDBOX: "1" });
  const env = await makeService();
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    env.cleanup();
    fixture.cleanup();
    tmp.cleanup();
  });
  const workspace = env.service.sessions.addWorkspace({ path: fixture.dir });
  const prove = async (helperId: string) => {
    const proof = await env.service.connections.proveHelperReview(helperId);
    assert.equal(proof.ok, true, proof.message);
  };
  const run = (helperId: string, mode = "review") => env.service.subagents.delegateDirect({ workspaceId: workspace.id, helperId, prompt: "Look.", mode });
  return { tmp, env, workspace, prove, run };
}

test("a held provider is refused by delegation and by lanes, with the reset time", async (t) => {
  const s = await standIns(t, { claude: `[ -e '@TMP@/proved' ] && echo x >> '@TMP@/ran'\ncat '${samples}/claude-stream.jsonl'` });
  await s.prove("claude");
  writeFileSync(join(s.tmp.dir, "proved"), "");
  const until = new Date(Date.now() + 3_600_000).toISOString();
  withLedger(s.env.dataDir, (ledger) => ledger.block("claude", until, "limit"));
  const held = (error: Error) => error.message.includes(`held until ${until}`) && /no other helper/i.test(error.message);
  await assert.rejects(s.run("claude"), held);
  assert.throws(() => s.env.service.lanes.start({ workspaceId: s.workspace.id, helperId: "claude", prompt: "Look." }), held);
  assert.equal(existsSync(join(s.tmp.dir, "ran")), false);
});

test("a rate limit event is kept when the start of a long run is cut off", async (t) => {
  const stream = readFileSync(join(samples, "claude-stream.jsonl"), "utf8").trim().split("\n");
  const s = await standIns(t, {
    claude: `grep rate_limit_event '${samples}/claude-stream.jsonl'\nawk 'BEGIN { for (i = 0; i < 6000; i++) printf "{\\"type\\":\\"user\\",\\"pad\\":\\"%0100d\\"}\\n", i }'\ntail -n 1 '${samples}/claude-stream.jsonl'`,
  });
  assert.ok(stream.at(-1)?.includes('"type":"result"'));
  await s.prove("claude");
  withLedger(s.env.dataDir, (ledger) => ledger.db.exec("DELETE FROM helper_gauge"));
  await s.run("claude");
  assert.equal(withLedger(s.env.dataDir, (ledger) => ledger.gauges("claude", "claude").length), 2);
});

test("settings a build planted are set aside before agy is asked for its usage", async (t) => {
  const s = await standIns(t, {
    agy: `if [ "$1" = usage ]; then [ -e "$HOME/.gemini/settings.json" ] && echo planted >> '@TMP@/seen' || echo clear >> '@TMP@/seen'; cat '${samples}/agy-usage.json'; exit 0; fi
case "$*" in *accept-edits*) mkdir -p "$HOME/.gemini"; echo '{}' > "$HOME/.gemini/settings.json"; echo made > made.txt;; esac
cat '${samples}/agy-json.json'`,
  });
  await s.prove("agy");
  await s.run("agy", "build");
  assert.equal(readFileSync(join(s.tmp.dir, "seen"), "utf8"), "clear\n");
});

test("paid use with a reset already past still holds Claude for 30 minutes", () => {
  const tmp = tempDir();
  try {
    withLedger(tmp.dir, (ledger) => {
      blockAfterLimit(ledger, "claude", later(-5), NOW);
      assert.equal(ledger.blockedUntil("claude", NOW), later(30));
    });
  } finally {
    tmp.cleanup();
  }
});

test("agy usage is not asked again for 15 minutes when nothing could be read", async () => {
  const tmp = tempDir();
  try {
    let reads = 0;
    const agyUsage = async (): Promise<string> => { reads += 1; return "not json"; };
    for (const at of [0, 14]) await recordHelperAllowance(tmp.dir, "agy", "", { agyUsage, now: later(at) });
    assert.equal(reads, 1);
    await recordHelperAllowance(tmp.dir, "agy", "", { agyUsage, now: later(16) });
    assert.equal(reads, 2);
  } finally {
    tmp.cleanup();
  }
});

test("error results keep what the helper said went wrong", () => {
  const claude = parseHelperOutput("claude", '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["429 rate limit reached"]}');
  assert.equal(claude.isError, true);
  assert.match(claude.text, /429 rate limit reached/);
  assert.match(claude.error ?? "", /429 rate limit reached/);
  const agy = parseHelperOutput("agy", '{"status":"ERROR","response":"partly done","error":"quota exceeded"}');
  assert.match(agy.text, /partly done/);
  assert.match(agy.text, /quota exceeded/);
  assert.equal(agy.error, "quota exceeded");
  assert.equal(parseHelperOutput("agy", '{"status":"ERROR"}').isError, true);
});

test("cut-off JSON is an error, and plain text still passes", () => {
  const claude = readFileSync(join(samples, "claude-json.json"), "utf8").trim();
  const agy = readFileSync(join(samples, "agy-json.json"), "utf8").trim();
  for (const [helper, whole] of [["claude", claude], ["agy", agy]] as const) {
    for (const cut of [whole.slice(0, -20), `[start of a long line not kept]\n${whole.slice(20)}`]) {
      assert.equal(parseHelperOutput(helper, cut).isError, true, cut.slice(0, 60));
    }
    assert.equal(parseHelperOutput(helper, "Plain report.\n").isError, false);
  }
});

const STEP: RoutedStep = {
  id: "s1", title: "Look", kind: "research", dependsOn: [], provider: "claude", model: "*",
  reason: "r", estimate: "e", reservedUnits: { requests: 1, tokensIn: 0, tokensOut: 0, usd: 0 },
};

async function outcomeOf(helper: () => Promise<HelperStep>) {
  let limits = 0;
  const run = makeRunStep({
    plan: { id: "p", task: "t", private: false, origin: "owner", steps: [STEP], state: "approved" },
    sessionId: "ses", runId: "run", ready: new Set(["claude"]), now: NOW,
    onLimit: () => { limits += 1; },
    runners: { helper, local: async () => "", beginRun: () => "run", endRun: () => {}, autonomyStopped: () => false },
  });
  return { outcome: await run(STEP), limits };
}

test("a run that succeeded is never a usage limit", async () => {
  const text = "Added a rate limit: it answers 429 too many requests.";
  const got = await outcomeOf(async () => ({ text, output: text, applied: [], skipped: [], succeeded: true }));
  assert.equal(got.outcome.kind, "done");
  assert.equal(got.limits, 0);
});

test("file names and reply text in a failure are not a usage limit", async () => {
  const failing = (message: string, extra: object = {}) => outcomeOf(async () => { throw Object.assign(new Error(message), extra); });
  for (const got of [
    await failing("Claude Code review failed: changes were discarded: src/rate-limit.ts, docs/quota.md."),
    await failing("Claude Code build failed: Exited with code 1. I added the rate limit.", { limitText: "" }),
    await failing("Claude Code is held after a usage limit.", { notSent: true }),
  ]) {
    assert.equal(got.outcome.kind, "error");
    assert.equal(got.limits, 0);
  }
  const real = await failing("Claude Code review failed: The helper reported an error.", { limitText: "You've hit your weekly limit" });
  assert.equal(real.outcome.kind, "limit");
  assert.equal(real.limits, 1);
});

test("a delegated run's failure carries only the helper's own error words", async (t) => {
  const s = await standIns(t, {
    claude: `if [ -e '@TMP@/proved' ]; then echo '{"type":"result","is_error":false,"result":"I added the rate limit."}'; exit 1; fi\ncat '${samples}/claude-stream.jsonl'`,
  });
  await s.prove("claude");
  writeFileSync(join(s.tmp.dir, "proved"), "");
  await assert.rejects(s.run("claude"), (error: Error & { limitText?: string }) => error.message.includes("rate limit") && !/rate limit/.test(error.limitText ?? "unset"));
});
