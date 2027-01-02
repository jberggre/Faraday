// Reads /phone/state now and whenever the computer says something changed, and runs the phone's requests.
import { useCallback, useEffect, useRef, useState } from "react";
import { apiGet, subscribeEvents } from "../api.ts";
import { forgetKey } from "./device.ts";
import type { Act, PhoneState } from "./phoneTypes.ts";

export function usePhoneState() {
  const [state, setState] = useState<PhoneState | null>(null);
  const [loadProblem, setLoadProblem] = useState("");
  const [problem, setProblem] = useState("");
  const [live, setLive] = useState(true);
  const [tick, setTick] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  const seq = useRef(0);
  // Only a reply older than one already shown is dropped, so a slow link still updates.
  const shown = useRef(0);

  const load = useCallback(async () => {
    const id = ++seq.current;
    try {
      const next = await apiGet<PhoneState>("/phone/state");
      if (id < shown.current) return;
      shown.current = id;
      setState(next);
      setLoadProblem("");
    } catch (error) {
      // A removed phone's key stops working: forget it, and show how to pair again.
      if ((error as { status?: number }).status === 401) return forgetKey();
      if (id < shown.current) return;
      shown.current = id;
      setLoadProblem(error instanceof Error ? error.message : String(error));
    }
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    void load();
    const later = () => {
      if (timer.current) return;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        void load();
      }, 500);
    };
    const stop = subscribeEvents(later, setLive);
    // A phone sleeps and drops its connection, so look again when the screen comes back.
    const seen = () => document.visibilityState === "visible" && later();
    document.addEventListener("visibilitychange", seen);
    const every = window.setInterval(later, 15_000);
    return () => {
      stop();
      window.clearTimeout(timer.current);
      timer.current = undefined;
      document.removeEventListener("visibilitychange", seen);
      window.clearInterval(every);
    };
  }, [load]);

  const act: Act = useCallback(
    async (work) => {
      setProblem("");
      let failed = "";
      try {
        await work();
      } catch (error) {
        failed = error instanceof Error ? error.message : String(error);
        setProblem(failed);
      }
      window.clearTimeout(timer.current);
      timer.current = undefined;
      await load();
      return !failed;
    },
    [load],
  );

  return { state, problem: problem || loadProblem, setProblem, live, tick, act };
}
