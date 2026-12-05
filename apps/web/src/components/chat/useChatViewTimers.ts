import { useEffect, useState } from "react";
import {
  isStartupAutoResumeStalled,
  STARTUP_AUTO_RESUME_STALL_MS,
} from "../StartupResumeCoordinator.logic";

/**
 * Tracks whether a local startup auto-resume marker has crossed its 90s stall
 * deadline using a single deadline `setTimeout` instead of a 5s polling interval,
 * avoiding repeated parent re-renders across the chat tree.
 */
export function useStartupAutoResumeStalled(startedAt: string | null): boolean {
  const [stalled, setStalled] = useState(() =>
    startedAt !== null ? isStartupAutoResumeStalled({ startedAt, nowMs: Date.now() }) : false,
  );

  useEffect(() => {
    if (startedAt === null) {
      setStalled(false);
      return;
    }
    const nowMs = Date.now();
    if (isStartupAutoResumeStalled({ startedAt, nowMs })) {
      setStalled(true);
      return;
    }
    setStalled(false);
    const startedMs = Date.parse(startedAt);
    if (Number.isNaN(startedMs)) return;
    const remainingMs = Math.max(1, startedMs + STARTUP_AUTO_RESUME_STALL_MS - nowMs + 1);
    const timer = setTimeout(() => {
      setStalled(true);
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [startedAt]);

  return stalled;
}
