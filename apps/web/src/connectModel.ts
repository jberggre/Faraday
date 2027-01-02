// Connect's one list: a row per provider, put together from installed helpers, ledger pools and the
// "use without asking" switches by the ids they share. Pure: no React, no fetch, the time is passed in.
import type { AutoView, ConnectionView, HelperInfo } from "@faraday/protocol";
import { helperRows } from "./helperState.ts";
import type { LedgerPool, LedgerWindow } from "./ledgerApi.ts";
import { allowanceText, checkedLabel, resetLabel } from "./ledgerModel.ts";

export interface ProviderRow {
  id: string;
  name: string;
  badge: { label: string; tone: "ok" | "warn" | "neutral" };
  /** Whether Faraday can hand it work, or what is still missing. */
  note: string;
  /** At most one of these two, and neither once connected. */
  test: boolean;
  connect: "provider" | "marketplace" | null;
  toggle: { id: string; label: string; allowed: boolean } | null;
  /** Why a connected row has no switch. */
  noSwitch: string;
  /** What is left, the tightest first. */
  limits: string[];
  noLimit: string;
}

type AutoProvider = AutoView["providers"][number];

const part = (left: number | null): number => left ?? 2;

function windowLines(pool: LedgerPool, now: string): Array<{ left: number | null; resets: boolean; text: string }> {
  return pool.windows.map((w: LedgerWindow) => {
    const said = allowanceText(w);
    const counted = pool.lastEventAt === null ? "" : ` · ${checkedLabel(pool.lastEventAt, now).replace("Checked", "last counted")}`;
    return { left: w.remainingFraction, resets: w.resetAt !== null, text: `${w.name}: ${said.left} · limit ${said.limit} · ${resetLabel(w.resetAt)}${counted}` };
  });
}

/** What the service itself last said is left beats a table of published limits. */
function limitsOf(pools: LedgerPool[], autos: AutoProvider[], now: string): string[] {
  const said = autos.flatMap((p) => p.allowances.map((a) => ({ left: a.left, resets: true, text: `${a.words} (${a.pace})` })));
  const lines = said.length ? said : pools.flatMap((pool) => windowLines(pool, now));
  return [...lines].sort((a, b) => part(a.left) - part(b.left) || Number(b.resets) - Number(a.resets)).map((line) => line.text);
}

export function connectRows(input: {
  helpers: HelperInfo[];
  connections: Array<Pick<ConnectionView, "id" | "canCheck">>;
  /** null while loading or when they could not be read. */
  pools: LedgerPool[] | null;
  auto: AutoView | null;
  sandboxWorks: boolean;
  now: string;
}): { rows: ProviderRow[]; off: LedgerPool[] } {
  const helpers = helperRows(input.helpers, input.connections, input.sandboxWorks);
  const pools = input.pools ?? [];
  const autos = input.auto?.providers ?? [];
  const claimed = new Set<string>();
  // One group per helper or switch; a pool that names any of them joins it.
  const groups: Array<{ ids: Set<string>; pools: LedgerPool[] }> = [...new Set([...helpers.map((h) => h.id), ...autos.map((p) => p.id)])].map((id) => ({ ids: new Set([id]), pools: [] }));
  for (const pool of pools) {
    const hits = groups.filter((group) => pool.providers.some((id) => group.ids.has(id)));
    const home = hits[0];
    if (!home) {
      if (pool.link.state !== "off") groups.push({ ids: new Set(pool.providers), pools: [pool] });
      continue;
    }
    const autoIds = new Set(autos.map((p) => p.id));
    for (const other of hits.slice(1)) {
      // Do not fold two groups that each have their own "Use without asking" switch.
      if ([...home.ids].some((id) => autoIds.has(id)) && [...other.ids].some((id) => autoIds.has(id))) {
        other.pools.push(pool);
        continue;
      }
      other.ids.forEach((id) => home.ids.add(id));
      home.pools.push(...other.pools);
      groups.splice(groups.indexOf(other), 1);
    }
    home.pools.push(pool);
  }
  const rows = groups.map((group): ProviderRow => {
    group.pools.forEach((pool) => claimed.add(pool.id));
    const helper = helpers.find((h) => group.ids.has(h.id));
    const own = autos.filter((p) => group.ids.has(p.id));
    const auto = own[0];
    const pool = group.pools.find((p) => p.link.state === "ready") ?? group.pools[0];
    const link = pool?.link;
    const passed = helper?.state === "ready" || helper?.state === "tested";
    const connected = helper ? passed : link ? link.state === "ready" : Boolean(auto);
    const [first = "", ...rest] = (link?.label ?? "").split(". ");
    const badge: ProviderRow["badge"] = passed
      ? { label: "Connected", tone: "ok" }
      : helper?.state === "failed"
        ? { label: "Not working", tone: "warn" }
        : link && !(helper && link.state !== "unchecked")
          ? { label: first, tone: link.state === "ready" ? "ok" : "warn" }
          : helper
            ? { label: "Not tested", tone: "neutral" }
            : { label: "Added", tone: "neutral" };
    // A sign-in comes before a test.
    const test = Boolean(helper?.canTest) && badge.label !== "Needs sign-in";
    const switchable = auto && (connected || auto.allowed);
    return {
      id: helper?.id ?? auto?.id ?? pool!.id,
      name: helper?.name ?? pool?.label ?? auto!.label,
      badge,
      note: helper?.handOff ?? [rest.join(". "), link?.hint].filter(Boolean).join(" "),
      test,
      connect: connected || test ? null : (link?.connect ?? null),
      toggle: switchable ? { id: auto.id, label: auto.label, allowed: auto.allowed } : null,
      noSwitch:
        !connected || switchable || !input.auto
          ? ""
          : helper?.state === "tested"
            ? "No \"Use without asking\" switch until Faraday can hand it work."
            : "No \"Use without asking\" switch: Faraday does not pick it on its own yet.",
      limits: limitsOf(group.pools, own, input.now),
      noLimit: !input.pools ? "" : auto && pool ? "No reading yet. One comes in when Faraday next uses it." : pool ? "The service publishes no number." : "No allowance is listed for it.",
    };
  });
  return { rows, off: pools.filter((pool) => pool.link.state === "off" && !claimed.has(pool.id)) };
}
