import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ResolvedKeybindingsConfig, ScopedThreadRef } from "@t3tools/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import type { RefObject } from "react";
import type { TerminalContextSelection } from "~/lib/terminalContext";
import { readLocalApi } from "~/localApi";
import type { useAttachedTerminalSession } from "../../state/terminalSessions";
import { clientOwnsTerminalGeometry, terminalClientId } from "../../terminalClientIdentity";
import {
  routeTerminalInput,
  stripTerminalMouseReports,
  stripTerminalUnbuttonedMouseMotionReports,
} from "../../terminalMouseReports";
import { installConptyCursorStability } from "../terminal/cursorStability";
import type { subscribeTerminalKeyboardInput } from "../terminal/keyboardInput";
import {
  createMissingTerminalSessionRecovery,
  createTerminalInitialFollowTail,
  ensureTerminalUserActivityTracking,
  fitTerminalSafely,
  isMissingTerminalSessionError,
  isReportablePtyGeometry,
  shouldShowInitialTerminalReplayOverlay,
  terminalThemeFromApp,
  writeSystemMessage,
} from "../ThreadTerminalDrawer.logic";
import {
  attachTerminalCustomKeyHandler,
  attachTerminalSelectionActions,
  createTerminalOscLinkHandler,
  createTerminalViewportLayoutController,
  registerTerminalLinkProvider,
} from "./terminalViewportHelpers";
import type { TerminalReplayOverlayGate } from "./useTerminalReplayOverlay";
import type { TerminalViewportSession } from "./useTerminalViewportSession";

export interface PreviousTerminalSessionSnapshot {
  readonly streamCursor: ReturnType<typeof useAttachedTerminalSession>["streamCursor"];
  readonly buffer: string;
  readonly error: string | null;
  readonly status: ReturnType<typeof useAttachedTerminalSession>["status"];
  readonly version: number;
}

export type TerminalWindowsPty = NonNullable<
  ReturnType<typeof useAttachedTerminalSession>["summary"]
>["windowsPty"];

export type TerminalKeyboardInputHandle = ReturnType<typeof subscribeTerminalKeyboardInput>;

export interface MountTerminalViewportParams {
  readonly mount: HTMLDivElement;
  readonly cwd: string;
  readonly threadRef: ScopedThreadRef;
  readonly terminalId: string;
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly terminalRef: RefObject<Terminal | null>;
  readonly fitAddonRef: RefObject<FitAddon | null>;
  readonly cursorStabilityRef: RefObject<ReturnType<typeof installConptyCursorStability> | null>;
  readonly codexCursorRef: RefObject<boolean>;
  readonly scheduleTerminalLayoutRef: RefObject<(() => void) | null>;
  readonly refreshTerminalLayoutRef: RefObject<(() => void) | null>;
  readonly claimTerminalGeometryRef: RefObject<(() => void) | null>;
  readonly initialFollowTailRef: RefObject<ReturnType<
    typeof createTerminalInitialFollowTail
  > | null>;
  readonly missingSessionRecoveryRef: RefObject<ReturnType<
    typeof createMissingTerminalSessionRecovery
  > | null>;
  readonly keyboardInputRef: RefObject<TerminalKeyboardInputHandle | null>;
  readonly keybindingsRef: RefObject<ResolvedKeybindingsConfig>;
  readonly surfaceVisibleRef: RefObject<boolean>;
  readonly terminalHasRunningSubprocessRef: RefObject<boolean>;
  readonly replayParseInFlightRef: RefObject<number>;
  readonly serverWindowsPtyRef: RefObject<TerminalWindowsPty | undefined>;
  readonly serverGeometryRef: RefObject<{ cols: number; rows: number } | null>;
  readonly serverGeometryOwnerRef: RefObject<string | undefined>;
  readonly remoteClientRef: RefObject<boolean>;
  readonly locallyOpeningAtMountRef: RefObject<boolean>;
  readonly previousSessionRef: RefObject<PreviousTerminalSessionSnapshot>;
  readonly openTerminalArtifactLink: TerminalViewportSession["openTerminalArtifactLink"];
  readonly openTerminalPath: TerminalViewportSession["openTerminalPath"];
  readonly openPreview: TerminalViewportSession["openPreview"];
  readonly writeTerminal: TerminalViewportSession["writeTerminal"];
  readonly openTerminalSession: TerminalViewportSession["openTerminalSession"];
  readonly resizeTerminal: TerminalViewportSession["resizeTerminal"];
  readonly refreshTerminalSession: TerminalViewportSession["refreshTerminalSession"];
  readonly replaceReplayOverlayGate: (showOverlay: boolean) => TerminalReplayOverlayGate;
  readonly disposeReplayOverlay: () => void;
  readonly readTerminalLabel: () => string;
  readonly onSessionExited: () => void;
  readonly onAddTerminalContext: (selection: TerminalContextSelection) => void;
  readonly subscribeKeyboardInput: (
    terminal: Terminal,
    onInput: (data: string) => void,
  ) => TerminalKeyboardInputHandle;
}

