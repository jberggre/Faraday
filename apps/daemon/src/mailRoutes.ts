// The Connect page's mail and calendar card: what is connected, connect, and disconnect with everything erased.
// The server has already checked that the call carries this computer's own key.
import type { ConnectInput, FaradayService } from "@faraday/kernel";
import { hasReadMail } from "@faraday/kernel";
import { deletePrivateChat } from "./chatDelete.ts";
import { changeCopies } from "./safetyCopy.ts";

export interface MailRouteResult {
  status: number;
  body: Record<string, unknown>;
}

const chatsWithMail = (service: FaradayService): string[] => service.store.listSessions(1_000_000).map((session) => session.id).filter((id) => hasReadMail(service.store, id));

function statusBody(service: FaradayService): Record<string, unknown> {
  return { ok: true, ...service.mail.status(), drafts: service.mail.settings()?.drafts.filter((id) => service.store.getDraft(id)).length ?? 0, chats: chatsWithMail(service).length };
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Erases the sign-in, the settings, the reply drafts and every chat that holds copies of mail or calendar entries. */
async function disconnect(service: FaradayService): Promise<MailRouteResult> {
  // Found first: a chat that carried on from another is only known while the other is still there.
  const chats = chatsWithMail(service);
  const drafts = await service.mail.disconnect();
  for (const id of drafts) service.deleteDraft(id);
  changeCopies(service.dataDir, (store) => drafts.forEach((id) => store.deleteDraft(id)));
  const kept = chats.filter((id) => deletePrivateChat(service, id, false) !== null).length;
  service.store.scrub();
  service.audit("mail.disconnect", "Disconnected mail and calendar and erased what came from them");
  if (kept > 0) return { status: 409, body: { error: `Disconnected. ${kept} chat(s) that read mail are still working and were kept: stop them, then delete them on the Work page.` } };
  return { status: 200, body: statusBody(service) };
}

export async function routeMail(service: FaradayService, method: string, action: string | undefined, body: Record<string, unknown>): Promise<MailRouteResult | null> {
  if (method === "GET" && !action) return { status: 200, body: statusBody(service) };
  if (method === "POST" && action === "disconnect") return disconnect(service);
  if (method !== "POST" || action !== "connect") return null;
  const input: ConnectInput = { address: text(body.address), password: text(body.password), server: text(body.server), calendar: text(body.calendar) };
  // Checked before any server is contacted: a browser can fill this box with something that is not an address.
  if (input.address && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.address.trim())) return { status: 400, body: { error: "That is not a mail address. Nothing was sent anywhere." } };
  try {
    await service.mail.connect(input);
  } catch (error) {
    return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
  }
  service.audit("mail.connect", "Connected mail or calendar, to read only");
  return { status: 200, body: statusBody(service) };
}
