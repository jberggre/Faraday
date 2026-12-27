import assert from "node:assert/strict";
import { test } from "node:test";
import { FULL_ACCESS_PHRASE } from "@faraday/protocol";
import { keptPhrase, tabPreferences } from "../apps/web/src/tabAccess.ts";
import { makeService } from "./helpers.ts";

test("turning Full on in one tab is not saved for the others", async () => {
  const env = await makeService();
  try {
    assert.equal(env.service.updatePreferences({ access: "full" }, FULL_ACCESS_PHRASE).access, "full");
    assert.equal(env.service.config.config.preferences.access, "ask");
    assert.equal(env.service.config.config.harness.defaultAccess, "ask");
    assert.equal(tabPreferences(env.service.config.config.preferences, FULL_ACCESS_PHRASE).access, "full");
    assert.equal(tabPreferences(env.service.config.config.preferences, null).access, "ask");
    assert.equal(keptPhrase({ access: "ask" }), false);
    assert.equal(keptPhrase({ theme: "dark" }), true);
  } finally {
    env.cleanup();
  }
});
