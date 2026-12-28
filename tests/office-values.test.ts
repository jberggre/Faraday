import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tempDir } from "./helpers.ts";
import { officeLines } from "../packages/kernel/src/office/index.ts";
import { makeXlsx, xlsxFormulaValues } from "../packages/kernel/src/office/xlsx.ts";
import { withOffice } from "../packages/kernel/src/officeTools.ts";
import type { ToolContext, ToolDefinition, ToolResult } from "../packages/kernel/src/index.ts";

const hooks = {
  preview: (ctx: ToolContext, rel: string): string => join(ctx.workspace.path, rel),
  shownPath: (root: string, full: string): string => relative(root, full),
};

function officeTool(name: "fs_write" | "fs_patch"): ToolDefinition {
  const base = {
    name,
    action: () => {
      throw new Error(`unexpected fallback action for ${name}`);
    },
    run: async () => {
      throw new Error(`unexpected fallback run for ${name}`);
    },
  } as unknown as ToolDefinition;
  return withOffice(base, hooks);
}

function makeCtx(dir: string): ToolContext {
  return { workspace: { path: dir } } as unknown as ToolContext;
}

function okOutput(res: ToolResult): string {
  if (!res.ok) throw new Error("expected ok tool result");
  return res.output;
}

test("fs_write lists SUM value, marks VLOOKUP not calculated, and leaves file contents unchanged", async () => {
  const tmp = tempDir("faraday-office-values-");
  try {
    const ctx = makeCtx(tmp.dir);
    const fsWrite = officeTool("fs_write");

    const budgetCsv = [
      "Rent,900",
      "Power,240",
      "Food,100",
      "Total,=SUM(B1:B3)",
    ].join("\n");
    const budgetOut = okOutput(await fsWrite.run({ path: "budget.xlsx", content: budgetCsv }, ctx));
    assert.match(budgetOut, /Formulas written:/);
    assert.ok(budgetOut.includes("B4 =SUM(B1:B3) = 1240"), budgetOut);

    // File keeps the formula without caching a calculated result in the workbook.
    const budgetPath = join(tmp.dir, "budget.xlsx");
    const lines = officeLines(budgetPath);
    assert.ok(lines.includes("row 4: A4=Total | B4==SUM(B1:B3)"), lines.join("\n"));
    assert.ok(!lines.some((line) => line.includes("(1240)")), lines.join("\n"));

    // Calculating formula values does not mutate the saved bytes.
    const saved = readFileSync(budgetPath);
    const before = Buffer.from(saved);
    assert.deepEqual(xlsxFormulaValues(saved), ["B4 =SUM(B1:B3) = 1240"]);
    assert.deepEqual(saved, before);

    // Unsupported functions such as VLOOKUP are reported as not calculated.
    const lookupCsv = [
      "Rent,900",
      "Power,240",
      "Food,100",
      "Total,=SUM(B1:B3)",
      'Lookup,"=VLOOKUP(A1,A1:B3,2,FALSE)"',
    ].join("\n");
    const lookupOut = okOutput(await fsWrite.run({ path: "lookup.xlsx", content: lookupCsv }, ctx));
    assert.ok(lookupOut.includes("B4 =SUM(B1:B3) = 1240"), lookupOut);
    assert.ok(lookupOut.includes("B5 =VLOOKUP(A1,A1:B3,2,FALSE) = not calculated"), lookupOut);

    // Workbooks without formulas omit the formula values section.
    const plainOut = okOutput(await fsWrite.run({ path: "plain.xlsx", content: "Rent,900\nPower,240" }, ctx));
    assert.ok(!plainOut.includes("Formulas written:"), plainOut);
  } finally {
    tmp.cleanup();
  }
});

test("fs_patch lists every formula with its value after the edit", async () => {
  const tmp = tempDir("faraday-office-values-");
  try {
    const ctx = makeCtx(tmp.dir);
    const fsWrite = officeTool("fs_write");
    const fsPatch = officeTool("fs_patch");

    await fsWrite.run(
      { path: "budget.xlsx", content: "Rent,900\nPower,240\nFood,100\nTotal,=SUM(B1:B3)" },
      ctx,
    );

    // Adding a formula reports it and the untouched one.
    const addOut = okOutput(
      await fsPatch.run(
        {
          path: "budget.xlsx",
          oldString: "B4==SUM(B1:B3)",
          newString: "B4==SUM(B1:B3) | A5=Double | B5==B4*2",
        },
        ctx,
      ),
    );
    assert.ok(addOut.includes("B5 =B4*2 = 2480"), addOut);
    assert.ok(addOut.includes("B4 =SUM(B1:B3) = 1240"), addOut);

    // Updating a formula and adding an unsupported formula lists both, and B5 with its new value.
    const changeOut = okOutput(
      await fsPatch.run(
        {
          path: "budget.xlsx",
          oldString: "B4==SUM(B1:B3)",
          newString: "B4==SUM(B1:B3)+60 | B6==VLOOKUP(A1,A1:B3,2,FALSE)",
        },
        ctx,
      ),
    );
    assert.ok(changeOut.includes("B4 =SUM(B1:B3)+60 = 1300"), changeOut);
    assert.ok(changeOut.includes("B6 =VLOOKUP(A1,A1:B3,2,FALSE) = not calculated"), changeOut);
    assert.ok(changeOut.includes("B5 =B4*2 = 2600"), changeOut);

    // Patching only a plain number still says what the totals are now, and writes no cached value.
    const plainPatchOut = okOutput(
      await fsPatch.run({ path: "budget.xlsx", oldString: "B3=100", newString: "B3=150" }, ctx),
    );
    assert.match(plainPatchOut, /Formula values now:\nB4 =SUM\(B1:B3\)\+60 = 1350/);
    const lines = officeLines(join(tmp.dir, "budget.xlsx"));
    assert.ok(lines.includes("row 4: A4=Total | B4==SUM(B1:B3)+60"), lines.join("\n"));
  } finally {
    tmp.cleanup();
  }
});

