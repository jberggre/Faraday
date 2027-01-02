// Connect's provider list: one row per installed helper or saved key, with its status, test, switch and what is left.
// Services that are not connected are folded away, with a way to connect.
import { useCallback, useEffect, useState } from "react";
import {
  applyFitUpdateRequest,
  dismissFitUpdateRequest,
  loadLedgerPools,
  loadPendingFitUpdates,
  type FitUpdate,
  type LedgerPool,
} from "../ledgerApi.ts";
import { allowanceText } from "../ledgerModel.ts";
import { connectRows, type ProviderRow } from "../connectModel.ts";
import { checkConnection } from "../connections.ts";
import { CopilotToken } from "./CopilotToken.tsx";
import type { NotifyFn } from "../types.ts";
import { Badge, Button, Card, Toggle } from "../ui.tsx";
import { apiGet, apiPut } from "../api.ts";
import type { AutoView, ConnectionView, HelperInfo } from "@faraday/protocol";

export function ProviderList({
  helpers,
  connections,
  sandboxWorks,
  changes,
  onChanged,
  notify,
  onAddProvider,
  onMarketplace,
}: {
  helpers: HelperInfo[];
  connections: ConnectionView[];
  sandboxWorks: boolean;
  changes: number;
  onChanged: () => Promise<void>;
  notify: NotifyFn;
  onAddProvider: () => void;
  onMarketplace: () => void;
}) {
  const [testing, setTesting] = useState("");
  const [pools, setPools] = useState<LedgerPool[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [updates, setUpdates] = useState<FitUpdate[]>([]);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [auto, setAuto] = useState<AutoView | null>(null);

  const load = useCallback((isMounted: () => boolean = () => true) => {
    setRefreshing(true);
    setError(null);
    setApplyError(null);
    loadLedgerPools()
      .then((list) => { if (isMounted()) setPools(list); })
      .catch((err: unknown) => { if (isMounted()) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (isMounted()) setRefreshing(false); });
    apiGet<AutoView>("/auto")
      .then((view) => { if (isMounted()) setAuto(view); })
      .catch(() => { if (isMounted()) setAuto(null); });
    loadPendingFitUpdates()
      .then((list) => { if (isMounted()) setUpdates(list); })
      .catch(() => { if (isMounted()) setUpdates([]); });
  }, []);

  const handleApply = useCallback((id: string) => {
    setApplyingId(id);
    setApplyError(null);
    applyFitUpdateRequest(id)
      .then(() => {
        setUpdates((prev) => prev.filter((u) => u.id !== id));
      })
      .catch(() => {
        setApplyError("Could not apply score update.");
      })
      .finally(() => {
        setApplyingId(null);
      });
  }, []);

  const handleDismiss = useCallback((id: string) => {
    setDismissingId(id);
    setApplyError(null);
    dismissFitUpdateRequest(id)
      .then(() => {
        setUpdates((prev) => prev.filter((u) => u.id !== id));
      })
      .catch(() => {
        setApplyError("Could not dismiss score update.");
      })
      .finally(() => {
        setDismissingId(null);
      });
  }, []);

  useEffect(() => {
    let alive = true;
    load(() => alive);
    return () => { alive = false; };
  }, [load, changes]);

  const test = async (id: string) => {
    setTesting(id);
    try {
      const result = await checkConnection(id);
      notify(result.ok ? "The test passed." : result.message, result.ok ? "ok" : "error");
      await onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setTesting("");
    }
  };

  const allow = (id: string, on: boolean) => {
    if (!auto) return;
    const allowed = on ? [...new Set([...auto.policy.allowed, id])] : auto.policy.allowed.filter((other) => other !== id);
    apiPut<AutoView>("/auto", { allowed })
      .then(setAuto)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };

  const { rows, off } = connectRows({ helpers, connections, pools, auto, sandboxWorks, now: new Date().toISOString() });
  const connectButton = (connect: ProviderRow["connect"], name: string) =>
    connect && (
      <Button size="sm" variant="ghost" aria-label={`${connect === "provider" ? "Connect" : "Open in Marketplace"}: ${name}`} onClick={connect === "provider" ? onAddProvider : onMarketplace}>
        {connect === "provider" ? "Connect" : "Open in Marketplace"}
      </Button>
    );

  return (
    <>
    <Card
      title="Providers"
      subtitle={`Switch one on to let Faraday use it without asking; paid keys always ask.${rows.some((row) => row.test) ? " Test sends the helper one short question about an empty folder. It uses a little of that helper's allowance, and may cost money if you pay for it by use." : ""}`}
      actions={
        <Button size="sm" variant="ghost" disabled={refreshing} onClick={() => load()}>
          {refreshing ? "Refreshing..." : "Refresh"}
        </Button>
      }
    >
      {error && <p className="fa-small-note">Could not load allowances: {error}</p>}
      {!pools && !error && <p className="fa-muted fa-small">Loading allowances...</p>}
      {pools && rows.length === 0 && <p className="fa-muted fa-small">Nothing is installed or connected yet.</p>}
      <ul className="fa-provider-rows">
        {rows.map((row) => (
          <li key={row.id}>
            <div className="fa-row-main">
              <span className="fa-provider-name">
                <strong>{row.name}</strong>
                <Badge tone={row.badge.tone}>{row.badge.label}</Badge>
              </span>
              {row.note && <span className="fa-muted fa-small">{row.note}</span>}
              {row.noSwitch && <span className="fa-muted fa-small">{row.noSwitch}</span>}
            </div>
            <div className="fa-provider-limits fa-small-note">
              {row.limits.length > 1 ? (
                <details>
                  <summary>{row.limits[0]} (+{row.limits.length - 1} more)</summary>
                  <ul>
                    {row.limits.slice(1).map((line, i) => <li key={`${line}-${i}`}>{line}</li>)}
                  </ul>
                </details>
              ) : (
                (row.limits[0] ?? row.noLimit)
              )}
            </div>
            <div className="fa-provider-side">
              {row.test && (
                <Button size="sm" variant="subtle" disabled={testing !== ""} aria-label={`Test ${row.name}`} onClick={() => void test(row.id)}>
                  {testing === row.id ? "Testing..." : "Test"}
                </Button>
              )}
              {connectButton(row.connect, row.name)}
              {row.toggle && (
                <>
                  <Toggle checked={row.toggle.allowed} label={`${row.toggle.label} may be used without asking`} onChange={(on) => allow(row.toggle!.id, on)} />
                  <span>Use without asking</span>
                </>
              )}
            </div>
            {row.id === "copilot" && <CopilotToken onChanged={onChanged} notify={notify} />}
          </li>
        ))}
      </ul>
      {off.length > 0 && (
        <details className="fa-allowance-off">
          <summary>Not connected ({off.length})</summary>
          <ul className="fa-setup-list">
            {off.map((pool) => (
              <li key={pool.id} className="fa-setup-row">
                <div className="fa-setup-row-main">
                  <strong>{pool.label}</strong>
                  <span className="fa-muted">{pool.link.label}</span>
                  {pool.windows.map((w) => (
                    <span key={w.name} className="fa-muted fa-setup-detail">{w.name}: {allowanceText(w).limit}</span>
                  ))}
                  {pool.link.hint && <span className="fa-muted fa-setup-detail">{pool.link.hint}</span>}
                </div>
                <div className="fa-setup-row-side">{connectButton(pool.link.connect, pool.label)}</div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
    {updates.length > 0 && (
      <Card
        title="Suggested score updates"
        subtitle="Changes suggested from recent outcomes. Nothing changes until you click Apply."
      >
        {applyError && <p className="fa-small-note">{applyError}</p>}
        <div className="fa-table-wrap">
          <table className="fa-table">
            <caption className="fa-small-note">Pending score updates</caption>
            <thead>
              <tr>
                <th scope="col">Task</th>
                <th scope="col">Provider</th>
                <th scope="col">Suggested score</th>
                <th scope="col">Reason</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {updates.map((u) => (
                <tr key={u.id}>
                  <td>{u.stepKind}</td>
                  <td>{u.providerId}</td>
                  <td>{Math.round(u.newValue * 100)}%</td>
                  <td>{u.reason}</td>
                  <td>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={applyingId === u.id || dismissingId === u.id}
                      onClick={() => handleApply(u.id)}
                    >
                      {applyingId === u.id ? "Applying..." : "Apply"}
                    </Button>{" "}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={applyingId === u.id || dismissingId === u.id}
                      onClick={() => handleDismiss(u.id)}
                    >
                      {dismissingId === u.id ? "Dismissing..." : "Dismiss"}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    )}
    </>
  );
}
