import { sourceProblems } from "../packages/kernel/src/suggestions/scadCheck.ts";
// make_3d_model: real OpenSCAD, stand-in models. "Made" is only said when the checks passed.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { make3dModel, wantsPrintableModel } from "../packages/kernel/src/make3dModel.ts";
import { scriptedRun, type Sent } from "./helpers/scriptedRun.ts";
import { tempDir } from "./helpers.ts";

const skip = existsSync("/usr/bin/openscad") ? false : "OpenSCAD is not installed";
const IDEA = JSON.stringify([{ name: "Love Coaster", kind: "coaster", what: "A coaster.", shape: "A 90 mm round disc 4 mm thick with LOVE raised on it.", colors: [{ name: "Red", hex: "#C62828" }], listing: "A red coaster." }]);
const GOOD = "module color1() { cylinder(d=90, h=4, $fn=48); translate([0,0,3.4]) linear_extrude(1.4) text(\"LOVE\", size=14, halign=\"center\", valign=\"center\"); }";
const BAD = "module color1() { cylinder(d=400, h=4); }";
const fence = (code: string) => `\`\`\`scad\n${code}\n\`\`\``;

async function make(workspace: string, code: string, seen: { verdict?: string; blind?: boolean; breaks?: boolean } = {}) {
  const asked: string[] = [];
  const result = await make3dModel({
    search: async () => "",
    look: async () => { if (seen.blind) throw new Error("not installed"); return "A red disc with the word LOVE."; },
    chat: async (m) => {
      const text = m.at(-1)?.content ?? "";
      asked.push(text);
      if (seen.breaks && text.includes("What someone sees")) throw new Error("model went away");
      return text.includes("What someone sees") ? (seen.verdict ?? '{"match": true}') : text.includes("owner's request") ? IDEA : fence(code);
    },
  }, workspace, "make me a Valentine's gift to 3D print");
  return { result, asked };
}

