import {
  CHAT_LOAD_INDICATOR_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_LABEL,
  type ChatLoadTransitionPhase,
} from "@t3tools/shared/chatLoadOverlay";
import { LoaderCircleIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "~/lib/utils";

const INDICATOR_UNMOUNT_BUFFER_MS = 20;

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Delayed loading indicator shown only when a chat stays blank past 1 second
 * while loading or settling. Bounded to a compact centered badge rather than a
 * full-viewport overlay so Mobile Safari never retargets taps behind it, and
 * unmounted completely once faded out so no spinner remains active on GPU.
 */
export function ChatLoadIndicator({ visible }: { readonly visible: boolean }) {
  const [mounted, setMounted] = useState(visible);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (visible) {
      if (!mounted) {
        setMounted(true);
        return;
      }
      if (prefersReducedMotion()) {
        setShown(true);
        return;
      }
      // Wait two animation frames after mount so the browser paints opacity-0
      // before transitioning to opacity-100; a single rAF runs pre-paint and
      // lets Chromium/WebKit skip the CSS transition.
      let innerFrame: number | null = null;
      const outerFrame = requestAnimationFrame(() => {
        innerFrame = requestAnimationFrame(() => {
          setShown(true);
        });
      });
      return () => {
        cancelAnimationFrame(outerFrame);
        if (innerFrame !== null) {
          cancelAnimationFrame(innerFrame);
        }
      };
    }

    setShown(false);
    if (!mounted) return;
    const durationMs = prefersReducedMotion()
      ? 0
      : CHAT_LOAD_INDICATOR_FADE_OUT_MS + INDICATOR_UNMOUNT_BUFFER_MS;
    const unmountTimer = globalThis.setTimeout(() => {
      setMounted(false);
    }, durationMs);
    return () => globalThis.clearTimeout(unmountTimer);
  }, [mounted, visible]);

  if (!mounted) {
    return null;
  }

  return (
    <div
      aria-busy={visible}
      aria-label={CHAT_LOAD_INDICATOR_LABEL}
      aria-live="polite"
      className={cn(
        "pointer-events-none absolute left-1/2 top-1/2 z-30 -translate-x-1/2 -translate-y-1/2 transition-opacity ease-out motion-reduce:transition-none",
        shown ? "opacity-100 duration-[180ms]" : "opacity-0 duration-[160ms]",
      )}
      data-chat-load-indicator={visible ? "visible" : "fading-out"}
      role="status"
    >
      <div className="flex items-center gap-2.5 rounded-full border border-border/60 bg-card/90 px-3.5 py-2 text-muted-foreground shadow-sm backdrop-blur-sm">
        <LoaderCircleIcon
          aria-hidden
          className="size-4 shrink-0 animate-spin text-muted-foreground"
        />
        <span className="text-xs font-medium tracking-tight text-foreground/90">
          {CHAT_LOAD_INDICATOR_LABEL}
        </span>
      </div>
    </div>
  );
}

export function chatTimelineTransitionClassName(phase: ChatLoadTransitionPhase): string {
  switch (phase) {
    case "fading-out":
      return "pointer-events-none opacity-0 duration-100";
    case "blank":
    case "loading-indicator":
    case "indicator-fading-out":
      return "pointer-events-none opacity-0 duration-0";
    case "visible":
      return "opacity-100 duration-[180ms]";
  }
}
