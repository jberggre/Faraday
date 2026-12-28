// What Faraday itself says under an answer when a run changed code and nothing showed that the code works.
// It goes by what ran, not by what the model says ran.

/** What the last change to the code is known to do. Unset when nothing changed, or a command or test passed since. */
export type CodeState = "untested" | { failed: string };

/** Commands that look at, move or record files. None of them runs the code. */
const NOT_A_CHECK = new Set(["ls", "cat", "head", "tail", "grep", "rg", "find", "wc", "pwd", "echo", "printf", "cd", "mkdir", "touch", "cp", "mv", "rm", "chmod", "git", "which", "sleep", "true", "diff", "stat", "tree", "du", "df", "date", "sort", "uniq", "cut"]);

/** Whether a shell command could have shown that code works: any part of it runs something other than the above. */
export function runsSomething(command: string): boolean {
  // Text in quotes is an argument, so a ";" or "|" inside it does not start another command.
  const bare = command.replace(/'[^']*'|"(\\.|[^"\\])*"/g, "_");
  return bare.split(/&&|\|\||[;|\n]/).some((part) => {
    const program = part.trim().split(/\s+/)[0] ?? "";
    return program !== "" && !NOT_A_CHECK.has(program);
  });
}

/** The state after a command or test that really ran. `before` is unset in a run that has changed no code. */
export function afterCheck(before: CodeState | undefined, changed: boolean, check: { command: string; passed: boolean }): CodeState | undefined {
  if (!changed || !runsSomething(check.command)) return before;
  return check.passed ? undefined : { failed: check.command };
}

export function codeNote(state: CodeState | undefined): string {
  if (!state) return "";
  if (state === "untested") return "Faraday's note: not tested. No test or command ran the code after its last change.";
  const command = state.failed.replace(/\s+/g, " ").trim();
  return `Faraday's note: the last check failed (\`${command.length > 80 ? `${command.slice(0, 79)}…` : command}\`).`;
}
