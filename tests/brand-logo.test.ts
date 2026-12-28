import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

// The on-screen companions are gone. What is left is a still logo. These checks read the source.
const read = (file: string) => readFileSync(new URL(`../apps/web/src/${file}`, import.meta.url), "utf8");

test("the logo is one still frame: no animation loop and no pointer tracking", () => {
  const logo = read("LogoMark.tsx");
  assert.doesNotMatch(logo, /requestAnimationFrame|setInterval|pointermove/);
});

test("no companion, presence window or companion setting is left in the page", () => {
  for (const file of ["Tutor.tsx", "CompanionMenu.tsx", "NebulaMark.tsx", "pages/Presence.tsx"]) {
    assert.equal(existsSync(new URL(`../apps/web/src/${file}`, import.meta.url)), false, file);
  }
  for (const file of ["App.tsx", "palette.ts", "pages/ControlPage.tsx", "pages/TodayPage.tsx", "pages/WorkPage.tsx"]) {
    assert.doesNotMatch(read(file), /Companion|Nebula Live|PresenceModal|Sparky|Vesper/, file);
  }
});
