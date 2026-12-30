// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
  WEB_PAGE_LIFECYCLE_MAX_EVENTS,
  WEB_PAGE_LIFECYCLE_PATH,
  WebPageLifecycleReport,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  installWebPageLifecycle,
  recordWebPageLifecycleEvent,
  recordWebPageThreadReady,
} from "./webPageLifecycle";

const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(WebPageLifecycleReport));
const fetchReport = vi.fn<typeof fetch>();
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("iPhone");
  vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(true);
  vi.spyOn(window.performance, "getEntriesByType").mockReturnValue([
    { type: "reload" } as PerformanceNavigationTiming,
  ]);
  fetchReport.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchReport);
  vi.stubGlobal("navigation", undefined);
  const local = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => local.set(key, value),
  });
  sessionStorage.clear();
});

afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("iOS web page lifecycle diagnostics", () => {
  it.each(["visible", "hidden", "pagehide", "cached"] as const)(
    "keeps the last page state (%s) after the transition leaves the event window",
    (state) => {
      vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
      dispose = installWebPageLifecycle(window, "0.1.1017");
      if (state === "hidden") {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      } else if (state !== "visible") {
        window.dispatchEvent(
          Object.assign(new Event("pagehide"), { persisted: state === "cached" }),
        );
      }
      for (let i = 0; i < WEB_PAGE_LIFECYCLE_MAX_EVENTS; i++) {
        recordWebPageLifecycleEvent(i % 2 ? "online" : "offline");
      }
      recordWebPageLifecycleEvent("image-gallery-open");
      if (state !== "visible") recordWebPageLifecycleEvent("image-gallery-close");
      dispose();
      sessionStorage.clear();
      dispose = installWebPageLifecycle(window, "0.1.1018");
      const previous = decodeReport(String(fetchReport.mock.calls.at(-1)?.[1]?.body)).previous;
      expect(previous?.lastPageState).toBe(state);
      expect(previous?.events.map(({ kind }) => kind)).not.toContain(state);
      expect(previous?.events.at(-1)?.kind).toBe(
        state === "visible" ? "image-gallery-open" : "image-gallery-close",
      );
      expect(previous?.memory?.last.elapsedMs).toBeGreaterThanOrEqual(
        previous!.events.at(-1)!.elapsedMs,
      );
    },
  );

  it("accepts a legacy checkpoint with no last page state", () => {
    const legacy = {
      version: "0.1.1017",
      startedAt: 123,
      events: [{ kind: "image-open", elapsedMs: 42 }],
    };
    sessionStorage.setItem("solla:web-page-lifecycle:v1", JSON.stringify(legacy));
    dispose = installWebPageLifecycle(window, "0.1.1018");
    const report = decodeReport(String(fetchReport.mock.calls[0]?.[1]?.body));
    expect(report.previous).toEqual(legacy);
    expect(report.page.lastPageState).toBe("visible");
  });

  it("reports the previous document and keeps error text out of the payload", () => {
    dispose = installWebPageLifecycle(window, "0.1.969");
    expect(fetchReport).toHaveBeenCalledOnce();
    window.dispatchEvent(new ErrorEvent("error", { message: "private text" }));
    recordWebPageLifecycleEvent("reload-update-accepted");
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
    expect(decodeReport(String(fetchReport.mock.calls[1]?.[1]?.body))).toMatchObject({
      phase: "departure",
      page: {
        events: expect.arrayContaining([{ kind: "pagehide", elapsedMs: expect.any(Number) }]),
      },
    });
    dispose();

    dispose = installWebPageLifecycle(window, "0.1.970");
    const [path, request] = fetchReport.mock.calls[2]!;
    expect(path).toBe(WEB_PAGE_LIFECYCLE_PATH);
    expect(request).toMatchObject({ keepalive: true, referrerPolicy: "no-referrer" });
    const body = String(request?.body);
    expect(body).not.toContain("private text");
    expect(JSON.parse(body)).toMatchObject({
      navigation: "reload",
      previousStorage: "session",
      page: { version: "0.1.970" },
      previous: {
        version: "0.1.969",
        events: [
          { kind: "visible" },
          { kind: "script-error" },
          { kind: "reload-update-accepted" },
          { kind: "pagehide" },
        ],
      },
    });
  });

  it("recovers a bounded Home Screen checkpoint after session storage is lost", () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    dispose = installWebPageLifecycle(window, "0.1.970");
    for (let index = 0; index < WEB_PAGE_LIFECYCLE_MAX_EVENTS; index++) {
      recordWebPageLifecycleEvent("offline");
      recordWebPageLifecycleEvent("online");
    }
    recordWebPageLifecycleEvent("hidden");
    dispose();
    sessionStorage.clear();

    dispose = installWebPageLifecycle(window, "0.1.970");
    const body = JSON.parse(String(fetchReport.mock.calls[1]?.[1]?.body));
    expect(body).toMatchObject({
      previousStorage: "standalone",
      standalone: true,
      discarded: null,
    });
    expect(body.previous.events).toHaveLength(WEB_PAGE_LIFECYCLE_MAX_EVENTS);
    expect(body.previous.events.at(-1)).toMatchObject({ kind: "hidden" });
  });

  it("preserves the history trigger and traversal even without a departure event", () => {
    dispose = installWebPageLifecycle(window, "0.1.986");
    recordWebPageLifecycleEvent("history-edge-uncancelable");
    recordWebPageLifecycleEvent("history-back-image");
    window.dispatchEvent(new PopStateEvent("popstate", { state: { private: "chat address" } }));
    dispose();

    vi.mocked(window.performance.getEntriesByType).mockReturnValue([
      { type: "back_forward" } as PerformanceNavigationTiming,
    ]);
    dispose = installWebPageLifecycle(window, "0.1.987");
    const body = String(fetchReport.mock.calls[1]?.[1]?.body);
    expect(body).not.toContain("chat address");
    const report = decodeReport(body);
    expect(report.navigation).toBe("back_forward");
    expect(report.previous?.events.map((event) => event.kind)).toEqual([
      "visible",
      "history-edge-uncancelable",
      "history-back-image",
      "history-popstate",
    ]);
  });

  it("keeps the last and largest memory sample so a page killed for memory leaves evidence", () => {
    vi.useFakeTimers();
    try {
      dispose = installWebPageLifecycle(window, "0.1.1012");
      const big = document.createElement("img");
      Object.defineProperties(big, {
        complete: { value: true },
        naturalWidth: { value: 2000 },
        naturalHeight: { value: 1500 },
      });
      document.body.append(big);
      recordWebPageLifecycleEvent("image-open");
      big.remove();
      vi.advanceTimersByTime(15_000);
      dispose();

      dispose = installWebPageLifecycle(window, "0.1.1012");
      const report = decodeReport(String(fetchReport.mock.calls.at(-1)?.[1]?.body));
      expect(report.previous?.events.at(-1)?.kind).toBe("image-open");
      expect(report.previous?.memory?.peak).toMatchObject({ images: 1, decodedMegapixels: 3 });
      expect(report.previous?.memory?.last).toMatchObject({ images: 0, decodedMegapixels: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries the open chat's size on memory samples and forgets it when another chat opens", () => {
    dispose = installWebPageLifecycle(window, "0.1.1012");
    recordWebPageLifecycleEvent("sidebar-open");
    recordWebPageLifecycleEvent("thread-open");
    recordWebPageThreadReady({ messages: 3541, activities: 200 });
    dispose();

    dispose = installWebPageLifecycle(window, "0.1.1012");
    const report = decodeReport(String(fetchReport.mock.calls.at(-1)?.[1]?.body));
    expect(report.previous?.events.map((event) => event.kind)).toEqual([
      "visible",
      "sidebar-open",
      "thread-open",
      "thread-ready",
    ]);
    expect(report.previous?.memory?.last).toMatchObject({
      threadMessages: 3541,
      threadActivities: 200,
    });

    recordWebPageLifecycleEvent("thread-open");
    dispose();
    dispose = installWebPageLifecycle(window, "0.1.1012");
    const next = decodeReport(String(fetchReport.mock.calls.at(-1)?.[1]?.body));
    expect(next.previous?.memory?.last.threadMessages).toBeUndefined();
  });

  it("keeps a full checkpoint with the largest values under the storage cap", () => {
    vi.useFakeTimers();
    try {
      dispose = installWebPageLifecycle(window, "100000.100000.100000");
      recordWebPageThreadReady({ messages: 999_999, activities: 999_999 });
      for (let index = 0; index < WEB_PAGE_LIFECYCLE_MAX_EVENTS; index += 1) {
        vi.advanceTimersByTime(99_999_999);
        recordWebPageLifecycleEvent(index % 2 === 0 ? "history-edge-uncancelable" : "thread-ready");
      }
      const stored =
        window.localStorage.getItem("solla:web-page-lifecycle:v1") ??
        sessionStorage.getItem("solla:web-page-lifecycle:v1");
      expect(stored).not.toBeNull();
      expect(stored!.length).toBeLessThanOrEqual(2_048);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the newest evidence under the size cap even with long traversal records", () => {
    const navigation = Object.assign(new EventTarget(), { currentEntry: { index: 4 } });
    vi.stubGlobal("navigation", navigation);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    dispose = installWebPageLifecycle(window, "100000.100000.100000");
    recordWebPageThreadReady({
      messages: Number.MAX_SAFE_INTEGER,
      activities: Number.MAX_SAFE_INTEGER,
    });
    now.mockReturnValue(Number.MAX_SAFE_INTEGER);
    for (let i = 0; i < WEB_PAGE_LIFECYCLE_MAX_EVENTS; i++) {
      navigation.dispatchEvent(
        Object.assign(new Event("navigate"), {
          navigationType: "traverse",
          userInitiated: false,
          destination: { index: -1, sameDocument: false },
        }),
      );
    }
    const stored = sessionStorage.getItem("solla:web-page-lifecycle:v1")!;
    expect(stored.length).toBeLessThanOrEqual(2_048);
    dispose();
    dispose = installWebPageLifecycle(window, "0.1.1018");
    const body = String(fetchReport.mock.calls.at(-1)?.[1]?.body);
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
      WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
    );
    const report = decodeReport(body);
    expect(report.previous?.events.at(-1)?.kind).toBe("history-traverse");
    expect(report.previous?.lastPageState).toBe("visible");
    expect(report.previous?.memory?.last.threadActivities).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("ignores benign Safari ResizeObserver loop errors while recording real script errors", () => {
    dispose = installWebPageLifecycle(window, "0.1.1012");
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "ResizeObserver loop completed with undelivered notifications.",
      }),
    );
    dispose();

    dispose = installWebPageLifecycle(window, "0.1.1012");
    const report = decodeReport(String(fetchReport.mock.calls[1]?.[1]?.body));
    expect(report.previous?.events.map((event) => event.kind)).toEqual(["visible"]);
  });

  it("reports browser and script traversals when the page leaves and returns from cache", () => {
    const navigation = Object.assign(new EventTarget(), { currentEntry: { index: 4 } });
    vi.stubGlobal("navigation", navigation);
    dispose = installWebPageLifecycle(window, "0.1.987");

    const dispatchNavigation = (
      navigationType: string,
      userInitiated: boolean,
      sameDocument: boolean,
      index: number,
    ) =>
      navigation.dispatchEvent(
        Object.assign(new Event("navigate"), {
          navigationType,
          userInitiated,
          destination: { sameDocument, index, url: "https://example.invalid/private" },
        }),
      );
    dispatchNavigation("push", false, true, 5);
    dispatchNavigation("traverse", false, true, 5);
    dispatchNavigation("traverse", true, false, 3);
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

    const departureBody = String(fetchReport.mock.calls[1]?.[1]?.body);
    expect(departureBody).not.toContain("example.invalid");
    const departure = decodeReport(departureBody);
    expect(departure.phase).toBe("departure");
    expect(departure.page.navigationApi).toBe(true);
    expect(departure.page.events.map(({ elapsedMs: _, ...event }) => event)).toEqual([
      { kind: "visible" },
      { kind: "history-traverse", userInitiated: false, sameDocument: true, direction: "forward" },
      { kind: "history-traverse", userInitiated: true, sameDocument: false, direction: "back" },
      { kind: "cached" },
    ]);
    expect(decodeReport(String(fetchReport.mock.calls[2]?.[1]?.body))).toMatchObject({
      phase: "cache-restore",
      page: { startedAt: departure.page.startedAt, lastPageState: "visible" },
    });
  });

  it("does not send diagnostics from other browsers", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("desktop");
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Linux");
    dispose = installWebPageLifecycle(window, "0.1.970");
    expect(fetchReport).not.toHaveBeenCalled();
  });
});
