// Who may reach Faraday from another device. Faraday only ever listens on this computer. The one way in from
// outside is `tailscale serve`, which hands requests from the owner's private network to that local address and
// marks them with headers it strips from what the client sent. Everything here treats such a request as remote,
// whatever Host it claims, and refuses it unless the owner turned phone access on.
import { execFile } from "node:child_process";
import type { IncomingMessage } from "node:http";
import type { FaradayService } from "@faraday/kernel";

export interface PhoneSettings {
  enabled: boolean;
  /** This computer's name on the owner's Tailscale network, such as `desk.tail1234.ts.net`. */
  host: string;
}

const KEY = "phone_access";
const TS_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.ts\.net$/;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

export function phoneSettings(service: FaradayService): PhoneSettings {
  try {
    const stored = JSON.parse(service.store.getMeta(KEY) ?? "{}") as Partial<PhoneSettings>;
    const host = typeof stored.host === "string" && TS_NAME.test(stored.host) ? stored.host : "";
    return { enabled: stored.enabled === true && host !== "", host };
  } catch {
    return { enabled: false, host: "" };
  }
}

export function cleanPhoneHost(value: string): string | null {
  const host = value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/.]+$/, "");
  return TS_NAME.test(host) ? host : null;
}

export function savePhoneSettings(service: FaradayService, next: PhoneSettings): void {
  service.store.setMeta(KEY, JSON.stringify(next));
  service.audit("phone.access", next.enabled ? `Phone access turned on for ${next.host}` : "Phone access turned off", {});
}

const bare = (value: string): string => value.trim().toLowerCase().replace(/:\d{1,5}$/, "").replace(/\.$/, "");

/** True when a request did not come straight from a program on this computer to its local address. */
export function isRemoteRequest(req: IncomingMessage): boolean {
  if (!LOCAL_HOST.test(req.headers.host ?? "")) return true;
  return Object.keys(req.headers).some((name) => name === "forwarded" || name === "x-real-ip" || name.startsWith("x-forwarded") || name.startsWith("tailscale"));
}

/** The Tailscale account a remote request came from, as `tailscale serve` states it. */
export function tailscaleLogin(req: IncomingMessage): string {
  const value = req.headers["tailscale-user-login"];
  return typeof value === "string" ? value.trim().slice(0, 200) : "";
}

/** Why a remote request is turned away, or null when it may go on to show its key. */
export function refuseRemote(service: FaradayService, req: IncomingMessage, allowedHosts: Set<string>): string | null {
  // Funnel is Tailscale's way of putting a service on the open internet. Faraday never answers it.
  if (req.headers["tailscale-funnel-request"] !== undefined) return "Faraday does not answer the open internet. Turn Tailscale Funnel off.";
  const settings = phoneSettings(service);
  const allowed = (host: string): boolean => (settings.enabled && host === settings.host) || allowedHosts.has(host);
  const forwarded = req.headers["x-forwarded-host"];
  if (!allowed(bare(req.headers.host ?? "")) || (typeof forwarded === "string" && !allowed(bare(forwarded)))) {
    return "Host not allowed. Phone access is off or this is not its address. Turn it on under Connect on the computer.";
  }
  // Only a signed-in person on the owner's Tailscale network carries a login. The open internet and tagged machines do not.
  if (!tailscaleLogin(req)) return "Faraday answers other devices only through your own Tailscale network.";
  return null;
}

/** Runs `tailscale` to read its state. Null when it is missing or fails. Faraday never changes Tailscale's settings. */
export type ReadTailscale = (args: string[]) => Promise<string | null>;

export const readTailscale: ReadTailscale = (args) =>
  new Promise((done) => {
    execFile("tailscale", args, { timeout: 4000, maxBuffer: 1_000_000 }, (error, stdout) => done(error ? null : stdout));
  });

export interface TailscaleState {
  installed: boolean;
  running: boolean;
  /** This computer's Tailscale name, when it has one. */
  host: string;
  /** `tailscale serve` is handing requests to Faraday's port. */
  serving: boolean;
  /** Funnel is on for Faraday's port: it is offered to the open internet, and Faraday refuses those requests. */
  funnel: boolean;
}

function parse(text: string | null): Record<string, unknown> {
  try {
    const value = JSON.parse(text ?? "") as unknown;
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function tailscaleState(port: number, read: ReadTailscale = readTailscale): Promise<TailscaleState> {
  const statusText = await read(["status", "--json"]);
  const status = parse(statusText);
  const self = (status.Self ?? {}) as { DNSName?: unknown };
  const host = typeof self.DNSName === "string" ? (cleanPhoneHost(self.DNSName) ?? "") : "";
  const serve = parse(await read(["serve", "status", "--json"]));
  const web = (serve.Web ?? {}) as Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  const ours = new RegExp(`(^|//)(127\\.0\\.0\\.1|localhost):${port}(/|$)`);
  const sites = Object.entries(web).filter(([, site]) => Object.values(site.Handlers ?? {}).some((h) => ours.test(h.Proxy ?? ""))).map(([name]) => name);
  const open = (serve.AllowFunnel ?? {}) as Record<string, boolean>;
  return { installed: statusText !== null, running: status.BackendState === "Running", host, serving: sites.length > 0, funnel: sites.some((name) => open[name] === true) };
}
