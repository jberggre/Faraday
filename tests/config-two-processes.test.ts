import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigStore } from "../packages/kernel/src/config.ts";

test("a change made by another process is kept by the next save and seen by this one", () => {
  const dir = mkdtempSync(join(tmpdir(), "faraday-two-"));
  try {
    const app = new ConfigStore(dir);
    const held = app.config;
    const cli = new ConfigStore(dir);
    cli.updateModels({ localModel: "fake:latest", ollamaUrl: "http://127.0.0.1:4131" });
    cli.updateHarness({ maxSteps: 33 });
    app.updatePreferences({ reducedMotion: true });
    const saved = JSON.parse(readFileSync(join(dir, "config", "models.json"), "utf8")) as { localModel: string };
    assert.equal(saved.localModel, "fake:latest");
    assert.equal(app.config.harness.maxSteps, 33);
    assert.equal(held, app.config, "holders of the config object see the change");
    assert.equal(held.models.localModel, "fake:latest");
    assert.equal(new ConfigStore(dir).config.preferences.reducedMotion, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a half-written file is not read in, and a missing one does not reset the settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "faraday-two-"));
  try {
    const app = new ConfigStore(dir);
    app.updatePrivacy({ keywords: ["zebra-secret"] });
    writeFileSync(join(dir, "config", "faraday.json"), "{ \"identity\": {");
    assert.equal(app.refresh(), false);
    rmSync(join(dir, "config", "faraday.json"));
    assert.equal(app.refresh(), false);
    assert.ok(app.config.privacy.keywords.includes("zebra-secret"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
