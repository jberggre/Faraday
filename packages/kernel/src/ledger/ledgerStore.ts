// Write side of the usage ledger: events, corrections and holds. Times are ISO string
// arguments; the store never reads the system clock. Reads live in ledgerWindows.ts.
import type { DatabaseSync } from "node:sqlite";
import type { Units } from "@faraday/protocol";
import type { Gauge } from "../helperAllowance.ts";
import { WINDOW_MS } from "./estimate.ts";
import { migrateLedger } from "./schema.ts";
import type { PoolKind } from "./routingConfigTypes.ts";
import type { WindowState } from "./score.ts";
import { canonicalIso, matchingPools, readPool, type PoolRead } from "./ledgerWindows.ts";

export type Reservation = { runId: string; stepId: string; poolId: string; units: Units; expiresAt: string };

export type Correction = {
  windowInstanceId: string;
  at: string;
  remaining?: number;
  resetAt?: string;
  source: "probe" | "manual" | "limit-error";
};

export type UsageEvent = Units & {
  idemKey: string;
  at: string;
  provider: string;
  model: string;
  stepKind: string;
  source: "faraday" | "limit-error" | "probe" | "manual";
};

export type { PoolKind, WindowState };

let savepointCounter = 0;

const AGY_GROUPS = ["agy:gemini", "agy:claude"];
/** Antigravity has one allowance for its Claude models and one for the rest. "*" is a model nobody named. */
export const modelGroup = (provider: string, model: string): string => (provider === "claude" || model.startsWith("claude") || (provider === "agy" && model.startsWith("gpt")) ? "claude" : provider === "agy" ? "gemini" : provider);
const blockKey = (provider: string, model?: string): string => (provider === "agy" && model && model !== "*" ? `agy:${modelGroup(provider, model)}` : provider);

