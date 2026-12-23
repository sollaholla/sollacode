// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { restorePageAfterKeyboard } from "./restorePageAfterKeyboard";

const SCREEN_HEIGHT = 812;
const KEYBOARD_HEIGHT = 300;

/** The parts of an iPhone's window that move: happy-dom has no visual viewport of its own. */
class FakeVisualViewport extends EventTarget {
  height = SCREEN_HEIGHT;
  offsetTop = 0;
  scale = 1;
}

let viewport: FakeVisualViewport;
let coarsePointer: boolean;
let scrollTo: ReturnType<typeof vi.fn>;
let dispose: () => void;

beforeEach(() => {
  viewport = new FakeVisualViewport();
  coarsePointer = true;
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", SCREEN_HEIGHT);
  vi.stubGlobal("scrollY", 0);
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({ matches: query === "(pointer: coarse)" && coarsePointer, media: query }) as MediaQueryList,
  );
  scrollTo = vi.fn(() => {
    vi.stubGlobal("scrollY", 0);
    viewport.offsetTop = 0;
  });
  vi.stubGlobal("scrollTo", scrollTo);
  document.body.innerHTML = '<div id="root"><textarea></textarea><button>Steer</button></div>';
  dispose = restorePageAfterKeyboard(window);
});

afterEach(() => {
  dispose();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const field = () => document.querySelector("textarea")!;
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

async function openKeyboard() {
  field().focus();
  viewport.height = SCREEN_HEIGHT - KEYBOARD_HEIGHT;
  viewport.offsetTop = 267;
  vi.stubGlobal("scrollY", 267);
  viewport.dispatchEvent(new Event("resize"));
  await nextFrame();
}

async function closeKeyboard() {
  viewport.height = SCREEN_HEIGHT;
  viewport.dispatchEvent(new Event("resize"));
  await nextFrame();
}

it.each([
  ["blurred", () => field().blur()],
  ["disabled while it had focus", () => void (field().disabled = true)],
  ["removed while it had focus", () => field().remove()],
])("puts the page back after the keyboard closes on a field that was %s", async (_, leave) => {
  await openKeyboard();
  expect(scrollTo).not.toHaveBeenCalled();
  expect(window.scrollY).toBe(267);

  leave();
  await nextFrame();
  expect(scrollTo).not.toHaveBeenCalled(); // The keyboard is still sliding away.
  await closeKeyboard();
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
  expect(window.scrollY).toBe(0);
  expect(viewport.offsetTop).toBe(0);
});

it("puts back an app shell that was scrolled instead of the window", async () => {
  const root = document.getElementById("root")!;
  root.scrollTop = 40;
  document.body.scrollTop = 12;
  await closeKeyboard();
  expect(root.scrollTop).toBe(0);
  expect(document.body.scrollTop).toBe(0);
});

it("leaves the page alone while someone types, with or without an on-screen keyboard", async () => {
  await openKeyboard();
  viewport.dispatchEvent(new Event("scroll"));
  await closeKeyboard();
  expect(document.activeElement).toBe(field());
  expect(scrollTo).not.toHaveBeenCalled();
});

it.each([
  ["pinch-zoomed in", () => void (viewport.scale = 1.5)],
  ["using a mouse", () => void (coarsePointer = false)],
  ["already in place", () => void ((viewport.offsetTop = 0), vi.stubGlobal("scrollY", 0))],
])("does nothing when the person is %s", async (_, arrange) => {
  viewport.offsetTop = 50;
  vi.stubGlobal("scrollY", 50);
  arrange();
  await closeKeyboard();
  expect(scrollTo).not.toHaveBeenCalled();
});

it("asks a browser that refuses to move only once, then again after the next keyboard", async () => {
  scrollTo.mockImplementation(() => viewport.dispatchEvent(new Event("scroll")));
  await openKeyboard();
  field().blur();
  await closeKeyboard();
  await nextFrame();
  viewport.dispatchEvent(new Event("scroll"));
  await nextFrame();
  expect(scrollTo).toHaveBeenCalledTimes(1);

  await openKeyboard();
  field().blur();
  await closeKeyboard();
  expect(scrollTo).toHaveBeenCalledTimes(2);
});

it("stops once uninstalled, even with a check already waiting", async () => {
  viewport.offsetTop = 267;
  viewport.dispatchEvent(new Event("resize"));
  dispose();
  await nextFrame();
  await closeKeyboard();
  expect(scrollTo).not.toHaveBeenCalled();
});
