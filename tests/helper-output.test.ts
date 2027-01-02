// What helpers really use: their JSON output, and the allowance they report. Samples were recorded on the
// owner's computer (tests/fixtures/helper-output/); the changed figures below are made from them.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getHelperAdapter } from "../packages/kernel/src/helperRegistry.ts";
import { parseHelperOutput } from "../packages/kernel/src/helperOutput.ts";
import { readAgyAllowance, readClaudeGauges, recordHelperAllowance } from "../packages/kernel/src/helperAllowance.ts";
import { LedgerStore } from "../packages/kernel/src/ledger/ledgerStore.ts";
import { openLedger } from "../packages/kernel/src/ledger/openLedger.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";

const sample = (name: string): string => readFileSync(join(process.cwd(), "tests", "fixtures", "helper-output", name), "utf8");
const NOW = "2026-12-31T19:45:00.000Z";

/** The recorded Claude stream with its rate_limit_info changed. */
function claudeWith(change: (info: Record<string, any>) => void): string {
  return sample("claude-stream.jsonl").split("\n").map((line) => {
    if (!line.includes('"rate_limit_event"')) return line;
    const event = JSON.parse(line);
    change(event.rate_limit_info);
    return JSON.stringify(event);
  }).join("\n");
}

function ledgerOf(dataDir: string): { ledger: LedgerStore; close(): void } {
  const db: DatabaseSync = openLedger(dataDir, NOW);
  return { ledger: new LedgerStore(db), close: () => db.close() };
}

test("Claude's stream and single JSON give the reply, the model and the tokens", () => {
  assert.deepEqual(parseHelperOutput("claude", sample("claude-stream.jsonl")), {
    text: "ok", model: "claude-haiku-5-5", tokensIn: 2 + 27510 + 24353, tokensOut: 4, isError: false,
  });
  assert.deepEqual(parseHelperOutput("claude", sample("claude-json.json")), {
    text: "ok", model: "claude-haiku-5-5", tokensIn: 2 + 31175 + 20688, tokensOut: 4, isError: false,
  });
});

test("agy's JSON gives the reply and the tokens", () => {
  assert.deepEqual(parseHelperOutput("agy", sample("agy-json.json")), { text: "ok\n", tokensIn: 16873, tokensOut: 22, isError: false });
});

test("errors are marked, and anything that isn't a helper's JSON comes back as plain text", () => {
  const failed = parseHelperOutput("claude", sample("claude-json.json").replace('"is_error":false', '"is_error":true'));
  assert.equal(failed.isError, true);
  assert.equal(parseHelperOutput("agy", sample("agy-json.json").replace("SUCCESS", "ERROR")).isError, true);
  for (const [helper, text] of [["claude", "Review report: fine.\n"], ["agy", '{"type":"result"}'], ["claude", '{"a":1}'], ["copilot", sample("claude-json.json")]] as const) {
    assert.deepEqual(parseHelperOutput(helper, text), { text, isError: false }, text);
  }
});

test("Claude's rate limit event becomes a gauge per window", () => {
  const [five, week] = readClaudeGauges(claudeWith((info) => { info.unifiedWindows.seven_day.utilization = 0.26; }), NOW);
  assert.deepEqual(week, {
    provider: "claude", group: "claude", window: "week", remaining: 0.74, resetAt: new Date(1799287200_000).toISOString(),
    lengthMs: 7 * 24 * 3600_000, readAt: NOW, source: "reported", overage: "off",
  });
  assert.equal(five?.window, "5h");
  assert.equal(five?.remaining, 0.45);
  assert.equal(five?.lengthMs, 5 * 3600_000);
});

test("a missing or out-of-range figure is unknown, never 0 or 1", () => {
  for (const bad of [undefined, -0.1, 1.5, "0.2"]) {
    const [five] = readClaudeGauges(claudeWith((info) => { info.unifiedWindows.five_hour.utilization = bad; }), NOW);
    assert.equal(five?.source, "unknown", String(bad));
    assert.equal(five?.remaining, null);
  }
  assert.deepEqual(readClaudeGauges("plain reply", NOW), []);
});

test("an unknown event type is logged once", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const stream = `${sample("claude-stream.jsonl")}\n{"type":"brand_new_event"}\n{"type":"brand_new_event"}\n`;
  readClaudeGauges(stream, NOW);
  readClaudeGauges(stream, NOW);
  assert.equal(warn.mock.calls.filter((call) => String(call.arguments[0]).includes("brand_new_event")).length, 1);
});

test("agy's two groups come back as separate gauges, and a bucket with no reset time has none", async () => {
  const asked: string[][] = [];
  const gauges = await readAgyAllowance(async (args) => { asked.push(args); return sample("agy-usage.json"); }, NOW);
  assert.deepEqual(asked, [["usage", "--json"]]);
  assert.deepEqual(gauges.map((g) => [g.provider, g.group, g.window, g.resetAt === null, g.source]), [
    ["agy", "gemini", "week", false, "reported"], ["agy", "gemini", "5h", false, "reported"],
    ["agy", "claude", "week", true, "reported"], ["agy", "claude", "5h", true, "reported"],
  ]);
  assert.equal(gauges[0]?.remaining, 0.9995755);
  assert.equal(gauges[0]?.resetAt, "2027-01-03T17:11:38.000Z");
  assert.deepEqual(await readAgyAllowance(async () => "not json", NOW), []);
});

