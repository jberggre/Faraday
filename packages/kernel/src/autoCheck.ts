// When a run changed code and nothing has tested it, Faraday runs the project's own tests itself instead of asking the
// model to. It goes through the same permission rules as a check the model asks for.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Runs of the tests that Faraday starts by itself in one run. */
export const AUTO_CHECKS_MAX = 2;
/** How much of a failing run the model is shown. */
export const AUTO_CHECK_CHARS = 2500;
const NPM_NO_TESTS = /no test specified/i;

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** The project's own test command, or null. Only a command the project clearly declares counts. */
export function projectTestCommand(root: string): string | null {
  try {
    const scripts = (JSON.parse(read(join(root, "package.json")) || "{}") as { scripts?: Record<string, string> }).scripts ?? {};
    if (scripts.test && !NPM_NO_TESTS.test(scripts.test)) return "npm test";
    if (scripts.check) return "npm run check";
  } catch {
    // A broken package.json declares nothing.
  }
  if (existsSync(join(root, "pytest.ini")) || /\[tool\.pytest/.test(read(join(root, "pyproject.toml")))) return "python3 -m pytest -q";
  return null;
}

/** Whether the run of the tests says nothing about the code: cut off by the time limit, or the test tool is missing. */
export function couldNotTest(output: string): boolean {
  return /^exit (null|126|127) /m.test(output) || /No module named pytest/.test(output);
}

export const autoPassedLine = (command: string): string => `Faraday ran \`${command}\` after the last change, and it passed.`;

export const autoFailedRequest = (command: string, output: string): string =>
  `Faraday ran \`${command}\` after your changes, and it failed:\n\n${output}\n\nIf your change caused this, fix it. If it failed for another reason, say so plainly in your final answer. Do not change the tests only to make them pass.`;
