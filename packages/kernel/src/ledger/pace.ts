// How fast an allowance is being used, and how hard a job is. Pure: `now` is given and nothing is read or written.
import type { StepKind } from "@faraday/protocol";
import { isSensitive } from "../fleet/team.ts";
import type { Gauge } from "../helperAllowance.ts";

export type Pace = "save" | "fast" | "steady" | "spare" | "unknown";

export interface PaceRead {
  pace: Pace;
  /** Share left against share of the window still to come, for the binding window. 1 lasts exactly to the reset. */
  ratio: number | null;
  binding: Gauge | null;
  /** A new reading would settle whether there is allowance to spare. */
  refresh: boolean;
  reason: string;
}

const HOUR = 3_600_000;
/** A reading older than this says too little about now to spend freely on. */
const STALE_AFTER: Record<Gauge["window"], number> = { "5h": HOUR / 2, week: 12 * HOUR, month: 12 * HOUR };
const DEFAULT_RESERVE = 0.3;
const FAST_UNDER = 0.85;
const SPARE_OVER = 1.25;
const LAST_PART = 0.25;
/** Never spent, so that a job cannot slide into paid use. */
const FLOOR_NO_OVERAGE = 0.03;
const FLOOR = 0.1;

interface WindowRead {
  gauge: Gauge;
  left: number;
  time: number;
  ratio: number;
  stale: boolean;
}

/** One window as it stands at `now`, or null when it says nothing. */
function read(gauge: Gauge, now: number): WindowRead | null {
  if (gauge.remaining === null) return null;
  const stale = gauge.source === "reported" && now - Date.parse(gauge.readAt) > STALE_AFTER[gauge.window];
  const passed = gauge.resetAt !== null && Date.parse(gauge.resetAt) <= now;
  // A window that has reset is full again, though no provider has said so.
  if (passed) return { gauge: { ...gauge, remaining: 1, resetAt: null, source: "estimated" }, left: 1, time: 1, ratio: 1, stale };
  const left = Math.max(0, gauge.remaining - (stale ? gauge.usedSince ?? 0 : 0));
  const time = gauge.resetAt === null ? 1 : Math.min(1, Math.max(1e-6, (Date.parse(gauge.resetAt) - now) / gauge.lengthMs));
  return { gauge: { ...gauge, remaining: left }, left, time, ratio: left / time, stale };
}

const AGY_GROUPS: Record<string, string> = { gemini: "Antigravity's Gemini", claude: "Antigravity's Claude" };
/** Whose allowance it is, as the start of a phrase. */
const whose = (gauge: Gauge): string => (gauge.provider === "agy" ? AGY_GROUPS[gauge.group] ?? "Antigravity's" : gauge.provider === "claude" ? "Claude's" : `${gauge.provider}'s`);
const WINDOW_WORDS: Record<Gauge["window"], string> = { "5h": "5-hour allowance", week: "week", month: "month" };

function duration(ms: number): string {
  const [amount, unit] = ms < HOUR ? [ms / 60_000, "minute"] : ms < 48 * HOUR ? [ms / HOUR, "hour"] : [ms / (24 * HOUR), "day"];
  const whole = Math.max(1, Math.round(amount));
  return `${whole} ${unit}${whole === 1 ? "" : "s"}`;
}

function words(gauge: Gauge, now: number): string {
  const left = `${gauge.source === "estimated" ? "about " : ""}${Math.round((gauge.remaining ?? 0) * 100)}% left`;
  const subject = `${whose(gauge)} ${WINDOW_WORDS[gauge.window]}`;
  return gauge.resetAt ? `${subject} resets in ${duration(Date.parse(gauge.resetAt) - now)} with ${left}` : `${subject} has ${left}`;
}

export function paceOf(gauges: Gauge[], now: string, reserve: number = DEFAULT_RESERVE): PaceRead {
  const at = Date.parse(now);
  const reads = gauges.map((gauge) => read(gauge, at)).filter((entry): entry is WindowRead => entry !== null);
  if (reads.length === 0) {
    return { pace: "unknown", ratio: null, binding: null, refresh: false, reason: `Nothing says what is left of ${gauges[0] ? whose(gauges[0]) : "this"} allowance` };
  }
  const lowest = reads.reduce((low, entry) => (entry.ratio < low.ratio ? entry : low));
  const spent = reads.some((entry) => entry.left <= (entry.gauge.overage === "off" ? FLOOR_NO_OVERAGE : FLOOR));
  const roomy = reads.length === gauges.length && lowest.ratio >= FAST_UNDER
    && reads.some((entry) => entry.time <= LAST_PART && entry.ratio > SPARE_OVER);
  const reported = (entry: WindowRead): boolean => entry.gauge.source === "reported" && !entry.stale;
  const pace: Pace = spent || lowest.ratio <= reserve ? "save" : lowest.ratio < FAST_UNDER ? "fast" : roomy && reads.every(reported) ? "spare" : "steady";
  // Old, or reset since it was read: only a new reading can tell. An estimate has none to take.
  const refresh = pace === "steady" && roomy && gauges.every((gauge) => gauge.source === "reported") && !reads.every(reported);
  return { pace, ratio: lowest.ratio, binding: lowest.gauge, refresh, reason: words(lowest.gauge, at) };
}

export type Difficulty = "easy" | "normal" | "hard";

export interface JobShape {
  kind: StepKind | "fix" | "split";
  task: string;
  parts: number;
  filesChanged: number;
  touches: string[];
  /** Targets that tried and failed. A usage limit is not a failure. */
  failedTargets: number;
  /** The whole job is a few named files, so even planning it is light work. */
  small?: boolean;
}

const NAMED_FILE = /(?:^|[\s"'`(/])[\w-]+\.[a-z][a-z0-9]{0,4}(?=$|[\s"'`),.:;!?])/i;
const BIG_WORK = /\b(?:web ?site|app|application|system|architecture|refactor|migrat\w*|design|database|server|security|research|investigate|debug|every|all)\b/i;

/** True for a short request that names the files it wants and asks for nothing broad. */
export function smallJob(task: string, parts: number): boolean {
  return parts <= 2 && task.length <= 300 && NAMED_FILE.test(task) && !BIG_WORK.test(task) && !isSensitive("", task);
}

export function difficultyOf(job: JobShape): Difficulty {
  const talk = job.kind === "chat" || job.kind === "email";
  // Asking about passwords or deleting is not the same as changing the code that does it.
  const sensitive = job.touches.some((path) => isSensitive(path, "")) || (!talk && isSensitive("", job.task));
  // Without this a two-line job went to the best model, only because its plan had a planning step.
  if (job.small && !sensitive && job.failedTargets === 0 && job.filesChanged <= 2) return "easy";
  if (job.kind === "plan" || job.kind === "split" || sensitive || job.parts >= 3 || job.filesChanged > 5 || job.failedTargets >= 2) return "hard";
  if (talk || (job.parts <= 1 && job.touches.length <= 1 && job.filesChanged <= 1)) return "easy";
  return "normal";
}
