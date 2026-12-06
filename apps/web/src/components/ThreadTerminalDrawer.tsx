import { useEnvironment } from "../state/environments";
import { useArtifactLinkOpener } from "../hooks/useArtifactLinkOpener";
import { isDesktopOwnedConnectionTarget } from "../connection/desktopLocal";
import { useAtomValue } from "@effect/atom-react";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { installConptyCursorStability } from "./terminal/cursorStability";

import {
  stripTerminalMouseReports,
  routeTerminalInput,
  stripTerminalUnbuttonedMouseMotionReports,
} from "../terminalMouseReports";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Terminal } from "@xterm/xterm";
import {
  type DragEvent as ReactDragEvent,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "~/lib/utils";
import { type TerminalContextSelection } from "~/lib/terminalContext";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { readLocalApi } from "~/localApi";
import { clientOwnsTerminalGeometry, terminalClientId } from "../terminalClientIdentity";
import { consumeTerminalGeometryActivation } from "../terminalGeometryActivation";
import { useAttachedTerminalSession } from "../state/terminalSessions";
import { TerminalSessionIcon } from "./chat/TerminalSessionIcon";
import { subscribeTerminalKeyboardInput } from "./terminal/keyboardInput";
import { TerminalMobileKeyBar } from "./terminal/TerminalMobileKeyBar";
import { resolveTerminalKeyboardInset } from "./terminal/terminalKeyboardInset";
import { serverEnvironment } from "../state/server";
import { previewEnvironment } from "../state/preview";
import { terminalEnvironment } from "../state/terminal";
import { useAtomCommand } from "../state/use-atom-command";
import {
  canResolveOsFilePaths,
  classifyTerminalFileDrop,
  collectTerminalDropInput,
  resolveOsFilePath,
  terminalFileDropPreviewsEqual,
  type TerminalFileDropPreview,
} from "../lib/terminalFileDrop";
import {
  TERMINAL_STALE_TRACKING_RESET,
  writeSystemMessage,
  writeTerminalBuffer,
  fitTerminalSafely,
  isReportablePtyGeometry,
  ensureTerminalUserActivityTracking,
  terminalBufferWritePlan,
  terminalWriteParsesStaleQueries,
  shouldFollowInitialTerminalTail,
  terminalReplayOverlayDisposition,
  shouldShowInitialTerminalReplayOverlay,
  createTerminalReplayOverlayGate,
  createTerminalInitialFollowTail,
  isMissingTerminalSessionError,
  createMissingTerminalSessionRecovery,
  runtimeEnvSignature,
  terminalThemeFromApp,
} from "./ThreadTerminalDrawer.logic";
import { useLatestRef, useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";
import {
  attachTerminalCustomKeyHandler,
  attachTerminalSelectionActions,
  createTerminalOscLinkHandler,
  createTerminalViewportLayoutController,
  registerTerminalLinkProvider,
  type TerminalViewportProps,
} from "./terminalDrawer/terminalViewportHelpers";
import { TerminalFileDropOverlay } from "./terminalDrawer/TerminalPaneChrome";
import {
  TerminalDrawerWorkspace,
  type ThreadTerminalDrawerProps,
} from "./terminalDrawer/TerminalDrawerWorkspace";

export function TerminalViewport({
  threadRef,
  threadId,
  terminalId,
  terminalLabel,
  cwd,
  worktreePath,
  runtimeEnv,
  onSessionExited,
  onAddTerminalContext,
  focusRequestId,
  autoFocus,
  surfaceVisible,
  geometrySurface = "drawer",
  locallyOpening,
  resizeEpoch,
  nudgeEpoch = 0,
  drawerHeight,
  keybindings,
}: TerminalViewportProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  /**
   * How much of the pane the phone keyboard is sitting on top of.
   *
   * The prompt, the line being typed and the mobile key bar all live at the
   * bottom of this pane, which is exactly what the keyboard covers - so
   * without this the only part of the terminal you are using is the part you
   * cannot see.
   */
  const [keyboardInset, setKeyboardInset] = useState(0);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const isTouch = window.matchMedia("(pointer: coarse)").matches;
    const sync = () => {
      const pane = paneRef.current;
      const textarea = terminalRef.current?.textarea ?? null;
      if (!pane) return;
      const rect = pane.getBoundingClientRect();
      setKeyboardInset(
        resolveTerminalKeyboardInset({
          paneBottom: rect.bottom,
          paneTop: rect.top,
          visualViewportHeight: viewport.height,
          visualViewportOffsetTop: viewport.offsetTop,
          terminalFocused: textarea !== null && document.activeElement === textarea,
          isPortrait: window.matchMedia("(orientation: portrait)").matches,
          isTouch,
        }),
      );
    };
    let frame: number | null = null;
    const scheduleSync = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        sync();
      });
    };
    sync();
    viewport.addEventListener("resize", scheduleSync);
    viewport.addEventListener("scroll", scheduleSync);
    // Focus moves without the viewport changing size (tapping between the
    // terminal and the composer while the keyboard is already up), and the
    // inset belongs to whichever of them currently owns it.
    document.addEventListener("focusin", scheduleSync);
    document.addEventListener("focusout", scheduleSync);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", scheduleSync);
      viewport.removeEventListener("scroll", scheduleSync);
      document.removeEventListener("focusin", scheduleSync);
      document.removeEventListener("focusout", scheduleSync);
    };
  }, []);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const scheduleTerminalLayoutRef = useRef<(() => void) | null>(null);
  const refreshTerminalLayoutRef = useRef<(() => void) | null>(null);
  const claimTerminalGeometryRef = useRef<(() => void) | null>(null);
  const initialFollowTailRef = useRef<ReturnType<typeof createTerminalInitialFollowTail> | null>(
    null,
  );
  const missingSessionRecoveryRef = useRef<ReturnType<
    typeof createMissingTerminalSessionRecovery
  > | null>(null);
  /**
   * Outstanding replay writes whose bytes xterm has not finished parsing.
   * Non-zero means any status report coming back out of the terminal is an
   * answer to a question inside replayed history, not to a live one.
   */
  const replayParseInFlightRef = useRef(0);
  const threadEnvironment = useEnvironment(threadRef.environmentId);
  const { openArtifactLink } = useArtifactLinkOpener(threadRef.environmentId);
  const openTerminalArtifactLink = useEffectEvent(openArtifactLink);
  const isRemoteClient =
    typeof window !== "undefined" &&
    (window.desktopBridge === undefined ||
      (threadEnvironment !== null &&
        !isDesktopOwnedConnectionTarget(threadEnvironment.entry.target)));
  const remoteClientRef = useLatestRef(isRemoteClient);
  const environmentId = threadRef.environmentId;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const openInPreferredEditor = useOpenInPreferredEditor(
    environmentId,
    serverConfig?.availableEditors ?? [],
  );
  const openTerminalPath = useEffectEvent((target: string) => openInPreferredEditor(target));
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const runTerminalWrite = useAtomCommand(terminalEnvironment.write, {
    reportFailure: false,
  });
  const runTerminalResize = useAtomCommand(terminalEnvironment.resize, {
    reportFailure: false,
  });
  const runTerminalOpen = useAtomCommand(terminalEnvironment.open, {
    reportFailure: false,
  });
  const hasHandledExitRef = useRef(false);
  const keybindingsRef = useRef(keybindings);
  const runtimeEnvKey = useMemo(() => runtimeEnvSignature(runtimeEnv), [runtimeEnv]);
  const handleSessionExited = useEffectEvent(() => {
    onSessionExited();
  });
  const handleAddTerminalContext = useEffectEvent((selection: TerminalContextSelection) => {
    onAddTerminalContext(selection);
  });
  const readTerminalLabel = useEffectEvent(() => terminalLabel);
  const terminalSession = useAttachedTerminalSession({
    environmentId,
    terminal: {
      threadId,
      terminalId,
      cwd,
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(runtimeEnv ? { env: runtimeEnv } : {}),
    },
  });
  const refreshTerminalSession = useEffectEvent(() => {
    terminalSession.refresh();
  });
  const writeTerminal = useEffectEvent((data: string, claimsGeometry = true) =>
    runTerminalWrite({
      environmentId,
      input: {
        threadId,
        terminalId,
        data,
        ...(claimsGeometry ? { clientId: terminalClientId() } : {}),
      },
    }),
  );
  const [fileDropPreview, setFileDropPreview] = useState<TerminalFileDropPreview | null>(null);
  const openTerminalSession = useEffectEvent(() => {
    const geometry = fitAddonRef.current?.proposeDimensions();
    // A pane opened mid-animation can fit a degenerate grid; spawn at the
    // default size instead and let the settled layout commit the real one.
    const usable = geometry && isReportablePtyGeometry(geometry) ? geometry : null;
    return runTerminalOpen({
      environmentId,
      input: {
        threadId,
        terminalId,
        cwd,
        worktreePath: worktreePath ?? null,
        cols: usable ? usable.cols : 80,
        rows: usable ? usable.rows : 24,
        ...(runtimeEnv ? { env: runtimeEnv } : {}),
        clientId: terminalClientId(),
      },
    });
  });
  const resizeTerminal = useEffectEvent((cols: number, rows: number, claimGeometry = false) =>
    runTerminalResize({
      environmentId,
      input: { threadId, terminalId, cols, rows, clientId: terminalClientId(), claimGeometry },
    }),
  );
  const terminalBuffer = terminalSession.buffer;
  const terminalStreamCursor = terminalSession.streamCursor;
  const terminalReplayGeometry = terminalSession.replayGeometry;
  const terminalReplayComplete = terminalSession.replayComplete;
  const replayRefreshGenerationRef = useRef<object | null>(null);
  const terminalError = terminalSession.error;
  const terminalStatus = terminalSession.status;
  const terminalVersion = terminalSession.version;
  const terminalHasRunningSubprocess = terminalSession.hasRunningSubprocess;
  const codexCursorRef = useRef(false);
  useIsomorphicLayoutEffect(() => {
    codexCursorRef.current = terminalSession.summary?.label.trim().toLowerCase() === "codex";
  });
  const cursorStabilityRef = useRef<ReturnType<typeof installConptyCursorStability> | null>(null);
  // TerminalViewport is keyed by terminal id. Preserve whether this instance
  // was born from a local open even after metadata confirms it and removes the
  // id from the pending-open set.
  const locallyOpeningAtMountRef = useRef(locallyOpening);
  const localOpenGeometryClaimPendingRef = useRef(locallyOpening);
  const [replayOverlayVisible, setReplayOverlayVisible] = useState(() =>
    shouldShowInitialTerminalReplayOverlay(locallyOpeningAtMountRef.current),
  );
  const replayOverlayRevealFrameRef = useRef<number | null>(null);
  const replayOverlayGateRef = useRef<ReturnType<typeof createTerminalReplayOverlayGate> | null>(
    null,
  );
  const scheduleReplayOverlayReveal = useEffectEvent(() => {
    if (replayOverlayRevealFrameRef.current !== null) {
      return;
    }
    replayOverlayRevealFrameRef.current = window.requestAnimationFrame(() => {
      replayOverlayRevealFrameRef.current = null;
      setReplayOverlayVisible(false);
    });
  });
  const replaceReplayOverlayGate = useEffectEvent((showOverlay: boolean) => {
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
  });
  const surfaceVisibleRef = useLatestRef(surfaceVisible);
  const visibilityRestorePendingRef = useRef(false);
  const beginVisibilityRestore = useEffectEvent(() => {
    if (visibilityRestorePendingRef.current) return;
    visibilityRestorePendingRef.current = true;
    replaceReplayOverlayGate(true);
  });
  const settleVisibilityRestore = useEffectEvent(() => {
    if (!visibilityRestorePendingRef.current) return;
    if (!surfaceVisibleRef.current || document.visibilityState === "hidden") return;
    visibilityRestorePendingRef.current = false;
    scheduleTerminalLayoutRef.current?.();
    const terminal = terminalRef.current;
    if (terminal) terminal.refresh(0, terminal.rows - 1);
    replayOverlayGateRef.current?.markInitialReplayParsed();
  });
  const terminalHasRunningSubprocessRef = useLatestRef(terminalHasRunningSubprocess);
  const keyboardInputRef = useRef<ReturnType<typeof subscribeTerminalKeyboardInput> | null>(null);
  const serverCols = terminalSession.summary?.cols;
  const serverRows = terminalSession.summary?.rows;
  const serverWindowsPty = terminalSession.summary?.windowsPty;
  const serverWindowsPtyRef = useLatestRef(serverWindowsPty);
  const serverGeometryRef = useRef<{ cols: number; rows: number } | null>(null);
  useIsomorphicLayoutEffect(() => {
    serverGeometryRef.current =
      serverCols !== undefined && serverRows !== undefined
        ? { cols: serverCols, rows: serverRows }
        : null;
  });
  const serverGeometryOwner = terminalSession.summary?.geometryOwner;
  const serverGeometryOwnerRef = useRef<string | undefined>(undefined);
  useIsomorphicLayoutEffect(() => {
    serverGeometryOwnerRef.current = serverGeometryOwner;
  });
  useEffect(() => {
    // Another client resized the shared PTY or geometry ownership moved
    // (someone typed on another machine, or this one took over). Re-run
    // layout: mirrors adopt the authoritative grid scaled into their pane,
    // a new owner commits its local fit. The scheduler coalesces to a
    // no-op when nothing actually changed.
    scheduleTerminalLayoutRef.current?.();
  }, [serverCols, serverRows, serverGeometryOwner]);
  const previousSessionRef = useRef({
    streamCursor: terminalStreamCursor,
    buffer: terminalBuffer,
    error: terminalError,
    status: terminalStatus,
    version: terminalVersion,
  });

  useEffect(() => {
    keybindingsRef.current = keybindings;
  }, [keybindings]);

  useEffect(() => {
    const mount = containerRef.current;
    if (!mount) return;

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
    const usesTouchKeyboard =
      typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
    const inputDisposable = subscribeTerminalKeyboardInput(terminal, usesTouchKeyboard, (data) => {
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
        ownsGeometry: clientOwnsTerminalGeometry(
          serverGeometryOwnerRef.current,
          terminalClientId(),
        ),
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
          handleSessionExited();
          return;
        }
        reportInputFailure(message);
      })();
    });

    keyboardInputRef.current = inputDisposable;

    const selectionActions = attachTerminalSelectionActions({
      mount,
      terminal,
      terminalRef,
      containerRef,
      localApi,
      terminalId,
      readTerminalLabel,
      onAddTerminalContext: handleAddTerminalContext,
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

    return () => {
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
      if (replayOverlayRevealFrameRef.current !== null) {
        window.cancelAnimationFrame(replayOverlayRevealFrameRef.current);
        replayOverlayRevealFrameRef.current = null;
      }
      replayOverlayGateRef.current?.dispose();
      replayOverlayGateRef.current = null;
      visibilityRestorePendingRef.current = false;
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
    };
  }, [cwd, environmentId, runtimeEnvKey, terminalId, threadId, worktreePath]);

  useEffect(() => {
    if (!surfaceVisible || !document.hasFocus() || terminalStatus !== "running") {
      return;
    }
    const activated =
      autoFocus && consumeTerminalGeometryActivation(threadRef, terminalId, geometrySurface);
    if (activated || localOpenGeometryClaimPendingRef.current) {
      localOpenGeometryClaimPendingRef.current = false;
      claimTerminalGeometryRef.current?.();
    }
  }, [
    autoFocus,
    surfaceVisible,
    focusRequestId,
    terminalStatus,
    threadRef,
    terminalId,
    geometrySurface,
  ]);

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
  }, [environmentId, terminalId, threadId]);

  useEffect(() => {
    if (!surfaceVisible) {
      beginVisibilityRestore();
      return;
    }
    settleVisibilityRestore();
  }, [surfaceVisible]);

  const staleTrackingResetDoneRef = useRef(false);
  useEffect(() => {
    if (terminalRef.current)
      terminalRef.current.options.windowsPty = serverWindowsPtyRef.current ?? {};
  }, [serverWindowsPty?.backend, serverWindowsPty?.buildNumber]);
  useEffect(() => {
    const terminal = terminalRef.current;
    const current = {
      streamCursor: terminalStreamCursor,
      buffer: terminalBuffer,
      error: terminalError,
      status: terminalStatus,
      version: terminalVersion,
    };
    if (!terminal) {
      previousSessionRef.current = current;
      return;
    }

    const previous = previousSessionRef.current;
    if (current.error !== null && current.error !== previous.error) {
      replayOverlayGateRef.current?.revealImmediately();
      if (!isMissingTerminalSessionError(current.error)) {
        writeSystemMessage(terminal, current.error);
      }
    }
    if (
      current.version === previous.version &&
      current.streamCursor?.generation === previous.streamCursor?.generation
    ) {
      previousSessionRef.current = current;
      return;
    }

    const writePlan = terminalBufferWritePlan(previous.buffer, current.buffer, {
      previous: previous.streamCursor,
      current: current.streamCursor,
    });
    if (writePlan.kind === "replace" && terminalReplayComplete === false) {
      // A cached/hidden consumer can miss more bytes than its rolling buffer
      // retains. Ask for a new screen, never reset xterm with a partial tail.
      const generation = current.streamCursor?.generation ?? null;
      if (replayRefreshGenerationRef.current !== generation) {
        replayRefreshGenerationRef.current = generation;
        refreshTerminalSession();
      }
      return;
    }
    replayRefreshGenerationRef.current = null;
    const replayOverlayDisposition = terminalReplayOverlayDisposition({
      previousVersion: previous.version,
      currentVersion: current.version,
      currentLength: current.buffer.length,
    });
    const shouldFollowInitialTail = shouldFollowInitialTerminalTail({
      previousVersion: previous.version,
      currentLength: current.buffer.length,
    });
    const initialFollowTail = initialFollowTailRef.current;
    const replayOverlayGate = replayOverlayGateRef.current;
    const isCatchUpWrite = previous.version > 0 && writePlan.data.length > 0;
    if (shouldFollowInitialTail) {
      initialFollowTail?.start();
    }
    if (isCatchUpWrite) {
      replayOverlayGate?.beginCatchUpWrite();
    }
    // Replayed bytes carry the foreground program's own OSC colour queries.
    // Parsing them makes xterm answer questions that were already answered
    // when they were first asked, and the late replies are typed into
    // whatever is reading the line now. Mark the window so the input path can
    // drop them. A live append to a visible pane is NOT marked: xterm emits
    // its reply synchronously while parsing that very chunk, so marking every
    // write swallowed every answer a running program was waiting for.
    const parsesStaleQueries = terminalWriteParsesStaleQueries({
      writeKind: writePlan.kind,
      dataLength: writePlan.data.length,
      previousVersion: previous.version,
      surfaceVisible: surfaceVisibleRef.current,
      documentHidden: document.visibilityState === "hidden",
      visibilityRestorePending: visibilityRestorePendingRef.current,
    });
    if (parsesStaleQueries) {
      replayParseInFlightRef.current += 1;
    }
    const endReplayParseWindow = () => {
      if (parsesStaleQueries && replayParseInFlightRef.current > 0) {
        replayParseInFlightRef.current -= 1;
      }
    };
    const settleReplayWrite =
      shouldFollowInitialTail || replayOverlayDisposition === "reveal-after-write" || isCatchUpWrite
        ? () => {
            endReplayParseWindow();
            if (shouldFollowInitialTail) {
              initialFollowTail?.settle();
            }
            if (replayOverlayDisposition === "reveal-after-write") {
              replayOverlayGate?.markInitialReplayParsed();
            } else if (isCatchUpWrite) {
              replayOverlayGate?.endCatchUpWrite();
            }
          }
        : writePlan.data.length > 0
          ? endReplayParseWindow
          : undefined;
    if (writePlan.kind === "append") {
      if (writePlan.data.length > 0) {
        terminal.write(writePlan.data, settleReplayWrite);
      }
    } else {
      if (terminalReplayGeometry) {
        terminal.resize(terminalReplayGeometry.cols, terminalReplayGeometry.rows);
      }
      cursorStabilityRef.current?.reset();
      writeTerminalBuffer(terminal, writePlan.data, () => {
        settleReplayWrite?.();
        scheduleTerminalLayoutRef.current?.();
      });
      // Legacy logs can contain abandoned tracking; canonical screens carry
      // the live program's modes and must retain them on passive attachment.
      if (!terminalReplayGeometry) {
        terminal.write(TERMINAL_STALE_TRACKING_RESET);
        staleTrackingResetDoneRef.current = true;
      }
    }
    if (replayOverlayDisposition === "reveal-now") {
      replayOverlayGate?.revealImmediately();
    }
    terminal.clearSelection();

    if (shouldFollowInitialTail) {
      // Repaint the restored screen locally. Reattachment must not resize
      // the shared PTY just to provoke another program redraw.
      window.requestAnimationFrame(() => {
        refreshTerminalLayoutRef.current?.();
      });
    }

    if (current.status === "running") {
      hasHandledExitRef.current = false;
    } else if (
      (current.status === "closed" || current.status === "exited") &&
      current.status !== previous.status &&
      !hasHandledExitRef.current
    ) {
      hasHandledExitRef.current = true;
      writeSystemMessage(
        terminal,
        current.status === "closed" ? "Terminal closed" : "Process exited",
      );
      window.setTimeout(() => {
        if (hasHandledExitRef.current) {
          handleSessionExited();
        }
      }, 0);
    }

    previousSessionRef.current = current;
  }, [
    autoFocus,
    terminalBuffer,
    terminalStreamCursor,
    terminalReplayGeometry,
    terminalReplayComplete,
    terminalError,
    terminalStatus,
    terminalVersion,
    // Recreating xterm must replay the existing snapshot even if no new PTY bytes arrive.
    cwd,
    environmentId,
    runtimeEnvKey,
    terminalId,
    threadId,
    worktreePath,
  ]);

  // A pane whose session no longer exists server-side was explicitly closed
  // (possibly on another machine): the server refuses to resurrect closed
  // sessions on attach, so the lookup failure is the close notification for
  // viewers that missed the live "closed" event (asleep, reconnecting,
  // restarted). Close the pane instead of leaving a dead error surface —
  // that is what kept pane layouts permanently diverged between machines.
  useEffect(() => {
    const recovery = missingSessionRecoveryRef.current;
    if (terminalStatus !== "error" || !isMissingTerminalSessionError(terminalError)) {
      recovery?.reset();
      return;
    }
    // Attaching is passive viewing: a pane closed on another client must stay
    // closed. Only explicit keyboard input may resurrect a stale session. If
    // that user-driven reopen is refreshing this failed subscription, let it
    // finish before deciding the stale pane is gone.
    if (recovery?.isActive() && terminalSession.isPending) return;
    handleSessionExited();
  }, [terminalError, terminalSession.isPending, terminalStatus, terminalVersion]);

  // With only a shell in the foreground, any mouse/focus tracking modes left
  // over from replayed TUI bytes are stale: xterm would type mouse reports
  // into the prompt as garbage on every cursor move. Reset the modes locally
  // once per idle episode (declared after the replay effect so the reset
  // queues behind replayed bytes). A program that wants tracking re-enables
  // it itself, and the guard re-arms whenever a subprocess is running.
  useEffect(() => {
    if (terminalReplayGeometry || terminalStatus !== "running" || terminalHasRunningSubprocess) {
      staleTrackingResetDoneRef.current = false;
      return;
    }
    if (staleTrackingResetDoneRef.current) return;
    const terminal = terminalRef.current;
    if (!terminal) return;
    staleTrackingResetDoneRef.current = true;
    terminal.write(TERMINAL_STALE_TRACKING_RESET);
  }, [terminalReplayGeometry, terminalHasRunningSubprocess, terminalStatus, terminalVersion]);

  useEffect(() => {
    if (!autoFocus || replayOverlayVisible) return;
    const terminal = terminalRef.current;
    if (!terminal) return;
    const frame = window.requestAnimationFrame(() => {
      terminal.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [autoFocus, focusRequestId, replayOverlayVisible]);

  useEffect(() => {
    scheduleTerminalLayoutRef.current?.();
  }, [drawerHeight, environmentId, resizeEpoch, terminalId, threadId]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      refreshTerminalLayoutRef.current?.();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [nudgeEpoch]);
  const updateFileDropPreview = (preview: TerminalFileDropPreview | null) => {
    setFileDropPreview((current) =>
      terminalFileDropPreviewsEqual(current, preview) ? current : preview,
    );
  };
  const classifyCurrentFileDrop = (types: Iterable<string>) =>
    classifyTerminalFileDrop(Array.from(types), {
      canResolveOsFilePaths: canResolveOsFilePaths(),
    });
  const handleFileDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    const preview = classifyCurrentFileDrop(event.dataTransfer.types);
    if (preview.kind === "ignore") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = preview.kind === "accept" ? "copy" : "none";
    updateFileDropPreview(preview);
  };
  const handleFileDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    updateFileDropPreview(null);
  };
  const handleFileDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    const preview = classifyCurrentFileDrop(event.dataTransfer.types);
    if (preview.kind === "ignore") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    updateFileDropPreview(null);
    if (preview.kind !== "accept") {
      return;
    }
    const input = collectTerminalDropInput({
      types: Array.from(event.dataTransfer.types),
      files: Array.from(event.dataTransfer.files),
      getData: (type) => event.dataTransfer.getData(type),
      resolveFilePath: (file) => resolveOsFilePath(file, window.desktopBridge?.getPathForFile),
      canResolveOsFilePaths: canResolveOsFilePaths(),
    });
    if (input === null || input.length === 0) {
      const activeTerminal = terminalRef.current;
      if (activeTerminal) {
        writeSystemMessage(activeTerminal, "Could not read a file path from that drop.");
      }
      return;
    }
    void (async () => {
      const result = await writeTerminal(input);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) {
          return;
        }
        const error = squashAtomCommandFailure(result);
        writeSystemMessage(
          activeTerminal,
          error instanceof Error ? error.message : "Failed to type the dropped path",
        );
      }
    })();
  };

  useEffect(() => {
    if (fileDropPreview === null) {
      return;
    }
    const clear = () => setFileDropPreview(null);
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, [fileDropPreview]);

  return (
    <div
      ref={paneRef}
      data-terminal-version={terminalVersion}
      data-terminal-status={terminalStatus}
      data-terminal-pending={terminalSession.isPending && terminalVersion === 0}
      className="relative flex h-full w-full flex-col overflow-hidden rounded-[4px] bg-background"
      // Padding rather than a transform: the xterm container is `flex-1`, so
      // this shrinks the terminal itself and the fit addon reflows to the
      // smaller box. Moving the pane instead would leave rows rendered under
      // the keyboard and simply hide them.
      style={keyboardInset > 0 ? { paddingBottom: keyboardInset } : undefined}
      onDragEnter={handleFileDragOver}
      onDragOver={handleFileDragOver}
      onDragLeave={handleFileDragLeave}
      onDrop={handleFileDrop}
    >
      <div
        ref={containerRef}
        className="min-h-0 w-full flex-1 overflow-hidden rounded-[4px] bg-background"
      />
      <TerminalMobileKeyBar
        onReadClipboard={() => navigator.clipboard.readText()}
        onSend={(data) => {
          // An interrupt, a history recall or a paste all change the line out
          // from under whatever the dictation buffer last contributed, so stop
          // reconciling against it.
          keyboardInputRef.current?.reset();
          // Deliberately no focus() here. These bytes go straight to the PTY,
          // so the terminal does not need the caret - and focusing it on a
          // phone raises the software keyboard, which is the opposite of what
          // this bar is for. Whatever had focus keeps it: the keyboard stays
          // down if it was down, and up if it was up.
          void writeTerminal(data);
        }}
      />
      <div
        aria-hidden={!replayOverlayVisible}
        aria-live="polite"
        className={cn(
          "absolute inset-0 z-20 flex items-center justify-center rounded-[4px] bg-background transition-opacity duration-150",
          replayOverlayVisible ? "opacity-100" : "pointer-events-none opacity-0",
        )}
        data-terminal-replay-overlay={replayOverlayVisible ? "visible" : "hidden"}
        role="status"
      >
        <div className="flex max-w-56 items-center gap-3 rounded-[10px] border border-[var(--line)] bg-[var(--card)] px-4 py-3">
          <TerminalSessionIcon className="size-4 text-primary" working={false} />
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">Restoring terminal</p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Catching up with session history…
            </p>
          </div>
        </div>
      </div>
      {fileDropPreview && fileDropPreview.kind !== "ignore" ? (
        <TerminalFileDropOverlay preview={fileDropPreview} />
      ) : null}
    </div>
  );
}

export default function ThreadTerminalDrawer(props: ThreadTerminalDrawerProps) {
  return <TerminalDrawerWorkspace {...props} ViewportComponent={TerminalViewport} />;
}
