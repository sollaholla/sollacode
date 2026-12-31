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
  document.body.replaceChildren();
  vi.restoreAllMocks();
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

async function setup(readState = () => ({ follow: false })) {
  const diagnostics = await import("./timelineScrollDiagnostics");
  const scroller = document.createElement("div");
  document.body.append(scroller);
  const uninstall = diagnostics.installTimelineScrollDiagnostics(scroller, readState);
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
  row.setAttribute("aria-label", "private caption");
  row.setAttribute("data-slot", "private slot");
  row.setAttribute("role", "private role");
  scroller.append(row);

  touch("touchstart", 300);
  touch("touchmove", 340);
  touch("touchend", 340, 0);
  row.focus();
  await vi.advanceTimersByTimeAsync(3_000);
  const [upload] = uploadedSpans();
  expect(upload?.attributes["diagnostics.reason"]).toBe("focus");
  expect(upload?.attributes["diagnostics.log"]).toContain("FOCUS target=button:in");
  expect(JSON.stringify(upload)).not.toContain("private");

  uninstall();
  expect(HTMLElement.prototype.focus).toBe(nativeFocus);
});

it("stops reading state and geometry when a gesture fills one span, preserving native writes", async () => {
  const readState = vi.fn(() => ({ follow: true, native: "https://private.example/secret" }));
  const { scroller, uninstall, touch } = await setup(readState);
  const measure = vi.spyOn(scroller, "scrollHeight", "get");
  touch("touchstart", 100);
  for (let index = 0; index < 500; index++) {
    scroller.scrollTop = index;
    scroller.dispatchEvent(new Event("scroll"));
  }
  expect(scroller.scrollTop).toBe(499);
  expect(readState.mock.calls.length).toBeLessThanOrEqual(128);
  expect(measure.mock.calls.length).toBeLessThanOrEqual(128);
  readState.mockClear();
  measure.mockClear();
  scroller.scrollTo(0, 400);
  scroller.scrollBy({ top: 15 });
  scroller.dispatchEvent(new Event("scroll"));
  expect(scroller.scrollTop).toBe(415);
  expect(readState).not.toHaveBeenCalled();
  expect(measure).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(uploadedSpans()).toHaveLength(2);
  const log = uploadedSpans()[1]!.attributes["diagnostics.log"]!;
  expect(log.length).toBeLessThanOrEqual(12_000);
  expect(log).not.toMatch(/stack=|private|secret|https?:/);
  uninstall();
});

it("does not extend a gesture for programmatic writes or let scroll events run it past eight seconds", async () => {
  const { scroller, uninstall, touch } = await setup();
  touch("touchstart", 100);
  touch("touchend", 100, 0);
  for (let i = 0; i < 3; i++) {
    scroller.scrollTop = i;
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(uploadedSpans()).toHaveLength(2);
  touch("touchstart", 200);
  for (let i = 0; i < 8; i++) {
    scroller.scrollTop = 20 + i;
    scroller.dispatchEvent(new Event("scroll"));
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(uploadedSpans()).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
  uninstall();
});

it("stops recording at the page upload budget across remounts", async () => {
  const readState = vi.fn(() => ({ follow: false }));
  const { scroller, touch, uninstall } = await setup(readState);
  for (let i = 0; i < 14; i++) {
    touch("touchstart", 100);
    scroller.scrollTop = i;
    await vi.advanceTimersByTimeAsync(2_500);
  }
  expect(uploadedSpans()).toHaveLength(12);
  readState.mockClear();
  touch("touchstart", 100);
  scroller.scrollTop = 42;
  expect(scroller.scrollTop).toBe(42);
  uninstall();
  const next = await setup(readState);
  next.touch("touchstart", 200);
  expect(readState).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  next.uninstall();
});

it("cleans up overlapping timelines in either order without displacing other owners", async () => {
  const original = Element.prototype.scrollIntoView;
  const first = await setup();
  const second = await setup();
  first.uninstall();
  const row = document.createElement("button");
  second.scroller.append(row);
  second.touch("touchstart", 100);
  row.scrollIntoView();
  second.uninstall();
  expect(uploadedSpans()[1]?.attributes["diagnostics.reason"]).toBe("scrollIntoView");
  expect(Element.prototype.scrollIntoView).toBe(original);
  const { scroller, uninstall, diagnostics } = await setup();
  const replacement = diagnostics.installTimelineScrollDiagnostics(scroller, () => ({}));
  uninstall();
  expect(Object.hasOwn(scroller, "scrollTop")).toBe(true);
  const other = vi.fn();
  scroller.scrollBy = other;
  replacement();
  expect(scroller.scrollBy).toBe(other);
  expect(Object.hasOwn(scroller, "scrollTo")).toBe(false);
  expect(Object.hasOwn(scroller, "scrollTop")).toBe(false);
  expect(Element.prototype.scrollIntoView).toBe(original);
});