test("xlsxFormulaValues handles SUM ranges, cell lists, anchors, blanks, and nested formulas", () => {
  const book = makeXlsx(
    [
      "Item,Amount,Check",
      "Rent,900,=SUM(B:B)",
      'Power,240,"=SUM(B2,B3,B4)"',
      'Food,100,"=SUM($B$2:$B$3,B4,60)"',
      "Mixed,,=sum(A2:B4)",
      "Reversed,,=SUM(B4:B2)",
      "WithBlank,,=SUM(B2:B6)",
      "Nested,,=SUM(C2:C3)",
    ].join("\n"),
  );

  assert.deepEqual(xlsxFormulaValues(book), [
    "C2 =SUM(B:B) = 1240",
    "C3 =SUM(B2,B3,B4) = 1240",
    "C4 =SUM($B$2:$B$3,B4,60) = 1300",
    "C5 =sum(A2:B4) = 1240",
    "C6 =SUM(B4:B2) = 1240",
    "C7 =SUM(B2:B6) = 1240",
    "C8 =SUM(C2:C3) = 2480",
  ]);
});

test("xlsxFormulaValues handles +, -, *, /, precedence, parentheses, unary signs, and chained cells", () => {
  const book = makeXlsx(
    [
      "Base,$900",
      "Rate,10%",
      "Count,4",
      "Add,=B1+B3",
      "Sub,=B1-B3",
      "Mul,=B1*B2",
      "Div,=B1/B3",
      "Prec,=B1+B3*5",
      "Parens,=(B1+B3)*5",
      "Unary,=-B3+10",
      "Float,=0.1+0.2",
      "Chain,=B6+B7",
      "NegZero,=-0",
    ].join("\n"),
  );

  assert.deepEqual(xlsxFormulaValues(book), [
    "B4 =B1+B3 = 904",
    "B5 =B1-B3 = 896",
    "B6 =B1*B2 = 90",
    "B7 =B1/B3 = 225",
    "B8 =B1+B3*5 = 920",
    "B9 =(B1+B3)*5 = 4520",
    "B10 =-B3+10 = 6",
    "B11 =0.1+0.2 = 0.3",
    "B12 =B6+B7 = 315",
    "B13 =-0 = 0",
  ]);
});

test("xlsxFormulaValues marks unsupported formulas, invalid math, non-numeric refs, and cycles as not calculated", () => {
  const book = makeXlsx(
    [
      "Label,100",
      "Flag,TRUE",
      "Date,2025-01-15",
      'Vlookup,"=VLOOKUP(A1,A1:B1,2,FALSE)"',
      "Average,=AVERAGE(B1:B1)",
      'IfFunc,"=IF(B1>50,1,0)"',
      "DivZero,=B1/0",
      "TextArith,=A1+1",
      "BoolArith,=B2+1",
      "DateArith,=B3+1",
      "EmptySum,=SUM()",
      "PowerOp,=2^3",
      "DepUncalc,=B4+10",
      "CycleA,=B15+1",
      "CycleB,=B14+1",
    ].join("\n"),
  );

  assert.deepEqual(xlsxFormulaValues(book), [
    "B4 =VLOOKUP(A1,A1:B1,2,FALSE) = not calculated",
    "B5 =AVERAGE(B1:B1) = not calculated",
    "B6 =IF(B1>50,1,0) = not calculated",
    "B7 =B1/0 = not calculated",
    "B8 =A1+1 = not calculated",
    "B9 =B2+1 = not calculated",
    "B10 =B3+1 = not calculated",
    "B11 =SUM() = not calculated",
    "B12 =2^3 = not calculated",
    "B13 =B4+10 = not calculated",
    "B14 =B15+1 = not calculated",
    "B15 =B14+1 = not calculated",
  ]);
});

test("xlsxFormulaValues prefixes multi-sheet entries and refuses to guess cross-sheet refs", () => {
  const book = makeXlsx(
    [
      "## Sheet: Budget",
      "Rent,900",
      "Power,240",
      "Total,=SUM(B1:B2)",
      "## Sheet: Summary",
      "Cross,=Budget!B3",
      "CrossSum,=SUM(Budget!B1:B2)",
      "Local,=10+5",
      "CrossShort,=S1!B1",
    ].join("\n"),
  );

  assert.deepEqual(xlsxFormulaValues(book), [
    "Budget!B3 =SUM(B1:B2) = 1140",
    "Summary!B1 =Budget!B3 = not calculated",
    "Summary!B2 =SUM(Budget!B1:B2) = not calculated",
    "Summary!B3 =10+5 = 15",
    "Summary!B4 =S1!B1 = not calculated",
  ]);
});
