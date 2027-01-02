// Which project files a plan part on this computer wrote. Its own file tools leave checkpoints; a command or a
// plugin does not, so after one of those the folder is compared with how it was when the part started.
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { FaradayService } from "@faraday/kernel";
import { changedSince } from "../../../packages/kernel/src/heldWrites.ts";

/** A path as a copy of the project names it, following links to where the file really is. */
function inProject(root: string, path: string): string {
  try {
    return relative(realpathSync(root), realpathSync(resolve(root, path))).replaceAll("\\", "/");
  } catch {
    return relative(root, resolve(root, path)).replaceAll("\\", "/");
  }
}

export function writtenFiles(service: FaradayService, childSessionId: string, root: string, checkpoints: string[], before: Map<string, string>): string[] {
  const files = new Set(checkpoints.map((path) => inProject(root, path)));
  const untracked = service.store.listEvents(childSessionId).some((event) => event.type === "tool.started" && /^(run_command$|mcp__)/.test(String(event.data.name)));
  if (untracked) {
    for (const path of changedSince(root, before)) files.add(path);
  }
  return [...files].filter((path) => !path.startsWith("../"));
}
