// A notice on a paired phone while Faraday's page is closed there. Android delivers these through Google's push
// service, so the message carries nothing at all: no words, no title, no file name. The phone wakes and shows a
// fixed sentence that is part of the page itself. Off until the owner turns it on, on that phone.
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import type { JsonWebKey } from "node:crypto";
import type { FaradayService } from "@faraday/kernel";
import { phoneSettings } from "./phoneAccess.ts";

const KEYS = "phone_push_key";
const SUBS = "phone_push";
/** Only real push services, so that a paired device cannot point Faraday at some other address. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /\.notify\.windows\.com$/];

interface PushKey {
  publicKey: string;
  privateJwk: JsonWebKey;
}

export function pushKey(service: FaradayService): PushKey {
  const stored = service.store.getMeta(KEYS);
  if (stored) return JSON.parse(stored) as PushKey;
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x ?? "", "base64url"), Buffer.from(jwk.y ?? "", "base64url")]);
  const key = { publicKey: point.toString("base64url"), privateJwk: pair.privateKey.export({ format: "jwk" }) };
  service.store.setMeta(KEYS, JSON.stringify(key));
  return key;
}

function subscriptions(service: FaradayService): Record<string, string> {
  try {
    return JSON.parse(service.store.getMeta(SUBS) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

export function isPushEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.port === "" && !url.username && !url.password && value.length < 1000 && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

export function setSubscription(service: FaradayService, deviceId: string, endpoint: string | null): void {
  const all = subscriptions(service);
  if (endpoint === null) delete all[deviceId];
  else all[deviceId] = endpoint;
  service.store.setMeta(SUBS, JSON.stringify(all));
}

export function hasSubscription(service: FaradayService, deviceId: string): boolean {
  return deviceId in subscriptions(service);
}

function authorization(key: PushKey, endpoint: string): string {
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:push@faraday.invalid" })}`;
  const signature = sign("sha256", Buffer.from(unsigned), { key: createPrivateKey({ key: key.privateJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${key.publicKey}`;
}

export type PostPush = (endpoint: string, init: RequestInit) => Promise<{ status: number }>;

/** Wakes every paired phone that asked for notices. Best effort. */
export async function pushToPhones(service: FaradayService, post: PostPush = fetch): Promise<void> {
  if (!phoneSettings(service).enabled) return;
  const active = new Set(service.registry.listDevices().filter((device) => !device.revoked).map((device) => device.id));
  const waiting = Object.entries(subscriptions(service)).filter(([id, endpoint]) => active.has(id) && isPushEndpoint(endpoint));
  if (waiting.length === 0) return;
  const key = pushKey(service);
  await Promise.all(
    waiting.map(async ([id, endpoint]) => {
      try {
        // No body: there is nothing for the push service to read.
        const res = await post(endpoint, { method: "POST", headers: { authorization: authorization(key, endpoint), ttl: "900", urgency: "high", "content-length": "0" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
        if (res.status === 404 || res.status === 410) setSubscription(service, id, null);
      } catch {
        // No network, or the push service is down. The next one is tried as usual.
      }
    }),
  );
}
