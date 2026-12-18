// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { VoiceOrb } from "./OrchestratorListeningOverlay";

function stubMatchMedia(matches: boolean) {
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
    media: query,
    onchange: null,
    addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
    addListener: (listener: () => void) => listeners.add(listener),
    removeListener: (listener: () => void) => listeners.delete(listener),
    dispatchEvent: () => true,
  }));
}

describe("VoiceOrb reduced-motion behavior", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("skips requestAnimationFrame looping, holds scale(1), and disables loader spin under reduced motion", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMatchMedia(true);
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);

    let emitLevels:
      | ((levels: { readonly mic: number; readonly assistant: number }) => void)
      | null = null;
    const subscribeLevels = (
      listener: (levels: { readonly mic: number; readonly assistant: number }) => void,
    ) => {
      emitLevels = listener;
      return () => {
        emitLevels = null;
      };
    };

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <VoiceOrb state="listening" working={true} subscribeLevels={subscribeLevels} />,
        );
      });

      expect(rafSpy).not.toHaveBeenCalled();

      const loaderSvg = container.querySelector("svg.lucide-loader");
      expect(loaderSvg).not.toBeNull();
      expect(loaderSvg?.getAttribute("class")).toContain("motion-reduce:animate-none");

      const orbRoot = container.querySelector<HTMLElement>("[data-orb-tint]");
      expect(orbRoot).not.toBeNull();
      expect(orbRoot?.style.transform).toBe("scale(1)");

      await act(async () => {
        root.render(
          <VoiceOrb state="listening" working={false} subscribeLevels={subscribeLevels} />,
        );
      });
      await act(async () => {
        emitLevels?.({ mic: 0.8, assistant: 0 });
      });

      expect(rafSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-voice-speaker="user"]')).not.toBeNull();
      expect(orbRoot?.style.transform).toBe("scale(1)");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