test("gauges are saved, and agy's are read again only after 15 minutes", async (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  let reads = 0;
  const usage = async (): Promise<string> => { reads += 1; return sample("agy-usage.json"); };
  const at = (minutes: number): string => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
  await recordHelperAllowance(tmp.dir, "agy", "", { agyUsage: usage, now: at(0) });
  await recordHelperAllowance(tmp.dir, "agy", "", { agyUsage: usage, now: at(14) });
  assert.equal(reads, 1);
  await recordHelperAllowance(tmp.dir, "agy", "", { agyUsage: usage, now: at(16) });
  assert.equal(reads, 2);
  await recordHelperAllowance(tmp.dir, "claude", sample("claude-stream.jsonl"), { now: NOW });
  const { ledger, close } = ledgerOf(tmp.dir);
  t.after(close);
  assert.deepEqual(ledger.gauges("agy", "gemini").map((g) => [g.window, g.readAt]), [["5h", at(16)], ["week", at(16)]]);
  assert.equal(ledger.gauges("agy", "claude").length, 2);
  assert.deepEqual(ledger.gauges("claude", "claude").map((g) => g.remaining), [0.45, 0.89]);
  assert.equal(ledger.blockedUntil("claude", NOW), null);
});

test("paid extra usage blocks Claude until the reset and says so in one line", async (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const note = await recordHelperAllowance(tmp.dir, "claude", claudeWith((info) => { info.isUsingOverage = true; info.overageStatus = "allowed"; }), { now: NOW });
  assert.match(note ?? "", /paid extra usage/);
  assert.doesNotMatch(note ?? "", /\n/);
  const { ledger, close } = ledgerOf(tmp.dir);
  t.after(close);
  assert.equal(ledger.blockedUntil("claude", NOW), new Date(1798752000_000).toISOString());
  assert.equal(ledger.gauges("claude", "claude")[0]?.overage, "on");
});

test("both helpers are asked for JSON lines", () => {
  for (const [id, format] of [["claude", "stream-json"], ["agy", "stream-json"]] as const) {
    for (const args of [getHelperAdapter(id)!.reviewArgs("x"), getHelperAdapter(id)!.buildArgs("x")]) {
      assert.equal(args[args.indexOf("--output-format") + 1], format);
      assert.equal(args.includes("--verbose"), id === "claude");
    }
  }
});

test("a delegated run returns only the reply text, keeps its tokens and saves the gauges", async (t) => {
  const tmp = tempDir();
  const fixture = copyFixture();
  const calls = join(tmp.dir, "usage-calls");
  const data = join(process.cwd(), "tests", "fixtures", "helper-output");
  writeFileSync(join(tmp.dir, "claude"), `#!/bin/sh\n[ "$1" = "--version" ] && { echo fake 1.0; exit 0; }\ncat '${data}/claude-stream.jsonl'\n`);
  writeFileSync(join(tmp.dir, "agy"), `#!/bin/sh\n[ "$1" = "--version" ] && { echo fake 1.0; exit 0; }\nif [ "$1" = usage ]; then echo x >> '${calls}'; cat '${data}/agy-usage.json'; exit 0; fi\ncat '${data}/agy-json.json'\n`);
  for (const name of ["claude", "agy"]) chmodSync(join(tmp.dir, name), 0o755);
  const previous = { path: process.env.PATH, sandbox: process.env.FARADAY_NO_HELPER_SANDBOX };
  process.env.PATH = `${tmp.dir}:/usr/bin:/bin`;
  process.env.FARADAY_NO_HELPER_SANDBOX = "1";
  const env = await makeService();
  t.after(() => {
    process.env.PATH = previous.path;
    if (previous.sandbox === undefined) delete process.env.FARADAY_NO_HELPER_SANDBOX;
    else process.env.FARADAY_NO_HELPER_SANDBOX = previous.sandbox;
    env.cleanup();
    fixture.cleanup();
    tmp.cleanup();
  });
  const workspace = env.service.sessions.addWorkspace({ path: fixture.dir });
  for (const helperId of ["claude", "agy", "agy"]) {
    const proof = await env.service.connections.proveHelperReview(helperId);
    assert.equal(proof.ok, true, proof.message);
    const run = await env.service.subagents.delegateDirect({ workspaceId: workspace.id, helperId, prompt: "Review it.", mode: "review" });
    assert.match(run.result, /verify it\.\n\nok$/);
  }
  assert.equal(readFileSync(calls, "utf8"), "x\n");
  assert.equal(existsSync(join(env.dataDir, "ledger.db")), true);
  const { ledger, close } = ledgerOf(env.dataDir);
  assert.equal(ledger.gauges("claude", "claude").length, 2);
  assert.equal(ledger.gauges("agy", "gemini").length, 2);
  close();
});
