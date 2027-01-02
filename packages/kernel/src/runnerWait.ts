// Why a mission or loop waits instead of ending: a used-up allowance, hours the owner gave it, or a
// question only the owner can answer.

import { parseLimitError } from "./limitErrors.ts";

const LIMIT_RETRY_SECONDS = 30 * 60;
const RATE_RETRY_SECONDS = 5 * 60;

/** "22:00-07:00", or a message saying what to send instead. */
export function parseHours(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const match = /^\s*(\d{1,2})(?::(\d{2}))?\s*-\s*(\d{1,2})(?::(\d{2}))?\s*$/.exec(String(value));
  const part = (hour: string, minute = "00") => (Number(hour) <= 23 && Number(minute) <= 59 ? `${hour.padStart(2, "0")}:${minute}` : null);
  const from = match ? part(match[1], match[2]) : null;
  const to = match ? part(match[3], match[4]) : null;
  if (!from || !to || from === to) throw new Error('Hours must look like "22:00-07:00".');
  return `${from}-${to}`;
}

const minutesOf = (clock: string): number => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** When the window next opens, or null when `now` is inside it. Local time. */
export function waitForHours(hours: string | undefined, now: number): number | null {
  if (!hours) return null;
  const [from, to] = hours.split("-");
  const date = new Date(now * 1000);
  const at = date.getHours() * 60 + date.getMinutes();
  const start = minutesOf(from);
  const end = minutesOf(to);
  const inside = start < end ? at >= start && at < end : at >= start || at < end;
  if (inside) return null;
  const opens = new Date(date.getFullYear(), date.getMonth(), date.getDate(), Math.floor(start / 60), start % 60);
  if (opens.getTime() <= date.getTime()) opens.setDate(opens.getDate() + 1);
  return Math.floor(opens.getTime() / 1000);
}

/** When to try again after a used-up allowance or a busy provider, or null for any other failure. */
export function waitForLimit(error: string | undefined, now: number): number | null {
  if (!error) return null;
  const limit = parseLimitError(error, new Date(now * 1000).toISOString());
  if (limit.kind === "none") return null;
  const reset = limit.resetAt ? Math.floor(Date.parse(limit.resetAt) / 1000) : NaN;
  if (Number.isFinite(reset) && reset > now) return reset + 60;
  return now + (limit.kind === "rate" ? RATE_RETRY_SECONDS : LIMIT_RETRY_SECONDS);
}

export const isTurnTimeout = (error: string | undefined): boolean => Boolean(error?.startsWith("Turn timeout reached"));

/** The question in a "NEEDS YOU: ..." line. */
export function ownerQuestion(text: string): string | null {
  return /^\s*NEEDS YOU\s*:\s*(.+)$/im.exec(text)?.[1].trim().slice(0, 300) ?? null;
}

export const clockText = (at: number): string => new Date(at * 1000).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" });
