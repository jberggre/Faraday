import { useId, useRef, type ReactNode } from "react";
import { useDialog } from "./useDialog.ts";

/** A bottom sheet over the screen. Closes on Escape and on a tap outside it; focus moves in and comes back. */
export function PhoneSheet({ title, sub, onClose, children }: { title: string; sub?: string; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialog(box, true, onClose);
  return (
    <div
      className="ph-sheet-scrim"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={box} className="ph-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="ph-sheet-handle" aria-hidden="true" />
        <div className="ph-sheet-head">
          <h2 id={titleId} className="ph-sheet-title">
            {title}
          </h2>
          {sub && <p className="ph-muted">{sub}</p>}
        </div>
        {children}
      </div>
    </div>
  );
}
