import {
  WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
  WEB_PAGE_LIFECYCLE_MAX_EVENTS,
  WEB_PAGE_LIFECYCLE_PATH,
  WEB_PAGE_MAX_STALL_MS,
  WEB_PAGE_MAX_STALLS,
  WEB_PAGE_MAX_VISIBLE_MODALS,
  WebPageCheckpoint,
  WebPageErrorKind,
  type WebPageLifecycleEvent,
  type WebPageMemorySample,
  type WebPageLifecycleReport,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { hasDynamicImportRecoveryQuery } from "../routes/-rootErrorRecovery.logic";
import { errorField, routeTemplate, webPageErrorDiagnostic } from "./webPageErrorDiagnostic";

const STORAGE_KEY = "solla:web-page-lifecycle:v1";
const MAX_CHECKPOINT_LENGTH = 2_048;
const MAX_ERROR_REPORTS = 3;
const STALL_SAMPLE_MS = 1_000;
const STALL_THRESHOLD_MS = 1_500;
const SEVERE_STALL_MS = 5_000;
const MAX_STALL_REPORTS = 3;
const decodeCheckpoint = Schema.decodeUnknownSync(Schema.fromJsonString(WebPageCheckpoint));
const isErrorKind = Schema.is(WebPageErrorKind);

type HistoryNavigation = EventTarget & {
  readonly currentEntry: { readonly index: number } | null;
};

let recordCurrentPage: ((event: WebPageLifecycleEvent, error?: unknown) => void) | undefined;

/** What the chat on screen holds; carried on every memory sample until the next chat opens. */
let openThreadLoad: { readonly messages: number; readonly activities: number } | null = null;

export function recordWebPageLifecycleEvent(event: WebPageLifecycleEvent, error?: unknown): void {
  if (event === "thread-open") openThreadLoad = null;
  recordCurrentPage?.(event, error);
}

/** A chat finished its first load: remember its size, then record the event. */
export function recordWebPageThreadReady(load: {
  readonly messages: number;
  readonly activities: number;
}): void {
  openThreadLoad = { messages: load.messages, activities: load.activities };
  recordCurrentPage?.("thread-ready");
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

const MEMORY_SAMPLE_INTERVAL_MS = 15_000;

function hasScrollLock(element: HTMLElement): boolean {
  // The normal app stylesheet hides body overflow. On iOS Base UI instead
  // writes inline overflow on the scroll container without setting a marker.
  const overflow = element.style.overflowY || element.style.overflow;
  return (
    element.hasAttribute("data-base-ui-scroll-locked") ||
    overflow === "hidden" ||
    overflow === "clip"
  );
}

function sampleInteraction(target: Window): NonNullable<WebPageCheckpoint["departureInteraction"]> {
  const { document } = target;
  const { documentElement: html, body } = document;
  const root = document.getElementById("root");
  let visibleModals = 0;
  for (const dialog of document.querySelectorAll<HTMLElement>(
    '[role="dialog"][aria-modal="true"]',
  )) {
    if (
      dialog.hidden ||
      dialog.dataset.controlledOpen === "false" ||
      (dialog.dataset.controlledOpen !== "true" && dialog.hasAttribute("data-closed"))
    )
      continue;
    const style = target.getComputedStyle(dialog);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      dialog.getBoundingClientRect().width <= 0
    )
      continue;
    if (++visibleModals === WEB_PAGE_MAX_VISIBLE_MODALS) break;
  }
  return {
    route: routeTemplate(target.location.pathname),
    rootInert: root?.inert === true || root?.hasAttribute("inert") === true,
    rootAriaHidden: root?.getAttribute("aria-hidden") === "true",
    visibleModals,
    htmlScrollLocked: hasScrollLock(html),
    bodyScrollLocked: !!body && hasScrollLock(body),
    htmlPointerBlocked: target.getComputedStyle(html).pointerEvents === "none",
    bodyPointerBlocked: !!body && target.getComputedStyle(body).pointerEvents === "none",
  };
}

/** Counts loaded images, their decoded pixels and the DOM size. O(images), no layout. */
export function sampleWebPageMemory(document: Document, elapsedMs: number): WebPageMemorySample {
  let images = 0;
  let pixels = 0;
  const all = document.getElementsByTagName("img");
  for (let index = 0; index < all.length; index += 1) {
    const image = all[index]!;
    if (!image.complete || image.naturalWidth === 0) continue;
    images += 1;
    pixels += image.naturalWidth * image.naturalHeight;
  }
  return {
    elapsedMs,
    images,
    decodedMegapixels: Math.round(pixels / 100_000) / 10,
    domNodes: document.getElementsByTagName("*").length,
    ...(openThreadLoad === null
      ? {}
      : { threadMessages: openThreadLoad.messages, threadActivities: openThreadLoad.activities }),
  };
}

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
  const page: { -readonly [Key in keyof WebPageCheckpoint]: WebPageCheckpoint[Key] } = {
    version,
    startedAt,
    navigationApi: historyNavigation !== undefined,
    events,
  };
  const baseReport = {
    page,
    previous: null,
    previousStorage: "none",
    navigation: navigationKind(target),
    standalone,
    discarded: (document as Document & { wasDiscarded?: boolean }).wasDiscarded ?? null,
    recoveryMarker: hasDynamicImportRecoveryQuery(target.location.href),
  } satisfies WebPageLifecycleReport;
  const sendReport = async (body: string) => {
    try {
      if (
        !navigator.onLine ||
        new TextEncoder().encode(body).byteLength > WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES
      ) {
        return false;
      }
      const response = await target.fetch(WEB_PAGE_LIFECYCLE_PATH, {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        referrerPolicy: "no-referrer",
      });
      return response.ok;
    } catch {
      // Reporting a failure must never cause another uncaught error or rejection.
      return false;
    }
  };
  const persist = () => {
    let serialized = JSON.stringify(page);
    // Traversals carry more fields than ordinary events. Keep the newest
    // evidence readable even if a full history would exceed the read limit.
    while (serialized.length > MAX_CHECKPOINT_LENGTH && events.length > 0) {
      events.shift();
      serialized = JSON.stringify(page);
    }
    if (serialized.length > MAX_CHECKPOINT_LENGTH) return;
    writeCheckpoint(getSessionStorage, serialized);
    if (standalone) writeCheckpoint(getLocalStorage, serialized);
  };
  const takeMemorySample = () => {
    const sample = sampleWebPageMemory(document, elapsedMs());
    const peak = page.memory?.peak;
    page.memory = {
      last: sample,
      peak: peak && peak.decodedMegapixels >= sample.decodedMegapixels ? peak : sample,
    };
  };
  const append = (event: WebPageCheckpoint["events"][number]) => {
    events.push(event);
    if (events.length > WEB_PAGE_LIFECYCLE_MAX_EVENTS) events.shift();
    takeMemorySample();
    persist();
  };
  let splashDismissed = false;
  let errorAttempts = 0;
  const record = (kind: WebPageLifecycleEvent, error?: unknown, event?: Event) => {
    if (isErrorKind(kind)) {
      const elapsed = elapsedMs();
      page.lastError = webPageErrorDiagnostic(
        kind,
        elapsed,
        target.location.pathname,
        error,
        event,
      );
      append({ kind, elapsedMs: elapsed });
      // A failed storage write or a missing pagehide must not lose this report.
      if (errorAttempts < MAX_ERROR_REPORTS && navigator.onLine) {
        errorAttempts += 1;
        void sendReport(JSON.stringify({ ...baseReport, phase: "error" }));
      }
      return;
    }
    if (kind === "splash-dismissed") {
      if (splashDismissed) return;
      splashDismissed = true;
    }
    if (events.at(-1)?.kind === kind) return;
    if (kind === "visible" || kind === "hidden" || kind === "pagehide" || kind === "cached") {
      page.lastPageState = kind;
    } else if (kind === "restored") {
      page.lastPageState = document.visibilityState === "hidden" ? "hidden" : "visible";
    }
    append({ kind, elapsedMs: elapsedMs() });
  };
  recordCurrentPage = record;

  let stallTimer: number | undefined;
  let stallAttempts = 0;
  const stopSampling = () => {
    if (stallTimer !== undefined) target.clearInterval(stallTimer);
    stallTimer = undefined;
  };
  const startSampling = () => {
    stopSampling();
    if (document.visibilityState !== "visible") return;
    let lastTick = target.performance.now();
    let lastWall = Date.now();
    stallTimer = target.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const tick = target.performance.now();
      const wall = Date.now();
      const interval = tick - lastTick;
      const wallInterval = wall - lastWall;
      lastTick = tick;
      lastWall = wall;
      // A clock that stopped during device sleep is not evidence of blocked JS.
      const drift = interval - STALL_SAMPLE_MS;
      if (drift < STALL_THRESHOLD_MS || wallInterval - interval >= STALL_THRESHOLD_MS) return;
      const recentMs = Math.min(WEB_PAGE_MAX_STALL_MS, Math.round(drift));
      page.stalls = {
        count: Math.min(WEB_PAGE_MAX_STALLS, (page.stalls?.count ?? 0) + 1),
        worstMs: Math.max(page.stalls?.worstMs ?? 0, recentMs),
        recentMs,
        elapsedMs: elapsedMs(),
        interaction: sampleInteraction(target),
      };
      persist();
      if (recentMs >= SEVERE_STALL_MS && stallAttempts < MAX_STALL_REPORTS && navigator.onLine) {
        stallAttempts += 1;
        void sendReport(JSON.stringify({ ...baseReport, phase: "stall" }));
      }
    }, STALL_SAMPLE_MS);
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      stopSampling();
      page.departureInteraction = sampleInteraction(target);
      record("hidden");
    } else {
      delete page.departureInteraction;
      startSampling();
      record("visible");
    }
  };
  const onPageHide = (event: PageTransitionEvent) => {
    stopSampling();
    page.departureInteraction = sampleInteraction(target);
    record(event.persisted ? "cached" : "pagehide");
    void sendReport(JSON.stringify({ ...baseReport, phase: "departure" }));
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    delete page.departureInteraction;
    startSampling();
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
  const onModuleError = (event: Event) => record("module-error", errorField(event, "payload"));
  const onScriptError = (event: Event) => {
    if ("message" in event) {
      const message = errorField(event, "message");
      // Safari dispatches benign ResizeObserver loop notifications as window
      // error events; ignore them so `script-error` reflects real runtime bugs.
      if (typeof message === "string" && message.startsWith("ResizeObserver loop")) return;
      record("script-error", errorField(event, "error"), event);
      return;
    }
    if ((event.target as Element | null)?.tagName === "SCRIPT")
      record("script-error", undefined, event);
  };
  const onRejection = (event: Event) => record("unhandled-rejection", errorField(event, "reason"));
  const onOffline = () => record("offline");

  onVisibility();
  if (!navigator.onLine) onOffline();

  const startupBody = JSON.stringify({
    ...baseReport,
    phase: "startup",
    previous,
    previousStorage: session ? "session" : previous ? "standalone" : "none",
  } satisfies WebPageLifecycleReport);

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
  document.addEventListener("freeze", stopSampling);
  document.addEventListener("resume", startSampling);
  target.addEventListener("pagehide", onPageHide);
  target.addEventListener("pageshow", onPageShow);
  target.addEventListener("popstate", onPopState);
  historyNavigation?.addEventListener("navigate", onNavigate);
  target.addEventListener("vite:preloadError", onModuleError);
  target.addEventListener("error", onScriptError, true);
  target.addEventListener("unhandledrejection", onRejection);
  target.addEventListener("offline", onOffline);
  target.addEventListener("online", onOnline);
  // A page killed for memory leaves no event behind; the last sample before it does.
  const memoryTimer = target.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    takeMemorySample();
    persist();
  }, MEMORY_SAMPLE_INTERVAL_MS);
  reportStartup();

  return () => {
    stopSampling();
    document.removeEventListener("freeze", stopSampling);
    document.removeEventListener("resume", startSampling);
    target.clearInterval(memoryTimer);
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
