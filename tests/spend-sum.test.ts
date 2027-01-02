import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { newId } from "@faraday/protocol";
import { makeService } from "./helpers.ts";

test("the month's spending counts model calls behind any number of other records", async (t) => {
  const { service, dataDir } = await makeService();
  t.after(() => {
    service.close();
    rmSync(dirname(dataDir), { recursive: true, force: true });
  });
  const add = (at: number, kind: "model_call" | "tool_call", costUsd: number) =>
    service.store.addMetric({ id: newId("met"), at, kind, name: "m", tokensIn: 0, tokensOut: 0, costUsd, durationMs: 1, meta: {} });
  add(2000, "model_call", 1.5);
  add(100, "model_call", 9);
  for (let i = 0; i < 6000; i++) add(3000, "tool_call", 0);
  assert.equal(service.store.sumModelCost(1000), 1.5);
});
