// The one mail account and calendar the owner connected. Passwords and calendar addresses (which work like
// passwords) are in the system keyring. The settings file in Faraday's data folder holds no secret.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSignIn, isLoopbackHost, oneMessage, recentHeaders, type ImapServer } from "./imap.ts";
import { systemKeyring, type Keyring } from "./keyring.ts";
import { eventsBetween, type CalendarEvent } from "./ics.ts";
import { parseMail, type Mail } from "./mime.ts";

export interface MailSettings {
  address: string;
  server: ImapServer | null;
  /** How many calendar addresses are in the keyring. */
  calendars: number;
  /** Outbox drafts that Faraday wrote from mail, so that disconnecting can erase them. */
  drafts: string[];
  connectedAt: number;
}

export interface MailStatus {
  mail: { address: string; host: string } | null;
  calendars: number;
}

export interface ConnectInput {
  address?: string;
  password?: string;
  /** Only for a provider Faraday does not know. "host" or "host:port". */
  server?: string;
  /** One or more calendar addresses, one per line. */
  calendar?: string;
}

export type ListedMail = Mail & { uid: number; unread: boolean; replied: boolean };

const KNOWN: Record<string, string> = {
  "gmail.com": "imap.gmail.com", "googlemail.com": "imap.gmail.com",
  "icloud.com": "imap.mail.me.com", "me.com": "imap.mail.me.com", "mac.com": "imap.mail.me.com",
  "yahoo.com": "imap.mail.yahoo.com", "aol.com": "imap.aol.com",
  "fastmail.com": "imap.fastmail.com", "fastmail.fm": "imap.fastmail.com",
};
const MICROSOFT = /^(outlook|hotmail|live|msn)\./;
const MAX_CALENDARS = 5;
const MAX_CALENDAR_BYTES = 10 * 1024 * 1024;

function serverFor(address: string, given: string): ImapServer {
  const domain = address.split("@")[1]?.toLowerCase() ?? "";
  if (given) {
    const match = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(given);
    if (!match) throw new Error('Write the mail server as a name, such as "imap.example.com".');
    const port = Number(match[2] ?? 993);
    return { host: match[1], port, tls: !(isLoopbackHost(match[1]) && port !== 993) };
  }
  if (MICROSOFT.test(domain)) throw new Error("Outlook.com and Hotmail mail only allow Microsoft's own sign-in, which Faraday does not have yet. A published Outlook calendar address still works.");
  if (!KNOWN[domain]) throw new Error(`Faraday does not know the mail server for ${domain || "that address"}. Fill in "Mail server" (your provider calls it the IMAP server).`);
  return { host: KNOWN[domain], port: 993, tls: true };
}

