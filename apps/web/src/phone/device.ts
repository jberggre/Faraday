// What the page does on a paired phone: pairing, notices, and asking which kind of key it holds.
import { apiDelete, apiGet, apiPut } from "../api.ts";
import { currentKey } from "../letIn.ts";

/** True when this browser holds a paired device's key, which only reaches the phone screens. */
export async function isPairedDevice(): Promise<boolean> {
  try {
    return (await apiGet<{ role: string }>("/phone/me")).role === "device";
  } catch {
    // A refusal from a far address (phone access off) still belongs on the phone screens, which say why.
    return window.location.hostname.endsWith(".ts.net");
  }
}

export async function pairThisDevice(code: string, name: string): Promise<string> {
  const res = await fetch("/api/phone/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name }) });
  const answer = (await res.json()) as { key?: string; error?: string };
  if (!res.ok || !answer.key) throw new Error(answer.error ?? "Pairing did not work.");
  return answer.key;
}

export function noticesPossible(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && window.isSecureContext;
}

export async function turnNoticesOn(): Promise<void> {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Your phone did not allow notices. Allow them for this site in the browser's settings.");
  const registration = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const { publicKey } = await apiGet<{ publicKey: string }>("/phone/push");
  const bytes = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
  await apiPut("/phone/push", { endpoint: subscription.endpoint });
}

export async function turnNoticesOff(): Promise<void> {
  await apiDelete("/phone/push");
  const registration = await navigator.serviceWorker?.getRegistration();
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
}

export function forgetKey(): void {
  if (currentKey()) window.localStorage.removeItem("faraday.key");
  window.location.replace("/");
}