export class LedgerStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    migrateLedger(db);
  }

  /** Records one usage event. A repeated `idemKey` is a duplicate and counts once. */
  recordUsage(e: UsageEvent): "recorded" | "duplicate" {
    return this.inSavepoint(() => {
      const at = canonicalIso(e.at);
      // A limit error is evidence about the limit, so read the pools as they were before it.
      const before = e.source === "limit-error" ? this.readPools(e.provider, e.model, at) : [];
      const result = this.db
        .prepare(
          `INSERT OR IGNORE INTO usage_event
             (idem_key, at, provider, model, step_kind, source, requests, tokens_in, tokens_out, usd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(e.idemKey, at, e.provider, e.model, e.stepKind, e.source,
          e.requests, e.tokensIn, e.tokensOut, e.usd);
      if (Number(result.changes) === 0) return "duplicate";
      if (e.source === "limit-error") this.lowerEstimatedLimits(before, e.provider, e.model, at);
      return "recorded";
    });
  }

  /** Stores what the provider reported. Only a correction on the current instance counts. */
  addCorrection(c: Correction): void {
    const at = canonicalIso(c.at);
    const inst = this.db
      .prepare("SELECT reset_at FROM window_instance WHERE id = ?")
      .get(c.windowInstanceId) as { reset_at: string } | undefined;
    if (inst === undefined) throw new Error(`unknown window instance: ${c.windowInstanceId}`);
    if (canonicalIso(inst.reset_at) <= at) return; // finished instance: ignored
    this.inSavepoint(() => {
      this.db
        .prepare(
          "INSERT INTO usage_correction (window_instance_id, at, remaining, reset_at, source) VALUES (?, ?, ?, ?, ?)",
        )
        .run(c.windowInstanceId, at, c.remaining ?? null, c.resetAt ? canonicalIso(c.resetAt) : null, c.source);
      if (c.resetAt !== undefined) {
        this.db
          .prepare("UPDATE window_instance SET reset_at = ? WHERE id = ?")
          .run(canonicalIso(c.resetAt), c.windowInstanceId);
      }
    });
  }

  /** Opens a fixed or session period for a window. Calling it again for the same start is a no-op. */
  openWindowInstance(windowId: string, startAt: string, resetAt: string): string {
    const start = canonicalIso(startAt);
    const reset = canonicalIso(resetAt);
    const id = `${windowId}@${start}`;
    this.db
      .prepare("INSERT OR IGNORE INTO window_instance (id, window_id, start_at, reset_at) VALUES (?, ?, ?, ?)")
      .run(id, windowId, start, reset);
    return id;
  }

  /** Holds units against a pool until the step is released or the hold expires. */
  reserve(r: Reservation): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO reservation
           (run_id, step_id, pool_id, requests, tokens_in, tokens_out, usd, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.runId, r.stepId, r.poolId, r.units.requests, r.units.tokensIn, r.units.tokensOut, r.units.usd,
        canonicalIso(r.expiresAt));
  }

  /** Drops the step's holds. An actual replaces the estimate by being recorded as usage. */
  release(runId: string, stepId: string, actual?: UsageEvent): void {
    this.inSavepoint(() => {
      this.db.prepare("DELETE FROM reservation WHERE run_id = ? AND step_id = ?").run(runId, stepId);
      if (actual !== undefined) this.recordUsage(actual);
    });
  }

  /** Keeps a provider out until `until`. A block already running longer is left as it is. */
  block(provider: string, until: string, reason: "limit" | "sign-in", model?: string): void {
    this.db
      .prepare(
        `INSERT INTO provider_block (provider, until, reason) VALUES (?, ?, ?)
         ON CONFLICT (provider) DO UPDATE SET until = excluded.until, reason = excluded.reason
         WHERE excluded.until > provider_block.until`,
      )
      .run(blockKey(provider, reason === "limit" ? model : undefined), canonicalIso(until), reason);
  }

  /** Keeps how much had been used when a window ran out. A reset more than five hours off is the week's. */
  noteLimit(provider: string, resetAt: string | undefined, at: string): void {
    const now = canonicalIso(at);
    const reset = resetAt === undefined ? undefined : canonicalIso(resetAt);
    const window = reset !== undefined && Date.parse(reset) - Date.parse(now) > WINDOW_MS["5h"] ? "week" : "5h";
    const end = reset !== undefined && reset > now ? reset : now;
    const tokens = this.tokensBetween(provider, new Date(Date.parse(end) - WINDOW_MS[window]).toISOString(), now);
    if (tokens > 0) this.db.prepare("INSERT INTO limit_hit (provider, win, tokens, at) VALUES (?, ?, ?, ?)").run(provider, window, tokens, now);
  }

  /** Oldest first. */
  tokensAtPastLimits(provider: string, window: "5h" | "week"): number[] {
    const rows = this.db.prepare("SELECT tokens FROM limit_hit WHERE provider = ? AND win = ? ORDER BY at, id").all(provider, window) as Array<{ tokens: number }>;
    return rows.map((row) => Number(row.tokens));
  }

  /** Tokens in and out recorded after `from`, up to and including `to`. */
  tokensBetween(provider: string, from: string, to: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens FROM usage_event WHERE provider = ? AND at > ? AND at <= ?")
      .get(provider, canonicalIso(from), canonicalIso(to)) as { tokens: number };
    return Number(row.tokens);
  }

  firstUseAfter(provider: string, from: string): string | null {
    const row = this.db
      .prepare("SELECT MIN(at) AS at FROM usage_event WHERE provider = ? AND at > ? AND tokens_in + tokens_out > 0")
      .get(provider, canonicalIso(from)) as { at: string | null };
    return row.at;
  }

  /**
   * When the block on this provider ends, or null when it has none running at `now`. Antigravity's two model
   * groups are blocked apart. Without a model, a block on either group counts.
   */
  blockedUntil(provider: string, now: string, model?: string): string | null {
    const known = blockKey(provider, model);
    const keys = provider !== "agy" ? [provider] : known === provider ? [provider, ...AGY_GROUPS] : [provider, known];
    const ends = keys.flatMap((key) => this.blockOn(key, now) ?? []).sort();
    return ends.at(-1) ?? null;
  }

  /** When all of the provider is back: null while any of its model groups can still be used. */
  wholeBlockedUntil(provider: string, now: string): string | null {
    const whole = this.blockOn(provider, now);
    if (provider !== "agy") return whole;
    const groups = AGY_GROUPS.map((key) => this.blockOn(key, now));
    return groups.every((until) => until !== null) ? [...(groups as string[]).sort().slice(0, 1), ...(whole ? [whole] : [])].sort().at(-1)! : whole;
  }

  private blockOn(key: string, now: string): string | null {
    const row = this.db
      .prepare("SELECT until FROM provider_block WHERE provider = ? AND until > ?")
      .get(key, canonicalIso(now)) as { until: string } | undefined;
    return row?.until ?? null;
  }

  /** How a model on this computer did at one kind of work. */
  noteOutcome(kind: string, provider: string, model: string, ok: boolean, at: string): void {
    this.db.prepare("INSERT INTO role_outcome (kind, provider, model, ok, at) VALUES (?, ?, ?, ?, ?)").run(kind, provider, model, ok ? 1 : 0, canonicalIso(at));
  }

  /** Three of its last five tries at this kind of work failed, counting only the last 7 days. */
  keepsFailing(kind: string, provider: string, model: string, now: string): boolean {
    const from = new Date(Date.parse(now) - 7 * 24 * 3_600_000).toISOString();
    const rows = this.db
      .prepare("SELECT ok FROM role_outcome WHERE kind = ? AND provider = ? AND model = ? AND at > ? ORDER BY at DESC, rowid DESC LIMIT 5")
      .all(kind, provider, model, from) as Array<{ ok: number }>;
    return rows.filter((row) => !row.ok).length >= 3;
  }

  /** When the provider was last asked for its allowance, whether or not it answered. */
  askedAt(provider: string): string | null {
    const row = this.db.prepare("SELECT at FROM helper_asked WHERE provider = ?").get(provider) as { at: string } | undefined;
    return row?.at ?? null;
  }

  noteAsked(provider: string, at: string): void {
    this.db.prepare("INSERT OR REPLACE INTO helper_asked (provider, at) VALUES (?, ?)").run(provider, canonicalIso(at));
  }

  /** Keeps the latest reading of each window. */
  saveGauges(gauges: Gauge[]): void {
    const save = this.db.prepare(
      `INSERT OR REPLACE INTO helper_gauge (provider, grp, win, remaining, reset_at, length_ms, read_at, source, overage)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.inSavepoint(() => {
      for (const g of gauges) save.run(g.provider, g.group, g.window, g.remaining, g.resetAt, g.lengthMs, g.readAt, g.source, g.overage);
    });
  }

  gauges(provider: string, group: string): Gauge[] {
    const rows = this.db
      .prepare(
        `SELECT provider, grp AS "group", win AS "window", remaining, reset_at AS resetAt, length_ms AS lengthMs,
           read_at AS readAt, source, overage FROM helper_gauge WHERE provider = ? AND grp = ? ORDER BY win`,
      )
      .all(provider, group) as unknown as Gauge[];
    return rows.map((row) => ({ ...row }));
  }

  /** Removes holds whose expiry has passed at `now`. Returns how many were removed. */
  expireReservations(now: string): number {
    const result = this.db
      .prepare("DELETE FROM reservation WHERE expires_at <= ?")
      .run(canonicalIso(now));
    return Number(result.changes);
  }

  /** Per matching pool, the windows as they stand at `now`, with holds counted. */
  windowsFor(provider: string, model: string, now: string): Array<{ poolId: string; kind: PoolKind; windows: WindowState[] }> {
    return this.readPools(provider, model, canonicalIso(now)).map((p) => ({
      poolId: p.poolId,
      kind: p.kind,
      windows: p.windows.map((w) => w.state),
    }));
  }

  private readPools(provider: string, model: string, now: string): PoolRead[] {
    return matchingPools(this.db, provider, model).map((pool) => readPool(this.db, pool, now));
  }

  /**
   * A limit error with no estimated limit explained by the ledger lowers the estimated limits
   * of the windows that were under 100% before the error. Published and manual limits are never changed.
   */
  private lowerEstimatedLimits(before: PoolRead[], provider: string, model: string, at: string): void {
    const after = new Map<string, number>();
    for (const pool of this.readPools(provider, model, at)) {
      for (const w of pool.windows) after.set(w.windowId, w.state.used);
    }
    for (const pool of before) {
      for (const w of pool.windows) {
        if (w.limitSource !== "estimated" || w.state.used >= w.limit) continue;
        const used = after.get(w.windowId);
        if (used === undefined || used <= 0 || used >= w.limit) continue; // only ever lowers
        this.db.prepare("UPDATE pool_window SET limit_value = ? WHERE id = ?").run(used, w.windowId);
      }
    }
  }

  private inSavepoint<T>(fn: () => T): T {
    savepointCounter += 1;
    const name = `ledger_sp_${savepointCounter}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const out = fn();
      this.db.exec(`RELEASE ${name}`);
      return out;
    } catch (err) {
      this.db.exec(`ROLLBACK TO ${name}`);
      this.db.exec(`RELEASE ${name}`);
      throw err;
    }
  }
}
