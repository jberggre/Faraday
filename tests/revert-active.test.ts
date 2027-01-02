import test from "node:test";
import assert from "node:assert/strict";
import { newId, nowUnix } from "@faraday/protocol";
import { scriptedRun } from "./helpers/scriptedRun.ts";

test("a job that is still working cannot be undone, even with force", async (t) => {
  const env = await scriptedRun(t);
  const session = env.service.sessions.createSession(env.workspace.id);
  const id = newId("run");
  env.service.store.createRun({ id, sessionId: session.id, workspaceId: env.workspace.id, status: "acting", mode: "build", access: "auto", route: "private", model: "m", prompt: "p", startedAt: nowUnix() });
  assert.throws(() => env.service.runControl.revertRun(id), /still working/);
  assert.throws(() => env.service.runControl.revertRun(id, { force: true }), /still working/);
  env.service.store.updateRun(id, { status: "done" });
  assert.throws(() => env.service.runControl.revertRun(id), /no file changes/);
});
