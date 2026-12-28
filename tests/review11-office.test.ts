// Review findings 7 and 8: circles across Excel cells were saved silently, and Word's curly quotes were straightened.
import test from "node:test";
import assert from "node:assert/strict";
import { makeXlsx, patchXlsx, refuseCirclesIn } from "../packages/kernel/src/office/xlsx.ts";
import { patchDocx, readDocx, makeDocx } from "../packages/kernel/src/office/docx.ts";
import { readZip } from "../packages/kernel/src/office/zip.ts";

const circle = /goes round in a circle: .*C3.*B3|goes round in a circle: .*B3.*C3/;

test("a change that makes formulas depend on each other is refused and nothing is written", () => {
  const book = makeXlsx("Item,Price,Half\nA,10,=B2/2\nB,=C3*2,5");
  assert.throws(() => patchXlsx(readZip(book), "C3=5", "C3==B3/2"), circle);
  assert.throws(() => refuseCirclesIn(makeXlsx("a,b\n=B2+1,=A2*2")), /goes round in a circle/);
  // A chain that ends is fine.
  assert.ok(patchXlsx(readZip(book), "C3=5", "C3==C2*2"));
});

test("a changed line keeps the curly quotes it had", () => {
  const doc = makeDocx("The \u201cbest\u201d plan is Ann\u2019s plan for May.");
  const next = patchDocx(readZip(doc), 'The "best" plan is Ann\'s plan for May.', 'The "new" plan is Ann\'s plan for "June".');
  assert.match(readDocx(readZip(next)).join("\n"), /The \u201cnew\u201d plan is Ann\u2019s plan for \u201cJune\u201d\./);
});
