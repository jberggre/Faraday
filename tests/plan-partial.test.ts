// A plan part that wrote files and then failed keeps them. It is not done, and the next try is told to go on from them.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RoutedStep } from "@faraday/protocol";
import { runHelperTask } from "../packages/kernel/src/orchestrator.ts";
import type { HelperAdapter } from "../packages/kernel/src/helperRegistry.ts";
import { LedgerStore } from "../packages/kernel/src/ledger/ledgerStore.ts";
import { dispatchPlan } from "../packages/kernel/src/planner/dispatchPlan.ts";
import { makeRunStep, type StepRunners } from "../packages/kernel/src/planner/planRunStep.ts";
import { PlanStore } from "../packages/kernel/src/planner/planStore.ts";
import { tempDir } from "./helpers.ts";

const AT = "2026-12-20T12:00:00.000Z";

for (const provider of ["local", "claude"]) {
  test(`${provider}: files from a failed part are kept on record and the retry continues from them`, async () => {
    const db = new DatabaseSync(":memory:");
    const store = new PlanStore(db);
    const ledger = new LedgerStore(db);
    const step: RoutedStep = { id: "s1", title: "Build the page", kind: "build", dependsOn: [], provider, model: provider, reason: "r", estimate: "e", reservedUnits: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 } };
    store.save({ id: "p1", task: "t", private: false, origin: "owner", steps: [step], state: "proposed" });
    const prompts: string[] = [];
    let wrote = ["page.html"];
    let fails = true;
    const why = provider === "local" ? "Step limit reached (25 steps)." : "Timed out after 900000 ms.";
    const attempt = async (prompt: string) => {
      prompts.push(prompt);
      if (fails) throw Object.assign(new Error(why), { applied: wrote });
      return wrote;
    };
    const run = async () => {
      store.approve("p1", AT);
      const runners = {
        local: async (ctx: { prompt: string }) => ({ text: "Finished.", applied: await attempt(ctx.prompt), childRunIds: [], staysLocal: false }),
        helper: async (_id: string, _mode: string, ctx: { prompt: string }) => {
          const applied = await attempt(ctx.prompt);
          return { text: "ok", output: "ok", applied, skipped: [], succeeded: true };
        },
        autonomyStopped: () => false,
      } as unknown as StepRunners;
      const runStep = makeRunStep({ plan: store.get("p1")!, sessionId: "s", runId: "r", runners, ready: new Set(["claude"]), now: AT });
      return dispatchPlan("p1", { store, ledger, recheck: () => (provider === "local" ? null : provider), runStep }, AT);
    };

    assert.equal((await run()).status, "stopped");
    assert.equal(store.get("p1")!.done?.s1, undefined, "unfinished work is not done");
    assert.deepEqual(store.get("p1")!.partial?.s1?.files, ["page.html"]);

    store.replaceSteps("p1", store.get("p1")!.steps, "proposed");
    wrote = ["style.css"];
    fails = false;
    assert.equal((await run()).status, "ran");
    assert.match(prompts[1]!, /did not finish[\s\S]*page\.html[\s\S]*continue from them/);
    assert.ok(prompts[1]!.includes(why));
    assert.match(store.get("p1")!.done!.s1!, /page\.html, style\.css/);
    assert.equal(store.get("p1")!.partial?.s1, undefined);
  });
}

async function helperRun(t: TestContext, script: string, keepPartial: boolean) {
  const work = tempDir();
  const data = tempDir();
  const saved = process.env.FARADAY_NO_HELPER_SANDBOX;
  process.env.FARADAY_NO_HELPER_SANDBOX = "1";
  t.after(() => {
    if (saved === undefined) delete process.env.FARADAY_NO_HELPER_SANDBOX;
    else process.env.FARADAY_NO_HELPER_SANDBOX = saved;
    work.cleanup();
    data.cleanup();
  });
  const adapter: HelperAdapter = {
    id: "stand-in", name: "Stand-in", family: "test", kind: "cli", command: "/bin/sh", installHint: "test only",
    jobFit: ["build"], strengths: [], readOnly: false, note: "test only", reviewGuard: "copy", timeoutMs: 30_000,
    buildArgs: () => ["-c", script], reviewArgs: () => ["-c", script],
  };
  const result = await runHelperTask(adapter, { prompt: "x", mode: "build", workspacePath: work.dir, dataDir: data.dir, ...(keepPartial ? { keepPartial } : {}) });
  return { result, dir: work.dir };
}

test("a helper that wrote a file and then failed keeps it only for a plan part", async (t) => {
  const script = "echo half > page.html; echo 'max turns reached' >&2; exit 1";
  const kept = await helperRun(t, script, true);
  assert.equal(kept.result.ok, false);
  assert.match(kept.result.detail ?? "", /kept/);
  assert.equal(readFileSync(join(kept.dir, "page.html"), "utf8"), "half\n");
  const plain = await helperRun(t, script, false);
  assert.deepEqual(plain.result.appliedChanges, []);
});

test("at a usage limit nothing is kept, so the next line starts clean", async (t) => {
  const { result } = await helperRun(t, "echo half > page.html; echo 'Your AI credits balance is too low to continue.' >&2; exit 1", true);
  assert.equal(result.ok, false);
  assert.deepEqual(result.appliedChanges, []);
});
