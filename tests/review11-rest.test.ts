// Review findings 17, 18 and 24 to 28, on top of build 10.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("24, 25: approval cards use plain words, also for one that ran out of time", async () => {
  const { kindLabel, plainSummary, statusLine } = await import("../apps/web/src/approvalWords.ts");
  assert.equal(kindLabel("write"), "Changes a file");
  assert.equal(kindLabel("execute"), "Runs a command");
  assert.equal(plainSummary("Edit src/calc.mjs: replace 13 characters with 13"), "Edit src/calc.mjs (a small change to its text)");
  assert.equal(plainSummary("Edit a.md: replace 10 characters with 900"), "Edit a.md (adds about 890 characters)");
  assert.equal(plainSummary("Run command: ls"), "Run command: ls");
  assert.equal(statusLine("expired"), "Expired: nobody answered within 30 minutes, so nothing was done.");
  assert.equal(statusLine("denied"), "You said no, so nothing was done.");
  for (const file of ["apps/web/src/ApprovalCard.tsx", "apps/web/src/phone/PhoneApproval.tsx"]) assert.match(read(file), /plainSummary\(/, file);
});

test("26: the words on the orange button can be read in every theme", () => {
  const css = read("apps/web/src/styles.css");
  const light = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const ratio = (a: string, b: string): number => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
  const full = (hex: string): string => (hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join("")}` : hex);
  const text = full(/\.fa-button-primary \{[^}]*?[ ;{]color: (#[0-9a-f]{3,6})/i.exec(css)![1]!);
  const themed = new Map([...css.matchAll(/\[data-theme="(\w+)"\] \.fa-button-primary \{ color: (#[0-9a-f]{3,6})/gi)].map((m) => [m[1]!, full(m[2]!)]));
  const blocks = [...css.matchAll(/(:root[^{]*|\[data-theme="(\w+)"\])\s*\{([^}]*--ember:[^}]*)\}/g)];
  assert.ok(blocks.length >= 3);
  for (const [, , theme, body] of blocks) {
    for (const name of ["ember", "ember-strong"]) {
      const back = new RegExp(`--${name}: (#[0-9a-f]{6})`, "i").exec(body!)?.[1];
      if (back) assert.ok(ratio(themed.get(theme ?? "") ?? text, back) >= 4.5, `${theme ?? "default"} ${name} ${ratio(themed.get(theme ?? "") ?? text, back).toFixed(2)}`);
    }
  }
});

test("27: each delete and the revert ask first", () => {
  const asks: [string, RegExp][] = [
    ["apps/web/src/pages/AutomatePage.tsx", /Delete this/g],
    ["apps/web/src/pages/Watches.tsx", /Delete this/g],
    ["apps/web/src/HarnessPanels.tsx", /Delete this/g],
    ["apps/web/src/pages/LibraryPage.tsx", /Delete this/g],
    ["apps/web/src/phone/PhoneCard.tsx", /Delete this/g],
    ["apps/web/src/panel/PanelTabs.tsx", /Put the files back/g],
    ["apps/web/src/pages/WorkPage.tsx", /Put the files back/g],
  ];
  for (const [file, words] of asks) assert.match(read(file), new RegExp(`window\\.confirm\\([^\\n]*(${words.source})`), file);
});

test("28: the first screen has no \"Presence layer\"", () => {
  for (const file of ["apps/web/src/App.tsx", "apps/web/src/palette.ts"]) assert.doesNotMatch(read(file), /Presence layer/, file);
});
