// The Android back button. Each open layer (menu or sheet) and Settings takes one history entry, so that Back closes it
// instead of leaving the page. `depth` is how many of them are open now; `onBack` closes the top one.
import { useEffect, useRef } from "react";

export function useBackStack(depth: number, onBack: () => void): void {
  const pushed = useRef(0);
  const skip = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const back = useRef(onBack);
  useEffect(() => {
    back.current = onBack;
  });

  useEffect(() => {
    const pop = () => {
      // Our own history.go() below also lands here once: that one is not the person pressing Back.
      if (skip.current) {
        skip.current = false;
        window.clearTimeout(timer.current);
        timer.current = undefined;
        return;
      }
      if (pushed.current > 0) {
        pushed.current -= 1;
        back.current();
      }
    };
    window.addEventListener("popstate", pop);
    return () => {
      window.removeEventListener("popstate", pop);
      window.clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, []);

  useEffect(() => {
    while (pushed.current < depth) {
      pushed.current += 1;
      window.history.pushState({ phone: pushed.current }, "");
    }
    const extra = pushed.current - depth;
    if (extra > 0) {
      // Closed some other way (a tap, Escape): take our entries off the history again.
      pushed.current = depth;
      skip.current = true;
      window.clearTimeout(timer.current);
      window.history.go(-extra);
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        skip.current = false;
      }, 500);
    }
  }, [depth]);
}
