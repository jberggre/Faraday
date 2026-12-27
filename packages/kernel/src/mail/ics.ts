// Reads an iCalendar file (the "secret address" of a calendar) and lists what falls between two times, repeating
// events included. Only the title, place and time are kept.

import { visible } from "./mime.ts";

export interface CalendarEvent {
  title: string;
  place: string;
  start: number;
  end: number;
  allDay: boolean;
}

/** Outlook writes Windows time zone names. These are the common ones. */
const WINDOWS_ZONES: Record<string, string> = {
  "Pacific Standard Time": "America/Los_Angeles", "Mountain Standard Time": "America/Denver", "US Mountain Standard Time": "America/Phoenix",
  "Central Standard Time": "America/Chicago", "Eastern Standard Time": "America/New_York", "Alaskan Standard Time": "America/Anchorage",
  "Hawaiian Standard Time": "Pacific/Honolulu", "Atlantic Standard Time": "America/Halifax", "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin", "Romance Standard Time": "Europe/Paris", "Central Europe Standard Time": "Europe/Budapest",
  "India Standard Time": "Asia/Kolkata", "China Standard Time": "Asia/Shanghai", "Tokyo Standard Time": "Asia/Tokyo", "AUS Eastern Standard Time": "Australia/Sydney",
};

interface Wall {
  y: number;
  m: number;
  d: number;
  h: number;
  min: number;
}

interface When {
  wall: Wall;
  zone: string | null;
  allDay: boolean;
}

const formats = new Map<string, Intl.DateTimeFormat | null>();

function formatFor(zone: string): Intl.DateTimeFormat | null {
  let format = formats.get(zone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
    } catch {
      format = null;
    }
    formats.set(zone, format);
  }
  return format;
}

/** The moment a clock in that zone shows this time. No zone, or one not known, means this computer's own. */
function moment(wall: Wall, zone: string | null): number {
  const format = zone ? formatFor(zone) : null;
  if (!format) return new Date(wall.y, wall.m - 1, wall.d, wall.h, wall.min).getTime();
  const want = Date.UTC(wall.y, wall.m - 1, wall.d, wall.h, wall.min);
  let guess = want;
  for (let pass = 0; pass < 2; pass++) {
    const shown = Object.fromEntries(format.formatToParts(guess).map((part) => [part.type, Number(part.value)]));
    guess += want - Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute);
  }
  return guess;
}

function when(value: string, params: string): When | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})\d{2}(Z)?)?$/.exec(value.trim());
  if (!match) return null;
  const wall = { y: +match[1], m: +match[2], d: +match[3], h: +(match[4] ?? 0), min: +(match[5] ?? 0) };
  const named = /TZID="?([^";:]+)"?/i.exec(params)?.[1];
  return { wall, zone: match[6] ? "UTC" : named ? (WINDOWS_ZONES[named] ?? named) : null, allDay: match[4] === undefined };
}

type Props = Map<string, Array<{ params: string; value: string }>>;

