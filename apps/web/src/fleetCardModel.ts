// The words and checks behind a Fleet card and its editor. Pure: no React, no fetch.
import type { PaceView, ResourceView, RoleTarget } from "@faraday/protocol";

export interface CascadeRow {
  target: RoleTarget;
  label: string;
  where: "here" | "online";
  /** Plain words on anything to know about this row. Empty when there is nothing. */
  note: string;
  /** False when it would be stepped over now. */
  usable: boolean;
}

export const LEVELS: Array<{ level: 1 | 2 | 3; label: string }> = [
  { level: 1, label: "Everyday" },
  { level: 2, label: "Strong" },
  { level: 3, label: "Best" },
];

export const COST_WORDS = { free: "Free", plan: "Subscription", units: "Colab units", key: "Paid by use" } as const;

export const targetKey = (target: RoleTarget): string => `${target.provider}/${target.model}`;

const bare = (id: string): string => id.replace(/:latest$/, "");

function until(reset: string): string {
  const at = new Date(reset);
  const soon = at.getTime() - Date.now() < 24 * 3_600_000;
  return at.toLocaleString("en-US", soon ? { hour: "numeric", minute: "2-digit" } : { weekday: "long", hour: "numeric", minute: "2-digit" });
}

/** One row for each line of a card, with what is wrong with it said rather than hidden. */
export function cascadeRows(role: { cascade?: RoleTarget[] }, resources: ResourceView[], mainModel = "", paid: string[] = []): CascadeRow[] {
  return (role.cascade ?? []).map((target) => {
    const resource = resources.find((entry) => entry.id === target.provider);
    const local = target.provider === "ollama";
    const name = resource?.label ?? (local ? "This computer" : target.provider);
    const wanted = target.model === "@main" ? mainModel : target.model;
    const listed = resource?.models.find((entry) => bare(entry.id) === bare(wanted));
    const label = target.model === "@main" ? `${name}: main model${mainModel ? ` (${mainModel})` : ""}`
      : target.model === "@vision" ? `${name}: first model that reads pictures`
      : `${name}: ${listed && !local ? listed.label : target.model}`;
    const online = !local || resource?.runs === "online" || Boolean(listed?.label.includes("(runs online)"));
    const row = { target, label, where: online ? "online" as const : "here" as const };

    if (!resource) return { ...row, note: "not connected", usable: false };
    if (resource.state === "limited") return { ...row, note: resource.resetAt ? `at its limit until ${until(resource.resetAt)}` : "at its limit", usable: false };
    if (resource.state !== "ready") return { ...row, note: resource.why ?? "not set up", usable: false };
    if (!listed && !target.model.startsWith("@")) return { ...row, note: local ? "not installed any more" : "not listed any more", usable: false };
    return { ...row, note: paid.includes(target.provider) ? "paid by use, so you are asked first" : "", usable: true };
  });
}

export function paceWords(read: PaceView): string {
  const day = read.resetAt ? `${new Date(read.resetAt).toLocaleDateString("en-US", { weekday: "long" })}'s reset` : "the reset";
  if (read.pace === "steady") return "on pace";
  if (read.pace === "fast") return "going fast, saved for hard jobs";
  if (read.pace === "spare") return `spare before ${day}`;
  if (read.pace === "save") return `almost used up, being saved until ${day}`;
  return "no reading yet of what is left";
}

export interface CardDraft {
  lines: RoleTarget[];
  localTries: 1 | 2 | 3;
  whenUsedUp: "pass-up" | "ask";
  /** True while the card should go on following the starting list. */
  follows: boolean;
}

const sameLines = (a: RoleTarget[], b: RoleTarget[]): boolean =>
  a.length === b.length && a.every((line, i) => targetKey(line) === targetKey(b[i]!) && line.level === b[i]!.level);

/** A draft with a new list. It follows the starting list only if it did before, or was just put back to it. */
export function withLines(draft: CardDraft, lines: RoleTarget[], starter: RoleTarget[], followed: boolean): CardDraft {
  return { ...draft, lines, follows: followed && sameLines(lines, starter) };
}

export const draftChanged = (a: CardDraft, b: CardDraft): boolean =>
  !sameLines(a.lines, b.lines) || a.localTries !== b.localTries || a.whenUsedUp !== b.whenUsedUp || a.follows !== b.follows;

export function moveLine(lines: RoleTarget[], from: number, to: number): RoleTarget[] {
  if (to < 0 || to >= lines.length || from === to) return lines;
  const next = [...lines];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}
