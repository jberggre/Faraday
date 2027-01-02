// Antigravity says a pool is empty with a 429 about AI credits: that pool alone is held, until its known reset, and
// Faraday starts agy with credit spending off. Temporary folders, stand-in program.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHelperAdapter } from "../packages/kernel/src/helperRegistry.ts";
import { LedgerStore } from "../packages/kernel/src/ledger/ledgerStore.ts";
import { openLedger } from "../packages/kernel/src/ledger/openLedger.ts";
import { blockAfterLimit } from "../packages/kernel/src/ledger/usageProbes.ts";
import { classifyReply } from "../packages/kernel/src/refusalDetector.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";

const hours = (n: number): string => new Date(Date.now() + n * 3_600_000).toISOString();

test("agy's empty-credits refusal is a limit, however the 429 is worded", () => {
  for (const text of [
    "Your AI credits balance is too low to continue.",
    "429: AI credits balance is too low",
    "Error 429: Your AI credits balance is too low",
    "status 429 RESOURCE: not enough AI credits",
  ]) assert.equal(classifyReply({ text, exitCode: 1, nowMs: Date.now() }).kind, "limit", text);
});

test("agy is started with AI credit spending off for the run only", () => {
  const adapter = getHelperAdapter("agy")!;
  for (const args of [adapter.reviewArgs("x"), adapter.buildArgs("x", "claude-opus-5-5-high")]) {
    assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]!), { useG1Credits: false });
  }
});

test("a later limit on an unnamed agy model does not close the pool that was left open", (t) => {
  const tmp = tempDir();
  const now = new Date().toISOString();
  const db = openLedger(tmp.dir, now);
  t.after(() => (db.close(), tmp.cleanup()));
  const ledger = new LedgerStore(db);
  ledger.block("agy", hours(3), "limit", "claude-opus-5-5-high");
  blockAfterLimit(ledger, "agy", undefined, now, undefined, "*");
  assert.equal(ledger.blockedUntil("agy", now, "gemini-4-neon-high"), null);
});

for (const [model, other, pool] of [
  ["claude-opus-5-5-high", "gemini-4-neon-high", "Claude and GPT models"],
  ["gemini-4-neon-high", "claude-opus-5-5-high", "Gemini Models"],
  [undefined, "claude-opus-5-5-high", "Gemini Models"],
] as const) {
  test(`empty credits on ${model ?? "agy's own default model"} holds the ${pool} pool until its reset`, async (t) => {
    const tmp = tempDir();
    const fixture = copyFixture();
    const reset = hours(3);
    const bucket = (left: number, at: string) => ({ window: "5h", remaining_fraction: left, reset_time: at });
    const usage = { command: { data: { groups: ["Gemini Models", "Claude and GPT models"].map((name) => ({ name, buckets: [name === pool ? bucket(0, reset) : bucket(0.8, hours(4))] })) } } };
    writeFileSync(join(tmp.dir, "usage.json"), JSON.stringify(usage));
    writeFileSync(join(tmp.dir, "agy"), `#!/bin/sh
[ "$1" = "--version" ] && { echo fake 1.0; exit 0; }
[ "$1" = usage ] && { cat '${tmp.dir}/usage.json'; exit 0; }
[ -e '${tmp.dir}/empty' ] && { echo '{"status":"ERROR","error":"Error 429: Your AI credits balance is too low to continue."}'; exit 1; }
echo '{"status":"SUCCESS","response":"fine"}'
`);
    chmodSync(join(tmp.dir, "agy"), 0o755);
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
    const proof = await env.service.connections.proveHelperReview("agy");
    assert.equal(proof.ok, true, proof.message);
    writeFileSync(join(tmp.dir, "empty"), "");
    await assert.rejects(env.service.subagents.delegateDirect({ workspaceId: workspace.id, helperId: "agy", prompt: "Look.", mode: "review", ...(model ? { model } : {}) }));
    const now = new Date().toISOString();
    const db = openLedger(env.dataDir, now);
    try {
      const ledger = new LedgerStore(db);
      assert.equal(ledger.blockedUntil("agy", now, model ?? "gemini-4-neon-high"), reset);
      assert.equal(ledger.blockedUntil("agy", now, other), null);
    } finally {
      db.close();
    }
  });
}
