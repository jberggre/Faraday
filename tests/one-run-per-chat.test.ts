import assert from "node:assert/strict";
import { test } from "node:test";
import { makeService, tempDir } from "./helpers.ts";

test("a second request to a chat that is working is refused, and allowed again after Stop", async () => {
  const env = await makeService();
  const project = tempDir();
  try {
    const session = env.service.sessions.createSession(env.service.sessions.addWorkspace({ path: project.dir }).id);
    const first = env.service.runControl.startTurn(session.id, { text: "Explain this project.", mode: "ask", route: "private" });
    assert.throws(() => env.service.runControl.startTurn(session.id, { text: "And again.", mode: "ask", route: "private" }), /already working/);
    env.service.runControl.cancelRun(first.runId);
    const second = env.service.runControl.startTurn(session.id, { text: "Start over.", mode: "ask", route: "private" });
    env.service.runControl.cancelRun(second.runId);
    await Promise.all([first, second].map((run) => env.service.runControl.waitForRun(run.runId)));
  } finally {
    env.cleanup();
    project.cleanup();
  }
});
