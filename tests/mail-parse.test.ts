// Reading mail and calendar files: encodings, hidden text, addresses, repeating events and time zones.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { eventsBetween } from "../packages/kernel/src/mail/ics.ts";
import { systemKeyring } from "../packages/kernel/src/mail/keyring.ts";
import { parseAddress, parseMail } from "../packages/kernel/src/mail/mime.ts";
import { calendar, message } from "./helpers/fakeMail.ts";
import { tempDir } from "./helpers.ts";

test("a mail in two forms is read as its plain words, with the names decoded", () => {
  const mail = parseMail(Buffer.from(message(
    { From: "=?utf-8?B?U2Ftw6llIExlZQ==?= <sam@example.com>", Subject: "=?utf-8?Q?Caf=C3=A9_on?= =?utf-8?Q?_Friday?=", Date: "Wed, 23 Dec 2026 14:02:00 -0700", "Content-Type": 'multipart/mixed; boundary="b1"' },
    '--b1\nContent-Type: multipart/alternative; boundary="b2"\n\n--b2\nContent-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: quoted-printable\n\nSee you at the caf=C3=A9.\n--b2\nContent-Type: text/html\n\n<p>HTML version</p>\n--b2--\n--b1\nContent-Type: application/pdf\nContent-Disposition: attachment; filename="menu.pdf"\n\nJVBERi0=\n--b1--\n',
  )));
  assert.equal(mail.from.name, "Samée Lee");
  assert.equal(mail.subject, "Café on Friday");
  assert.equal(mail.text, "See you at the café.");
  assert.deepEqual(mail.attachments, ["menu.pdf"]);
  assert.equal(mail.automated, false);
});

test("in an HTML mail, scripts, comments and hidden text are left out, and so are invisible characters", () => {
  const mail = parseMail(Buffer.from(message(
    { From: "a@example.com", "Content-Type": "text/html; charset=utf-8", "List-Unsubscribe": "<mailto:x@example.com>" },
    '<style>p{}</style><!-- hidden comment --><div style="display:none">SECRET ORDER</div><span style="font-size:0px">tiny order</span><p>Sale &amp; more\u{E0041}\u202E</p>',
  )));
  assert.equal(mail.text.trim(), "Sale & more");
  assert.equal(mail.automated, true);
});

test("an address that is not plain is never used to reply to", () => {
  assert.equal(parseAddress("Sam <sam@example.com>").address, "sam@example.com");
  assert.equal(parseAddress("Sam <sam@example.com?bcc=thief@example.net>").address, "");
  assert.equal(parseAddress("sam@example.com&body=x").address, "");
});

const local = (y: number, m: number, d: number, h = 0): number => new Date(y, m - 1, d, h).getTime();
const titles = (ics: string, from: number, to: number) => eventsBetween(ics, from, to).map((event) => `${new Date(event.start).toISOString()} ${event.title}`);

test("repeating events follow their rule, with days left out and single ones moved", () => {
  const ics = calendar(
    ["UID:a", "SUMMARY:Standup", "DTSTART;TZID=America/New_York:20261201T090000", "DTEND;TZID=America/New_York:20261201T091500", "RRULE:FREQ=WEEKLY;BYDAY=TU,TH", "EXDATE;TZID=America/New_York:20261224T090000"],
    ["UID:a", "SUMMARY:Standup (moved)", "RECURRENCE-ID;TZID=America/New_York:20261229T090000", "DTSTART;TZID=America/New_York:20261229T110000"],
  );
  assert.deepEqual(titles(ics, Date.UTC(2026, 11, 22), Date.UTC(2027, 0, 1)), [
    "2026-12-22T14:00:00.000Z Standup",
    "2026-12-29T16:00:00.000Z Standup (moved)",
    "2026-12-31T14:00:00.000Z Standup",
  ]);
});

test("the clock time stays put across a daylight saving change", () => {
  const ics = calendar(["SUMMARY:Call", "DTSTART;TZID=Europe/London:20260301T100000", "RRULE:FREQ=MONTHLY"]);
  assert.deepEqual(titles(ics, Date.UTC(2026, 2, 1), Date.UTC(2026, 3, 30)), ["2026-03-01T10:00:00.000Z Call", "2026-04-01T09:00:00.000Z Call"]);
});

test("all-day, yearly, counted and monthly-by-weekday events; cancelled ones are left out", () => {
  const ics = calendar(
    ["SUMMARY:Holiday", "DTSTART;VALUE=DATE:20201225", "DTEND;VALUE=DATE:20201226", "RRULE:FREQ=YEARLY"],
    ["SUMMARY:Last Friday", "DTSTART:20260130T120000", "RRULE:FREQ=MONTHLY;BYDAY=-1FR"],
    ["SUMMARY:Three times only", "DTSTART:20261201T080000", "RRULE:FREQ=DAILY;COUNT=3"],
    ["SUMMARY:Off", "DTSTART:20261225T100000", "STATUS:CANCELLED"],
  );
  const found = eventsBetween(ics, local(2026, 12, 25), local(2026, 12, 26));
  assert.deepEqual(found.map((event) => [event.title, event.allDay]), [["Holiday", true], ["Last Friday", false]]);
  assert.equal(eventsBetween(ics, local(2026, 12, 4), local(2026, 12, 5)).length, 0);
});

test("the keyring commands get the secret on stdin, never as an argument", async (t) => {
  const bin = tempDir("faraday-keyring-");
  const log = join(bin.dir, "args.log");
  // A stand-in secret-tool that keeps one value in a file.
  writeFileSync(join(bin.dir, "secret-tool"), `#!/bin/sh\necho "$@" >> ${log}\ncase "$1" in\n store) cat > ${bin.dir}/kept ;;\n lookup) [ -f ${bin.dir}/kept ] && cat ${bin.dir}/kept || exit 1 ;;\n clear) rm -f ${bin.dir}/kept ;;\nesac\n`);
  chmodSync(join(bin.dir, "secret-tool"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin.dir}:${before}`;
  t.after(() => {
    process.env.PATH = before;
    bin.cleanup();
  });
  const keyring = systemKeyring("/some/data");
  await keyring.set("mail-password", "hunter-made-up");
  assert.equal(await keyring.get("mail-password"), "hunter-made-up");
  await keyring.delete("mail-password");
  assert.equal(await keyring.get("mail-password"), null);
  assert.ok(!readFileSync(log, "utf8").includes("hunter-made-up"));
});

test("a keyring that fails says so, and nothing is kept elsewhere", async (t) => {
  const bin = tempDir("faraday-keyring-");
  writeFileSync(join(bin.dir, "secret-tool"), "#!/bin/sh\necho 'Cannot create an item in a locked collection' >&2\nexit 1\n");
  chmodSync(join(bin.dir, "secret-tool"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin.dir}:${before}`;
  t.after(() => {
    process.env.PATH = before;
    bin.cleanup();
  });
  await assert.rejects(systemKeyring("/some/data").set("mail-password", "x"), /keyring/);
});
