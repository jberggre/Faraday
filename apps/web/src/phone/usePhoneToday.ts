// Reads GET /phone/today for the Today screen. The route may not exist yet: on 403 or 404 it is left alone for good,
// and Today shows only what /phone/state knows.
import { useEffect, useRef, useState } from "react";
import { apiGet } from "../api.ts";
import type { TodayData } from "./phoneTypes.ts";

export function usePhoneToday(tick: number, active: boolean): [TodayData | null, () => void] {
  const [today, setToday] = useState<TodayData | null>(null);
  const [again, setAgain] = useState(0);
  const missing = useRef(false);

  useEffect(() => {
    if (!active || missing.current) return;
    let stale = false;
    apiGet<Partial<TodayData>>("/phone/today").then(
      (data) => {
        if (stale) return;
        setToday({
          brief: { generatedAt: data.brief?.generatedAt ?? 0, lines: data.brief?.lines ?? [] },
          suggestions: data.suggestions ?? [],
        });
      },
      (error: unknown) => {
        const status = (error as { status?: number }).status;
        if (status === 403 || status === 404) {
          // 403 can also mean phone access is off for the moment, so only 404 stops asking.
          if (status === 404) missing.current = true;
          if (!stale) setToday(null);
        }
        // Any other failure keeps what is shown; the next change asks again.
      },
    );
    return () => {
      stale = true;
    };
  }, [active, tick, again]);

  return [today, () => setAgain((n) => n + 1)];
}