function createTerminalInputRouter(params: {
  readonly terminal: Terminal;
  readonly terminalHasRunningSubprocessRef: RefObject<boolean>;
  readonly replayParseInFlightRef: RefObject<number>;
  readonly serverGeometryOwnerRef: RefObject<string | undefined>;
  readonly missingSessionRecoveryRef: RefObject<ReturnType<
    typeof createMissingTerminalSessionRecovery
  > | null>;
  readonly writeTerminal: TerminalViewportSession["writeTerminal"];
  readonly onSessionExited: () => void;
}): (data: string) => void {
  const {
    terminal,
    terminalHasRunningSubprocessRef,
    replayParseInFlightRef,
    serverGeometryOwnerRef,
    missingSessionRecoveryRef,
    writeTerminal,
    onSessionExited,
  } = params;

  // Stale tracking modes can flood one failed write per mouse-move; echoing
  // each rejection into the terminal buries the prompt. Print a repeated
  // failure once per quiet window instead.
  let lastInputFailure: { message: string; at: number } | null = null;
  const reportInputFailure = (message: string) => {
    const now = Date.now();
    if (
      lastInputFailure &&
      lastInputFailure.message === message &&
      now - lastInputFailure.at < 5_000
    ) {
      lastInputFailure.at = now;
      return;
    }
    lastInputFailure = { message, at: now };
    writeSystemMessage(terminal, message);
  };

  return (data) => {
    // Preserve actionable TUI mouse input, but never forward no-button
    // pointer motion. Multiple attached clients can otherwise produce a
    // write/repaint loop quickly enough to make the whole terminal UI
    // unresponsive, including its split and stop controls.
    const actionableData = stripTerminalUnbuttonedMouseMotionReports(data);
    // A bare shell never wants mouse/focus reports; dropping them here is
    // the backstop for tracking modes the local resets could not reach.
    const mouseFiltered = terminalHasRunningSubprocessRef.current
      ? actionableData
      : stripTerminalMouseReports(actionableData);
    // Only while replayed history is still being parsed: see
    // `stripTerminalStatusReportReplies`. Reported on a phone, where
    // unfocusing the pane replays the buffer and filled the prompt with
    // `]4;1;rgb:…` palette replies that the agent then answered.
    const routed = routeTerminalInput(mouseFiltered, {
      replaying: replayParseInFlightRef.current > 0,
      ownsGeometry: clientOwnsTerminalGeometry(serverGeometryOwnerRef.current, terminalClientId()),
    });
    const payload = routed.data;
    if (payload.length === 0) {
      return;
    }
    void (async () => {
      const result = await writeTerminal(payload, routed.claimsGeometry);
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      const message = error instanceof Error ? error.message : "Terminal write failed";
      // The server no longer knows this session (e.g. it restarted under
      // us). Respawn once instead of rejecting every keystroke forever.
      if (isMissingTerminalSessionError(message)) {
        const recovered = await missingSessionRecoveryRef.current?.recover();
        if (recovered === true) return;
        reportInputFailure(message);
        onSessionExited();
        return;
      }
      reportInputFailure(message);
    })();
  };
}

/**
 * Instantiates xterm.js, loads addons, binds layout/input/link/selection/theme
 * observers, and returns a single teardown handle for the mount effect.
 */
