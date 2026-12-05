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
const MAX_CHECKPOINT_LENGTH = 2_048;
const decodeCheckpoint = Schema.decodeUnknownSync(Schema.fromJsonString(WebPageCheckpoint));

type HistoryNavigation = EventTarget & {
  readonly currentEntry: { readonly index: number } | null;
};

let recordCurrentPage: ((event: WebPageLifecycleEvent) => void) | undefined;

export function recordWebPageLifecycleEvent(event: WebPageLifecycleEvent): void {
  recordCurrentPage?.(event);
}

function readCheckpoint(getStorage: () => Storage): WebPageCheckpoint | null {
  try {
    const raw = getStorage().getItem(STORAGE_KEY);
    return raw && raw.length <= MAX_CHECKPOINT_LENGTH ? decodeCheckpoint(raw) : null;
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
  const historyNavigation = (target as Window & { navigation?: HistoryNavigation }).navigation;
  const events: Array<WebPageCheckpoint["events"][number]> = [];
  const elapsedMs = () => Math.max(0, Date.now() - startedAt);
  const page: WebPageCheckpoint = {
    version,
    startedAt,
    navigationApi: historyNavigation !== undefined,
    events,
  };
  const append = (event: WebPageCheckpoint["events"][number]) => {
    events.push(event);
    if (events.length > WEB_PAGE_LIFECYCLE_MAX_EVENTS) events.shift();
    const serialized = JSON.stringify(page);
    writeCheckpoint(getSessionStorage, serialized);
    if (standalone) writeCheckpoint(getLocalStorage, serialized);
  };
  let splashDismissed = false;
  const record = (kind: WebPageLifecycleEvent) => {
    if (kind === "splash-dismissed") {
      if (splashDismissed) return;
      splashDismissed = true;
    }
    if (events.at(-1)?.kind === kind) return;
    append({ kind, elapsedMs: elapsedMs() });
  };
  recordCurrentPage = record;

  const onVisibility = () => record(document.visibilityState === "hidden" ? "hidden" : "visible");
  const onPageHide = (event: PageTransitionEvent) => {
    record(event.persisted ? "cached" : "pagehide");
    void sendReport(JSON.stringify({ ...baseReport, phase: "departure" }));
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    record("restored");
    void sendReport(JSON.stringify({ ...baseReport, phase: "cache-restore" }));
  };
  const onPopState = () => record("history-popstate");
  const onNavigate = (event: Event) => {
    const { navigationType, userInitiated, destination } = event as Event & {
      readonly navigationType?: string;
      readonly userInitiated?: boolean;
      readonly destination?: { readonly index: number; readonly sameDocument: boolean };
    };
    if (
      navigationType !== "traverse" ||
      typeof userInitiated !== "boolean" ||
      typeof destination?.sameDocument !== "boolean"
    )
      return;
    const from = historyNavigation?.currentEntry?.index ?? -1;
    const to = destination.index;
    const direction =
      !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from === to
        ? "unknown"
        : to < from
          ? "back"
          : "forward";
    append({
      kind: "history-traverse",
      elapsedMs: elapsedMs(),
      userInitiated,
      sameDocument: destination.sameDocument,
      direction,
    });
  };
  const onModuleError = () => record("module-error");
  const onScriptError = (event: Event) => {
    const tagName = (event.target as Element | null)?.tagName;
    if ("message" in event) {
      const message = typeof event.message === "string" ? event.message : "";
      // Safari dispatches benign ResizeObserver loop notifications as window
      // error events; ignore them so `script-error` reflects real runtime bugs.
      if (message.startsWith("ResizeObserver loop")) return;
      record("script-error");
      return;
    }
    if (tagName === "SCRIPT") record("script-error");
  };
  const onRejection = () => record("unhandled-rejection");
  const onOffline = () => record("offline");

  onVisibility();
  if (!navigator.onLine) onOffline();

  const baseReport = {
    page,
    previous: null,
    previousStorage: "none",
    navigation: navigationKind(target),
    standalone,
    discarded: (document as Document & { wasDiscarded?: boolean }).wasDiscarded ?? null,
    recoveryMarker: hasDynamicImportRecoveryQuery(target.location.href),
  } satisfies WebPageLifecycleReport;
  const startupBody = JSON.stringify({
    ...baseReport,
    phase: "startup",
    previous,
    previousStorage: session ? "session" : previous ? "standalone" : "none",
  } satisfies WebPageLifecycleReport);

  const sendReport = (body: string) => {
    if (!navigator.onLine) return Promise.resolve(false);
    return target
      .fetch(WEB_PAGE_LIFECYCLE_PATH, {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        referrerPolicy: "no-referrer",
      })
      .then((response) => response.ok)
      .catch(() => false);
  };
  let attempts = 0;
  let sent = false;
  const reportStartup = () => {
    if (sent || attempts >= 2 || !navigator.onLine) return;
    attempts += 1;
    void sendReport(startupBody).then((ok) => {
      if (ok) sent = true;
    });
  };
  const onOnline = () => {
    record("online");
    reportStartup();
  };

  document.addEventListener("visibilitychange", onVisibility);
  target.addEventListener("pagehide", onPageHide);
  target.addEventListener("pageshow", onPageShow);
  target.addEventListener("popstate", onPopState);
  historyNavigation?.addEventListener("navigate", onNavigate);
  target.addEventListener("vite:preloadError", onModuleError);
  target.addEventListener("error", onScriptError, true);
  target.addEventListener("unhandledrejection", onRejection);
  target.addEventListener("offline", onOffline);
  target.addEventListener("online", onOnline);
  reportStartup();

  return () => {
    if (recordCurrentPage === record) recordCurrentPage = undefined;
    document.removeEventListener("visibilitychange", onVisibility);
    target.removeEventListener("pagehide", onPageHide);
    target.removeEventListener("pageshow", onPageShow);
    target.removeEventListener("popstate", onPopState);
    historyNavigation?.removeEventListener("navigate", onNavigate);
    target.removeEventListener("vite:preloadError", onModuleError);
    target.removeEventListener("error", onScriptError, true);
    target.removeEventListener("unhandledrejection", onRejection);
    target.removeEventListener("offline", onOffline);
    target.removeEventListener("online", onOnline);
  };
}
