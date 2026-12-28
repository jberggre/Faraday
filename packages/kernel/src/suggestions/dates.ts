// Reads a plain date out of one sentence, in code. Only unambiguous forms: 2027-03-05, March 5, 5 March 2027.
// Numbers like 3/4 mean different days in different countries, so they are never guessed.

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH = "(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\\.?";
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";

export const dayText = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** A real calendar day, or null for one such as February 30. */
function real(year: number, month: number, day: number): Date | null {
  const date = new Date(year, month, day);
  return date.getMonth() === month && date.getDate() === day ? date : null;
}

/** The first date in the text, as YYYY-MM-DD, or "" when there is none. A date without a year is the next one from `now`. */
export function firstDate(text: string, now: Date): string {
  const iso = /\b(\d{4})-(\d\d)-(\d\d)\b/.exec(text);
  if (iso) {
    const date = real(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return date ? dayText(date) : "";
  }
  const monthFirst = new RegExp(`\\b${MONTH}\\s+${DAY}(?:,?\\s+(\\d{4}))?\\b`, "i").exec(text);
  const dayFirst = new RegExp(`\\b${DAY}\\s+(?:of\\s+)?${MONTH}(?![a-z])(?:,?\\s+(\\d{4}))?`, "i").exec(text);
  const found = monthFirst ? { month: monthFirst[1], day: monthFirst[2], year: monthFirst[3] } : dayFirst ? { day: dayFirst[1], month: dayFirst[2], year: dayFirst[3] } : null;
  if (!found) return "";
  const month = MONTHS.findIndex((name) => name.startsWith(found.month.toLowerCase().slice(0, 3)));
  let date = real(found.year ? Number(found.year) : now.getFullYear(), month, Number(found.day));
  if (date && !found.year && dayText(date) < dayText(now)) date = real(now.getFullYear() + 1, month, Number(found.day));
  return date ? dayText(date) : "";
}

/** Whole days from `now` to the day, negative when it has passed. */
export function daysUntil(day: string, now: Date): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${dayText(now)}T00:00:00Z`)) / 86_400_000);
}
