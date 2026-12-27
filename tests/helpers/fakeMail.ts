// Stand-ins for a mail server, a calendar address and the system keyring. All mail here is made up.
import { createServer as createHttp } from "node:http";
import { createServer as createTcp } from "node:net";
import type { Keyring } from "../../packages/kernel/src/mail/keyring.ts";

export interface FakeMessage {
  uid: number;
  flags?: string;
  raw: string;
}

export const message = (headers: Record<string, string>, body: string): string =>
  `${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n${body.replace(/\r?\n/g, "\r\n")}`;

export const PASSWORD = "made up \"app\" password";

export function fakeKeyring(): Keyring & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async set(name, value) {
      values.set(name, value);
    },
    async get(name) {
      return values.get(name) ?? null;
    },
    async delete(name) {
      values.delete(name);
    },
  };
}

/** Answers the few IMAP commands Faraday sends, and records every command so a test can see nothing was written. */
export async function startFakeImap(messages: FakeMessage[]) {
  const commands: string[] = [];
  const server = createTcp((socket) => {
    socket.on("error", () => {});
    socket.write("* OK stand-in ready\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag, ...rest] = line.split(" ");
        const command = rest.join(" ");
        commands.push(command.startsWith("LOGIN ") ? "LOGIN" : command);
        const ok = () => socket.write(`${tag} OK done\r\n`);
        const send = (list: FakeMessage[], headersOnly: boolean) => {
          list.forEach((mail, index) => {
            const data = Buffer.from(headersOnly ? `${mail.raw.split("\r\n\r\n")[0]}\r\n\r\n` : mail.raw, "utf8");
            socket.write(`* ${index + 1} FETCH (UID ${mail.uid} FLAGS (${mail.flags ?? ""}) BODY[] {${data.length}}\r\n`);
            socket.write(data);
            socket.write(")\r\n");
          });
        };
        if (command.startsWith("LOGIN ")) {
          if (command.endsWith(`"${PASSWORD.replace(/"/g, '\\"')}"`)) ok();
          else socket.write(`${tag} NO wrong password\r\n`);
        } else if (command === "EXAMINE INBOX") ok();
        else if (command.startsWith("UID SEARCH")) {
          socket.write(`* SEARCH ${messages.map((mail) => mail.uid).join(" ")}\r\n`);
          ok();
        } else if (command.startsWith("UID FETCH")) {
          const ids = command.split(" ")[2].split(",").map(Number);
          send(messages.filter((mail) => ids.includes(mail.uid)), command.includes("HEADER.FIELDS"));
          ok();
        } else socket.write(`${tag} BAD not supported\r\n`);
      }
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const port = (server.address() as { port: number }).port;
  return { server: `127.0.0.1:${port}`, commands, close: () => new Promise<void>((done) => server.close(() => done())) };
}

export async function startFakeCalendar(ics: () => string) {
  const server = createHttp((req, res) => {
    if (req.url !== "/secret-abc123/basic.ics") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/calendar" }).end(ics());
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/secret-abc123/basic.ics`, close: () => new Promise<void>((done) => server.close(() => done())) };
}

export const calendar = (...events: string[][]): string => ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");
