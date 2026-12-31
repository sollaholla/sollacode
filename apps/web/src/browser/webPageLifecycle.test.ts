// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
  WEB_PAGE_LIFECYCLE_MAX_EVENTS,
  WEB_PAGE_LIFECYCLE_PATH,
  WEB_PAGE_MAX_STALL_MS,
  WEB_PAGE_MAX_VISIBLE_MODALS,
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
const checkpointKey = "solla:web-page-lifecycle:v1";
const reportAt = (index: number) =>
  decodeReport(String(fetchReport.mock.calls.at(index)?.[1]?.body));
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
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("iOS web page lifecycle diagnostics", () => {
  it("samples only delayed visible ticks, caps severe reports and preserves the most recent stall", () => {
    vi.useFakeTimers();
    let time = 0;
    vi.spyOn(window.performance, "now").mockImplementation(() => time);
    const advance = (ms: number) => {
      time += ms;
      vi.advanceTimersByTime(1_000);
    };
    const writes = vi.spyOn(Storage.prototype, "setItem");
    dispose = installWebPageLifecycle(window, "0.1.1356");
    const scan = vi.spyOn(document, "querySelectorAll");
    writes.mockClear();
    advance(1_000);
    advance(2_499);
    expect(scan).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    advance(2_500);
    expect(JSON.parse(sessionStorage.getItem(checkpointKey)!).stalls).toMatchObject({
      count: 1,
      recentMs: 1_500,
      worstMs: 1_500,
    });
    expect(fetchReport).toHaveBeenCalledOnce();
    for (const interval of [6_000, 900_000, 8_000, 7_000]) advance(interval);
    expect(fetchReport).toHaveBeenCalledTimes(4);
    expect(reportAt(1)).toMatchObject({
      phase: "stall",
      page: { stalls: { count: 2, recentMs: 5_000 } },
    });
    expect(reportAt(2).page.stalls?.recentMs).toBe(WEB_PAGE_MAX_STALL_MS);
    window.dispatchEvent(new Event("pagehide"));
    expect(reportAt(-1).page.stalls).toMatchObject({
      count: 5,
      recentMs: 6_000,
      worstMs: WEB_PAGE_MAX_STALL_MS,
    });
    dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resets the timer across hidden, frozen and cached pages and ignores device sleep", () => {
    vi.useFakeTimers();
    const now = vi.spyOn(window.performance, "now").mockReturnValue(0);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    dispose = installWebPageLifecycle(window, "0.1.1356");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    now.mockReturnValue(80_000);
    vi.advanceTimersByTime(1_000);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    now.mockReturnValue(81_000);
    vi.advanceTimersByTime(1_000);
    document.dispatchEvent(new Event("freeze"));
    now.mockReturnValue(160_000);
    document.dispatchEvent(new Event("resume"));
    vi.advanceTimersByTime(1_000);
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    now.mockReturnValue(300_000);
    vi.advanceTimersByTime(1_000);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    vi.setSystemTime(Date.now() + 120_000);
    now.mockReturnValue(307_000);
    vi.advanceTimersByTime(1_000);
    expect(fetchReport).toHaveBeenCalledTimes(3);
    now.mockReturnValue(313_000);
    vi.advanceTimersByTime(1_000);
    expect(reportAt(-1)).toMatchObject({
      phase: "stall",
      page: { stalls: { count: 1, recentMs: 5_000 } },
    });
  });

  it("distinguishes sheet locks from normal CSS, keeping private text out of recovery and departure", () => {
    vi.useFakeTimers();
    const now = vi.spyOn(window.performance, "now").mockReturnValue(0);
    window.history.replaceState(null, "", "/private-env/private-thread?secret=value");
    const html = document.documentElement;
    const { body } = document;
    const root = document.createElement("main");
    root.id = "root";
    root.inert = true;
    root.setAttribute("aria-hidden", "true");
    const css = document.createElement("style");
    css.textContent = "body {overflow:hidden}";
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "private");
    const hidden = dialog.cloneNode() as HTMLElement;
    hidden.style.display = "none";
    const closed = dialog.cloneNode() as HTMLElement;
    closed.setAttribute("data-controlled-open", "false");
    body.append(root, css, dialog, hidden, closed);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ width: 320, height: 480 }),
    );
    try {
      dispose = installWebPageLifecycle(window, "0.1.1356");
      html.setAttribute("data-base-ui-scroll-locked", "");
      body.style.pointerEvents = "none";
      now.mockReturnValue(6_000);
      vi.advanceTimersByTime(1_000);
      const interaction = {
        rootInert: true,
        rootAriaHidden: true,
        visibleModals: 1,
        htmlScrollLocked: true,
        bodyScrollLocked: false,
        htmlPointerBlocked: false,
        bodyPointerBlocked: true,
        route: "/$environmentId/$threadId",
      };
      expect(reportAt(-1).page.stalls?.interaction).toEqual(interaction);
      html.removeAttribute("data-base-ui-scroll-locked");
      body.style.overflowY = "hidden";
      html.style.pointerEvents = "none";
      for (let i = 0; i < WEB_PAGE_MAX_VISIBLE_MODALS; i++) root.append(dialog.cloneNode());
      window.dispatchEvent(new Event("pagehide"));
      expect(reportAt(-1).page.departureInteraction).toEqual({
        ...interaction,
        visibleModals: WEB_PAGE_MAX_VISIBLE_MODALS,
        htmlScrollLocked: false,
        bodyScrollLocked: true,
        htmlPointerBlocked: true,
      });
      dispose();
      dispose = installWebPageLifecycle(window, "0.1.1356");
      expect(reportAt(-1).previous?.stalls?.interaction).toEqual(interaction);
      for (const [, init] of fetchReport.mock.calls) {
        expect(init?.body).not.toMatch(/private|secret/);
      }
    } finally {
      html.removeAttribute("data-base-ui-scroll-locked");
      html.style.pointerEvents = "";
      body.style.overflowY = "";
      body.style.pointerEvents = "";
      for (const element of [root, css, dialog, hidden, closed]) element.remove();
    }
  });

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
    expect(reportAt(1)).toMatchObject({
      phase: "error",
      page: { lastError: { kind: "script-error", name: "Error", message: "Unknown error" } },
    });
    expect(reportAt(2)).toMatchObject({
      phase: "departure",
      page: {
        events: expect.arrayContaining([{ kind: "pagehide", elapsedMs: expect.any(Number) }]),
      },
    });
    dispose();

    dispose = installWebPageLifecycle(window, "0.1.970");
    const [path, request] = fetchReport.mock.calls[3]!;
    expect(path).toBe(WEB_PAGE_LIFECYCLE_PATH);
    expect(request).toMatchObject({ keepalive: true, referrerPolicy: "no-referrer" });
    const body = String(request?.body);
    for (const [, init] of fetchReport.mock.calls) expect(init?.body).not.toContain("private text");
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

  it("keeps only safe Safari frame details and a route template through storage and recovery", () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    window.history.replaceState(null, "", "/private-env/private-chat?token=secret#private-title");
    dispose = installWebPageLifecycle(window, "0.1.1018");
    const privateText =
      "private prompt private-title work@example.com 192.0.2.1 /Users/me/file Bearer secret";
    const error = {
      name: "TypeError",
      message: "undefined is not an object (evaluating '" + privateText + "')",
      stack:
        "privateCall@https://studio.example.invalid/assets/index-Ab12_3-x.js?auth=secret#hash:12:34\n" +
        "privateNext@file:///Users/me/file.js:45:67",
    };
    window.dispatchEvent(new ErrorEvent("error", { error, message: privateText }));
    const immediate = reportAt(1);
    expect(immediate.phase).toBe("error");
    expect(immediate.page.lastError).toEqual({
      kind: "script-error",
      elapsedMs: immediate.page.events.at(-1)?.elapsedMs,
      name: "TypeError",
      message: "Cannot read properties of undefined",
      route: "/$environmentId/$threadId",
      frame: { bundle: "index.js", line: 12, column: 34 },
    });
    const stored = [sessionStorage, localStorage].map((storage) => storage.getItem(checkpointKey)!);
    for (const raw of stored) expect(JSON.parse(raw).lastError).toEqual(immediate.page.lastError);
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    dispose();
    sessionStorage.clear();
    dispose = installWebPageLifecycle(window, "0.1.1018");
    expect(reportAt(-1).previousStorage).toBe("standalone");
    expect(reportAt(-1).previous?.lastError).toEqual(immediate.page.lastError);
    for (const raw of [
      ...stored,
      ...fetchReport.mock.calls.map(([, init]) => String(init?.body)),
    ]) {
      expect(raw).not.toMatch(
        /private|example|192\.0\.2\.1|Users|Bearer|secret|token=|auth=|#hash|https?:|Ab12/iu,
      );
    }
  });

  it("captures route, preload and rejection reasons without exposing their arguments or filenames", () => {
    dispose = installWebPageLifecycle(window, "0.1.1018");
    recordWebPageLifecycleEvent("route-error", new DOMException("private", "QuotaExceededError"));
    expect(reportAt(1).page.lastError).toMatchObject({
      kind: "route-error",
      name: "QuotaExceededError",
      message: "Storage quota exceeded",
    });
    window.dispatchEvent(
      Object.assign(new Event("vite:preloadError"), {
        payload: new TypeError("Importing a module script failed: https://example.invalid/private"),
      }),
    );
    expect(reportAt(2).page.lastError).toMatchObject({
      kind: "module-error",
      name: "TypeError",
      message: "Module load failed",
    });
    const reason = {
      name: "RangeError",
      message: "Maximum call stack size exceeded " + "🔥".repeat(10_000),
      stack:
        "RangeError: private\n    at private (https://[2001:db8::1]/assets/private-token.js?session=private:8:123)\n" +
        "    at next (https://example.invalid/assets/main.js:9:1)",
    };
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));
    expect(reportAt(3).page.lastError).toMatchObject({
      kind: "unhandled-rejection",
      name: "RangeError",
      message: "Maximum call stack size exceeded",
      frame: { bundle: "other", line: 8, column: 123 },
    });
    for (const [, init] of fetchReport.mock.calls) {
      expect(init?.body).not.toMatch(/private|example|2001:db8|🔥/u);
    }
    expect(sessionStorage.getItem(checkpointKey)).not.toMatch(/private|example|2001:db8|🔥/u);
  });

  it("uses ErrorEvent fallbacks, ignores image errors and still captures a failed script resource", () => {
    dispose = installWebPageLifecycle(window, "0.1.1018");
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Uncaught TypeError: Cannot read properties of null (reading 'private')",
        filename: "https://example.invalid/assets/vendor-react-AaBbCcDd.js?private",
        lineno: 7,
        colno: 901,
      }),
    );
    expect(reportAt(1).page.lastError).toMatchObject({
      name: "TypeError",
      message: "Cannot read properties of null",
      frame: { bundle: "vendor-react.js", line: 7, column: 901 },
    });
    const image = document.createElement("img");
    const script = document.createElement("script");
    script.type = "application/json";
    script.src = "/assets/app.js?private";
    document.body.append(image, script);
    try {
      image.dispatchEvent(new Event("error"));
      expect(fetchReport).toHaveBeenCalledTimes(2);
      script.dispatchEvent(new Event("error"));
      expect(reportAt(2).page.lastError).toMatchObject({
        kind: "script-error",
        message: "Script load failed",
        frame: { bundle: "app.js" },
      });
    } finally {
      image.remove();
      script.remove();
    }
  });

  it("handles arbitrary rejections and inaccessible fields without stringifying them", () => {
    dispose = installWebPageLifecycle(window, "0.1.1018");
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error("private");
        },
      },
    );
    for (const reason of [
      null,
      hostile,
      { name: "private", message: "private", stack: "private".repeat(10_000), extra: 1n },
    ]) {
      window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));
      expect(reportAt(-1).page.lastError).toEqual({
        kind: "unhandled-rejection",
        name: "Error",
        message: "Unknown error",
        route: "/",
        elapsedMs: expect.any(Number),
      });
    }
    expect(fetchReport).toHaveBeenCalledTimes(4);
    expect(sessionStorage.getItem(checkpointKey)).not.toContain("private");
  });

  it("rejects free-form diagnostics in a recovered checkpoint before uploading", () => {
    sessionStorage.setItem(
      checkpointKey,
      JSON.stringify({
        version: "0.1.1017",
        startedAt: 123,
        events: [],
        lastError: {
          kind: "route-error",
          elapsedMs: 1,
          name: "Error",
          route: "/",
          message: "private prompt",
        },
      }),
    );
    dispose = installWebPageLifecycle(window, "0.1.1018");
    expect(reportAt(0).previous).toBeNull();
    expect(fetchReport.mock.calls[0]?.[1]?.body).not.toContain("private");
  });

  it("immediately attempts three consecutive errors even when both stores and fetch fail", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    const full = () => {
      throw new DOMException("private", "QuotaExceededError");
    };
    const sessionWrite = vi.fn(full);
    const localWrite = vi.fn(full);
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: sessionWrite });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: localWrite });
    fetchReport.mockRejectedValueOnce(new Error("offline"));
    dispose = installWebPageLifecycle(window, "0.1.1018");
    fetchReport
      .mockImplementationOnce(() => {
        throw new Error("unavailable");
      })
      .mockRejectedValueOnce(new Error("offline"));
    for (const error of [
      new TypeError("private"),
      new RangeError("private"),
      new SyntaxError("private"),
      new ReferenceError("private"),
    ]) {
      window.dispatchEvent(new ErrorEvent("error", { error }));
    }
    expect(sessionWrite).toHaveBeenCalledTimes(5);
    expect(localWrite).toHaveBeenCalledTimes(5);
    expect(fetchReport).toHaveBeenCalledTimes(4);
    expect([1, 2, 3].map((i) => reportAt(i).page.lastError?.name)).toEqual([
      "TypeError",
      "RangeError",
      "SyntaxError",
    ]);
    for (const [path, init] of fetchReport.mock.calls.slice(1)) {
      expect(path).toBe(WEB_PAGE_LIFECYCLE_PATH);
      expect(init).toMatchObject({
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        referrerPolicy: "no-referrer",
      });
      expect(decodeReport(String(init?.body)).phase).toBe("error");
      expect(init?.body).not.toContain("private");
    }
    await Promise.allSettled(fetchReport.mock.results.map(({ value }) => value));
    window.dispatchEvent(new Event("online"));
    expect(reportAt(4).phase).toBe("startup");
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
    const departure = reportAt(5);
    expect(departure.phase).toBe("departure");
    expect(departure.page.lastError?.name).toBe("ReferenceError");
    expect(departure.page.events.filter(({ kind }) => kind === "script-error")).toHaveLength(4);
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
    vi.useFakeTimers();
    const monotonic = vi.spyOn(window.performance, "now").mockReturnValue(0);
    const navigation = Object.assign(new EventTarget(), { currentEntry: { index: 4 } });
    vi.stubGlobal("navigation", navigation);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    dispose = installWebPageLifecycle(window, "100000.100000.100000");
    monotonic.mockReturnValue(900_000);
    vi.advanceTimersByTime(1_000);
    recordWebPageThreadReady({
      messages: Number.MAX_SAFE_INTEGER,
      activities: Number.MAX_SAFE_INTEGER,
    });
    now.mockReturnValue(Number.MAX_SAFE_INTEGER);
    recordWebPageLifecycleEvent("module-error", {
      name: "TypeError",
      message: "Importing a module script failed",
      stack: "fn@https://example.invalid/assets/vendor-effect-aBcD1234.js:999999999:999999999",
    });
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
    expect(JSON.parse(stored).events.length).toBeLessThan(WEB_PAGE_LIFECYCLE_MAX_EVENTS);
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    expect(sessionStorage.getItem(checkpointKey)!.length).toBeLessThanOrEqual(2_048);
    expect(reportAt(-1).page.departureInteraction).toBeDefined();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    const beforeReload = reportAt(-1).page;
    dispose();
    dispose = installWebPageLifecycle(window, "0.1.1018");
    expect(
      fetchReport.mock.calls.map(([, init]) => {
        const body = String(init?.body);
        expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
          WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
        );
        return decodeReport(body).phase;
      }),
    ).toEqual(["startup", "stall", "error", "departure", "cache-restore", "startup"]);
    const report = reportAt(-1);
    expect(report.previous).toEqual(beforeReload);
    expect(report.previous?.stalls?.worstMs).toBe(WEB_PAGE_MAX_STALL_MS);
    expect(report.previous?.events.slice(-3).map(({ kind }) => kind)).toEqual([
      "history-traverse",
      "cached",
      "restored",
    ]);
    expect(report.previous?.lastError).toMatchObject({
      kind: "module-error",
      name: "TypeError",
      message: "Module load failed",
      frame: { bundle: "vendor-effect.js", line: 999_999_999, column: 999_999_999 },
    });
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
    expect(fetchReport).toHaveBeenCalledOnce();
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
    recordWebPageLifecycleEvent("route-error", new Error("private"));
    window.dispatchEvent(new ErrorEvent("error", { error: new TypeError() }));
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "private" }));
    expect(fetchReport).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(checkpointKey)).toBeNull();
  });
});
