// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { WEB_PAGE_LIFECYCLE_MAX_EVENTS, WEB_PAGE_LIFECYCLE_PATH } from "@t3tools/contracts";
import { installWebPageLifecycle, recordWebPageLifecycleEvent } from "./webPageLifecycle";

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
  it("reports the previous document and keeps error text out of the payload", () => {
    dispose = installWebPageLifecycle(window, "0.1.969");
    expect(fetchReport).toHaveBeenCalledOnce();
    window.dispatchEvent(new ErrorEvent("error", { message: "private text" }));
    recordWebPageLifecycleEvent("reload-update-accepted");
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
    dispose();

    dispose = installWebPageLifecycle(window, "0.1.970");
    const [path, request] = fetchReport.mock.calls[1]!;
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

  it("does not send diagnostics from other browsers", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("desktop");
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Linux");
    dispose = installWebPageLifecycle(window, "0.1.970");
    expect(fetchReport).not.toHaveBeenCalled();
  });
});