test("a checked design is made in a new folder, and an earlier one is never overwritten", { skip }, async () => {
  const tmp = tempDir();
  try {
    const { result, asked } = await make(tmp.dir, GOOD);
    assert.equal(result.ok, true, result.output);
    assert.equal(result.final, undefined);
    assert.match(asked[0], /Valentine's gift/);
    assert.match(result.output, /passed the print checks[\s\S]*compared the picture[\s\S]*3d-models\/love-coaster\/print\.stl/);
    assert.ok(!existsSync(join(tmp.dir, "3d-models/love-coaster/NOT-FINISHED.txt")));
    for (const file of ["print.stl", "preview.png", "listing.md", "rounds/round-1.scad", "rounds/round-1.txt"]) assert.ok(existsSync(join(tmp.dir, "3d-models/love-coaster", file)), file);
    await make(tmp.dir, GOOD);
    assert.deepEqual(readdirSync(join(tmp.dir, "3d-models")).sort(), ["love-coaster", "love-coaster-2"]);
  } finally {
    tmp.cleanup();
  }
});

for (const [what, code, seen, problem] of [
  ["failed print checks", BAD, {}, /Keep every side under/],
  ["a picture that does not match", GOOD, { verdict: '{"match": false, "wrong": "There is no heart."}' }, /There is no heart/],
] as const) {
  test(`${what}: not ok, nothing claimed, and every round is kept`, { skip }, async () => {
    const tmp = tempDir();
    try {
      const { result } = await make(tmp.dir, code, seen);
      assert.equal(result.ok, false);
      assert.equal(result.final, result.output);
      assert.match(result.output, /^No 3D model was made\./);
      assert.match(result.output, problem);
      assert.equal(result.artifact, undefined);
      const dir = join(tmp.dir, "3d-models/love-coaster");
      for (const n of [1, 2, 3]) assert.match(readFileSync(join(dir, `rounds/round-${n}.txt`), "utf8"), problem);
      assert.ok(existsSync(join(dir, "NOT-FINISHED.txt")));
      assert.ok(!existsSync(join(dir, "listing.md")));
    } finally {
      tmp.cleanup();
    }
  });
}

test("an error after the parts were exported leaves the folder marked unfinished", { skip }, async () => {
  const tmp = tempDir();
  try {
    const { result } = await make(tmp.dir, GOOD, { breaks: true });
    assert.equal(result.final, "No 3D model was made. model went away");
    const dir = join(tmp.dir, "3d-models/love-coaster");
    for (const file of ["print.stl", "NOT-FINISHED.txt", "rounds/round-1.txt"]) assert.ok(existsSync(join(dir, file)), file);
  } finally {
    tmp.cleanup();
  }
});

test("without a picture check the result says so", { skip }, async () => {
  const tmp = tempDir();
  try {
    const { result } = await make(tmp.dir, GOOD, { blind: true });
    assert.equal(result.ok, true, result.output);
    assert.match(result.output, /NO PICTURE CHECK/);
  } finally {
    tmp.cleanup();
  }
});

test("a 3d-models link that leads outside the project is refused", async () => {
  const tmp = tempDir();
  try {
    for (const dir of ["project", "elsewhere"]) mkdirSync(join(tmp.dir, dir));
    symlinkSync(join(tmp.dir, "elsewhere"), join(tmp.dir, "project/3d-models"));
    const { result, asked } = await make(join(tmp.dir, "project"), GOOD);
    assert.match(result.output, /leads outside/);
    assert.equal(asked.length, 0);
    assert.deepEqual(readdirSync(join(tmp.dir, "elsewhere")), []);
  } finally {
    tmp.cleanup();
  }
});

// The design here fails the print checks, so the real picture check (which calls Ollama) is never reached.
for (const mode of ["build"] as const) {
  test(`${mode}: a typed request reaches the tool, and a failure ends the run with the truth`, { skip }, async (t) => {
    const chat = await scriptedRun(t);
    const mind = (sent: Sent) => {
      const text = sent.messages.at(-1)?.content ?? "";
      if (text.startsWith("Plan one original product")) return { text: IDEA };
      if (text.startsWith("Design this product") || text.startsWith("This cannot be used")) return { text: fence(BAD) };
      if (sent.messages.at(-1)?.role === "tool") return { text: "I made your model!" };
      return { calls: [{ name: "make_3d_model", arguments: { request: "a Valentine's gift" } }] };
    };
    const out = await chat.run(mind, { mode, access: "auto", text: "make me a Valentine's gift to 3D print" });
    assert.match(out.answers.join(), /No 3D model was made/);
    assert.match(out.result.text, /No 3D model was made/);
    assert.doesNotMatch(out.result.text, /I made your model/);
    assert.ok(existsSync(join(chat.dir, "3d-models/love-coaster/rounds/round-3.scad")));
  });
}

test("the four holiday requests count as asking for a printable model; code work does not", () => {
  for (const ask of [
    "Make me a Valentine's Day gift I can 3D print and sell in my shop.",
    "Can you design a Lunar New Year decoration for the Year of the Goat that I can print and sell?",
    "I need a St. Patrick's Day thing to sell. Make the 3D model.",
    "Make a 3D model for Easter that people would actually buy.",
    "Make me two 3D printed coasters",
    "Make a 3D model of a nativity scene",
    "Make 3D printable Easter eggs",
  ]) assert.equal(wantsPrintableModel(ask), true, ask);
  for (const other of ["Fix the bug in the 3D model viewer", "Make a picture of a heart", "What is an STL?", "I need a 3D printer recommendation", "I want to learn 3D modeling",
    "I want an explanation of the STL file format", "Why did my 3D print fail? I need help", "Make the STL parser faster", "Create a README explaining how to export an STL",
    "Don't make a 3D model, just give me ideas", "What settings do I need for a 3D print?", "Design a database model for my 3d print shop orders",
    "Add a 3d model to the website", "I need to slice this STL", "I need help opening this STL"]) assert.equal(wantsPrintableModel(other), false, other);
});

test("shapes in a color nobody asked for are refused, not silently left out", () => {
  const source = "module color1() {}\nmodule color2() {}\nmodule color3() {}";
  assert.match(sourceProblems(source, 2).join(), /color3\(\) would not be printed/);
  assert.equal(sourceProblems(source, 3).length, 0);
});

test("a design cannot name a file to read through an extrude", () => {
  for (const bad of ['linear_extrude("/home/u/secret.dxf");', 'rotate_extrude("a.dxf");', 'linear_extrude(str("/", "x"));', "linear_extrude(path) square(1);",
    'linear_extrude(height = 4, "a.dxf");', 'rotate_extrude($fn = 4, "a.dxf");', 'linear_extrude(convexity = 2, "a.dxf");', 'linear_extrude(a == a ? "a.dxf" : 0);', 'linear_extrude(4, "a.dxf");']) {
    assert.match(sourceProblems(`module color1() { ${bad} }`, 1).join(" "), /Name the arguments/, bad);
  }
  for (const good of ["linear_extrude(height = 4) square(1);", "linear_extrude(1.4) square(1);", "linear_extrude(height = max(1, 2), scale = [1, 2]) square(1);", "rotate_extrude($fn = 40) square(1);", "rotate_extrude() square(1);"]) {
    assert.deepEqual(sourceProblems(`module color1() { ${good} }`, 1), [], good);
  }
});

test("the old file-reading names are refused", () => {
  for (const name of ["import_stl", "import_off", "import_dxf", "dxf_linear_extrude", "dxf_rotate_extrude"]) {
    assert.match(sourceProblems(`module color1() { ${name}("a.dxf"); }`, 1).join(" "), /Do not use/, name);
  }
});

test("a number in front does not hide a file-reading word", () => {
  for (const bad of ["y = 1.5include <a.txt>", "y = 2.use <a.scad>", "x = 1.5import(\"a.stl\");", "x = 1.5linear_extrude(\"a.dxf\");"]) {
    assert.notDeepEqual(sourceProblems(`${bad}\nmodule color1() { cube(1); }`, 1), [], bad);
  }
});
