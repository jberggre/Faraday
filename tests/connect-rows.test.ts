// Connect shows one row per provider, and one answer on whether it can be given work.
import test from "node:test";
import assert from "node:assert/strict";
import type { AutoView, HelperInfo } from "@faraday/protocol";
import { connectRows } from "../apps/web/src/connectModel.ts";
import type { LedgerPool, LedgerWindow } from "../apps/web/src/ledgerApi.ts";

const NOW = "2026-12-20T14:00:00.000Z";
const helper = (id: string, over: Partial<HelperInfo> = {}): HelperInfo =>
  ({ id, name: id, installed: true, canDelegate: true, reviewProof: { status: "proven" }, ...over }) as HelperInfo;
const pool = (id: string, provider: string, state: "ready" | "unchecked" | "off", windows: LedgerWindow[] = []): LedgerPool => ({
  id, label: `${provider} pool`, kind: "free", windows, lastEventAt: null, providers: [provider],
  link: { state, label: state === "ready" ? "Key saved" : state === "off" ? "Not connected" : "Installed, not tested yet", connect: state === "ready" ? null : "marketplace" },
});
const window = (name: string, resetAt: string | null): LedgerWindow => ({ name, resetAt, remainingFraction: null, basis: "none", limit: 5, unit: "requests", limitSource: "estimated" });
const auto = (...providers: AutoView["providers"]): AutoView => ({ policy: {} as AutoView["policy"], providers, projects: [] });
const base = { connections: [{ id: "codex", canCheck: true }], sandboxWorks: true, now: NOW };

test("a helper, its pool and its switch make one row, with the tightest limit first", () => {
  const { rows } = connectRows({
    ...base,
    helpers: [helper("claude")],
    pools: [pool("p1", "claude", "ready"), pool("p2", "openrouter", "ready", [window("per minute", null), window("daily", "2026-12-21T00:00:00.000Z")])],
    auto: auto(
      { id: "claude", label: "Claude Code", allowed: true, allowances: [{ pace: "steady", words: "five", left: 1 }, { pace: "steady", words: "week", left: 0.6 }] },
      { id: "openrouter", label: "OpenRouter", allowed: false, allowances: [] },
    ),
  });
  assert.deepEqual(rows.map((r) => r.id), ["claude", "openrouter"]);
  assert.deepEqual(rows[0]!.limits, ["week (steady)", "five (steady)"]);
  assert.equal(rows[0]!.toggle?.allowed, true);
  assert.equal(rows[1]!.limits.length, 2);
  assert.match(rows[1]!.limits[0]!, /^daily: /);
  assert.equal(rows[1]!.test, false);
  assert.equal(rows[1]!.connect, null);
});

test("a tested helper that is never run says so once, and says why it has no switch", () => {
  const [row] = connectRows({ ...base, helpers: [helper("opencode", { cannotRun: "Not walled off." })], pools: [pool("p", "opencode", "ready")], auto: auto() }).rows;
  assert.equal(row!.badge.label, "Connected");
  assert.equal(row!.note, "Faraday can't hand it work yet: Not walled off.");
  assert.match(row!.noSwitch, /until Faraday can hand it work/);
  assert.equal(row!.toggle, null);
});

test("only a row that is not connected gets a button, and unconnected services with nothing here are folded away", () => {
  const out = connectRows({
    ...base,
    helpers: [helper("codex", { canDelegate: false, reviewProof: { status: "experimental" } as HelperInfo["reviewProof"] })],
    pools: [pool("p", "codex", "unchecked"), pool("q", "openrouter", "off")],
    auto: auto(),
  });
  assert.deepEqual(out.rows.map((r) => [r.id, r.test, r.connect, r.noSwitch]), [["codex", true, null, ""]]);
  assert.deepEqual(out.off.map((p) => p.id), ["q"]);
});

test("a newly added provider with no pool still gets a row and its switch", () => {
  const [row] = connectRows({ ...base, helpers: [], pools: [], auto: auto({ id: "groq", label: "Groq", allowed: false, allowances: [] }) }).rows;
  assert.equal(row!.name, "Groq");
  assert.equal(row!.toggle?.id, "groq");
});
