// The watch tool and the office wording cost every request a few hundred tokens, and a small model can be led astray by
// them. So a run gets them only when the request or the project calls for them. It is decided once, as the run starts,
// because a change to the start of a request makes a local model read everything again.

import { readdirSync } from "node:fs";
import { extname, join } from "node:path";

const OFFICE_WORDS = /\b(pdfs?|docx?|docm|xlsx?|xlsm|odt|spread ?sheets?|work ?books?|excel|word (documents?|files?|docs?))\b/i;
const OFFICE_FILES = new Set([".pdf", ".doc", ".docx", ".docm", ".xls", ".xlsx", ".xlsm", ".odt"]);
// Asking to be told, or for something to be done each time something happens. A miss costs more than a false match:
// the model then cannot set up the watch that was asked for.
const WATCH_WORDS = /\b(watch(es|ing)?|monitor|notify|alert me|keep (an eye|checking)|(every|each) time|whenever|as soon as|(tell|message|ping|warn|email) me (when|if|once)|let me know (when|if|once)|(when|once) [^.?!\n]{0,60}\b(new|changes|changed|lands|arrives|appears|stops|crashes|fails|ends|finishes|is done|shows up|dropped|added))\b/i;
const SCAN_ENTRIES = 2000;
const SCAN_DEPTH = 3;

function hasOfficeFile(root: string): boolean {
  let left = SCAN_ENTRIES;
  const queue: Array<[string, number]> = [[root, 0]];
  for (let next = queue.shift(); next; next = queue.shift()) {
    let entries;
    try {
      entries = readdirSync(next[0], { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (--left < 0) return false;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (entry.isDirectory()) {
        if (next[1] < SCAN_DEPTH) queue.push([join(next[0], entry.name), next[1] + 1]);
      } else if (OFFICE_FILES.has(extname(entry.name).toLowerCase())) return true;
    }
  }
  return false;
}

export interface Offer {
  watch: boolean;
  office: boolean;
  autoTests: boolean;
  shortPrompt?: boolean;
}

/**
 * `said` is what the owner has asked in this chat. FARADAY_FEATURES forces one feature, for measuring which of them
 * changes a model's results: "watch=on,office=off,auto-tests=off,short-prompt=on". Left out, each is decided here.
 */
export function offerFor(said: string[], workspacePath: string, forced = process.env.FARADAY_FEATURES ?? ""): Offer {
  const set = new Map(forced.split(",").map((part) => part.trim().split("=") as [string, string]));
  const pick = <T>(name: string, fallback: () => T): boolean | T => (set.get(name) === "on" ? true : set.get(name) === "off" ? false : fallback());
  const text = said.join("\n");
  const short = pick("short-prompt", () => undefined);
  return {
    watch: pick("watch", () => WATCH_WORDS.test(text)),
    office: pick("office", () => OFFICE_WORDS.test(text) || hasOfficeFile(workspacePath)),
    autoTests: pick("auto-tests", () => true),
    ...(short === undefined ? {} : { shortPrompt: short }),
  };
}
