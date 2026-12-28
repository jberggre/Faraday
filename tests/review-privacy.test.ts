// Findings 1, 2 and 14 of the build 6 review: what a plan may tell an outside provider, and what it may spend.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeRunStep } from "../packages/kernel/src/planner/planRunStep.ts";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { tempDir } from "./helpers.ts";
import { route } from "../packages/kernel/src/ledger/route.ts";
import { estimateStep } from "../packages/kernel/src/planner/planService.ts";
import { DEFAULT_SCORE_CONFIG } from "../packages/kernel/src/ledger/score.ts";

test("a plan with a private step does not send the whole task to an outside provider", async () => {
  const sent: string[] = [];
  const steps = [
    { id: "s1", title: "read my notes", kind: "research", dependsOn: [], private: true, provider: "local" },
    { id: "s2", title: "write the readme", kind: "research", dependsOn: [], provider: "agy" },
  ];
  const plan = { id: "p", task: "Read my notes about PIN 4417, and write the readme.", private: false, steps };
  const run = makeRunStep({
    plan, sessionId: "s", runId: "r", now: "2026-12-26T00:00:00Z", ready: new Set(["agy"]),
    runners: { autonomyStopped: () => false, local: async () => "ok", hosted: async (_provider: string, ctx: { prompt: string }) => { sent.push(ctx.prompt); return { ok: true, kind: "done" }; } },
  } as never);
  await run(steps[1] as never);
  assert.match(sent[0]!, /write the readme/);
  assert.doesNotMatch(sent[0]!, /4417/);
});

test("a plan made in a \"This computer only\" chat is private", async (t) => {
  const tmp = tempDir();
  const web = join(tmp.dir, "web");
  const work = join(tmp.dir, "work");
  mkdirSync(web);
  mkdirSync(work);
  const steps = JSON.stringify({ steps: [{ id: "s1", title: "Summarize this", kind: "research", dependsOn: [] }] });
  const previous = process.env.FARADAY_PLANS;
  process.env.FARADAY_PLANS = "1";
  const running = await createFaradayServer({
    dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "t", webDist: web,
    plans: { plannerModel: () => async () => steps, readyProviders: () => new Set(["agy"]), runners: { helper: async () => "fine", local: async () => "fine" } },
  });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
    if (previous === undefined) delete process.env.FARADAY_PLANS;
    else process.env.FARADAY_PLANS = previous;
  });
  const workspace = running.service.sessions.addWorkspace({ path: work });
  const session = running.service.sessions.createSession(workspace.id);
  running.service.store.createRun({ id: "run_1", sessionId: session.id, workspaceId: workspace.id, status: "done", mode: "ask", access: "ask", route: "private", model: "m", prompt: "my own words", startedAt: 1 } as never);
  const made = await fetch(`${running.url.replace(/\/$/, "")}/api/plans`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t" }, body: JSON.stringify({ task: "summarize", sessionId: session.id }) });
  const json = (await made.json()) as { plan: { private: boolean; steps: Array<{ provider: string }> } };
  assert.equal(json.plan.private, true);
  assert.equal(json.plan.steps[0]!.provider, "local");
});

test("a step is not sent to a provider whose token allowance is nearly spent", () => {
  const window = (used: number) => ({ name: "daily tokens in", unit: "tokens_in" as const, limit: 200_000, used, ownerReserve: 0, anchor: { kind: "rolling" as const, lengthMs: 86_400_000 } });
  const cfg = { fit: () => 1, floor: () => 0, score: DEFAULT_SCORE_CONFIG };
  const step = { kind: "research" as const, private: false, ...estimateStep("research") };
  const pick = (used: number) => route(step, [{ providerId: "agy", model: "*", automatable: true, pools: [{ kind: "free" as const, windows: [window(used)] }] }], cfg as never, "2026-12-26T00:00:00Z").choice;
  assert.equal(pick(1_000), "agy");
  assert.equal(pick(199_900), "local");
});
