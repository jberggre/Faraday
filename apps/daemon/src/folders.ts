// The folder picker's list: the folders inside one folder, names only. Hidden ones are left out.
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function listFolders(asked: string): { path: string; parent: string | null; folders: string[] } {
  const wanted = asked.trim();
  const path = resolve(!wanted || wanted === "~" ? homedir() : wanted.startsWith("~/") ? join(homedir(), wanted.slice(2)) : wanted);
  const folders = readdirSync(path)
    .filter((name) => !name.startsWith("."))
    .filter((name) => {
      try {
        return statSync(join(path, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.localeCompare(b));
  return { path, parent: dirname(path) === path ? null : dirname(path), folders };
}
