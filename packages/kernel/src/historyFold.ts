// Fits a chat's history into its share of the window. The cut between summarized and whole messages stays where it
// was until the chat has outgrown it, and then moves a long way. A model keeps what it has read and reads again from
// the first difference, so a cut that moved every turn would make it read the whole chat every turn.

import { SUMMARY_HEADING, summarizeEarlier } from "./chatSummary.ts";
import type { HistoryItem } from "./context.ts";

/** Room kept free for the new message and the facts that go with it, so that their size does not move the cut. */
const MESSAGE_ROOM = 1500;
/** Once the cut has to move, the history is brought down to this share of its room. */
const TARGET = 0.6;

export interface FoldOptions {
  /** Tokens the whole request may take. */
  budget: number;
  /** What comes before the history in every turn. */
  fixed: number;
  /** What this turn sends beside the history. */
  now: number;
  count(text: string): number;
  /** How many messages were summarized last turn. */
  before: number;
}

export interface Folded {
  history: HistoryItem[];
  historyTokens: number;
  summarized: number;
  /** Messages left out this turn and covered by the summary. */
  dropped: number;
}

export function foldHistory(all: HistoryItem[], options: FoldOptions): Folded {
  const { count } = options;
  const room = Math.max(1000, options.budget - options.fixed - Math.min(MESSAGE_ROOM, Math.floor(options.budget * 0.1)) - 500);
  const size = (item: HistoryItem): number => count(item.content) + 4;
  const sizes = all.map(size);
  const summaryChars = Math.max(600, Math.min(8000, Math.floor(room * 4 * 0.2)));

  const cutAt = (summarized: number, limit: number): Folded => {
    const old = all.slice(0, summarized);
    if (old.length === 0) return { history: [...all], historyTokens: sizes.reduce((a, b) => a + b, 0), summarized: 0, dropped: 0 };
    const summary: HistoryItem = { role: "assistant", content: summarizeEarlier(old, summaryChars) };
    let used = size(summary) + sizes.slice(summarized).reduce((a, b) => a + b, 0);
    // A message with an attached file stays whole while there is room, the newest first.
    const kept = new Set<number>();
    for (let i = summarized - 1; i >= 0; i--) {
      if (all[i]!.pinned && used + sizes[i]! <= limit) {
        kept.add(i);
        used += sizes[i]!;
      }
    }
    return { history: [summary, ...old.filter((_, i) => kept.has(i)), ...all.slice(summarized)], historyTokens: used, summarized, dropped: summarized - kept.size };
  };

  // A request much larger than usual leaves less for the history.
  const limit = Math.max(1000, Math.min(room, options.budget - options.now));
  const before = Math.max(0, Math.min(options.before, all.length));
  const unchanged = cutAt(before, limit);
  if (unchanged.historyTokens <= limit) return unchanged;

  const target = Math.floor(limit * TARGET);
  const reserve = Math.ceil(summaryChars / 4);
  let cut = before;
  let rest = sizes.slice(cut).reduce((a, b) => a + b, 0);
  // The last exchange stays whole.
  while (cut < all.length - 2 && rest + reserve > target) rest -= sizes[cut++]!;
  // Whole exchanges: what is kept starts with the owner's message.
  while (cut < all.length && all[cut]!.role !== "user") cut++;
  let folded = cutAt(cut, limit);
  while (folded.historyTokens > limit && folded.summarized < all.length) folded = cutAt(folded.summarized + 1, limit);
  if (folded.historyTokens <= limit) return folded;
  // Not even the summary fits beside this request: send what there is room for.
  const summary = folded.history[0]!;
  return { ...folded, history: [{ ...summary, content: summary.content.slice(0, Math.max(SUMMARY_HEADING.length, limit * 3)) }], historyTokens: limit };
}
