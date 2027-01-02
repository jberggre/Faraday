// How installed helpers are counted on Today and listed on Connect.
import test from "node:test";
import assert from "node:assert/strict";
import type { HelperInfo } from "@faraday/protocol";
import { helperRows, helperSummary } from "../apps/web/src/helperState.ts";

function helper(id: string, over: Partial<HelperInfo> = {}, proof: Partial<HelperInfo["reviewProof"]> = {}): HelperInfo {
  return { id, name: id, command: id, installed: true, kind: "cli", jobFit: [], status: "experimental", note: "", canDelegate: false, reviewProof: { status: "experimental", ...proof }, ...over } as HelperInfo;
}

const helpers = [
  helper("claude", { canDelegate: true }, { status: "proven" }),
  helper("codex"),
  helper("qwen"),
  helper("copilot", {}, { status: "experimental", evidenceHash: "x" }),
  helper("cursor", { installed: false }),
  helper("gemini"),
];

test("counts ready, untested and failed helpers, leaving out absent and discontinued ones", () => {
  assert.equal(helperSummary(helpers), "1 ready, 2 installed but not tested, 1 not working");
  assert.equal(helperSummary([helpers[0]!]), "1 ready");
  assert.equal(helperSummary([helpers[4]!]), "None installed");
});

test("each row says whether Faraday can hand it work, and only testable ones get a Test button", () => {
  const rows = helperRows(helpers, [{ id: "codex", canCheck: true }, { id: "copilot", canCheck: true }, { id: "claude", canCheck: true }]);
  assert.deepEqual(rows.map((r) => [r.id, r.state, r.canTest]), [
    ["claude", "ready", false],
    ["codex", "untested", true],
    ["qwen", "untested", false],
    ["copilot", "failed", true],
  ]);
  assert.match(rows[0]!.handOff, /^Faraday can hand it work/);
  assert.match(rows[1]!.handOff, /^Faraday can't hand it work yet/);
});

test("a passed test does not make a helper Faraday never starts able to take work", () => {
  const closed = helper("opencode", { canDelegate: true, cannotRun: "Not walled off." }, { status: "proven" });
  assert.equal(helperSummary([closed]), "0 ready, 1 connected but can't be given work");
  const [row] = helperRows([closed], [{ id: "opencode", canCheck: true }]);
  assert.deepEqual([row!.state, row!.canTest, row!.handOff], ["tested", false, "Faraday can't hand it work yet: Not walled off."]);
  assert.equal(helperRows([helper("claude", { canDelegate: true }, { status: "proven" })], [], false)[0]!.state, "tested");
});
