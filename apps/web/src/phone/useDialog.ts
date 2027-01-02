// What a menu or a sheet on the phone must do: take focus when it opens, keep Tab inside, close on Escape, and give focus back.
import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

export function useDialog(box: RefObject<HTMLElement | null>, active: boolean, onClose: () => void): void {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const node = box.current;
    if (!active || !node) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const items = (): HTMLElement[] => Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((item) => item.getClientRects().length > 0);
    (items()[0] ?? node).focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close.current();
        return;
      }
      if (event.key !== "Tab") return;
      const list = items();
      if (list.length === 0) {
        event.preventDefault();
        node.focus();
        return;
      }
      const first = list[0] as HTMLElement;
      const last = list[list.length - 1] as HTMLElement;
      const here = document.activeElement;
      const outside = !(here instanceof Node) || !node.contains(here);
      if (event.shiftKey && (here === first || outside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (here === last || outside)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const now = document.activeElement;
      if (!now || now === document.body || now === document.documentElement || node.contains(now)) before?.focus();
    };
  }, [active, box]);
}
