import test from "node:test";
import assert from "node:assert/strict";
import { scriptedRun } from "./helpers/scriptedRun.ts";

test("a background program still starting when its job is cancelled is stopped", async (t) => {
  const env = await scriptedRun(t);
  const service = env.service as any;
  const session = env.service.sessions.createSession(env.workspace.id);
  const starting = service.spawnBackgroundProcess(env.workspace, session.id, "run_x", false, "sleep 30", false);
  service.cancelledRuns.add("run_x");
  await starting;
  const [proc] = [...service.backgrounds.values()];
  for (let i = 0; i < 100 && proc.handle.isRunning(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(proc.handle.isRunning(), false);
});
