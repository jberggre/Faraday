// Turns a failed chat send into the plain-words notice shown next to the message box. Pure, no React, so tests can import it.

export const BENCH_NOTICE = "A model test is running, so chats are waiting. You can wait for it to finish, or cancel it in Settings, then Models.";

/** The daemon's answer when only the Demo model could reply. Matches noModelMessage in packages/kernel/src/models.ts. */
export function isNoModelError(notice: string | null | undefined): boolean {
  return /^(No AI model is ready to answer\.|Not sent: \S+ does not run on this computer)/.test(notice ?? "");
}

/** A run that used all its steps. Matches stepLimitError in packages/kernel/src/stepLimit.ts. */
export function isStepLimit(error: string): boolean {
  return error.startsWith("Step limit reached (");
}

const FALLBACK_NOTICE = "Your message was not sent. Try again.";

/** Map a server error from a failed send to the sentence the person sees. */
export function plainSendError(message: string): string {
  if (/model benchmark is running/i.test(message)) return BENCH_NOTICE;
  const trimmed = message.trim();
  return trimmed || FALLBACK_NOTICE;
}
