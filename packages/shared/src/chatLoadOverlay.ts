/**
 * Shared constants and pure state transitions for smooth chat switching and
 * anti-flicker loading choreography across web, desktop, and mobile clients.
 *
 * Sequence:
 * 1. When switching from a visible chat to another chat, the current chat fades
 *    out quickly (`CHAT_LOAD_FADE_OUT_MS`) to a blank canvas.
 * 2. While blank (`"blank"`), the incoming chat mounts invisibly, loads, and
 *    reconciles its scroll position without visible flicker.
 * 3. Once the incoming chat UI settles, it fades in cleanly (`CHAT_LOAD_FADE_IN_MS`).
 * 4. If still loading or settling after `CHAT_LOAD_INDICATOR_DELAY_MS` (1s),
 *    fade in `"Loading chat"` with a loading wheel.
 * 5. Once settled (or after `CHAT_LOAD_EXPIRATION_MS` = 5s) while `"Loading chat"`
 *    is visible, fade `"Loading chat"` out (`CHAT_LOAD_INDICATOR_FADE_OUT_MS`) to a
 *    clean blank canvas before fading the settled chat in.
 */

export const CHAT_LOAD_INDICATOR_LABEL = "Loading chat" as const;
export const CHAT_LOAD_FADE_OUT_MS = 100;
export const CHAT_LOAD_INDICATOR_FADE_OUT_MS = 160;
export const CHAT_LOAD_FADE_IN_MS = 180;
export const CHAT_LOAD_INDICATOR_DELAY_MS = 1_000;
export const CHAT_LOAD_EXPIRATION_MS = 5_000;
export const CHAT_LOAD_SETTLE_QUIET_MS = 180;
export const CHAT_LOAD_SETTLE_SOFT_CAP_MS = 650;

export type ChatLoadTransitionPhase =
  | "fading-out"
  | "blank"
  | "loading-indicator"
  | "indicator-fading-out"
  | "visible";

export type ChatLoadTransitionEvent =
  | {
      readonly type: "switch";
      readonly enabled: boolean;
      readonly animateExit: boolean;
    }
  | { readonly type: "fade-out-complete" }
  | { readonly type: "indicator-delay-elapsed" }
  | { readonly type: "settled"; readonly animateIndicatorExit?: boolean }
  | { readonly type: "indicator-fade-out-complete" }
  | { readonly type: "expired"; readonly animateIndicatorExit?: boolean };

export function initialChatLoadPhase(enabled: boolean): ChatLoadTransitionPhase {
  return enabled ? "blank" : "visible";
}

export function transitionChatLoadPhase(
  phase: ChatLoadTransitionPhase,
  event: ChatLoadTransitionEvent,
): ChatLoadTransitionPhase {
  switch (event.type) {
    case "switch":
      if (!event.enabled) {
        return "visible";
      }
      if (
        event.animateExit &&
        (phase === "visible" || phase === "loading-indicator" || phase === "indicator-fading-out")
      ) {
        return "fading-out";
      }
      return "blank";
    case "fade-out-complete":
      return phase === "fading-out" ? "blank" : phase;
    case "indicator-delay-elapsed":
      return phase === "blank" ? "loading-indicator" : phase;
    case "settled":
      if (phase === "blank") {
        return "visible";
      }
      if (phase === "loading-indicator") {
        return event.animateIndicatorExit === false ? "visible" : "indicator-fading-out";
      }
      return phase;
    case "indicator-fade-out-complete":
      return phase === "indicator-fading-out" ? "visible" : phase;
    case "expired":
      if (phase === "loading-indicator" || phase === "indicator-fading-out") {
        return event.animateIndicatorExit === false ? "visible" : "indicator-fading-out";
      }
      return "visible";
  }
}

export function isChatLoadContentVisible(phase: ChatLoadTransitionPhase): boolean {
  return phase === "visible";
}

export function isChatLoadIndicatorVisible(phase: ChatLoadTransitionPhase): boolean {
  return phase === "loading-indicator";
}
