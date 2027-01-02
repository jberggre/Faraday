// Sizes that the page's own CSS units get wrong on a phone.
import { useEffect, useState, type CSSProperties } from "react";

const WIDE = "(min-width: 600px)";

/** True from 600px wide up: an unfolded foldable, where the menu stays as a left column. */
export function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  useEffect(() => {
    const query = window.matchMedia(WIDE);
    const change = () => setWide(query.matches);
    change();
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return wide;
}

interface Box {
  top: number;
  height: number;
  keyboard: boolean;
}

function read(): Box | null {
  const view = window.visualViewport;
  if (!view) return null;
  // Zoomed in: leave the page at full height, or the scroll area collapses.
  if (view.scale > 1.01) return null;
  return { top: Math.round(view.offsetTop), height: Math.round(view.height), keyboard: view.scale <= 1.01 && window.innerHeight - view.height > 150 };
}

/** 100dvh does not shrink for the Android keyboard, but the visual viewport does: the shell is sized from it. */
export function useVisualViewport(): { style: CSSProperties | undefined; keyboard: boolean } {
  const [box, setBox] = useState<Box | null>(read);
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const update = () => setBox(read());
    update();
    view.addEventListener("resize", update);
    view.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      view.removeEventListener("resize", update);
      view.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  return { style: box ? { top: box.top, height: box.height } : undefined, keyboard: box?.keyboard ?? false };
}