function events(text: string): Props[] {
  const found: Props[] = [];
  let current: Props | null = null;
  let inner = 0;
  for (const line of text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n")) {
    if (line === "BEGIN:VEVENT") current = new Map();
    else if (line === "END:VEVENT") {
      if (current) found.push(current);
      current = null;
    } else if (current && line.startsWith("BEGIN:")) inner++;
    else if (current && line.startsWith("END:")) inner--;
    else if (current && inner === 0) {
      const match = /^([A-Z0-9-]+)((?:;[^;:=]+=[^;:"]*(?:"[^"]*"[^;:"]*)*)*):(.*)$/i.exec(line);
      if (!match) continue;
      const name = match[1].toUpperCase();
      current.set(name, [...(current.get(name) ?? []), { params: match[2], value: match[3] }]);
    }
  }
  return found;
}

const text = (props: Props, name: string): string => visible((props.get(name)?.[0]?.value ?? "").replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1").replace(/\s+/g, " ")).trim().slice(0, 200);

const DAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const utcDay = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d) / 86_400_000;
const fromDay = (day: number): { y: number; m: number; d: number } => {
  const date = new Date(day * 86_400_000);
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
};
const weekdayOf = (day: number): number => (((day + 4) % 7) + 7) % 7;
const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The days of one month that a BYDAY / BYMONTHDAY rule picks. */
function monthDays(y: number, m: number, rule: Map<string, string>, startDay: number): number[] {
  const size = daysInMonth(y, m);
  const byMonthDay = rule.get("BYMONTHDAY")?.split(",").map(Number);
  const byDay = rule.get("BYDAY")?.split(",");
  let days: number[] = [];
  if (byDay) {
    for (const item of byDay) {
      const match = /^([+-]?\d+)?([A-Z]{2})$/.exec(item);
      if (!match) continue;
      const all = [];
      for (let d = 1; d <= size; d++) if (weekdayOf(utcDay(y, m, d)) === DAY_CODES.indexOf(match[2])) all.push(d);
      const nth = Number(match[1] ?? 0);
      days.push(...(nth === 0 ? all : [all[nth > 0 ? nth - 1 : all.length + nth]].filter((d) => d !== undefined)));
    }
    if (byMonthDay) days = days.filter((d) => byMonthDay.includes(d) || byMonthDay.includes(d - size - 1));
  } else days = (byMonthDay ?? [startDay]).map((d) => (d < 0 ? size + d + 1 : d)).filter((d) => d >= 1 && d <= size);
  days.sort((a, b) => a - b);
  const position = rule.get("BYSETPOS")?.split(",").map(Number);
  if (position) days = position.map((p) => days[p > 0 ? p - 1 : days.length + p]).filter((d) => d !== undefined);
  return days;
}

const number = (text: string, most: number): number => {
  const value = Number(text);
  return Number.isInteger(value) && Math.abs(value) <= most ? value : 0;
};

/** What each list in a rule may hold, written one way; anything else comes out empty. */
const LISTS: Array<[string, (item: string) => string]> = [
  ["BYMONTH", (item) => String(number(item, 12) || "")],
  ["BYMONTHDAY", (item) => String(number(item, 31) || "")],
  ["BYSETPOS", (item) => String(number(item, 366) || "")],
  ["BYDAY", (item) => {
    const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item);
    return match && Math.abs(Number(match[1] ?? 0)) <= 53 ? `${Number(match[1] ?? 0) || ""}${match[2]}` : "";
  }],
];

/** Cuts each list to its distinct, possible values, once, so a long one cannot take forever. False when one has none. */
function trimLists(rule: Map<string, string>): boolean {
  return LISTS.every(([name, read]) => {
    const value = rule.get(name);
    if (value === undefined) return true;
    const kept = [...new Set(value.split(",").map(read).filter(Boolean))];
    rule.set(name, kept.join(","));
    return kept.length > 0;
  });
}

/** Working out repeats stops everything else, and a stranger can write the rule, so it is timed: one entry, and all of them. */
const ONE_RULE_MS = 500;
const ALL_RULES_MS = 4000;

/** The start times of a repeating event, in order, up to `until`, or until the clock reaches `giveUp`. */
function* repeats(start: When, ruleText: string, until: number, giveUp: number): Generator<number> {
  const rule = new Map(ruleText.toUpperCase().split(";").map((part) => part.split("=") as [string, string]));
  if (!trimLists(rule)) return;
  const freq = rule.get("FREQ");
  const interval = Math.max(1, Number(rule.get("INTERVAL") ?? 1) || 1);
  const count = Number(rule.get("COUNT") ?? Infinity);
  const last = rule.get("UNTIL");
  const end = last ? when(last, "") : null;
  const stop = Math.min(until, end ? moment(end.allDay ? { ...end.wall, h: 23, min: 59 } : end.wall, end.zone ?? start.zone) : Infinity);
  const { y, m, d } = start.wall;
  const first = utcDay(y, m, d);
  const byDay = rule.get("BYDAY")?.split(",");
  const byMonth = rule.get("BYMONTH")?.split(",").map(Number);
  const weekStart = DAY_CODES.indexOf(rule.get("WKST") ?? "MO");
  let made = 0;
  for (let period = 0; period < 20_000 && made < count && Date.now() < giveUp; period += 1) {
    let days: number[];
    if (freq === "DAILY") {
      const day = first + period * interval;
      days = !byDay || byDay.includes(DAY_CODES[weekdayOf(day)]) ? [day] : [];
    } else if (freq === "WEEKLY") {
      const monday = first - ((weekdayOf(first) - weekStart + 7) % 7) + period * interval * 7;
      days = (byDay ?? [DAY_CODES[weekdayOf(first)]]).map((code) => monday + ((DAY_CODES.indexOf(code) - weekStart + 7) % 7)).sort((a, b) => a - b);
    } else if (freq === "MONTHLY") {
      const month = m - 1 + period * interval;
      const year = y + Math.floor(month / 12);
      days = monthDays(year, (month % 12) + 1, rule, d).map((day) => utcDay(year, (month % 12) + 1, day));
    } else if (freq === "YEARLY") {
      const year = y + period * interval;
      days = (byMonth ?? [m]).flatMap((month) => monthDays(year, month, rule, d).map((day) => utcDay(year, month, day)));
    } else return;
    if ((freq === "DAILY" || freq === "WEEKLY") && byMonth) days = days.filter((day) => byMonth.includes(fromDay(day).m));
    for (const day of days) {
      if (day < first) continue;
      const at = moment({ ...start.wall, ...fromDay(day) }, start.zone);
      if (at > stop || made >= count) return;
      made += 1;
      yield at;
    }
    const reached = freq === "DAILY" ? first + period * interval : freq === "WEEKLY" ? first + (period * interval - 1) * 7 : freq === "MONTHLY" ? first + (period * interval - 1) * 28 : first + (period * interval - 1) * 365;
    if (reached * 86_400_000 > stop + 2 * 86_400_000) return;
  }
}

const DURATION = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?)?$/;

/** Events that touch the time from `from` up to `to` (milliseconds), earliest first. */
export function eventsBetween(ics: string, from: number, to: number): CalendarEvent[] {
  const all = events(ics);
  // A single occurrence that was moved or cancelled replaces the one the rule would give.
  const replaced = new Set<string>();
  for (const props of all) {
    const id = props.get("RECURRENCE-ID")?.[0];
    const at = id ? when(id.value, id.params) : null;
    if (at) replaced.add(`${text(props, "UID")}@${moment(at.wall, at.zone)}`);
  }
  const out: CalendarEvent[] = [];
  const allBy = Date.now() + ALL_RULES_MS;
  for (const props of all) {
    const begins = props.get("DTSTART")?.[0];
    const start = begins ? when(begins.value, begins.params) : null;
    if (!start || text(props, "STATUS").toUpperCase() === "CANCELLED") continue;
    const first = moment(start.wall, start.zone);
    const ends = props.get("DTEND")?.[0];
    const stop = ends ? when(ends.value, ends.params) : null;
    const lasts = DURATION.exec(props.get("DURATION")?.[0]?.value ?? "");
    const length = stop
      ? moment(stop.wall, stop.zone) - first
      : lasts
        ? ((+(lasts[1] ?? 0) * 7 + +(lasts[2] ?? 0)) * 1440 + +(lasts[3] ?? 0) * 60 + +(lasts[4] ?? 0)) * 60_000
        : start.allDay ? 86_400_000 : 0;
    const skipped = new Set((props.get("EXDATE") ?? []).flatMap((line) => line.value.split(",").map((value) => when(value, line.params))).flatMap((at) => (at ? [moment(at.wall, at.zone)] : [])));
    const rule = props.get("RECURRENCE-ID") ? undefined : props.get("RRULE")?.[0]?.value;
    if (rule && Date.now() >= allBy) throw new Error("The calendar has too many repeating entries to read in time, so it was not read.");
    for (const at of rule ? repeats(start, rule, to, Math.min(allBy, Date.now() + ONE_RULE_MS)) : [first]) {
      if (skipped.has(at) || (rule && replaced.has(`${text(props, "UID")}@${at}`))) continue;
      const end = at + length;
      if (at < to && (end > from || at >= from)) out.push({ title: text(props, "SUMMARY") || "(no title)", place: text(props, "LOCATION"), start: at, end, allDay: start.allDay });
      if (out.length >= 200) break;
    }
  }
  return out.sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
}
