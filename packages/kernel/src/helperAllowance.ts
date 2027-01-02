// What the providers themselves say is left of their allowances, saved to the usage ledger after a helper run.
// Claude says it in its run output; Antigravity is asked with `agy usage`, which uses no allowance.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { asObject, jsonLines, type Json } from "./helperOutput.ts";
import { LedgerStore, modelGroup } from "./ledger/ledgerStore.ts";
import { openLedger } from "./ledger/openLedger.ts";
import { blockAfterLimit } from "./ledger/usageProbes.ts";
import { parseLimitError } from "./limitErrors.ts";
import { classifyReply } from "./refusalDetector.ts";

export interface Gauge {
  provider: string;
  /** Antigravity has two allowances: "gemini" and "claude". */
  group: string;
  window: "5h" | "week" | "month";
  /** 0..1, or null when the provider did not say. */
  remaining: number | null;
  resetAt: string | null;
  lengthMs: number;
  readAt: string;
  source: "reported" | "estimated" | "unknown";
  /** Can this provider run on into paid use? */
  overage: "off" | "on" | "unknown";
  /** Faraday's own use since the reading, as a share of the window. Not stored. */
  usedSince?: number;
}

const HOUR = 3_600_000;
const LENGTH: Record<Gauge["window"], number> = { "5h": 5 * HOUR, week: 7 * 24 * HOUR, month: 30 * 24 * HOUR };
const AGY_READ_AGAIN_MS = 15 * 60_000;

/** A share between 0 and 1, rounded past floating point noise, or null. */
const share = (value: unknown): number | null =>
  typeof value === "number" && value >= 0 && value <= 1 ? Math.round(value * 1e9) / 1e9 : null;

function isoOf(ms: number): string | null {
  return Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : null;
}

const seconds = (value: unknown): string | null => (typeof value === "number" ? isoOf(value * 1000) : null);

function gauge(provider: string, group: string, window: Gauge["window"], remaining: number | null, resetAt: string | null, readAt: string, overage: Gauge["overage"]): Gauge {
  return { provider, group, window, remaining, resetAt, lengthMs: LENGTH[window], readAt, source: remaining === null ? "unknown" : "reported", overage };
}

const KNOWN_EVENTS = new Set(["system", "assistant", "user", "result", "stream_event", "rate_limit_event"]);
const logged = new Set<string>();

/** The last rate_limit_event's details, or null when the run sent none. */
function rateLimitInfo(streamJson: string): Json | null {
  let info: Json | null = null;
  for (const line of jsonLines(streamJson)) {
    if (line.type === "rate_limit_event") info = asObject(line.rate_limit_info);
    else if (typeof line.type === "string" && !KNOWN_EVENTS.has(line.type) && !logged.has(line.type)) {
      logged.add(line.type);
      console.warn(`Claude sent an event Faraday does not know: ${line.type.slice(0, 80)}`);
    }
  }
  return info;
}

/** Keeps Claude's last rate_limit_event as output arrives, since a long run's start is not kept. */
export function rateLimitLines(): { add: (chunk: string) => void; text: () => string } {
  let part = "";
  let last = "";
  return {
    add(chunk) {
      const lines = (part + chunk).split("\n");
      part = (lines.pop() ?? "").slice(-100_000);
      for (const line of lines) if (line.startsWith("{") && line.includes('"rate_limit_event"')) last = line;
    },
    text: () => last,
  };
}