export function mountTerminalViewport(params: MountTerminalViewportParams) {
  const {
    mount,
    cwd,
    threadRef,
    terminalId,
    containerRef,
    terminalRef,
    fitAddonRef,
    cursorStabilityRef,
    codexCursorRef,
    scheduleTerminalLayoutRef,
    refreshTerminalLayoutRef,
    claimTerminalGeometryRef,
    initialFollowTailRef,
    missingSessionRecoveryRef,
    keyboardInputRef,
    keybindingsRef,
    surfaceVisibleRef,
    terminalHasRunningSubprocessRef,
    replayParseInFlightRef,
    serverWindowsPtyRef,
    serverGeometryRef,
    serverGeometryOwnerRef,
    remoteClientRef,
    locallyOpeningAtMountRef,
    previousSessionRef,
    openTerminalArtifactLink,
    openTerminalPath,
    openPreview,
    writeTerminal,
    openTerminalSession,
    resizeTerminal,
    refreshTerminalSession,
    replaceReplayOverlayGate,
    disposeReplayOverlay,
    readTerminalLabel,
    onSessionExited,
    onAddTerminalContext,
    subscribeKeyboardInput,
  } = params;

  ensureTerminalUserActivityTracking();
  const localApi = readLocalApi();

  const fitAddon = new FitAddon();
  const terminal = new Terminal({
    linkHandler: createTerminalOscLinkHandler({
      localApi,
      getTerminal: () => terminalRef.current,
    }),
    windowsPty: serverWindowsPtyRef.current ?? {},
    cursorBlink: false,
    lineHeight: 1,
    fontSize: 12,
    scrollback: 5_000,
    smoothScrollDuration: 0,
    allowTransparency: false,
    cursorStyle: "bar",
    cursorWidth: 2,
    fontWeight: "400",
    fontWeightBold: "600",
    fontFamily:
      '"JetBrains Mono Variable", "JetBrains Mono", "SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
    theme: terminalThemeFromApp(mount),
  });
  terminal.loadAddon(fitAddon);
  terminal.open(mount);
  // Use the GPU renderer for dense terminal grids. The DOM renderer remains
  // available when WebGL is unsupported or its context is lost.
  try {
    const webglAddon = new WebglAddon();
    webglAddon.onContextLoss(() => {
      webglAddon.dispose();
    });
    terminal.loadAddon(webglAddon);
  } catch {
    // WebGL unavailable — fall back to the DOM renderer.
  }
  const cursorStability = installConptyCursorStability(terminal, () => codexCursorRef.current);
  cursorStabilityRef.current = cursorStability;
  // Parse history at the grid that produced it, before fitting this viewer.
  // Absolute cursor positions cannot be replayed correctly at a different width.
  const replayGeometry = serverGeometryRef.current;
  if (replayGeometry && isReportablePtyGeometry(replayGeometry)) {
    terminal.resize(replayGeometry.cols, replayGeometry.rows);
  } else {
    fitTerminalSafely(fitAddon);
  }

  terminalRef.current = terminal;
  fitAddonRef.current = fitAddon;
  replaceReplayOverlayGate(
    shouldShowInitialTerminalReplayOverlay(locallyOpeningAtMountRef.current),
  );
  previousSessionRef.current = {
    streamCursor: undefined,
    buffer: "",
    status: "closed",
    error: null,
    version: 0,
  };
  const initialFollowTail = createTerminalInitialFollowTail(() => terminal.scrollToBottom(), {
    setInterval: (callback, delayMs) => window.setInterval(callback, delayMs),
    clearInterval: (intervalId) => window.clearInterval(intervalId),
    setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
    clearTimeout: (timeoutId) => window.clearTimeout(timeoutId),
  });
  initialFollowTailRef.current = initialFollowTail;
  const missingSessionRecovery = createMissingTerminalSessionRecovery({
    announce: () => writeSystemMessage(terminal, "Terminal session not found — restarting it…"),
    reopen: async () => (await openTerminalSession())._tag === "Success",
    refresh: refreshTerminalSession,
  });
  missingSessionRecoveryRef.current = missingSessionRecovery;

  const layoutController = createTerminalViewportLayoutController({
    mount,
    terminal,
    terminalRef,
    fitAddonRef,
    surfaceVisibleRef,
    serverGeometryRef,
    serverGeometryOwnerRef,
    resizeTerminal,
  });
  claimTerminalGeometryRef.current = layoutController.claimGeometry;
  scheduleTerminalLayoutRef.current = layoutController.schedule;
  refreshTerminalLayoutRef.current = layoutController.refresh;
  const resizeObserver =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
          layoutController.schedule();
        });
  resizeObserver?.observe(mount);

  const sendTerminalInput = async (data: string, fallbackError: string) => {
    const activeTerminal = terminalRef.current;
    if (!activeTerminal) return;
    const result = await writeTerminal(data);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      writeSystemMessage(activeTerminal, error instanceof Error ? error.message : fallbackError);
    }
  };

  attachTerminalCustomKeyHandler({
    terminal,
    keybindingsRef,
    sendTerminalInput,
  });

  const terminalLinksDisposable = registerTerminalLinkProvider({
    terminal,
    terminalRef,
    cwd,
    threadRef,
    localApi,
    remoteClientRef,
    openTerminalArtifactLink,
    openPreview,
    openTerminalPath,
  });

  const inputRouter = createTerminalInputRouter({
    terminal,
    terminalHasRunningSubprocessRef,
    replayParseInFlightRef,
    serverGeometryOwnerRef,
    missingSessionRecoveryRef,
    writeTerminal,
    onSessionExited,
  });
  const inputDisposable = subscribeKeyboardInput(terminal, inputRouter);
  keyboardInputRef.current = inputDisposable;

  const selectionActions = attachTerminalSelectionActions({
    mount,
    terminal,
    terminalRef,
    containerRef,
    localApi,
    terminalId,
    readTerminalLabel,
    onAddTerminalContext,
  });

  const themeObserver = new MutationObserver(() => {
    const activeTerminal = terminalRef.current;
    if (!activeTerminal) return;
    activeTerminal.options.theme = terminalThemeFromApp(containerRef.current);
    activeTerminal.refresh(0, activeTerminal.rows - 1);
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style", "data-color-theme"],
  });

  layoutController.schedule();
  const fitTimer = window.setTimeout(layoutController.schedule, 30);

  // Focus schedules a size check without forcing another PTY repaint.
  const handleWindowFocusNudge = () => {
    layoutController.schedule();
  };
  window.addEventListener("focus", handleWindowFocusNudge);
  window.addEventListener("blur", handleWindowFocusNudge);
  const handleLayoutPointerRelease = () => {
    if (layoutController.hasPendingSettleCommit()) layoutController.schedule();
  };
  window.addEventListener("pointerup", handleLayoutPointerRelease);
  window.addEventListener("pointercancel", handleLayoutPointerRelease);
  // Becoming the driver happens on the first real interaction after a
  // focus switch; re-run layout then so this pane reclaims its fit (the
  // scheduler coalesces to a no-op when nothing changed).
  const handleUserActivityLayout = () => {
    layoutController.claimGeometry();
  };
  mount.addEventListener("keydown", handleUserActivityLayout, {
    capture: true,
    passive: true,
  });
  mount.addEventListener("pointerdown", handleUserActivityLayout, {
    capture: true,
    passive: true,
  });

  return {
    dispose: () => {
      window.clearTimeout(fitTimer);
      window.removeEventListener("focus", handleWindowFocusNudge);
      window.removeEventListener("blur", handleWindowFocusNudge);
      window.removeEventListener("pointerup", handleLayoutPointerRelease);
      window.removeEventListener("pointercancel", handleLayoutPointerRelease);
      mount.removeEventListener("keydown", handleUserActivityLayout, { capture: true });
      mount.removeEventListener("pointerdown", handleUserActivityLayout, { capture: true });
      resizeObserver?.disconnect();
      layoutController.dispose();
      inputDisposable.dispose();
      if (keyboardInputRef.current === inputDisposable) keyboardInputRef.current = null;
      selectionActions.dispose();
      terminalLinksDisposable.dispose();
      themeObserver.disconnect();
      if (scheduleTerminalLayoutRef.current === layoutController.schedule) {
        scheduleTerminalLayoutRef.current = null;
      }
      refreshTerminalLayoutRef.current = null;
      claimTerminalGeometryRef.current = null;
      if (initialFollowTailRef.current === initialFollowTail) {
        initialFollowTailRef.current = null;
      }
      disposeReplayOverlay();
      initialFollowTail.dispose();
      if (missingSessionRecoveryRef.current === missingSessionRecovery) {
        missingSessionRecoveryRef.current = null;
      }
      missingSessionRecovery.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      cursorStability.dispose();
      cursorStabilityRef.current = null;
      terminal.dispose();
    },
  };
}
