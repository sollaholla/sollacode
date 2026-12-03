// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  CHAT_LOAD_INDICATOR_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_LABEL,
} from "@t3tools/shared/chatLoadOverlay";

import { ChatLoadIndicator, chatTimelineTransitionClassName } from "./ChatLoadOverlay";

describe("ChatLoadIndicator", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders nothing while hidden so no spinner stays mounted", async () => {
    await act(async () => {
      root.render(<ChatLoadIndicator visible={false} />);
    });

    expect(host.querySelector("[data-chat-load-indicator]")).toBeNull();
  });

  it("fades in 'Loading chat' when shown and unmounts completely after fading out", async () => {
    const rafCallbacks: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    await act(async () => {
      root.render(<ChatLoadIndicator visible />);
    });

    const indicator = host.querySelector<HTMLElement>("[data-chat-load-indicator]");
    expect(indicator).not.toBeNull();
    expect(indicator?.textContent).toContain(CHAT_LOAD_INDICATOR_LABEL);
    expect(indicator?.className).toContain("pointer-events-none");
    expect(indicator?.className).toContain("opacity-0");

    // First rAF paints opacity-0; opacity-100 starts only on the second rAF.
    await act(async () => {
      for (const cb of rafCallbacks.splice(0)) {
        cb(16);
      }
    });
    expect(indicator?.className).toContain("opacity-0");

    await act(async () => {
      for (const cb of rafCallbacks.splice(0)) {
        cb(32);
      }
    });
    expect(indicator?.className).toContain("opacity-100");

    await act(async () => {
      root.render(<ChatLoadIndicator visible={false} />);
    });
    expect(indicator?.className).toContain("opacity-0");
    expect(indicator?.getAttribute("data-chat-load-indicator")).toBe("fading-out");

    await act(async () => {
      vi.advanceTimersByTime(CHAT_LOAD_INDICATOR_FADE_OUT_MS + 20);
    });
    expect(host.querySelector("[data-chat-load-indicator]")).toBeNull();
  });

  it("cancels fade-out unmount if visible turns back on before the fade-out completes", async () => {
    const rafCallbacks: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    await act(async () => {
      root.render(<ChatLoadIndicator visible />);
    });
    for (let step = 0; step < 2; step += 1) {
      await act(async () => {
        for (const cb of rafCallbacks.splice(0)) cb((step + 1) * 16);
      });
    }
    expect(host.querySelector<HTMLElement>("[data-chat-load-indicator]")?.className).toContain(
      "opacity-100",
    );

    await act(async () => {
      root.render(<ChatLoadIndicator visible={false} />);
    });
    await act(async () => {
      vi.advanceTimersByTime(CHAT_LOAD_INDICATOR_FADE_OUT_MS / 2);
    });
    await act(async () => {
      root.render(<ChatLoadIndicator visible />);
    });
    await act(async () => {
      vi.advanceTimersByTime(CHAT_LOAD_INDICATOR_FADE_OUT_MS + 50);
    });
    expect(host.querySelector("[data-chat-load-indicator]")).not.toBeNull();
    for (let step = 0; step < 2; step += 1) {
      await act(async () => {
        for (const cb of rafCallbacks.splice(0)) cb((step + 3) * 16);
      });
    }
    expect(host.querySelector<HTMLElement>("[data-chat-load-indicator]")?.className).toContain(
      "opacity-100",
    );
  });

  it("fades in cleanly from hidden -> visible -> hidden under StrictMode", async () => {
    const rafCallbacks: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafCallbacks[id - 1] = () => {};
    });

    await act(async () => {
      root.render(
        <StrictMode>
          <ChatLoadIndicator visible={false} />
        </StrictMode>,
      );
    });
    expect(host.querySelector("[data-chat-load-indicator]")).toBeNull();

    await act(async () => {
      root.render(
        <StrictMode>
          <ChatLoadIndicator visible />
        </StrictMode>,
      );
    });
    const indicator = host.querySelector<HTMLElement>("[data-chat-load-indicator]");
    expect(indicator?.className).toContain("opacity-0");

    await act(async () => {
      for (const cb of rafCallbacks.splice(0)) cb(16);
    });
    expect(indicator?.className).toContain("opacity-0");

    await act(async () => {
      for (const cb of rafCallbacks.splice(0)) cb(32);
    });
    expect(indicator?.className).toContain("opacity-100");

    await act(async () => {
      root.render(
        <StrictMode>
          <ChatLoadIndicator visible={false} />
        </StrictMode>,
      );
    });
    expect(indicator?.className).toContain("opacity-0");
    await act(async () => {
      vi.advanceTimersByTime(CHAT_LOAD_INDICATOR_FADE_OUT_MS + 20);
    });
    expect(host.querySelector("[data-chat-load-indicator]")).toBeNull();
  });

  it("maps transition phases to fast fade-out, instant blank, indicator fade-out, and clean fade-in classes", () => {
    expect(chatTimelineTransitionClassName("fading-out")).toContain("opacity-0");
    expect(chatTimelineTransitionClassName("fading-out")).toContain("duration-100");
    expect(chatTimelineTransitionClassName("blank")).toContain("opacity-0");
    expect(chatTimelineTransitionClassName("blank")).toContain("duration-0");
    expect(chatTimelineTransitionClassName("loading-indicator")).toContain("opacity-0");
    expect(chatTimelineTransitionClassName("indicator-fading-out")).toContain("opacity-0");
    expect(chatTimelineTransitionClassName("indicator-fading-out")).toContain("duration-0");
    expect(chatTimelineTransitionClassName("visible")).toContain("opacity-100");
    expect(chatTimelineTransitionClassName("visible")).toContain("duration-[180ms]");
  });
});
