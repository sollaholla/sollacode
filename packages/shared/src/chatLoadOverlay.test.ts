import { describe, expect, it } from "vite-plus/test";
import {
  CHAT_LOAD_EXPIRATION_MS,
  CHAT_LOAD_FADE_IN_MS,
  CHAT_LOAD_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_DELAY_MS,
  CHAT_LOAD_INDICATOR_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_LABEL,
  CHAT_LOAD_SETTLE_QUIET_MS,
  CHAT_LOAD_SETTLE_SOFT_CAP_MS,
  initialChatLoadPhase,
  isChatLoadContentVisible,
  isChatLoadIndicatorVisible,
  transitionChatLoadPhase,
} from "./chatLoadOverlay.ts";

describe("chatLoadOverlay", () => {
  it("uses the configured timing bounds and indicator copy", () => {
    expect(CHAT_LOAD_INDICATOR_LABEL).toBe("Loading chat");
    expect(CHAT_LOAD_FADE_OUT_MS).toBe(100);
    expect(CHAT_LOAD_INDICATOR_FADE_OUT_MS).toBe(160);
    expect(CHAT_LOAD_FADE_IN_MS).toBe(180);
    expect(CHAT_LOAD_INDICATOR_DELAY_MS).toBe(1_000);
    expect(CHAT_LOAD_EXPIRATION_MS).toBe(5_000);
    expect(CHAT_LOAD_SETTLE_QUIET_MS).toBe(180);
    expect(CHAT_LOAD_SETTLE_SOFT_CAP_MS).toBe(650);
    expect(CHAT_LOAD_SETTLE_SOFT_CAP_MS).toBeGreaterThan(CHAT_LOAD_SETTLE_QUIET_MS);
  });

  it("starts blank when enabled and visible when disabled", () => {
    expect(initialChatLoadPhase(true)).toBe("blank");
    expect(initialChatLoadPhase(false)).toBe("visible");
  });

  it("fades out a visible chat, stays blank while settling, and fades in when settled quickly", () => {
    let phase = transitionChatLoadPhase("visible", {
      type: "switch",
      enabled: true,
      animateExit: true,
    });
    expect(phase).toBe("fading-out");
    expect(isChatLoadContentVisible(phase)).toBe(false);
    expect(isChatLoadIndicatorVisible(phase)).toBe(false);

    // Stale settle events from the exiting chat must not reveal early.
    phase = transitionChatLoadPhase(phase, { type: "settled" });
    expect(phase).toBe("fading-out");

    phase = transitionChatLoadPhase(phase, { type: "fade-out-complete" });
    expect(phase).toBe("blank");
    expect(isChatLoadIndicatorVisible(phase)).toBe(false);

    phase = transitionChatLoadPhase(phase, { type: "settled" });
    expect(phase).toBe("visible");
    expect(isChatLoadContentVisible(phase)).toBe(true);

    // Late 1s indicator timer firing after settle is ignored.
    expect(transitionChatLoadPhase(phase, { type: "indicator-delay-elapsed" })).toBe("visible");
  });

  it("shows the loading indicator after 1s and fades it out before revealing the chat", () => {
    let phase = initialChatLoadPhase(true);
    expect(phase).toBe("blank");

    phase = transitionChatLoadPhase(phase, { type: "indicator-delay-elapsed" });
    expect(phase).toBe("loading-indicator");
    expect(isChatLoadIndicatorVisible(phase)).toBe(true);
    expect(isChatLoadContentVisible(phase)).toBe(false);

    phase = transitionChatLoadPhase(phase, { type: "settled" });
    expect(phase).toBe("indicator-fading-out");
    expect(isChatLoadIndicatorVisible(phase)).toBe(false);
    expect(isChatLoadContentVisible(phase)).toBe(false);

    phase = transitionChatLoadPhase(phase, { type: "indicator-fade-out-complete" });
    expect(phase).toBe("visible");
    expect(isChatLoadContentVisible(phase)).toBe(true);

    // Reduced motion can bypass the indicator fade-out dwell.
    expect(
      transitionChatLoadPhase("loading-indicator", {
        type: "settled",
        animateIndicatorExit: false,
      }),
    ).toBe("visible");
  });

  it("reveals the chat on 5s hard expiration, fading out the indicator first when animated", () => {
    expect(transitionChatLoadPhase("fading-out", { type: "expired" })).toBe("visible");
    expect(transitionChatLoadPhase("blank", { type: "expired" })).toBe("visible");
    expect(transitionChatLoadPhase("loading-indicator", { type: "expired" })).toBe(
      "indicator-fading-out",
    );
    expect(transitionChatLoadPhase("indicator-fading-out", { type: "expired" })).toBe(
      "indicator-fading-out",
    );
    expect(
      transitionChatLoadPhase("loading-indicator", {
        type: "expired",
        animateIndicatorExit: false,
      }),
    ).toBe("visible");
    expect(
      transitionChatLoadPhase("indicator-fading-out", {
        type: "expired",
        animateIndicatorExit: false,
      }),
    ).toBe("visible");
  });

  it("handles rapid retargeting without replaying exit animation or colliding with a fading indicator", () => {
    expect(
      transitionChatLoadPhase("fading-out", {
        type: "switch",
        enabled: true,
        animateExit: true,
      }),
    ).toBe("blank");
    expect(
      transitionChatLoadPhase("blank", {
        type: "switch",
        enabled: true,
        animateExit: true,
      }),
    ).toBe("blank");
    expect(
      transitionChatLoadPhase("loading-indicator", {
        type: "switch",
        enabled: true,
        animateExit: true,
      }),
    ).toBe("fading-out");
    expect(
      transitionChatLoadPhase("indicator-fading-out", {
        type: "switch",
        enabled: true,
        animateExit: true,
      }),
    ).toBe("fading-out");
    expect(
      transitionChatLoadPhase("loading-indicator", {
        type: "switch",
        enabled: true,
        animateExit: false,
      }),
    ).toBe("blank");
    expect(
      transitionChatLoadPhase("visible", {
        type: "switch",
        enabled: true,
        animateExit: false,
      }),
    ).toBe("blank");
    expect(
      transitionChatLoadPhase("loading-indicator", {
        type: "switch",
        enabled: false,
        animateExit: false,
      }),
    ).toBe("visible");
  });
});
