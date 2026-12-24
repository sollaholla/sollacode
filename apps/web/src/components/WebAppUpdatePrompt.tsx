import { RefreshCwIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { APP_VERSION } from "../branding";
import { recordWebPageLifecycleEvent } from "../browser/webPageLifecycle";
import { reloadWithFreshAppShell } from "../routes/-rootErrorRecovery.logic";
import {
  extractEnvironmentDescriptorServerVersion,
  readDismissedWebAppUpdateVersion,
  resolveAvailableWebAppUpdate,
  writeDismissedWebAppUpdateVersion,
} from "../routes/-staleClientReload.logic";
import { usePrimaryEnvironment } from "../state/environments";
import { Button } from "./ui/button";

const ENVIRONMENT_DESCRIPTOR_PATH = "/.well-known/t3/environment";
/** Periodic version check while the web app is open and visible. */
const UPDATE_CHECK_INTERVAL_MS = 60_000;
/** Coalesce back-to-back focus/pageshow/visibilitychange resume events. */
const UPDATE_CHECK_MIN_GAP_MS = 3_000;
/** Never hang the user's Update tap waiting on a stalled service worker check. */
const SERVICE_WORKER_UPDATE_TIMEOUT_MS = 600;

function readSessionStorageSafely(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

async function probeOriginServerVersion(signal: AbortSignal): Promise<string | null> {
  if (typeof window === "undefined" || typeof fetch !== "function") return null;
  const origin = window.location?.origin;
  if (!origin || !origin.startsWith("http")) return null;
  const url = new URL(ENVIRONMENT_DESCRIPTOR_PATH, origin);
  const response = await fetch(url.toString(), {
    method: "GET",
    cache: "no-store",
    headers: { "cache-control": "no-cache" },
    signal,
  });
  if (!response.ok) return null;
  const payload: unknown = await response.json();
  return extractEnvironmentDescriptorServerVersion(payload);
}

async function refreshServiceWorkerBeforeReload(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) return;
    await Promise.race([
      registration.update().catch(() => undefined),
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, SERVICE_WORKER_UPDATE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Best effort only; reloadWithFreshAppShell still fetches a fresh app shell.
  }
}

/**
 * Watches for newer Solla Code builds served by this origin — both from the
 * live primary connection and via fresh HTTP checks whenever the browser or
 * installed iOS web app resumes from the background — and prompts the user to
 * update rather than forcing a reload.
 */
export function WebAppUpdatePrompt() {
  const primaryEnvironment = usePrimaryEnvironment();
  const liveServerVersion = primaryEnvironment?.serverConfig?.environment.serverVersion ?? null;
  const [probedServerVersion, setProbedServerVersion] = useState<string | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(() =>
    readDismissedWebAppUpdateVersion(readSessionStorageSafely()),
  );
  const [updating, setUpdating] = useState(false);
  const lastProbeAtRef = useRef(0);
  const inFlightControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || window.desktopBridge !== undefined) return;
    let disposed = false;

    const checkForUpdate = (force = false) => {
      if (disposed) return;
      if (!force && typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      const now = Date.now();
      if (!force && now - lastProbeAtRef.current < UPDATE_CHECK_MIN_GAP_MS) {
        return;
      }
      lastProbeAtRef.current = now;
      inFlightControllerRef.current?.abort();
      const controller = new AbortController();
      inFlightControllerRef.current = controller;

      void probeOriginServerVersion(controller.signal)
        .then((version) => {
          if (disposed || controller.signal.aborted || version === null) return;
          setProbedServerVersion(version);
        })
        .catch(() => {
          // Offline or restarting server — next resume or interval checks again.
        })
        .finally(() => {
          if (inFlightControllerRef.current === controller) {
            inFlightControllerRef.current = null;
          }
        });
    };

    const handleResume = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      checkForUpdate(false);
    };

    const handlePageShow = () => {
      checkForUpdate(true);
    };

    checkForUpdate(true);
    const interval = window.setInterval(() => checkForUpdate(false), UPDATE_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", handleResume);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("focus", handleResume);
    window.addEventListener("online", handleResume);
    return () => {
      disposed = true;
      inFlightControllerRef.current?.abort();
      inFlightControllerRef.current = null;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", handleResume);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("focus", handleResume);
      window.removeEventListener("online", handleResume);
    };
  }, []);

  const availableVersion = resolveAvailableWebAppUpdate({
    clientVersion: APP_VERSION,
    serverVersions: [liveServerVersion, probedServerVersion],
    desktopBridgeAvailable: typeof window !== "undefined" && window.desktopBridge !== undefined,
    dismissedVersion,
  });

  const handleUpdateNow = useCallback(() => {
    if (updating) return;
    setUpdating(true);
    void refreshServiceWorkerBeforeReload().finally(() => {
      recordWebPageLifecycleEvent("reload-update-accepted");
      reloadWithFreshAppShell(window.location, Date.now());
    });
  }, [updating]);

  const handleDismiss = useCallback(() => {
    if (!availableVersion) return;
    writeDismissedWebAppUpdateVersion(readSessionStorageSafely(), availableVersion);
    setDismissedVersion(availableVersion);
  }, [availableVersion]);

  if (availableVersion === null) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="web-app-update-prompt"
      className="pointer-events-none fixed inset-x-0 top-[max(0.75rem,env(safe-area-inset-top))] z-50 flex justify-center px-3"
    >
      <div className="pointer-events-auto flex w-full max-w-md items-center gap-2.5 rounded-xl border border-border bg-card/95 px-3 py-2.5 shadow-lg backdrop-blur-md">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
          <RefreshCwIcon
            aria-hidden="true"
            className={updating ? "size-3.5 animate-spin" : "size-3.5"}
          />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-foreground">Update available</p>
          <p className="truncate text-caption text-muted-foreground">
            Solla Code v{availableVersion} is ready.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button type="button" size="xs" disabled={updating} onClick={handleUpdateNow}>
            {updating ? "Updating…" : "Update"}
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={updating}
            aria-label="Dismiss update prompt"
            onClick={handleDismiss}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}
