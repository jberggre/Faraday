// The Today screen on a paired phone: the brief and the waiting cards, and "not now" and "no thanks" for a card.
// Cards go without their facts, sources and drafts, and any file path in their words is taken out.
import type { FaradayService } from "@faraday/kernel";
import { routeSuggestions, waitingSuggestions } from "./suggestionRoutes.ts";

// A path from a root, a home or a drive, or a longer relative one.
const PATH = /(?<![^\s"'`(=[])(?:(?:~|\.{1,2}|[A-Za-z]:)?[\\/][^\s"'`)\]]+|[^\s"'`/\\:]+(?:[\\/][^\s"'`/\\]+){2,})/g;

// "file:///home/..." and "path:/home/..." start their path right after a colon.
const noPaths = (value: string): string => value.replace(/\b(?:file|path):(?=[\\/~])/gi, "").replace(PATH, "a file");

export function phoneToday(service: FaradayService) {
  const brief = service.ops.brief();
  return {
    brief: { generatedAt: brief.generatedAt, lines: brief.lines.map(({ label, text }) => ({ label, text: noPaths(text) })) },
    suggestions: waitingSuggestions(service).map((card) => ({
      id: card.id,
      title: noPaths(card.title),
      why: noPaths(card.why),
      offer: noPaths(card.offer),
      status: card.status,
      // A note can be an error message. A path in one may have spaces, so such a note is not sent in part.
      note: noPaths(card.note) === card.note ? card.note : "Open this card on your computer to see what happened.",
    })),
  };
}

/** The desktop's own "later" and "no thanks". Only whether it worked goes back, not the card. */
export async function phoneAnswer(service: FaradayService, id: string, action: "later" | "discard"): Promise<{ status: number; body: unknown }> {
  const out = await routeSuggestions(service, "POST", ["api", "suggestions", id, action], {});
  const body = out?.body as { ok?: boolean; error?: string } | undefined;
  if (out?.status === 200) return { status: 200, body: { ok: true } };
  return { status: out?.status ?? 404, body: { ok: false, error: noPaths(body?.error ?? "That did not work.") } };
}
