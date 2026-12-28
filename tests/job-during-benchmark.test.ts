import assert from "node:assert/strict";
import { test } from "node:test";
import { makeService } from "./helpers.ts";

test("a one-time job that comes due during a model benchmark waits and then runs", async () => {
  const env = await makeService();
  try {
    const at = Math.floor(Date.now() / 1000) + 3600;
    const job = env.service.scheduler.createJob({ title: "Once", prompt: "Explain this project.", schedule: { kind: "once", at } });
    env.service.store.updateJob(job.id, { nextRunAt: 1 });
    const setup = env.service.setup;
    const real = setup.benchRunning.bind(setup);
    setup.benchRunning = () => true;
    env.service.scheduler.schedulerTick();
    assert.equal(env.service.store.getJob(job.id)!.nextRunAt, 1);
    assert.equal(env.service.store.getJob(job.id)!.enabled, true);
    setup.benchRunning = real;
    const workspace = env.service.store.listWorkspaces()[0] ?? env.service.sessions.addWorkspace({ path: env.dataDir });
    env.service.store.updateJob(job.id, { workspaceId: workspace.id });
    env.service.scheduler.schedulerTick();
    assert.equal(env.service.store.getJob(job.id)!.enabled, false);
    assert.equal(env.service.store.getJob(job.id)!.lastStatus, "started");
    const sessionId = env.service.store.getJob(job.id)!.lastSessionId!;
    for (const run of env.service.store.listRuns().filter((r) => r.sessionId === sessionId)) {
      const ended = env.service.runControl.waitForRun(run.id);
      env.service.runControl.cancelRun(run.id);
      await ended;
    }
  } finally {
    env.cleanup();
  }
});
