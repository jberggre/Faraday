// Plans are on unless FARADAY_PLANS=0. A typed job with several parts becomes a plan that runs once approved.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { shouldSplit } from "../apps/web/src/planTaskFlow.ts";
import { tempDir } from "./helpers.ts";

const TYPED = "Add a login page. Build an export button.";

test("a typed multi-part job is split, unless the owner's choices keep it whole", () => {
  const typed = { plansEnabled: true, mode: "build" as const, route: "auto" as const, attachments: 0, picked: false, text: TYPED };
  assert.equal(shouldSplit(typed), true);
  for (const over of [{ plansEnabled: false }, { mode: "ask" as const }, { route: "private" as const }, { attachments: 1 }, { picked: true }, { text: "Fix the typo in the header" }]) assert.equal(shouldSplit({ ...typed, ...over }), false, JSON.stringify(over));
});

test("with FARADAY_PLANS unset, the job makes a plan, and approving starts it", async (t) => {
  const previous = process.env.FARADAY_PLANS;
  delete process.env.FARADAY_PLANS;
  const tmp = tempDir();
  const work = join(tmp.dir, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(join(tmp.dir, "web"), { recursive: true });
  let release = (): void => {};
  const held = new Promise<string>((done) => { release = () => done("fine"); });
  const ran: string[] = [];
  const running = await createFaradayServer({
    dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "t", webDist: join(tmp.dir, "web"),
    plans: {
      plannerModel: () => async () => JSON.stringify({ steps: [{ id: "s1", title: "Add a login page", kind: "build", dependsOn: [] }, { id: "s2", title: "Build an export button", kind: "build", dependsOn: ["s1"] }] }),
      readyProviders: () => new Set(["agy"]),
      runners: { helper: async (_id, _mode, ctx) => { ran.push(ctx.step.id); return held; }, local: async (ctx) => { ran.push(ctx.step.id); return held; } },
    },
  });
  t.after(async () => {
    release();
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
    if (previous === undefined) delete process.env.FARADAY_PLANS;
    else process.env.FARADAY_PLANS = previous;
  });
  const workspace = running.service.sessions.addWorkspace({ path: work, name: "Work" });
  const session = running.service.sessions.createSession(workspace.id);
  const call = async (method: string, path: string, body?: unknown) =>
    (await (await fetch(`${running.url}${path}`, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })).json()) as Record<string, any>;
  const made = await call("POST", "api/plans", { task: TYPED, sessionId: session.id });
  assert.equal(made.plan?.state, "proposed", made.error);
  assert.equal(ran.length, 0);
  assert.equal(running.service.store.getSession(session.id)?.title.startsWith("Add a login page"), true, "the chat is no longer an empty one");
  await call("POST", `api/plans/${made.plan.id}/approve`);
  for (let i = 0; i < 200 && ran.length === 0; i += 1) await new Promise((done) => setTimeout(done, 10));
  assert.equal((await call("GET", `api/plans/${made.plan.id}`)).plan.state, "running");
  assert.equal(ran[0], "s1");
});
