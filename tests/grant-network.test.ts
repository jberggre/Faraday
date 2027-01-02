import test from "node:test";
import assert from "node:assert/strict";
import { evaluateAction } from "../packages/kernel/src/policy.ts";
import type { Action } from "@faraday/protocol";

const action = (network: boolean) => ({ kind: "execute", tool: "run_background", summary: "serve", preview: { kind: "text", body: "" }, effects: {}, dataClasses: [], reversible: false, risk: "medium", ownerAct: false, args: { command: "serve", network } }) as unknown as Action;
const context = (access: "ask" | "auto") => ({ access, mode: "build", workspace: { id: "w", path: "/var/tmp/w", private: false }, sessionId: "s", autonomous: false, sandboxProven: true, grants: [{ tool: "run_background", kind: "execute", scope: "session", sessionId: "s" }] }) as unknown as Parameters<typeof evaluateAction>[1];

test("a yes for the chat never covers internet access", () => {
  for (const access of ["ask", "auto"] as const) {
    assert.equal(evaluateAction(action(true), context(access)).code, access === "auto" ? "network_ask" : "approval_required");
    assert.equal(evaluateAction(action(true), context(access)).verdict, "ask");
    assert.equal(evaluateAction(action(false), context(access)).code, "granted");
  }
});
