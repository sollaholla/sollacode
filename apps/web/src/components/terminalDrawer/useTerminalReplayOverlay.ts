import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { Terminal } from "@xterm/xterm";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import {
  createTerminalReplayOverlayGate,
  shouldShowInitialTerminalReplayOverlay,
} from "../ThreadTerminalDrawer.logic";

export type TerminalReplayOverlayGate = ReturnType<typeof createTerminalReplayOverlayGate>;

export function useTerminalReplayOverlayState(params: {
  readonly locallyOpeningAtMount: boolean;
  readonly surfaceVisibleRef: RefObject<boolean>;
  readonly terminalRef: RefObject<Terminal | null>;
  readonly scheduleTerminalLayoutRef: RefObject<(() => void) | null>;
}) {
  const { locallyOpeningAtMount, surfaceVisibleRef, terminalRef, scheduleTerminalLayoutRef } =
    params;

  const [replayOverlayVisible, setReplayOverlayVisible] = useState(() =>
    shouldShowInitialTerminalReplayOverlay(locallyOpeningAtMount),
  );
  const replayOverlayRevealFrameRef = useRef<number | null>(null);
  const replayOverlayGateRef = useRef<TerminalReplayOverlayGate | null>(null);
  const visibilityRestorePendingRef = useRef(false);

  const scheduleReplayOverlayReveal = useCallback(() => {
    if (replayOverlayRevealFrameRef.current !== null) {
      return;
    }
    replayOverlayRevealFrameRef.current = window.requestAnimationFrame(() => {
      replayOverlayRevealFrameRef.current = null;
      setReplayOverlayVisible(false);
    });
  }, []);

  const replaceReplayOverlayGate = useCallback(
    (showOverlay: boolean) => {
      replayOverlayGateRef.current?.dispose();
      if (replayOverlayRevealFrameRef.current !== null) {
        window.cancelAnimationFrame(replayOverlayRevealFrameRef.current);
        replayOverlayRevealFrameRef.current = null;
      }
      setReplayOverlayVisible(showOverlay);
      const gate = createTerminalReplayOverlayGate(scheduleReplayOverlayReveal, {
        setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
        clearTimeout: (timeoutId) => window.clearTimeout(timeoutId),
      });
      replayOverlayGateRef.current = gate;
      return gate;
    },
    [scheduleReplayOverlayReveal],
  );

  const beginVisibilityRestore = useCallback(() => {
    if (visibilityRestorePendingRef.current) return;
    visibilityRestorePendingRef.current = true;
    replaceReplayOverlayGate(true);
  }, [replaceReplayOverlayGate]);

  const settleVisibilityRestore = useCallback(() => {
    if (!visibilityRestorePendingRef.current) return;
    if (!surfaceVisibleRef.current || document.visibilityState === "hidden") return;
    visibilityRestorePendingRef.current = false;
    scheduleTerminalLayoutRef.current?.();
    const terminal = terminalRef.current;
    if (terminal) terminal.refresh(0, terminal.rows - 1);
    replayOverlayGateRef.current?.markInitialReplayParsed();
  }, [scheduleTerminalLayoutRef, surfaceVisibleRef, terminalRef]);

  const disposeReplayOverlay = useCallback(() => {
    if (replayOverlayRevealFrameRef.current !== null) {
      window.cancelAnimationFrame(replayOverlayRevealFrameRef.current);
      replayOverlayRevealFrameRef.current = null;
    }
    replayOverlayGateRef.current?.dispose();
    replayOverlayGateRef.current = null;
    visibilityRestorePendingRef.current = false;
  }, []);

  return {
    replayOverlayVisible,
    replayOverlayGateRef,
    visibilityRestorePendingRef,
    replaceReplayOverlayGate,
    beginVisibilityRestore,
    settleVisibilityRestore,
    disposeReplayOverlay,
  };
}

export function useTerminalVisibilityRestoreEffects(params: {
  readonly environmentId: EnvironmentId;
  readonly terminalId: string;
  readonly threadId: ThreadId;
  readonly surfaceVisible: boolean;
  readonly beginVisibilityRestore: () => void;
  readonly settleVisibilityRestore: () => void;
}) {
  const {
    environmentId,
    terminalId,
    threadId,
    surfaceVisible,
    beginVisibilityRestore,
    settleVisibilityRestore,
  } = params;

  useEffect(() => {
    const handleDocumentVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        beginVisibilityRestore();
        return;
      }
      settleVisibilityRestore();
    };
    document.addEventListener("visibilitychange", handleDocumentVisibilityChange);
    if (document.visibilityState === "hidden") {
      beginVisibilityRestore();
    }
    return () => {
      document.removeEventListener("visibilitychange", handleDocumentVisibilityChange);
    };
  }, [beginVisibilityRestore, environmentId, settleVisibilityRestore, terminalId, threadId]);

  useEffect(() => {
    if (!surfaceVisible) {
      beginVisibilityRestore();
      return;
    }
    settleVisibilityRestore();
  }, [beginVisibilityRestore, settleVisibilityRestore, surfaceVisible]);
}
