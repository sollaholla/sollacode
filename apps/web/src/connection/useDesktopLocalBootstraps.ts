import type { DesktopEnvironmentBootstrap } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import {
  onDesktopLocalBootstrapsChanged,
  readDesktopSecondaryBootstrapsAsync,
} from "./desktopLocal";

const PENDING_BOOTSTRAP_RECHECK_MS = 2_000;
const EMPTY_BOOTSTRAPS: ReadonlyArray<DesktopEnvironmentBootstrap> = [];

/**
 * Reactively track the desktop's secondary local backends (e.g. a parallel WSL
 * backend) without blocking `sendSync` IPC polling.
 *
 * - In plain web browsers (`window.desktopBridge === undefined`), returns an
 *   empty array and schedules zero timers.
 * - In Electron desktop, reads asynchronously via `ipcRenderer.invoke` on mount,
 *   window focus/visibility, and WSL topology change notifications.
 * - Only runs a bounded async recheck while a secondary backend is actively
 *   mid-boot (`httpBaseUrl === null`), clearing the timer once steady-state.
 */
export function useDesktopLocalBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  const [bootstraps, setBootstraps] =
    useState<ReadonlyArray<DesktopEnvironmentBootstrap>>(EMPTY_BOOTSTRAPS);

  const hasPendingBootstrap = bootstraps.some((entry) => entry.httpBaseUrl === null);

  useEffect(() => {
    if (typeof window === "undefined" || window.desktopBridge === undefined) {
      return;
    }

    let disposed = false;
    let inFlight = false;
    const refresh = () => {
      if (disposed || inFlight) return;
      inFlight = true;
      void readDesktopSecondaryBootstrapsAsync()
        .then((next) => {
          if (disposed) return;
          setBootstraps((previous) => (sameBootstraps(previous, next) ? previous : next));
        })
        .finally(() => {
          inFlight = false;
        });
    };

    refresh();
    const unsubscribe = onDesktopLocalBootstrapsChanged(refresh);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      disposed = true;
      unsubscribe();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    if (
      !hasPendingBootstrap ||
      typeof window === "undefined" ||
      window.desktopBridge === undefined
    ) {
      return;
    }
    let disposed = false;
    const interval = window.setInterval(() => {
      void readDesktopSecondaryBootstrapsAsync().then((next) => {
        if (disposed) return;
        setBootstraps((previous) => (sameBootstraps(previous, next) ? previous : next));
      });
    }, PENDING_BOOTSTRAP_RECHECK_MS);
    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, [hasPendingBootstrap]);

  return bootstraps;
}

function sameBootstraps(
  previous: ReadonlyArray<DesktopEnvironmentBootstrap>,
  next: ReadonlyArray<DesktopEnvironmentBootstrap>,
): boolean {
  return (
    previous.length === next.length &&
    previous.every((entry, index) => {
      const other = next[index]!;
      return (
        entry.id === other.id &&
        entry.label === other.label &&
        entry.runningDistro === other.runningDistro &&
        entry.httpBaseUrl === other.httpBaseUrl &&
        entry.wsBaseUrl === other.wsBaseUrl &&
        entry.bootstrapToken === other.bootstrapToken
      );
    })
  );
}
