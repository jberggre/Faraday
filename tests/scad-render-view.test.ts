// The OpenSCAD render of model-written code sees the system's programs and its design folder, and nothing else.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runExec } from "../apps/sys/src/index.ts";
import { buildDesign, openscad, stlBounds } from "../packages/kernel/src/suggestions/scadCheck.ts";
import { tempDir } from "./helpers.ts";

const skip = existsSync("/usr/bin/openscad") ? false : "OpenSCAD is not installed";

/** A made-up file outside the design folder, and not under /tmp, which every sandbox already hides. */
function outsideDummy(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync("/var/tmp/faraday-dummy-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "dummy.txt"), '+ 40;\necho("DUMMY FILE WAS READ");\n');
  return join(dir, "dummy.txt");
}

function designDir(t: { after: (fn: () => void) => void }): string {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  return tmp.dir;
}

test("a render cannot read a file outside the design folder, by name or through a link", { skip }, async (t) => {
  const dummy = outsideDummy(t);
  const dir = designDir(t);
  symlinkSync(dummy, join(dir, "link.txt"));
  for (const path of [dummy, "link.txt"]) {
    writeFileSync(join(dir, "design.scad"), `y = 1.5include <${path}>\necho(y=y);\ncube(1);\n`);
    const { log } = await openscad(dir, ["-o", "out.stl", "design.scad"]);
    assert.doesNotMatch(log, /DUMMY FILE WAS READ|41\.5/, log);
  }
});

test("a render has no home folder, no accounts file and no network", { skip }, async (t) => {
  const dummy = outsideDummy(t);
  const dir = designDir(t);
  const inside = (file: string, args: string[]) => runExec({ file, args, cwd: dir, env: { PATH: "/usr/bin:/bin" }, sandbox: { workspaceDir: dir, systemOnly: true } });
  for (const path of [dummy, "/etc/passwd"]) assert.notEqual((await inside("/bin/cat", [path])).exitCode, 0, path);
  const interfaces = await inside("/bin/cat", ["/proc/net/dev"]);
  assert.deepEqual(interfaces.stdout.split("\n").slice(2).filter(Boolean).map((line) => line.split(":")[0].trim()), ["lo"]);
  assert.equal((await inside("/bin/sh", ["-c", "echo kept > made.txt"])).exitCode, 0);
  assert.equal(readFileSync(join(dir, "made.txt"), "utf8"), "kept\n");
});

test("text still renders, so the fonts are there", { skip }, async (t) => {
  const dir = designDir(t);
  writeFileSync(join(dir, "design.scad"), 'linear_extrude(height = 2) text("LOVE", size = 14);\n');
  const { ok, log } = await openscad(dir, ["-o", "out.stl", "design.scad"]);
  assert.ok(ok, log);
  assert.doesNotMatch(log, /font|WARNING/i);
  const bounds = stlBounds(readFileSync(join(dir, "out.stl"), "utf8"));
  assert.ok(bounds.triangles > 100 && bounds.max[0] - bounds.min[0] > 30, JSON.stringify(bounds));
});

test("a whole design with text is still checked and exported", { skip }, async (t) => {
  const dir = designDir(t);
  const check = await buildDesign(dir, 'module color1() { cylinder(d=90, h=4, $fn=48); translate([0,0,3.4]) linear_extrude(height=1.4) text("LOVE", size=14, halign="center", valign="center"); }', ["#C62828"]);
  assert.deepEqual(check.problems, []);
  assert.deepEqual(check.files, ["print.stl"]);
});
