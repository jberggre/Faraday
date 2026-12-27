// The quiet "a new version is ready" line at the top of Settings, and its button. Nothing is installed until it is pressed.
import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "./api.ts";
import type { NotifyFn } from "./types.ts";
import { Button, Card } from "./ui.tsx";

interface UpdateStatus {
  current: string;
  refused: string | null;
  checkedAt: number | null;
  error: string | null;
  newer: Array<{ version: string; notes: string }>;
  underWay: boolean;
  last: { phase: string; message: string; at: number } | null;
  previous: string | null;
}

/** How long a finished or failed update is still mentioned. */
const RECENT_MS = 15 * 60 * 1000;

export function UpdateCard({ notify }: { notify: NotifyFn }) {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [away, setAway] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await apiGet<UpdateStatus>("/update"));
      setAway(false);
    } catch {
      // A paired device may not look, and during the switch Faraday is away for a moment.
      setAway(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!status?.underWay) return;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [status?.underWay, load]);

  if (!status) return null;

  const send = async (path: string, body: unknown = {}) => {
    setBusy(true);
    try {
      setStatus(await apiPost<UpdateStatus>(path, body));
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };
  const check = () => {
    setAsked(true);
    void send("/update/check");
  };

  const next = status.newer[0];
  const recent = status.last && Date.now() - status.last.at < RECENT_MS ? status.last : null;
  const failed = recent?.phase === "failed" ? recent.message : null;
  const done = recent?.phase === "done" ? recent.message : null;

  if (status.underWay) {
    return (
      <Card title="Updating Faraday" tone="accent">
        <p role="status">{away ? "Faraday is restarting. This page will catch up." : status.last?.message}</p>
        <p className="fa-muted fa-small">The version you have keeps running until the new one is ready.</p>
        <div className="fa-form-actions">
          <Button variant="ghost" size="sm" disabled={busy || away} onClick={() => void send("/update/cancel")}>Cancel the update</Button>
        </div>
      </Card>
    );
  }

  if (next && !status.refused) {
    return (
      <Card title={`A new version is ready: Faraday ${next.version}`} subtitle={`You have ${status.current}.`} tone="accent">
        {failed && <p className="fa-small-note fa-note-warn" role="alert">{failed}</p>}
        <details>
          <summary>What's new</summary>
          {status.newer.map((release) => (
            <div key={release.version}>
              <p className="fa-field-title">{release.version}</p>
              <p className="fa-small" style={{ whiteSpace: "pre-wrap" }}>{release.notes || "(no notes)"}</p>
            </div>
          ))}
        </details>
        <p className="fa-muted fa-small">
          Faraday waits for a running job, saves a copy of your chats and settings, and switches only after the new version starts and answers.
        </p>
        <div className="fa-form-actions">
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void send("/update/install", { version: next.version })}>Update now</Button>
        </div>
      </Card>
    );
  }

  const answer = status.refused ?? failed ?? status.error ?? done ?? (asked && !busy ? "No newer version has been published." : null);
  return (
    <p className="fa-small-note" role="status">
      Faraday {status.current}
      {answer ? `. ${answer} ` : ". "}
      {done && !status.refused && <button type="button" className="fa-link-btn fa-small" onClick={() => window.location.reload()}>Reload the page</button>}
      {!status.refused && !done && <button type="button" className="fa-link-btn fa-small" disabled={busy} onClick={check}>{busy ? "Looking…" : "Check for a new version"}</button>}
      {status.previous && <span className="fa-muted"> To return to {status.previous}: faraday update back</span>}
    </p>
  );
}
