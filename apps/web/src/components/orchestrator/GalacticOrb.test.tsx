// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { GalacticOrb, type OrbTint } from "./GalacticOrb";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the same clip and speed through every change of voice state", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = async (tint: OrbTint, animated = true) => {
    await act(async () => {
      root.render(<GalacticOrb size={56} tint={tint} animated={animated} />);
    });
  };
  try {
    await render("user");
    const clip = container.querySelector("video");
    expect(clip).not.toBeNull();
    const rate = clip?.playbackRate;
    expect(play).toHaveBeenCalledTimes(1);
    for (const tint of ["assistant", "user", "waiting", "assistant"] as const) await render(tint);
    expect(container.querySelector("video")).toBe(clip);
    expect(clip?.playbackRate).toBe(rate);
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();

    await render("idle", false);
    expect(container.querySelector("video")).toBe(clip);
    expect(pause).toHaveBeenCalledTimes(1);

    await render("user", true);
    expect(play).toHaveBeenCalledTimes(2);
    let visibility: DocumentVisibilityState = "hidden";
    const visSpy = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(pause).toHaveBeenCalledTimes(2);
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(play).toHaveBeenCalledTimes(3);
    visSpy.mockRestore();
  } finally {
    await act(async () => root.unmount());
  }
});

it("skips mounting the video element on iOS WebKit to avoid CoreMedia decoder allocation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6.3 Mobile/15E148 Safari/604.1",
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<GalacticOrb size={56} tint="assistant" animated />);
    });
    expect(container.querySelector("video")).toBeNull();
    expect(container.querySelectorAll("img").length).toBeGreaterThanOrEqual(4);
  } finally {
    await act(async () => root.unmount());
  }
});

it("defaults to static rest state without starting corona animation or video playback", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<GalacticOrb size={44} tint="user" intensity={0.4} />);
    });
    const orb = container.querySelector(".galactic-orb");
    expect(orb?.hasAttribute("data-orb-animated")).toBe(false);
    expect(play).not.toHaveBeenCalled();
    expect(pause).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});
