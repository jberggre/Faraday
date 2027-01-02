// One plain line about the newest step, for a phone. It is made from fixed words and at most a file's own name: never a
// prompt, a command, an address or a folder.
import { clampText } from "@faraday/protocol";
import type { FaradayEvent } from "@faraday/protocol";

// [words before a file name, or the whole line when there is no name to show]
const FILE_WORDS = new Map([
  ["fs_read", "Reading"], ["fs_read_range", "Reading"], ["fs_outline", "Reading"], ["look_at_image", "Looking at"],
  ["fs_write", "Writing"], ["fs_patch", "Changing"], ["fs_edit_lines", "Changing"],
]);
const WORDS = new Map([
  ["run_command", "Running a command"], ["run_background", "Running a command"], ["run_check", "Running a check"],
  ["fs_list", "Looking through files"], ["fs_search", "Searching files"], ["web_fetch", "Reading a web page"], ["web_search", "Searching the web"],
  ["subagent", "A helper agent is looking into it"], ["delegate", "An outside helper is working"], ["ask_owner", "Waiting for your answer"],
]);

export function toolDetail(event: FaradayEvent, isPrivate: boolean): string {
  const name = String(event.data.name);
  const verb = FILE_WORDS.get(name);
  if (!verb) return WORDS.get(name) ?? "Using a tool";
  const path = (event.data.arguments as { path?: unknown } | undefined)?.path;
  // Characters that hide or reorder text are dropped.
  const file = !isPrivate && typeof path === "string" ? (path.split(/[\\/]/).filter(Boolean).at(-1) ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "") : "";
  return clampText(`${verb} ${file && file !== "." && file !== ".." ? file : "a file"}`, 80).slice(0, 80);
}
