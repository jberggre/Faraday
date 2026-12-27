// A very small IMAP client that can only look. It opens the inbox with EXAMINE (read only) and fetches with
// BODY.PEEK, so nothing is marked as read, moved, deleted or sent. There is no way to write in this file.

import { connect as tcpConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

export interface ImapServer {
  host: string;
  port: number;
  /** Off only for a server on this computer, such as a test stand-in or a local mail bridge. */
  tls: boolean;
}

export const isLoopbackHost = (host: string): boolean => host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);

export interface Fetched {
  uid: number;
  flags: string[];
  /** The bytes asked for: some headers, or the start of the whole message. */
  data: Buffer;
}

interface Reply {
  text: string;
  literals: Buffer[];
}

const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function quoted(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error("The mail address or password holds a line break.");
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

class Connection {
  private buffer = Buffer.alloc(0);
  private waiting: (() => void) | null = null;
  private failure: Error | null = null;
  private count = 0;
  private readonly socket: Socket;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (this.buffer.length > MAX_BYTES) this.fail(new Error("The mail server sent too much at once."));
      this.wake();
    });
    socket.on("error", (error) => this.fail(new Error(`Could not reach the mail server: ${error.message}`)));
    socket.on("close", () => this.fail(new Error("The mail server closed the connection.")));
    socket.setTimeout(TIMEOUT_MS, () => this.fail(new Error("The mail server did not answer in time.")));
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.socket.destroy();
    this.wake();
  }

  private wake(): void {
    this.waiting?.();
    this.waiting = null;
  }

  private async more(): Promise<void> {
    if (this.failure) throw this.failure;
    await new Promise<void>((done) => (this.waiting = done));
  }

  /** One response line, with any literals ({n} followed by n bytes) that belong to it. */
  async reply(): Promise<Reply> {
    let text = "";
    const literals: Buffer[] = [];
    for (;;) {
      let end = this.buffer.indexOf("\r\n");
      while (end < 0) {
        await this.more();
        end = this.buffer.indexOf("\r\n");
      }
      const line = this.buffer.subarray(0, end).toString("latin1");
      this.buffer = this.buffer.subarray(end + 2);
      text += line;
      const literal = /\{(\d+)\}$/.exec(line);
      if (!literal) return { text, literals };
      const size = Number(literal[1]);
      if (size > MAX_BYTES) throw new Error("The mail server sent too much at once.");
      while (this.buffer.length < size) await this.more();
      literals.push(this.buffer.subarray(0, size));
      this.buffer = this.buffer.subarray(size);
    }
  }

  async command(line: string, refused: string): Promise<Reply[]> {
    const tag = `f${++this.count}`;
    this.socket.write(`${tag} ${line}\r\n`, "utf8");
    const untagged: Reply[] = [];
    for (;;) {
      const reply = await this.reply();
      if (reply.text.startsWith(`${tag} `)) {
        if (!/^\S+ OK\b/i.test(reply.text)) throw new Error(refused);
        return untagged;
      }
      untagged.push(reply);
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

async function withInbox<T>(server: ImapServer, user: string, password: string, work: (connection: Connection) => Promise<T>): Promise<T> {
  if (!server.tls && !isLoopbackHost(server.host)) throw new Error("Faraday only sends a mail password over an encrypted connection.");
  const socket = server.tls ? tlsConnect({ host: server.host, port: server.port, servername: server.host }) : tcpConnect({ host: server.host, port: server.port });
  const connection = new Connection(socket);
  try {
    const greeting = await connection.reply();
    if (!/^\* (OK|PREAUTH)\b/i.test(greeting.text)) throw new Error("The mail server did not greet as expected.");
    await connection.command(`LOGIN ${quoted(user)} ${quoted(password)}`, "The mail server did not accept the address and app password.");
    await connection.command("EXAMINE INBOX", "The mail server would not open the inbox.");
    return await work(connection);
  } finally {
    connection.close();
  }
}

function fetched(replies: Reply[]): Fetched[] {
  return replies.flatMap((reply) => {
    const uid = /\bUID (\d+)/i.exec(reply.text);
    if (!/^\* \d+ FETCH\b/i.test(reply.text) || !uid || reply.literals.length === 0) return [];
    const flags = /\bFLAGS \(([^)]*)\)/i.exec(reply.text);
    return [{ uid: Number(uid[1]), flags: (flags?.[1] ?? "").split(" ").filter(Boolean), data: reply.literals[0] }];
  });
}

const HEADERS = "FROM TO REPLY-TO SUBJECT DATE MESSAGE-ID LIST-UNSUBSCRIBE AUTO-SUBMITTED PRECEDENCE";

/** Checks that the sign-in works. */
export const checkSignIn = (server: ImapServer, user: string, password: string): Promise<void> => withInbox(server, user, password, async () => {});

/** The headers of the newest messages in the inbox that arrived since a day. */
export function recentHeaders(server: ImapServer, user: string, password: string, since: Date, limit: number): Promise<{ total: number; messages: Fetched[] }> {
  return withInbox(server, user, password, async (connection) => {
    const date = `${since.getDate()}-${MONTHS[since.getMonth()]}-${since.getFullYear()}`;
    const found = await connection.command(`UID SEARCH SINCE ${date}`, "The mail server could not search the inbox.");
    const uids = found.flatMap((reply) => (/^\* SEARCH\b/i.test(reply.text) ? reply.text.slice(8).trim().split(/\s+/).filter(Boolean).map(Number) : [])).filter(Number.isInteger);
    const wanted = uids.sort((a, b) => b - a).slice(0, limit);
    if (wanted.length === 0) return { total: 0, messages: [] };
    const replies = await connection.command(`UID FETCH ${wanted.join(",")} (UID FLAGS BODY.PEEK[HEADER.FIELDS (${HEADERS})])`, "The mail server could not list the messages.");
    return { total: uids.length, messages: fetched(replies).sort((a, b) => b.uid - a.uid) };
  });
}

/** The start of one message, headers and all, or null when there is none with that number. */
export function oneMessage(server: ImapServer, user: string, password: string, uid: number): Promise<Fetched | null> {
  if (!Number.isInteger(uid) || uid < 1) return Promise.resolve(null);
  return withInbox(server, user, password, async (connection) => {
    const replies = await connection.command(`UID FETCH ${uid} (UID FLAGS BODY.PEEK[]<0.400000>)`, "The mail server could not fetch that message.");
    return fetched(replies).find((message) => message.uid === uid) ?? null;
  });
}
