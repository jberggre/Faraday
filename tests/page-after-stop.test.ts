import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunRecord, SessionRecord } from "@faraday/protocol";
import { emptySession } from "../apps/web/src/emptySession.ts";
import { openStepLabel } from "../apps/web/src/runActivity.ts";

test("an unfinished step is not called running while it waits, or after Faraday stopped", () => {
  assert.equal(openStepLabel(false, false), "running");
  assert.equal(openStepLabel(false, true), "waiting for you");
  assert.equal(openStepLabel(true, true), "not running");
});

test("New session uses an empty chat that is already there", () => {
  const session = (id: string, extra: Partial<SessionRecord> = {}) => ({ id, workspaceId: "w", title: "New session", createdAt: 0, updatedAt: 0, ...extra });
  const runs = [{ sessionId: "ran" }] as RunRecord[];
  const sessions = [session("said", { lastMessage: "hi" }), session("ran"), session("named", { title: "Taxes" }), session("empty")];
  assert.equal(emptySession(sessions, runs, "w")?.id, "empty");
  assert.equal(emptySession(sessions, runs, "other"), undefined);
});
