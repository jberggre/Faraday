// Messages the owner adds to a chat while its run is still working. They wait here until the run is about to ask the
// model again, and go at the end of that request, so the model keeps what it has already read. One that the run never
// reaches stays visible in the chat as not read. It is never passed on to a later run by itself.

import { readdirSync } from "node:fs";
import { newId } from "@faraday/protocol";
import { RequestError } from "./setup/controller.ts";
import type { Store } from "./store.ts";

export const ADDED_MAX_CHARS = 4000;
export const ADDED_MAX_WAITING = 5;
const LEAD = "The owner added this while you were working. It is on top of what was asked before: still do all of that too. Only where this contradicts an earlier detail does this newer one win:";

export interface AddedMessage {
  id: string;
  text: string;
}

const waiting = new WeakMap<Store, Map<string, AddedMessage[]>>();

export function queueAdded(store: Store, runId: string, text: string): AddedMessage {
  const clean = text.trim();
  if (!clean) throw new RequestError(400, "Type something first.");
  if (clean.length > ADDED_MAX_CHARS) throw new RequestError(400, `That is too long to add to a running job (the limit is ${ADDED_MAX_CHARS} characters). Send it after this job finishes.`);
  const runs = waiting.get(store) ?? new Map<string, AddedMessage[]>();
  waiting.set(store, runs);
  const list = runs.get(runId) ?? [];
  if (list.length >= ADDED_MAX_WAITING) throw new RequestError(409, "Several messages are already waiting. Let Faraday read them first.");
  const added = { id: newId("add"), text: clean };
  runs.set(runId, [...list, added]);
  return added;
}

export const hasAdded = (store: Store, runId: string): boolean => (waiting.get(store)?.get(runId)?.length ?? 0) > 0;

export function takeAdded(store: Store, runId: string): AddedMessage[] {
  const list = waiting.get(store)?.get(runId) ?? [];
  waiting.get(store)?.delete(runId);
  return list;
}

/** What the model is given for one added message. */
export const addedForModel = (text: string): string => `${LEAD}\n\n${text}`;

// A small model can drop part of the first request when something is added, and still say that all of it is done. So
// Faraday holds the list itself, puts it to the model once before taking the answer, and looks for the files by name.
const FILE_NAME = /(?<![\w@/:.-])(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:txt|md|py|js|mjs|ts|tsx|json|csv|html|css|ya?ml|toml|sh|xlsx|docx|pdf)\b/gi;

/** Files named in any of the requests that are nowhere in the project. */
export function missingFiles(root: string, requests: readonly string[]): string[] {
  const named = [...new Set(requests.flatMap((text) => text.match(FILE_NAME) ?? []))];
  if (named.length === 0) return [];
  let present: string[] = [];
  try {
    present = readdirSync(root, { recursive: true, encoding: "utf8" }).map((path) => `/${path.replaceAll("\\", "/")}`);
  } catch {
    return [];
  }
  return named.filter((name) => !present.some((path) => path.endsWith(`/${name.replace(/^\.\//, "")}`)));
}

export function addedCheck(first: string, added: readonly string[], missing: readonly string[]): string {
  const list = [first, ...added].map((text, i) => `${i + 1}. ${text}`).join("\n");
  const gone = missing.length ? `\n\nFaraday looked: these files named above are not in the project: ${missing.join(", ")}. If you were asked to make them, make them now.` : "";
  return `Before you finish, check that every item here is done, the first as well as what was added later:\n${list}${gone}\n\nDo whatever is left, using your tools, then give your final answer.`;
}

export const missingNote = (missing: readonly string[]): string => `Faraday's note: named in what you asked for, but not in the project: ${missing.join(", ")}.`;
