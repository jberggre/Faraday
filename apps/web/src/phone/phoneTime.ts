// Times and plain words for the phone screens. Pure, no React.
import type { PhoneRunItem } from "./phoneTypes.ts";

/** The server sends seconds. A value that can only be milliseconds is turned into seconds, to be safe. */
export const asSeconds = (time: number): number => (time > 1e11 ? time / 1000 : time);

export const nowSeconds = (): number => Date.now() / 1000;

/** "45s", "6m 18s" or "1h 5m". */
export function elapsed(startedAt: number, now: number): string {
  const total = Math.max(0, Math.floor(now - asSeconds(startedAt)));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** "Just now", "11m ago", "5h ago", "Yesterday", "3d ago". */
export function ago(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - asSeconds(at)) / 60));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "Yesterday" : `${days}d ago`;
}

const dayStart = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** "Today · 08:42", "Yesterday · 22:18" or "Mon, 3 Mar · 09:10". */
export function stamp(at: number): string {
  const date = new Date(asSeconds(at) * 1000);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const days = Math.round((dayStart(new Date()) - dayStart(date)) / 86_400_000);
  if (days === 0) return `Today · ${time}`;
  if (days === 1) return `Yesterday · ${time}`;
  return `${date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} · ${time}`;
}

export const sameDay = (a: number, b: number): boolean => dayStart(new Date(asSeconds(a) * 1000)) === dayStart(new Date(asSeconds(b) * 1000));

/** The brief's time may be seconds, milliseconds or an ISO date. Gives seconds, or null when it cannot be read. */
export function briefSeconds(value: number | string): number | null {
  let seconds: number;
  if (typeof value === "number") seconds = asSeconds(value);
  else if (/^\s*\d+(\.\d+)?\s*$/.test(value)) seconds = asSeconds(Number(value));
  else seconds = Date.parse(value) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

const TOOLS: Record<string, string> = {
  fs_read: "Reading a file",
  fs_write: "Writing a file",
  fs_patch: "Editing a file",
  fs_search: "Searching files",
  run_command: "Running a command",
  run_check: "Running a check",
  web_search: "Searching the web",
  web_fetch: "Reading a web page",
};

/** run.step in plain words: "Using run_command" becomes "Running a command". */
export function stepWords(step: string): string {
  const text = step.trim();
  const tool = /^using\s+(.+)$/i.exec(text)?.[1];
  if (tool) return TOOLS[tool.trim().toLowerCase()] ?? "Using a tool";
  if (/^starting$/i.test(text)) return "Starting up";
  return text || "Working";
}

/** What a job is doing now: the server's own line when it sends one, else the step in plain words. Never the prompt. */
export const runLine = (run: PhoneRunItem): string => run.detail?.trim() || stepWords(run.step);
