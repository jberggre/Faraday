// Goals are kept by Faraday, edited through the API, and an older goals file is read in once.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeService } from "./helpers.ts";

test("a hand-made goals file is read in once and left alone", async (t) => {
  const { service, dataDir } = await makeService();
  t.after(() => { service.close(); rmSync(dirname(dataDir), { recursive: true, force: true }); });
  const file = join(dataDir, "FARADAY-GOALS.md");
  const written = "# Goals\n\n- Launch the site\n- [x] Back up the computer\n";
  writeFileSync(file, written);
  assert.deepEqual(service.ops.readGoals().goals.map((g) => [g.text, g.done]), [["Launch the site", false], ["Back up the computer", true]]);
  service.ops.removeGoal(service.ops.readGoals().goals[0]!.id);
  assert.equal(service.ops.readGoals().goals.length, 1, "a deleted goal does not come back from the file");
  assert.equal(readFileSync(file, "utf8"), written);
});

test("add, change, tick off and delete", async (t) => {
  const { service, dataDir } = await makeService();
  t.after(() => { service.close(); rmSync(dirname(dataDir), { recursive: true, force: true }); });
  assert.throws(() => service.ops.addGoal("   "), /goal/);
  const goal = service.ops.addGoal("  Learn\nCAD ");
  assert.equal(goal.text, "Learn CAD");
  assert.ok(service.ops.updateGoal(goal.id, { done: true }).doneAt);
  assert.equal(service.ops.updateGoal(goal.id, { done: false, text: "Learn CAD well" }).doneAt, undefined);
  assert.throws(() => service.ops.updateGoal(goal.id, { text: " " }), /words/);
  assert.match(service.ops.readGoals().text, /\[ \] Learn CAD well/);
  assert.equal(service.ops.removeGoal(goal.id), true);
  assert.equal(service.ops.removeGoal(goal.id), false);
});
