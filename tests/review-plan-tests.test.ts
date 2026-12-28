// Found by Faraday's first job: a plan said "done" although nobody ran the tests.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { finalPlanTests } from "../apps/daemon/src/planTests.ts";
import { makeService, tempDir } from "./helpers.ts";

test("a finished plan runs the project's tests only after a yes, and otherwise says not tested", { timeout: 90_000 }, async () => {
  const made = await makeService();
  const project = tempDir();
  try {
    const { service } = made;
    const workspace = service.sessions.addWorkspace({ path: project.dir });
    const sessionId = service.sessions.createSession(workspace.id).id;
    const plan = { id: "p", task: "Fix it", private: false, steps: [{ id: "s", kind: "build", title: "Change the code" }] } as never;
    let n = 0;
    const run = (answer: "once" | "deny") => {
      const runId = `run_${++n}`;
      service.store.createRun({ id: runId, sessionId, workspaceId: workspace.id, status: "acting", mode: "build", access: "ask", route: "auto", model: "plan:p", prompt: "x", startedAt: 1 });
      const asked: string[] = [];
      const answering = setInterval(() => {
        for (const card of service.store.listApprovals("pending", 10)) {
          asked.push(card.id);
          service.runControl.decideApproval(card.id, answer);
        }
      }, 50);
      return finalPlanTests(service, plan, sessionId, runId).then((got) => ({ got, asked })).finally(() => clearInterval(answering));
    };
    assert.match((await run("deny")).got!.line, /not tested: this project declares no test command/);
    writeFileSync(join(project.dir, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(3)\"" } }));
    const no = await run("deny");
    assert.equal(no.got!.passed, undefined);
    assert.match(no.got!.line, /not tested: `npm test` was not allowed/);
    assert.equal(no.asked.length, 1);
    const yes = await run("once");
    // The script exits 3, so a run that really happened says it failed.
    assert.equal(yes.got!.passed, false, yes.got!.line);
    assert.match(yes.got!.line, /it failed/);
  } finally {
    made.cleanup();
    project.cleanup();
  }
});