function calendarUrl(line: string): string {
  let url: URL;
  try {
    url = new URL(line.replace(/^webcals?:\/\//i, "https://"));
  } catch {
    throw new Error("A calendar address is a link that starts with https:// or webcal://.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) throw new Error("A calendar address must start with https://.");
  return url.href;
}

/** Errors never carry the address, because it is a secret. */
async function fetchCalendar(address: string): Promise<string> {
  let url = address;
  for (let hop = 0; hop < 4; hop++) {
    let response: Response;
    try {
      response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new Error("Could not reach the calendar.");
    }
    const next = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && next) {
      const to = calendarUrl(new URL(next, url).href);
      // A server elsewhere must not point Faraday at a service on this computer.
      if (isLoopbackHost(new URL(to).hostname) && !isLoopbackHost(new URL(url).hostname)) throw new Error("The calendar address redirects to this computer, so it was not followed.");
      url = to;
      continue;
    }
    if (!response.ok) throw new Error(`The calendar address answered with an error (${response.status}). It may have been reset.`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > MAX_CALENDAR_BYTES) throw new Error("The calendar is too large to read (over 10 MB).");
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text.includes("BEGIN:VCALENDAR")) throw new Error("That address is not a calendar. Copy the link that ends in .ics.");
    return text;
  }
  throw new Error("The calendar address redirects too many times.");
}

export class MailDesk {
  private readonly file: string;
  private readonly keyring: Keyring;

  constructor(dataDir: string, keyring: Keyring = systemKeyring(dataDir)) {
    this.file = join(dataDir, "mail.json");
    this.keyring = keyring;
  }

  settings(): MailSettings | null {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as MailSettings;
      return { ...saved, drafts: Array.isArray(saved.drafts) ? saved.drafts : [] };
    } catch {
      return null;
    }
  }

  private save(settings: MailSettings): void {
    writeFileSync(this.file, JSON.stringify(settings), { mode: 0o600 });
  }

  status(): MailStatus {
    const saved = this.settings();
    return { mail: saved?.server ? { address: saved.address, host: saved.server.host } : null, calendars: saved?.calendars ?? 0 };
  }

  /** Tries the sign-in and the calendar first, and saves only what works. What is not filled in stays as it was. */
  async connect(input: ConnectInput): Promise<MailStatus> {
    const address = String(input.address ?? "").trim();
    let password = String(input.password ?? "").trim();
    const lines = String(input.calendar ?? "").split(/\s+/).filter(Boolean);
    if (!address && !password && lines.length === 0) throw new Error("Fill in your mail address and app password, a calendar address, or both.");
    if (lines.length > MAX_CALENDARS) throw new Error(`Faraday takes up to ${MAX_CALENDARS} calendar addresses.`);
    const calendars = lines.map(calendarUrl);
    let server: ImapServer | null = null;
    if (address || password) {
      if (!address.includes("@") || !password) throw new Error("Mail needs both the address and an app password.");
      server = serverFor(address, String(input.server ?? "").trim());
      // Google and Apple show app passwords in groups with spaces or dashes; Google's are typed without them.
      if (server.host === "imap.gmail.com") password = password.replace(/\s+/g, "");
      await checkSignIn(server, address, password);
    }
    for (const url of calendars) await fetchCalendar(url);
    const before = this.settings();
    if (server) await this.keyring.set("mail-password", password);
    if (calendars.length) await this.keyring.set("calendar-addresses", calendars.join("\n"));
    this.save({
      address: server ? address : (before?.address ?? ""),
      server: server ?? before?.server ?? null,
      calendars: calendars.length || before?.calendars || 0,
      drafts: before?.drafts ?? [],
      connectedAt: Math.floor(Date.now() / 1000),
    });
    return this.status();
  }

  /** Removes the sign-in and the settings. Returns the drafts to erase. Throws if the keyring keeps anything. */
  async disconnect(): Promise<string[]> {
    const saved = this.settings();
    await this.keyring.delete("mail-password");
    await this.keyring.delete("calendar-addresses");
    rmSync(this.file, { force: true });
    return saved?.drafts ?? [];
  }

  noteDraft(id: string): void {
    const saved = this.settings();
    if (saved) this.save({ ...saved, drafts: [...saved.drafts, id] });
  }

  private async signIn(): Promise<{ server: ImapServer; address: string; password: string }> {
    const saved = this.settings();
    const password = saved?.server ? await this.keyring.get("mail-password") : null;
    if (!saved?.server || !password) throw new Error("Mail is not connected. The owner can connect it on the Connect page.");
    return { server: saved.server, address: saved.address, password };
  }

  async recent(days: number, limit: number): Promise<{ total: number; messages: ListedMail[] }> {
    const { server, address, password } = await this.signIn();
    const since = new Date();
    since.setDate(since.getDate() - days);
    const found = await recentHeaders(server, address, password, since, limit);
    return { total: found.total, messages: found.messages.map((message) => ({ ...parseMail(message.data), uid: message.uid, unread: !message.flags.includes("\\Seen"), replied: message.flags.includes("\\Answered") })) };
  }

  async message(uid: number): Promise<Mail | null> {
    const { server, address, password } = await this.signIn();
    const found = await oneMessage(server, address, password, uid);
    return found ? parseMail(found.data) : null;
  }

  async events(from: number, to: number): Promise<CalendarEvent[]> {
    const saved = this.settings();
    const addresses = saved?.calendars ? await this.keyring.get("calendar-addresses") : null;
    if (!addresses) throw new Error("No calendar is connected. The owner can add one on the Connect page.");
    const all = await Promise.all(addresses.split("\n").map(fetchCalendar));
    return all.flatMap((ics) => eventsBetween(ics, from, to)).sort((a, b) => a.start - b.start);
  }
}