/** Why nothing may be sent to this provider now, or null. A ledger that cannot be read holds nothing back. */
export function heldRefusal(dataDir: string, provider: string, name: string, now: string = new Date().toISOString(), model?: string, whole = false): string | null {
  if (!existsSync(join(dataDir, "ledger.db"))) return null;
  try {
    const db = openLedger(dataDir, now);
    try {
      const ledger = new LedgerStore(db);
      const until = whole ? ledger.wholeBlockedUntil(provider, now) : ledger.blockedUntil(provider, now, model);
      return until ? `${name} reached a usage limit or went into paid use, so it is held until ${until}. Nothing was sent, and no other helper was used instead.` : null;
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn(`provider block not read: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function readClaudeGauges(streamJson: string, readAt: string): Gauge[] {
  const info = rateLimitInfo(streamJson);
  if (!info) return [];
  const overage = info.isUsingOverage === true || String(info.overageStatus).startsWith("allowed") ? "on" : info.overageStatus === "rejected" ? "off" : "unknown";
  const windows = asObject(info.unifiedWindows);
  return ([["five_hour", "5h"], ["seven_day", "week"]] as const).map(([name, window]) => {
    const read = asObject(windows[name]);
    const used = share(read.utilization);
    return gauge("claude", "claude", window, used === null ? null : share(1 - used), seconds(read.resetsAt), readAt, overage);
  });
}

/** Set when Claude says the run went on into paid extra usage. */
function paidUse(streamJson: string): { resetAt: string | undefined } | null {
  const info = rateLimitInfo(streamJson);
  return info?.isUsingOverage === true ? { resetAt: seconds(info.resetsAt) ?? undefined } : null;
}

const AGY_WINDOWS: Record<string, Gauge["window"]> = { "5h": "5h", weekly: "week", monthly: "month" };

/** Reads `agy usage --json`. `run` starts agy with these arguments, shut in like any helper, and gives its output. */
export async function readAgyAllowance(run: (args: string[]) => Promise<string>, readAt: string = new Date().toISOString()): Promise<Gauge[]> {
  let reply: Json;
  try {
    reply = asObject(JSON.parse(await run(["usage", "--json"])));
  } catch {
    return [];
  }
  const groups = asObject(asObject(reply.command).data).groups;
  if (!Array.isArray(groups)) return [];
  return groups.map(asObject).flatMap((group) => {
    const name = String(group.name ?? "");
    const key = /gemini/i.test(name) ? "gemini" : /claude/i.test(name) ? "claude" : null;
    if (!key || !Array.isArray(group.buckets)) return [];
    return group.buckets.map(asObject).flatMap((bucket) => {
      const window = AGY_WINDOWS[String(bucket.window)];
      if (!window) return [];
      const reset = typeof bucket.reset_time === "string" ? isoOf(Date.parse(bucket.reset_time)) : null;
      return [gauge("agy", key, window, share(bucket.remaining_fraction), reset, readAt, "unknown")];
    });
  });
}

/**
 * agy refused a run because a pool is empty. Holds that model's pool until the reset its last reading names. With no
 * model named, it is the one pool that reads empty; if that says nothing either, all of agy waits a short while.
 */
function holdEmptyPool(ledger: LedgerStore, model: string | undefined, now: string): void {
  const read = ["gemini", "claude"].map((group) => ledger.gauges("agy", group));
  const drained = read.filter((gauges) => gauges.some((g) => g.remaining === 0));
  const group = model && model !== "*" ? modelGroup("agy", model) : drained.length === 1 ? drained[0]![0]!.group : undefined;
  const ahead = (group ? ledger.gauges("agy", group) : []).filter((g) => g.resetAt !== null && g.resetAt > now);
  const empty = ahead.filter((g) => g.remaining === 0).map((g) => g.resetAt!).sort();
  // Nothing reads empty: the reading may be behind, so the soonest reset is tried.
  const reset = empty.at(-1) ?? ahead.map((g) => g.resetAt!).sort()[0];
  blockAfterLimit(ledger, "agy", reset, now, undefined, group);
}

/**
 * Saves what a helper run showed about its allowance. Gives back one line for the run's report when the run went
 * into paid use. It never fails a run.
 */
export async function recordHelperAllowance(
  dataDir: string,
  helperId: string,
  stdout: string,
  options: { agyUsage?: (args: string[]) => Promise<string>; now?: string; emptied?: { model?: string }; failure?: string } = {},
): Promise<string | undefined> {
  const now = options.now ?? new Date().toISOString();
  try {
    const gauges = helperId === "claude" ? readClaudeGauges(stdout, now) : [];
    const paid = helperId === "claude" ? paidUse(stdout) : null;
    const askAgy = helperId === "agy" ? options.agyUsage : undefined;
    // A failed run of a helper that reports no allowance: its words say whether it was a usage limit.
    const limited = options.failure && classifyReply({ text: options.failure, exitCode: 1 }).kind === "limit" ? options.failure : undefined;
    if (gauges.length === 0 && !paid && !askAgy && !limited) return undefined;
    const db = openLedger(dataDir, now);
    try {
      const ledger = new LedgerStore(db);
      if (askAgy) {
        const last = ledger.askedAt("agy");
        if (options.emptied || last === null || Date.parse(now) - Date.parse(last) > AGY_READ_AGAIN_MS) {
          // Noted before asking, so an attempt that reads nothing also waits.
          ledger.noteAsked("agy", now);
          ledger.saveGauges(await readAgyAllowance(askAgy, now));
        }
      }
      ledger.saveGauges(gauges);
      if (limited) blockAfterLimit(ledger, helperId, parseLimitError(limited, now).resetAt, now);
      if (options.emptied) holdEmptyPool(ledger, options.emptied.model, now);
      if (!paid) return undefined;
      blockAfterLimit(ledger, "claude", paid.resetAt, now);
      const until = ledger.blockedUntil("claude", now);
      return `Claude is running on paid extra usage.${until ? ` Faraday holds it until ${until}.` : ""}`;
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn(`helper allowance not recorded: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
