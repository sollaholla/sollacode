import {
  WEB_PAGE_LIFECYCLE_MAX_EVENTS,
  WEB_PAGE_LIFECYCLE_PATH,
  WebPageCheckpoint,
  type WebPageLifecycleEvent,
  type WebPageLifecycleReport,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { hasDynamicImportRecoveryQuery } from "../routes/-rootErrorRecovery.logic";

const STORAGE_KEY = "solla:web-page-lifecycle:v1";
const decodeCheckpoint = Schema.decodeUnknownSync(Schema.fromJsonString(WebPageCheckpoint));

let recordCurrentPage: ((event: WebPageLifecycleEvent) => void) | undefined;

export function recordWebPageLifecycleEvent(event: WebPageLifecycleEvent): void {
  recordCurrentPage?.(event);
}

function readCheckpoint(getStorage: () => Storage): WebPageCheckpoint | null {
  try {
    const raw = getStorage().getItem(STORAGE_KEY);
    return raw && raw.length <= 1_500 ? decodeCheckpoint(raw) : null;
  } catch {
    return null;
  }
}

function writeCheckpoint(getStorage: () => Storage, serialized: string): void {
  try {
    getStorage().setItem(STORAGE_KEY, serialized);
  } catch {
    // Storage can be disabled or cleared by the browser.
  }
}

function navigationKind(target: Window): WebPageLifecycleReport["navigation"] {
  const entry = target.performance.getEntriesByType?.("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  return entry?.type ?? "unknown";
}

/** Records the preceding document even when WebKit sends no departure event. */
export function installWebPageLifecycle(target: Window, version: string): () => void {
  const { document, navigator } = target;
  const isIOS =
    /\b(?:iPhone|iPad|iPod)\b/u.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIOS || !/^https?:$/u.test(target.location.protocol)) return () => {};

  const isHomeScreen = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const standalone = isHomeScreen || target.matchMedia("(display-mode: standalone)").matches;
  const getSessionStorage = () => target.sessionStorage;
  const getLocalStorage = () => target.localStorage;
  const session = readCheckpoint(getSessionStorage);
  // A Home Screen web app has its own origin storage. Ordinary Safari tabs
  // only use their own session so another tab can't become the previous page.
  const previous = session ?? (standalone ? readCheckpoint(getLocalStorage) : null);
  const startedAt = Date.now();
  const events: Array<WebPageCheckpoint["events"][number]> = [];
  let splashDismissed = false;
  const record = (kind: WebPageLifecycleEvent) => {
    if (kind === "splash-dismissed") {
      if (splashDismissed) return;
      splashDismissed = true;
    }
    if (events.at(-1)?.kind === kind) return;
    events.push({ kind, elapsedMs: Math.max(0, Date.now() - startedAt) });
    if (events.length > WEB_PAGE_LIFECYCLE_MAX_EVENTS) events.shift();
    const serialized = JSON.stringify({ version, startedAt, events });
    writeCheckpoint(getSessionStorage, serialized);
    if (standalone) writeCheckpoint(getLocalStorage, serialized);
  };
  recordCurrentPage = record;

  const onVisibility = () => record(document.visibilityState === "hidden" ? "hidden" : "visible");
  const onPageHide = (event: PageTransitionEvent) =>
    record(event.persisted ? "cached" : "pagehide");
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) record("restored");
  };
  const onModuleError = () => record("module-error");
  const onScriptError = (event: Event) => {
    const tagName = (event.target as Element | null)?.tagName;
    if ("message" in event || tagName === "SCRIPT") record("script-error");
  };
  const onRejection = () => record("unhandled-rejection");
  const onOffline = () => record("offline");

  onVisibility();
  if (!navigator.onLine) onOffline();

  const body = JSON.stringify({
    page: { version, startedAt, events },
    previous,
    previousStorage: session ? "session" : previous ? "standalone" : "none",
    navigation: navigationKind(target),
    standalone,
    discarded: (document as Document & { wasDiscarded?: boolean }).wasDiscarded ?? null,
    recoveryMarker: hasDynamicImportRecoveryQuery(target.location.href),
  } satisfies WebPageLifecycleReport);

  let attempts = 0;
  let sent = false;
  const report = () => {
    if (sent || attempts >= 2 || !navigator.onLine) return;
    attempts += 1;
    void target
      .fetch(WEB_PAGE_LIFECYCLE_PATH, {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        referrerPolicy: "no-referrer",
      })
      .then((response) => {
        sent = response.ok;
      })
      .catch(() => {});
  };
  const onOnline = () => {
    record("online");
    report();
  };

  document.addEventListener("visibilitychange", onVisibility);
  target.addEventListener("pagehide", onPageHide);
  target.addEventListener("pageshow", onPageShow);
  target.addEventListener("vite:preloadError", onModuleError);
  target.addEventListener("error", onScriptError, true);
  target.addEventListener("unhandledrejection", onRejection);
  target.addEventListener("offline", onOffline);
  target.addEventListener("online", onOnline);
  report();

  return () => {
    if (recordCurrentPage === record) recordCurrentPage = undefined;
    document.removeEventListener("visibilitychange", onVisibility);
    target.removeEventListener("pagehide", onPageHide);
    target.removeEventListener("pageshow", onPageShow);
    target.removeEventListener("vite:preloadError", onModuleError);
    target.removeEventListener("error", onScriptError, true);
    target.removeEventListener("unhandledrejection", onRejection);
    target.removeEventListener("offline", onOffline);
    target.removeEventListener("online", onOnline);
  };
}
