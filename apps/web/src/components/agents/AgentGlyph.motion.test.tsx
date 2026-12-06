// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { AgentGlyph } from "./AgentGlyph";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("moves only by transform: no reduced motion, offline or hidden gestures, no image swaps", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        private callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void,
      ) {}
      observe(target: Element) {
        this.callback([{ isIntersecting: true, target }]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  let reduced = true;
  let visibility: DocumentVisibilityState = "visible";
  const preference = Object.assign(new EventTarget(), {
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
  });
  Object.defineProperty(preference, "matches", { get: () => reduced });
  vi.spyOn(window, "matchMedia").mockReturnValue(preference as unknown as MediaQueryList);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  const container = document.createElement("div");
  const root = createRoot(container);
  document.body.append(container);
  const render = async (online: boolean, mood?: "idle" | "waiting" | "happy") => {
    await act(async () => {
      root.render(<AgentGlyph agentId="agent-0" online={online} mood={mood} />);
    });
  };
  const previous = HTMLElement.prototype.animate;
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value: animate,
  });
  try {
    await render(true);
    const sources = () => [...container.querySelectorAll("img")].map((image) => image.src);
    const before = sources();
    expect(before).toHaveLength(3);
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(animate).not.toHaveBeenCalled();

    // Even with reduced motion off, an idle orb stays still with zero timers.
    reduced = false;
    await act(async () => {
      preference.dispatchEvent(new Event("change"));
    });
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(animate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // An active mood (waiting) schedules periodic gestures while visible.
    await render(true, "waiting");
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(animate).toHaveBeenCalled();
    expect(sources()).toEqual(before);

    const playedWhileVisible = animate.mock.calls.length;
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(animate).toHaveBeenCalledTimes(playedWhileVisible);
    expect(vi.getTimerCount()).toBe(0);

    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const beforeMood = animate.mock.calls.length;
    await render(true, "happy");
    expect(animate.mock.calls.length).toBeGreaterThan(beforeMood);

    const beforeOffline = animate.mock.calls.length;
    await render(false, "waiting");
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(animate).toHaveBeenCalledTimes(beforeOffline);
    expect(container.querySelector("span")?.dataset.online).toBe("false");
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: previous,
    });
    container.remove();
  }
});

it("leaves a playing clip alone when the mood changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  document.body.append(container);
  const render = async (mood: "idle" | "working") => {
    await act(async () => {
      root.render(<AgentGlyph agentId="agent-0" online live mood={mood} />);
    });
  };
  try {
    await render("idle");
    const clip = container.querySelector("video");
    expect(clip).not.toBeNull();
    const rate = clip?.playbackRate;
    await render("working");
    await render("idle");
    expect(container.querySelector("video")).toBe(clip);
    expect(clip?.playbackRate).toBe(rate);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("plays the moving galaxy clip for working and speaking moods while visible and stops when idle or hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        private callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void,
      ) {}
      observe(target: Element) {
        this.callback([{ isIntersecting: true, target }]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  let visibility: DocumentVisibilityState = "visible";
  const preference = Object.assign(new EventTarget(), {
    media: "(prefers-reduced-motion: reduce)",
    matches: false,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
  });
  vi.spyOn(window, "matchMedia").mockReturnValue(preference as unknown as MediaQueryList);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  const playMock = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const pauseMock = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const previousAnimate = HTMLElement.prototype.animate;
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value: vi.fn(() => ({ cancel: vi.fn() })),
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  document.body.append(container);
  const render = async (mood: "idle" | "working" | "speaking") => {
    await act(async () => {
      root.render(<AgentGlyph agentId="agent-0" online mood={mood} />);
    });
  };
  try {
    await render("idle");
    expect(container.querySelector("video")).toBeNull();

    await render("working");
    expect(container.querySelector("video")).not.toBeNull();
    expect(playMock).toHaveBeenCalledTimes(1);

    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(pauseMock).toHaveBeenCalledTimes(1);

    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(playMock).toHaveBeenCalledTimes(2);

    await render("speaking");
    expect(container.querySelector("video")).not.toBeNull();

    await render("idle");
    expect(container.querySelector("video")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: previousAnimate,
    });
    container.remove();
  }
});

it("avoids mounting <video> decoders on iOS WebKit so tiny avatars stay on WebP stills", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const originalUa = navigator.userAgent;
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15",
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  document.body.append(container);
  try {
    await act(async () => {
      root.render(<AgentGlyph agentId="agent-0" online live mood="working" />);
    });
    expect(container.querySelector("video")).toBeNull();
    expect(container.querySelectorAll("img")).toHaveLength(3);
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: originalUa,
    });
    container.remove();
  }
});
