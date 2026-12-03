// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("../../environments/primary/target", () => ({
  resolvePrimaryEnvironmentHttpUrl: (path: string) => `https://host.example${path}`,
}));
vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => null,
}));

const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  // A phone: recording is on by default for coarse pointers.
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function uploadedSpans() {
  return fetchMock.mock.calls.map((call) => {
    const init = (call as unknown as [string, RequestInit])[1];
    const body = JSON.parse(String(init.body)) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{
            name: string;
            attributes: Array<{ key: string; value: { stringValue?: string } }>;
          }>;
        }>;
      }>;
    };
    const span = body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    const attributes = Object.fromEntries(
      span.attributes.map((attribute) => [attribute.key, attribute.value.stringValue]),
    );
    return { name: span.name, attributes };
  });
}

async function setup() {
  const diagnostics = await import("./timelineScrollDiagnostics");
  const scroller = document.createElement("div");
  document.body.append(scroller);
  const uninstall = diagnostics.installTimelineScrollDiagnostics(scroller, () => ({
    follow: false,
  }));
  const touch = (type: string, clientY: number, touches = 1) => {
    const event = new Event(type, { bubbles: true });
    const point = { clientY };
    Object.defineProperty(event, "touches", { value: touches ? [point] : [] });
    scroller.dispatchEvent(event);
  };
  return { diagnostics, scroller, uninstall, touch };
}

it("says hello once so the upload path can be checked before anyone reproduces", async () => {
  const first = await setup();
  first.uninstall();
  first.diagnostics.installTimelineScrollDiagnostics(first.scroller, () => ({}))();
  await vi.runAllTimersAsync();
  const spans = uploadedSpans();
  expect(spans.map((span) => span.name)).toEqual(["timeline.scrollDiagnostics.hello"]);
  expect(spans[0]!.attributes["diagnostics.build"]).toBe(
    first.diagnostics.TIMELINE_SCROLL_DIAGNOSTICS_BUILD,
  );
});

it("uploads a gesture only when something other than the finger moved the list", async () => {
  const { diagnostics, scroller, uninstall, touch } = await setup();
  await vi.runAllTimersAsync();
  fetchMock.mockClear();

  // A clean scroll: finger down, list moves, finger up, glide ends.
  touch("touchstart", 300);
  touch("touchmove", 340);
  scroller.dispatchEvent(new Event("scroll"));
  touch("touchend", 340, 0);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(fetchMock).not.toHaveBeenCalled();

  // Something writes the position while the glide could still be running.
  touch("touchstart", 300);
  touch("touchmove", 340);
  touch("touchend", 340, 0);
  diagnostics.withTimelineScrollWriter("readingAnchor", () => {
    scroller.scrollTop = 120;
  });
  await vi.advanceTimersByTimeAsync(3_000);
  const [upload] = uploadedSpans();
  expect(upload?.name).toBe("timeline.scrollDiagnostics");
  expect(upload?.attributes["diagnostics.reason"]).toBe("write:readingAnchor");
  expect(upload?.attributes["diagnostics.log"]).toContain("WRITE scrollTop by=readingAnchor");
  expect(upload?.attributes["diagnostics.log"]).toContain("follow=false");

  // Writes outside a gesture are layout bookkeeping and are not uploaded.
  fetchMock.mockClear();
  scroller.scrollTop = 40;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(fetchMock).not.toHaveBeenCalled();

  uninstall();
  expect(Object.prototype.hasOwnProperty.call(scroller, "scrollTop")).toBe(false);
});

it("records focus moves inside the list, which make the browser scroll on its own", async () => {
  const nativeFocus = HTMLElement.prototype.focus;
  const { scroller, uninstall, touch } = await setup();
  await vi.runAllTimersAsync();
  fetchMock.mockClear();
  const row = document.createElement("button");
  row.setAttribute("aria-label", "Tool call");
  scroller.append(row);

  touch("touchstart", 300);
  touch("touchmove", 340);
  touch("touchend", 340, 0);
  row.focus();
  await vi.advanceTimersByTimeAsync(3_000);
  const [upload] = uploadedSpans();
  expect(upload?.attributes["diagnostics.reason"]).toBe("focus");
  expect(upload?.attributes["diagnostics.log"]).toContain("FOCUS target=button(Tool call):in");

  uninstall();
  expect(HTMLElement.prototype.focus).toBe(nativeFocus);
});
