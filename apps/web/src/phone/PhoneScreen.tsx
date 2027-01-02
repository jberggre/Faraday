import type { ReactNode } from "react";

/** The scrolling page of one screen. It sits between the top bar and the box or bottom row, so nothing hides behind them. */
export function PhoneScreen({ label, children }: { label: string; children: ReactNode }) {
  return (
    <main className="ph-scroll" aria-label={label}>
      <div className="ph-inner">{children}</div>
    </main>
  );
}
