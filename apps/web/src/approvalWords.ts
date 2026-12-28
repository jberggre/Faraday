// What an approval card says, in words a person uses.
const KINDS: Record<string, string> = { read: "Reads", write: "Changes a file", execute: "Runs a command", network: "Goes online", external: "Acts outside Faraday", delete: "Deletes" };
export const kindLabel = (kind: string): string => KINDS[kind] ?? kind;

export function plainSummary(summary: string): string {
  return summary.replace(/: replace (\d+) characters with (\d+)$/, (_all, was: string, now: string) => {
    const change = Number(now) - Number(was);
    return ` (${Math.abs(change) < 40 ? "a small change to its text" : change > 0 ? `adds about ${change} characters` : `removes about ${-change} characters`})`;
  });
}

const STATUS: Record<string, string> = {
  expired: "Expired: nobody answered within 30 minutes, so nothing was done.",
  denied: "You said no, so nothing was done.",
};
export const statusLine = (status: string): string => STATUS[status] ?? status;
