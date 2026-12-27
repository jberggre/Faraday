// Connect → Your phone. Turns phone access on, shows the pairing code to scan, and lists paired devices.
import { useCallback, useEffect, useState } from "react";
import type { DeviceRecord } from "@faraday/protocol";
import { apiGet, apiPost, apiPut } from "../api.ts";
import type { NotifyFn } from "../types.ts";
import { Button } from "../ui.tsx";
import { QrCode } from "./QrCode.tsx";
import "./phone.css";

interface PhoneAccess {
  enabled: boolean;
  host: string;
  port: number;
  tailscale: { installed: boolean; running: boolean; host: string; serving: boolean; funnel: boolean };
  devices: DeviceRecord[];
}

const when = (seconds?: number): string => (seconds ? new Date(seconds * 1000).toLocaleString() : "never");

export function PhoneCard({ notify }: { notify: NotifyFn }) {
  const [access, setAccess] = useState<PhoneAccess | null>(null);
  const [typed, setTyped] = useState("");
  const [code, setCode] = useState<{ link: string; expiresAt: number; had: number } | null>(null);

  const fail = useCallback((error: unknown) => notify(error instanceof Error ? error.message : String(error), "error"), [notify]);
  const load = useCallback(() => apiGet<PhoneAccess>("/phone-access").then(setAccess).catch(fail), [fail]);
  useEffect(() => {
    void load();
  }, [load]);

  // While a code is on screen, watch for the phone to use it.
  useEffect(() => {
    if (!code) return;
    const timer = window.setInterval(() => {
      if (Date.now() / 1000 > code.expiresAt) setCode(null);
      else void load();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [code, load]);
  useEffect(() => {
    if (code && access && access.devices.length > code.had) {
      setCode(null);
      notify("Phone paired.", "ok");
    }
  }, [access, code, notify]);

  if (!access) return <p className="fa-small-note">Looking for Tailscale…</p>;
  const { tailscale } = access;

  const turn = async (enabled: boolean) => {
    try {
      setAccess(await apiPut<PhoneAccess>("/phone-access", { enabled, host: typed.trim() || undefined }));
      if (!enabled) setCode(null);
    } catch (error) {
      fail(error);
    }
  };
  const newCode = async () => {
    try {
      const made = await apiPost<{ link: string; expiresAt: number }>("/phone-access/code");
      setCode({ ...made, had: access.devices.length });
    } catch (error) {
      fail(error);
    }
  };
  const remove = async (id: string) => {
    try {
      await apiPost(`/devices/${id}/revoke`);
      await load();
      notify("Removed. That device can no longer reach Faraday.", "ok");
    } catch (error) {
      fail(error);
    }
  };

  return (
    <div className="fa-stack-sm">
      {tailscale.funnel && (
        <p className="fa-form-error" role="alert">
          Tailscale Funnel is on for Faraday&apos;s port, which offers it to the whole internet. Faraday refuses those requests, but turn it off:{" "}
          <code className="fa-inline-code">sudo tailscale funnel reset</code>
        </p>
      )}
      {access.enabled ? (
        <>
          <p className="fa-small-note">
            On. Only devices signed in to your Tailscale network, and paired here, can use Faraday at <strong>{access.host}</strong>.
          </p>
          {!tailscale.serving && (
            <p className="fa-small-note">
              One step is left, once, in a terminal on this computer: <code className="fa-inline-code">sudo tailscale serve --bg {access.port}</code>
            </p>
          )}
          <div className="fa-chip-row">
            <Button variant="primary" size="sm" onClick={() => void newCode()}>Pair a phone</Button>
            <Button variant="ghost" size="sm" onClick={() => void turn(false)}>Turn phone access off</Button>
          </div>
        </>
      ) : (
        <>
          <p className="fa-small-note">
            Off. Nothing outside this computer can reach Faraday. To use it from your phone, install Tailscale on this computer and the phone, and sign both in to your own account.
          </p>
          {!tailscale.host && (
            <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="This computer's Tailscale name, ending in .ts.net" /* placeholder-ok: a real hint in an input box */ aria-label="Tailscale name of this computer" />
          )}
          <div className="fa-chip-row">
            <Button variant="subtle" size="sm" onClick={() => void turn(true)}>Turn phone access on</Button>
            <Button variant="ghost" size="sm" onClick={() => void load()}>Look again</Button>
          </div>
          <p className="fa-small-note">
            {tailscale.host ? `Tailscale found: ${tailscale.host}.` : tailscale.installed ? "Tailscale is installed but not signed in." : "Tailscale was not found on this computer."}
          </p>
        </>
      )}
      {code && (
        <div className="fa-pair-box">
          <QrCode text={code.link} label="Pairing code to scan with your phone" />
          <p>Scan this with your phone&apos;s camera. It works once, for ten minutes.</p>
          <code className="fa-inline-code fa-pair-link">{code.link}</code>
          <Button variant="ghost" size="sm" onClick={() => setCode(null)}>Hide</Button>
        </div>
      )}
      {access.devices.map((device) => (
        <div className="fa-device-row" key={device.id}>
          <div className="fa-row-main">
            <strong>{device.name}</strong>
            <span className="fa-muted fa-small">
              paired {when(device.pairedAt)} · last used {when(device.lastSeenAt)}
              {device.login ? ` · ${device.login}` : ""}
            </span>
          </div>
          <Button variant="danger" size="sm" onClick={() => window.confirm("Delete this phone? It has to be paired again to come back.") && void remove(device.id)}>Remove</Button>
        </div>
      ))}
      <p className="fa-small-note">Lost a phone? Remove it here and it is shut out at once. Removing it from your Tailscale account as well closes the other door.</p>
    </div>
  );
}
