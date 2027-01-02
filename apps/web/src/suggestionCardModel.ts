// The words and the order of the Today page's suggestion cards. No React, so tests can import it.

/** The cards in their places: waiting and answered ones together, in the order the daemon keeps. */
export function cardList<W extends { id: string }, A extends { id: string }>(body: { order: string[]; suggestions: W[]; used: A[] }): Array<{ id: string; answered: false; card: W } | { id: string; answered: true; card: A }> {
  type Item = { id: string; answered: false; card: W } | { id: string; answered: true; card: A };
  return body.order.flatMap((id): Item[] => {
    const waiting = body.suggestions.find((s) => s.id === id);
    if (waiting) return [{ id, answered: false as const, card: waiting }];
    const answered = body.used.find((s) => s.id === id);
    return answered ? [{ id, answered: true as const, card: answered }] : [];
  });
}

/** What the button that accepts a finished draft does. */
export const saveLabel = (maker: string): string => (maker === "tidy" ? "Move the files" : maker === "reminder" ? "Set the reminder" : "Save a copy");

export const jobRunning = (status: string): boolean => !["done", "failed", "cancelled"].includes(status);

export function jobWords(status: string): string {
  if (status === "done") return "Finished";
  if (status === "failed") return "Did not finish";
  if (status === "cancelled") return "Stopped";
  return status === "awaiting_approval" ? "Waiting for your approval" : "Running";
}

/** What happened to an answered card, in one line. */
export function answeredWords(card: { status: string; note: string; job?: { status: string } }): string {
  if (card.job) return `${card.note} ${jobWords(card.job.status)}.`;
  if (card.status === "discarded") return "You said no thanks.";
  if (card.status === "never") return "This will not be suggested again.";
  if (card.status === "snoozed") return "Set aside for two weeks.";
  return card.note;
}
