// Two small clocks and a two-tap button.
import { useEffect, useRef, useState } from "react";
import { nowSeconds } from "./phoneTime.ts";

/** The time in seconds, refreshed every second while `active`, for elapsed times on screen. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(nowSeconds);
  useEffect(() => {
    if (!active) return;
    setNow(nowSeconds());
    const every = window.setInterval(() => setNow(nowSeconds()), 1000);
    return () => window.clearInterval(every);
  }, [active]);
  return now;
}

/** A button that must be tapped twice: the first tap arms it for five seconds, the second one does the thing. */
export function useTwoTap(onConfirm: () => void): [boolean, () => void] {
  const [armed, setArmed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const confirm = useRef(onConfirm);
  useEffect(() => {
    confirm.current = onConfirm;
  });
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const tap = () => {
    window.clearTimeout(timer.current);
    if (armed) {
      setArmed(false);
      confirm.current();
      return;
    }
    setArmed(true);
    timer.current = window.setTimeout(() => setArmed(false), 5000);
  };
  return [armed, tap];
}
