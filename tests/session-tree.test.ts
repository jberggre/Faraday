// A plan's parts are grouped under the chat that started it, and a folded group still says what needs the owner.
import test from "node:test";
import assert from "node:assert/strict";
import type { Approval, RunRecord, SessionRecord } from "@faraday/protocol";
import { groupSessions } from "../apps/web/src/sessionTree.ts";
import { difficultyOf, smallJob } from "../packages/kernel/src/ledger/pace.ts";
import { makeService } from "./helpers.ts";

const chat = (id: string, parentId?: string): SessionRecord => ({ id, workspaceId: "w", title: id, createdAt: 1, updatedAt: 1, ...(parentId ? { parentId } : {}) });
const run = (sessionId: string, status: string): RunRecord => ({ id: `r_${sessionId}`, sessionId, status, startedAt: 1 }) as RunRecord;

test("parts fold under their chat and the group says what is running, waiting or failed", () => {
  const sessions = [chat("p"), chat("a", "p"), chat("b", "p"), chat("c", "p"), chat("other"), chat("lost", "gone")];
  const groups = groupSessions(sessions, [run("a", "acting"), run("b", "failed"), run("c", "done")], [{ sessionId: "c", status: "pending" } as Approval], []);
  assert.deepEqual(groups.map((g) => g.session.id), ["p", "other", "lost"]);
  assert.deepEqual(groups[0]!.parts.map((s) => s.id), ["a", "b", "c"]);
  assert.equal(groups[0]!.notice, "1 waiting for you, 1 running, 1 failed");
  assert.equal(groupSessions(sessions, [run("c", "done")], [], [])[0]!.notice, "");
});

test("the link is kept, the parent stays listed, and older plan parts are linked from the record", async (t) => {
  const env = await makeService();
  t.after(env.cleanup);
  const { sessions, store } = env.service;
  const workspace = sessions.addWorkspace({ path: env.dataDir });
  const parent = sessions.createSession(workspace.id, "Job");
  const part = sessions.createSession(workspace.id, "Plan part: one", parent.id);
  assert.equal(store.getSession(part.id)?.parentId, parent.id);
  const old = sessions.createSession(workspace.id, "Plan part: old");
  store.createRun({ id: "run_old", sessionId: old.id, workspaceId: workspace.id, status: "done", mode: "build", access: "auto", route: "private", model: "m", prompt: "p", startedAt: 1 });
  store.appendAudit("plan.local", "done here", { sessionId: parent.id, data: { childRunId: "run_old" } });
  store.linkOldPlanParts();
  assert.equal(store.getSession(old.id)?.parentId, parent.id);
  store.createSession({ id: "ses_newest", workspaceId: workspace.id, title: "Plan part: late", createdAt: 9e9, updatedAt: 9e9, parentId: parent.id });
  assert.deepEqual(store.listSessions(1).map((s) => s.id), ["ses_newest", parent.id], "a listed part brings its chat");
});

test("a few named files are light work, planning included", () => {
  const job = "create a file c.txt with the word three. Create a file d.txt with the word four.";
  assert.equal(smallJob(job, 2), true);
  assert.equal(difficultyOf({ kind: "plan", task: "Plan file contents", parts: 2, filesChanged: 0, touches: [], failedTargets: 0, small: true }), "easy");
  for (const task of ["Build me a website. Add a shop.", "Create index.html for the app. Add a database.", "Add a file keys.env with the password. Create b.txt.", "Fix the login bug. Then update the docs."]) {
    assert.equal(smallJob(task, 2), false, task);
  }
  assert.equal(smallJob(job, 3), false);
  assert.equal(difficultyOf({ kind: "plan", task: "t", parts: 2, filesChanged: 0, touches: [], failedTargets: 2, small: true }), "hard");
});
