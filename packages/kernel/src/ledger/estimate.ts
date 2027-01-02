// What is left of an allowance: the provider's own reading, or else a figure worked out from what had been
// used each time it ran out before.
import type { Gauge } from "../helperAllowance.ts";
import type { LedgerStore } from "./ledgerStore.ts";

const HOUR = 3_600_000;
export const WINDOW_MS: Record<"5h" | "week", number> = { "5h": 5 * HOUR, week: 7 * 24 * HOUR };
const LIMITS_COUNTED = 3;

export interface EstimateInput {
  provider: string;
  group: string;
  window: "5h" | "week";
  usedTokens: number;
  /** Tokens used when this window ran out, oldest first. */
  tokensAtPastLimits: number[];
  windowStart: string;
  lengthMs: number;
  now: string;
}

/** The lowest of the last few limits, so that the figure errs toward running out sooner. */
const holds = (tokensAtPastLimits: number[]): number | null =>
  tokensAtPastLimits.length ? Math.min(...tokensAtPastLimits.slice(-LIMITS_COUNTED)) : null;

export function estimateGauge(input: EstimateInput): Gauge {
  const limit = holds(input.tokensAtPastLimits);
  return {
    provider: input.provider,
    group: input.group,
    window: input.window,
    remaining: limit ? Math.min(1, Math.max(0, 1 - input.usedTokens / limit)) : null,
    resetAt: new Date(Date.parse(input.windowStart) + input.lengthMs).toISOString(),
    lengthMs: input.lengthMs,
    readAt: input.now,
    source: limit ? "estimated" : "unknown",
    overage: "unknown",
  };
}

/** The gauges to pace by. Empty when there is no reading and nothing to estimate from. */
export function currentGauges(ledger: LedgerStore, provider: string, group: string, now: string): Gauge[] {
  const read = ledger.gauges(provider, group);
  if (read.some((gauge) => gauge.remaining !== null)) {
    return read.map((gauge) => {
      const limit = gauge.window === "month" ? null : holds(ledger.tokensAtPastLimits(provider, gauge.window));
      return limit ? { ...gauge, usedSince: ledger.tokensBetween(provider, gauge.readAt, now) / limit } : gauge;
    });
  }
  return (["5h", "week"] as const).flatMap((window) => {
    const past = ledger.tokensAtPastLimits(provider, window);
    if (past.length === 0) return [];
    const lengthMs = WINDOW_MS[window];
    const from = new Date(Date.parse(now) - lengthMs).toISOString();
    // A window opens with the first use after the last one closed.
    const windowStart = ledger.firstUseAfter(provider, from) ?? now;
    return [estimateGauge({ provider, group, window, usedTokens: ledger.tokensBetween(provider, from, now), tokensAtPastLimits: past, windowStart, lengthMs, now })];
  });
}
