// The record of files written from the owner's own things. It is kept for good, by where each file really is, so it
// holds across chats, plans and projects that overlap. Outside copies and models that run online do not get these.
import { lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { realTarget, within } from "./reach.ts";
import type { Store } from "./store.ts";

const KEY = "held-files";

export const HELD_NOTE = "Faraday looked at a file written from your own files. From here on this chat stays with the models on your computer.";

/** Full paths, links followed. */
export function heldPaths(store: Store): Set<string> {
  return new Set(JSON.parse(store.getMeta(KEY) ?? "[]") as string[]);
}

/** Adds files, named from `root` or in full. */
export function holdFiles(store: Store, root: string, files: readonly string[]): void {
  if (files.length === 0) return;
  const all = heldPaths(store);
  const before = all.size;
  for (const file of files) all.add(realTarget(resolve(root, file)));
  if (all.size > before) store.setMeta(KEY, JSON.stringify([...all].sort()));
}

/** Those inside a folder, named from it, as a copy of that folder names them. */
export function heldIn(store: Store, root: string): Set<string> {
  const top = realTarget(root);
  return new Set([...heldPaths(store)].filter((path) => path !== top && within(path, top)).map((path) => relative(top, path).replaceAll("\\", "/")));
}

/** Those in a folder that are there now, for a card to list. */
export function heldPresent(store: Store, root: string): string[] {
  return [...heldIn(store, root)].filter((file) => lstatSync(join(realpathSync(root), file), { throwIfNoEntry: false })?.isFile()).sort();
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mention = (name: string): RegExp => new RegExp(`(^|[\\s"'\`=/<>|;&(:])${escaped(name)}(?=$|[\\s"'\`<>|;&):,!?]|\\.(\\s|$))`, "g");

/** The first held file a text names, such as a command or a diff. */
export function namesHeld(root: string, text: string, held: ReadonlySet<string> | undefined): string | undefined {
  const top = realTarget(root);
  return [...(held ?? [])].find((path) => mention(path).test(text) || (within(path, top) && mention(relative(top, path).replaceAll("\\", "/")).test(text)));
}

/** A text about a project with the names of held files taken out, for something that is sent outside. */
export function hideHeldNames(store: Store, root: string, text: string): string {
  let out = text;
  for (const file of heldIn(store, root)) {
    const base = file.slice(file.lastIndexOf("/") + 1);
    for (const name of base !== file && /^.{2,}\../.test(base) ? [file, base] : [file]) out = out.replace(mention(name), "$1(a file kept on this computer)");
  }
  return out;
}
