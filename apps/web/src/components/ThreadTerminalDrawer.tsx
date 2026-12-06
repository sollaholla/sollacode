import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { useEnvironment } from "../state/environments";
import { useArtifactLinkOpener } from "../hooks/useArtifactLinkOpener";
import { isDesktopOwnedConnectionTarget } from "../connection/desktopLocal";
import { useIsMobile } from "../hooks/useMediaQuery";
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
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  BanIcon,
  FilesIcon,
  Globe,
  Maximize2Icon,
  Minimize2Icon,
  Plus,
  SquareSplitHorizontal,
  SquareSplitVertical,
  Trash2,
  XIcon,
} from "lucide-react";
import {
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import { Terminal } from "@xterm/xterm";
import {
  type DragEvent as ReactDragEvent,
  Fragment,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { type TerminalContextSelection } from "~/lib/terminalContext";
import { useOpenInPreferredEditor } from "../editorPreferences";
import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalLinkActivation,
  resolvePathLinkTarget,
  resolveWrappedTerminalLinkRange,
  wrappedTerminalLinkRangeIntersectsBufferLine,
} from "../terminal-links";
import {
  isDiffToggleShortcut,
  isTerminalClearShortcut,
  isTerminalCloseShortcut,
  isTerminalNewShortcut,
  isTerminalSplitShortcut,
  isTerminalSplitVerticalShortcut,
  isTerminalToggleShortcut,
  terminalDeleteShortcutData,
  terminalNavigationShortcutData,
} from "../keybindings";
import {
  isBrowserPaneId,
  MAX_TERMINALS_PER_GROUP,
  type TerminalPaneLayout,
  type ThreadTerminalGroup,
} from "../types";
import {
  layoutLeafIds,
  listDropPlacementForPoint,
  MIN_PANE_FRACTION,
  normalizeGroupLayout,
  type ListDropPlacement,
  type PaneDropZone,
  paneDropZoneForPoint,
} from "../terminalPaneLayout";
import { readLocalApi } from "~/localApi";
import { clientOwnsTerminalGeometry, terminalClientId } from "../terminalClientIdentity";
import {
  consumeTerminalGeometryActivation,
  type TerminalGeometrySurface,
} from "../terminalGeometryActivation";
import { useAttachedTerminalSession, useKnownTerminalSessions } from "../state/terminalSessions";
import { TerminalSessionIcon } from "./chat/TerminalSessionIcon";
import { subscribeTerminalKeyboardInput } from "./terminal/keyboardInput";
import { TerminalMobileKeyBar } from "./terminal/TerminalMobileKeyBar";
import { resolveTerminalKeyboardInset } from "./terminal/terminalKeyboardInset";
import { TerminalLaunchPad, type TerminalLaunchProvider } from "./terminal/TerminalLaunchPad";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./ui/menu";
import { terminalCommandProviderDriver } from "@t3tools/shared/terminalProvider";
import { serverEnvironment } from "../state/server";
import { previewEnvironment } from "../state/preview";
import { terminalEnvironment } from "../state/terminal";
import {
  DEFAULT_TERMINAL_SIDEBAR_WIDTH,
  MAX_TERMINAL_SIDEBAR_WIDTH,
  MIN_TERMINAL_SIDEBAR_WIDTH,
  type TerminalGroupListPlacement,
  type TerminalSidebarPlacement,
  useTerminalUiStateStore,
} from "../terminalUiStateStore";
import { openTerminalLinkInPreview } from "./preview/openTerminalLinkInPreview";
import { useAtomCommand } from "../state/use-atom-command";
import {
  canResolveOsFilePaths,
  classifyTerminalFileDrop,
  collectTerminalDropInput,
  resolveOsFilePath,
  TERMINAL_GROUP_DRAG_MIME,
  TERMINAL_PANE_DRAG_MIME,
  terminalFileDropPreviewsEqual,
  type TerminalFileDropPreview,
} from "../lib/terminalFileDrop";

import {
  EMPTY_TERMINAL_IDS,
  TERMINAL_PTY_RESIZE_SETTLE_MS,
  TERMINAL_STALE_TRACKING_RESET,
  dataTransferHasType,
  clampDrawerHeight,
  writeSystemMessage,
  writeTerminalBuffer,
  fitTerminalSafely,
  proposeTerminalDimensions,
  fitAndRefreshTerminalViewport,
  canSplitTerminalGroup,
  isReportablePtyGeometry,
  terminalLayoutChangeClaimsGeometry,
  ensureTerminalUserActivityTracking,
  clientIsGeometryDriver,
  planTerminalResizeSync,
  terminalViewportPreviewScale,
  applyTerminalViewportPreviewScale,
  terminalBufferWritePlan,
  terminalWriteParsesStaleQueries,
  shouldFollowInitialTerminalTail,
  terminalReplayOverlayDisposition,
  shouldShowInitialTerminalReplayOverlay,
  createTerminalReplayOverlayGate,
  hasRenderableTerminalViewportSize,
  createTerminalInitialFollowTail,
  isMissingTerminalSessionError,
  createMissingTerminalSessionRecovery,
  createTerminalLayoutScheduler,
  runtimeEnvSignature,
  terminalThemeFromApp,
  getTerminalSelectionRect,
  resolveTerminalSelectionActionPosition,
  terminalSelectionActionDelayForClickCount,
  shouldHandleTerminalSelectionMouseUp,
  isTerminalPointerHeld,
  lastTerminalUserActivityAt,
  noteTerminalUserActivity,
} from "./ThreadTerminalDrawer.logic";

type SidebarDropTarget =
  | {
      kind: "terminal";
      groupId: string;
      terminalId: string;
      placement: ListDropPlacement;
    }
  | {
      kind: "group";
      groupId: string;
      placement: ListDropPlacement | "into";
    };

function SidebarDropLine({ placement }: { placement: ListDropPlacement }) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-primary",
        placement === "before" ? "top-0" : "bottom-0",
      )}
    />
  );
}

interface TerminalViewportProps {
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  terminalId: string;
  terminalLabel: string;
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  onSessionExited: () => void;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  focusRequestId: number;
  autoFocus: boolean;
  surfaceVisible: boolean;
  geometrySurface?: TerminalGeometrySurface;
  locallyOpening: boolean;
  resizeEpoch: number;
  /**
   * Bump when the pane returns to view (thread switch, drawer reopen).
   * Refresh the renderer after reattachment; an unchanged cell grid never
   * sends a synthetic PTY resize.
   */
  nudgeEpoch?: number;
  drawerHeight: number;
  keybindings: ResolvedKeybindingsConfig;
}

interface TerminalLaunchLocation {
  readonly cwd: string;
  readonly worktreePath?: string | null;
  readonly runtimeEnv?: Record<string, string>;
}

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
  const remoteClientRef = useRef(isRemoteClient);
  remoteClientRef.current = isRemoteClient;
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
  const selectionPointerRef = useRef<{ x: number; y: number } | null>(null);
  const selectionGestureActiveRef = useRef(false);
  const selectionActionRequestIdRef = useRef(0);
  const selectionActionMenuOpenRef = useRef(false);
  const selectionActionTimerRef = useRef<number | null>(null);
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
  codexCursorRef.current = terminalSession.summary?.label.trim().toLowerCase() === "codex";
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
  const surfaceVisibleRef = useRef(surfaceVisible);
  surfaceVisibleRef.current = surfaceVisible;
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
  const terminalHasRunningSubprocessRef = useRef(terminalHasRunningSubprocess);
  terminalHasRunningSubprocessRef.current = terminalHasRunningSubprocess;
  const keyboardInputRef = useRef<ReturnType<typeof subscribeTerminalKeyboardInput> | null>(null);
  const serverCols = terminalSession.summary?.cols;
  const serverRows = terminalSession.summary?.rows;
  const serverWindowsPty = terminalSession.summary?.windowsPty;
  const serverWindowsPtyRef = useRef(serverWindowsPty);
  serverWindowsPtyRef.current = serverWindowsPty;
  const serverGeometryRef = useRef<{ cols: number; rows: number } | null>(null);
  serverGeometryRef.current =
    serverCols !== undefined && serverRows !== undefined
      ? { cols: serverCols, rows: serverRows }
      : null;
  const serverGeometryOwner = terminalSession.summary?.geometryOwner;
  const serverGeometryOwnerRef = useRef<string | undefined>(undefined);
  serverGeometryOwnerRef.current = serverGeometryOwner;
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
      linkHandler: {
        activate: async (_event, uri) => {
          const url = URL.canParse(uri) ? new URL(uri) : null;
          if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
            return;
          if (!localApi) {
            writeSystemMessage(terminal, "Opening links is unavailable in this browser.");
            return;
          }
          if (
            await localApi.dialogs.confirm(
              `Open a terminal link to ${notificationDisplayText(url.origin)} in your browser?`,
            )
          ) {
            try {
              await localApi.shell.openExternal(url.href);
            } catch {
              writeSystemMessage(terminal, "The browser could not open this terminal link.");
            }
          }
        },
      },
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

    let lastReportedGeometry: string | null = null;
    // Divider drags stream a resize per animation frame. Refitting the WebGL
    // canvas on each tick clears it, and a trailing one-column PTY detour
    // makes the program draw twice more. Stretch the last raster to the new
    // pane during the burst, then commit the cell grid and PTY size once.
    let settleCommitPending = false;
    let settleCommitTimer: number | null = null;
    let lastFittedCss: { width: number; height: number } | null = null;
    let fittedRasterScale = 1;
    let lastObservedBounds: { width: number; height: number } | null = null;
    let pendingGeometryClaim = false;
    let lastObservedOwner = serverGeometryOwnerRef.current;
    const xtermElement = (): HTMLElement | null => {
      // Scale the screen (grid canvases), not `.xterm`. The wrapper is
      // width/height 100% of the pane, so scaling it would compound the
      // layout change instead of stretching the last raster.
      const element = mount.querySelector(".xterm-screen");
      return element instanceof HTMLElement ? element : null;
    };
    const clearPreviewScale = () => {
      const element = xtermElement();
      if (element) applyTerminalViewportPreviewScale(element, null);
    };
    /**
     * This client may resize the shared PTY only when it is both the
     * actively-used window (focus + recent input) and the server-side
     * geometry owner, or is deliberately resizing its local pane.
     * Everyone else mirrors: two active machines viewing the same terminal
     * must not ping-pong the PTY between their pane grids.
     */
    const clientDrivesPtyGeometry = () =>
      clientIsGeometryDriver() &&
      (pendingGeometryClaim ||
        clientOwnsTerminalGeometry(serverGeometryOwnerRef.current, terminalClientId()));
    const cancelSettleCommit = () => {
      if (settleCommitTimer !== null) window.clearTimeout(settleCommitTimer);
      settleCommitTimer = null;
      settleCommitPending = false;
    };
    /**
     * Passive-viewer path: render at the server's authoritative PTY grid
     * and uniformly scale the raster into this pane. Returns false when no
     * server grid is known yet, letting the caller fall back to a local fit.
     */
    const adoptServerGeometry = (): boolean => {
      const server = serverGeometryRef.current;
      if (!server || !isReportablePtyGeometry(server)) return false;
      cancelSettleCommit();
      pendingGeometryClaim = false;
      // Mirroring hands geometry back to the owner; if ownership later
      // returns here, the next commit must re-report even an identical fit.
      lastReportedGeometry = null;
      const bounds = mount.getBoundingClientRect();
      if (!hasRenderableTerminalViewportSize(bounds)) return true;
      const activeTerminal = terminalRef.current;
      if (!activeTerminal) return true;
      if (activeTerminal.cols !== server.cols || activeTerminal.rows !== server.rows) {
        try {
          activeTerminal.resize(server.cols, server.rows);
        } catch {
          return true;
        }
      }
      const element = xtermElement();
      if (element) {
        element.style.transform = "";
        const screen = element.getBoundingClientRect();
        const scale =
          screen.width > 0 && screen.height > 0
            ? Math.min(bounds.width / screen.width, bounds.height / screen.height, 1)
            : 1;
        fittedRasterScale = scale;
        applyTerminalViewportPreviewScale(
          element,
          Math.abs(scale - 1) < 0.01 ? null : { x: scale, y: scale },
        );
      }
      lastFittedCss = { width: bounds.width, height: bounds.height };
      return true;
    };
    const reportPtyGeometry = (geometry: { cols: number; rows: number }) => {
      const geometryKey = `${geometry.cols}x${geometry.rows}`;
      const claimGeometry = pendingGeometryClaim;
      lastReportedGeometry = geometryKey;
      void resizeTerminal(geometry.cols, geometry.rows, claimGeometry).then((result) => {
        if (result._tag === "Failure" && lastReportedGeometry === geometryKey) {
          // Let a later activation/layout signal retry a transiently rejected
          // resize instead of permanently deduplicating the failed geometry.
          lastReportedGeometry = null;
          pendingGeometryClaim = false;
          if (!clientOwnsTerminalGeometry(serverGeometryOwnerRef.current, terminalClientId())) {
            adoptServerGeometry();
          }
        }
      });
    };
    const commitTerminalLayout = (reportPty: boolean) => {
      // Ownership/focus may change during the trailing debounce. Never fit
      // to a local grid after this pane has become a passive mirror.
      if (lastObservedOwner !== serverGeometryOwnerRef.current) pendingGeometryClaim = false;
      if (!clientDrivesPtyGeometry() && adoptServerGeometry()) return;
      const bounds = mount.getBoundingClientRect();
      if (!hasRenderableTerminalViewportSize(bounds)) return;
      const activeTerminal = terminalRef.current;
      const activeFitAddon = fitAddonRef.current;
      if (!activeTerminal || !activeFitAddon) return;
      clearPreviewScale();
      fittedRasterScale = 1;
      const geometry = fitAndRefreshTerminalViewport(activeTerminal, activeFitAddon);
      if (!geometry) return;
      lastFittedCss = { width: bounds.width, height: bounds.height };
      if (!reportPty) return;
      // A mid-animation pane can fit a degenerate grid; keep that local.
      if (!isReportablePtyGeometry(geometry)) return;
      // Only the actively-used geometry owner resizes the shared PTY.
      if (!clientDrivesPtyGeometry()) return;
      const geometryKey = `${geometry.cols}x${geometry.rows}`;
      if (geometryKey === lastReportedGeometry) return;
      const server = serverGeometryRef.current;
      if (
        !pendingGeometryClaim &&
        server?.cols === geometry.cols &&
        server.rows === geometry.rows
      ) {
        lastReportedGeometry = geometryKey;
        return;
      }
      reportPtyGeometry(geometry);
    };
    const armSettleCommit = () => {
      if (settleCommitTimer !== null) window.clearTimeout(settleCommitTimer);
      settleCommitTimer = window.setTimeout(() => {
        settleCommitTimer = null;
        if (!settleCommitPending) return;
        // Keep the raster preview while a divider is held still. Pointer
        // release schedules the final fit; no timer polls during the hold.
        if (isTerminalPointerHeld()) return;
        settleCommitPending = false;
        commitTerminalLayout(true);
      }, TERMINAL_PTY_RESIZE_SETTLE_MS);
    };
    const syncTerminalLayout = () => {
      const bounds = mount.getBoundingClientRect();
      if (lastObservedOwner !== serverGeometryOwnerRef.current) pendingGeometryClaim = false;
      lastObservedOwner = serverGeometryOwnerRef.current;
      if (
        terminalLayoutChangeClaimsGeometry({
          previous: lastObservedBounds,
          current: bounds,
          hasFocus: document.hasFocus(),
          lastUserActivityAt: lastTerminalUserActivityAt(),
          nowMs: Date.now(),
        })
      ) {
        pendingGeometryClaim = true;
      }
      lastObservedBounds = { width: bounds.width, height: bounds.height };
      // Keep the claim through the request/metadata round trip. A server
      // acknowledgement is what makes this an ordinary owning viewport.
      if (serverGeometryOwnerRef.current === terminalClientId()) pendingGeometryClaim = false;
      if (!clientDrivesPtyGeometry() && adoptServerGeometry()) return;
      if (!hasRenderableTerminalViewportSize(bounds)) return;
      const activeTerminal = terminalRef.current;
      const activeFitAddon = fitAddonRef.current;
      if (!activeTerminal || !activeFitAddon) return;
      const proposed = proposeTerminalDimensions(activeFitAddon);
      if (proposed === null) {
        commitTerminalLayout(true);
        return;
      }
      const plan = planTerminalResizeSync({
        hasCommittedViewport: lastFittedCss !== null,
        colsChanged: proposed.cols !== activeTerminal.cols,
        rowsChanged: proposed.rows !== activeTerminal.rows,
      });
      if (plan === "skip") {
        cancelSettleCommit();
        // A drag may return to its starting cell grid. Remove the preview
        // transform and avoid leaving a stale timer to repaint it later.
        commitTerminalLayout(true);
        return;
      }
      if (plan === "preview" && lastFittedCss) {
        const element = xtermElement();
        const scale = terminalViewportPreviewScale(lastFittedCss, bounds, fittedRasterScale);
        if (element) applyTerminalViewportPreviewScale(element, scale);
        settleCommitPending = true;
        armSettleCommit();
        return;
      }
      commitTerminalLayout(true);
    };
    const layoutScheduler = createTerminalLayoutScheduler(syncTerminalLayout, {
      request: (callback) => window.requestAnimationFrame(callback),
      cancel: (frameId) => window.cancelAnimationFrame(frameId),
    });
    const claimTerminalGeometry = () => {
      if (!surfaceVisibleRef.current || !document.hasFocus()) return;
      noteTerminalUserActivity();
      if (serverGeometryOwnerRef.current !== terminalClientId()) {
        if (!pendingGeometryClaim || lastObservedOwner !== serverGeometryOwnerRef.current) {
          // Same-sized panes still transfer ownership. The server suppresses
          // redundant PTY resizes while publishing the new geometry owner.
          lastReportedGeometry = null;
        }
        pendingGeometryClaim = true;
      }
      lastObservedOwner = serverGeometryOwnerRef.current;
      layoutScheduler.schedule();
    };
    claimTerminalGeometryRef.current = claimTerminalGeometry;
    scheduleTerminalLayoutRef.current = layoutScheduler.schedule;
    // Reattachment is restored from the server's parsed screen. Revealing or
    // focusing a pane only refreshes its renderer; synthetic size detours made
    // every attached CLI clear and redraw twice, with moving cursors in between.
    refreshTerminalLayoutRef.current = () => {
      layoutScheduler.schedule();
      terminal.refresh(0, terminal.rows - 1);
    };
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            layoutScheduler.schedule();
          });
    resizeObserver?.observe(mount);

    const clearSelectionAction = () => {
      selectionActionRequestIdRef.current += 1;
      if (selectionActionTimerRef.current !== null) {
        window.clearTimeout(selectionActionTimerRef.current);
        selectionActionTimerRef.current = null;
      }
    };

    const readSelectionAction = (): {
      position: { x: number; y: number };
      clipboardText: string;
      selection: TerminalContextSelection;
    } | null => {
      const activeTerminal = terminalRef.current;
      const mountElement = containerRef.current;
      if (!activeTerminal || !mountElement || !activeTerminal.hasSelection()) {
        return null;
      }
      const selectionText = activeTerminal.getSelection();
      const selectionPosition = activeTerminal.getSelectionPosition();
      const normalizedText = selectionText.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
      if (!selectionPosition || normalizedText.length === 0) {
        return null;
      }
      const lineStart = selectionPosition.start.y + 1;
      const lineCount = normalizedText.split("\n").length;
      const lineEnd = Math.max(lineStart, lineStart + lineCount - 1);
      const bounds = mountElement.getBoundingClientRect();
      const selectionRect = getTerminalSelectionRect(mountElement);
      const position = resolveTerminalSelectionActionPosition({
        bounds,
        selectionRect:
          selectionRect === null
            ? null
            : { right: selectionRect.right, bottom: selectionRect.bottom },
        pointer: selectionPointerRef.current,
      });
      return {
        position,
        clipboardText: selectionText,
        selection: {
          terminalId,
          terminalLabel: readTerminalLabel(),
          lineStart,
          lineEnd,
          text: normalizedText,
        },
      };
    };

    const showSelectionAction = async () => {
      if (!localApi) {
        clearSelectionAction();
        return;
      }
      if (selectionActionMenuOpenRef.current) {
        return;
      }
      const nextAction = readSelectionAction();
      if (!nextAction) {
        clearSelectionAction();
        return;
      }
      const requestId = ++selectionActionRequestIdRef.current;
      selectionActionMenuOpenRef.current = true;
      const clicked = await localApi.contextMenu
        .show(
          [
            { id: "add-to-chat", label: "Add to chat" },
            { id: "copy", label: "Copy" },
          ],
          nextAction.position,
        )
        .finally(() => {
          selectionActionMenuOpenRef.current = false;
        });
      if (requestId !== selectionActionRequestIdRef.current || clicked === null) {
        return;
      }
      switch (clicked) {
        case "add-to-chat":
          handleAddTerminalContext(nextAction.selection);
          terminalRef.current?.clearSelection();
          terminalRef.current?.focus();
          return;
        case "copy":
          try {
            await writeTextToClipboard(nextAction.clipboardText, "terminal selection");
          } catch (error) {
            if (requestId !== selectionActionRequestIdRef.current) {
              return;
            }
            const activeTerminal = terminalRef.current;
            if (activeTerminal) {
              writeSystemMessage(
                activeTerminal,
                error instanceof Error ? error.message : "Unable to copy terminal selection",
              );
            }
          }
          if (requestId === selectionActionRequestIdRef.current) {
            terminalRef.current?.focus();
          }
          return;
      }
    };

    const sendTerminalInput = async (data: string, fallbackError: string) => {
      const activeTerminal = terminalRef.current;
      if (!activeTerminal) return;
      const result = await writeTerminal(data);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        writeSystemMessage(activeTerminal, error instanceof Error ? error.message : fallbackError);
      }
    };

    terminal.attachCustomKeyEventHandler((event) => {
      const currentKeybindings = keybindingsRef.current;
      const options = { context: { terminalFocus: true, terminalOpen: true } };
      if (
        isTerminalToggleShortcut(event, currentKeybindings, options) ||
        isTerminalSplitShortcut(event, currentKeybindings, options) ||
        isTerminalSplitVerticalShortcut(event, currentKeybindings, options) ||
        isTerminalNewShortcut(event, currentKeybindings, options) ||
        isTerminalCloseShortcut(event, currentKeybindings, options) ||
        isDiffToggleShortcut(event, currentKeybindings, options)
      ) {
        return false;
      }

      const navigationData = terminalNavigationShortcutData(event);
      if (navigationData !== null) {
        event.preventDefault();
        event.stopPropagation();
        void sendTerminalInput(navigationData, "Failed to move cursor");
        return false;
      }

      const deleteData = terminalDeleteShortcutData(event);
      if (deleteData !== null) {
        event.preventDefault();
        event.stopPropagation();
        void sendTerminalInput(deleteData, "Failed to delete terminal input");
        return false;
      }

      if (!isTerminalClearShortcut(event)) return true;
      event.preventDefault();
      event.stopPropagation();
      void sendTerminalInput("\u000c", "Failed to clear terminal");
      return false;
    });

    const terminalLinksDisposable = terminal.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) {
          callback(undefined);
          return;
        }

        const wrappedLine = collectWrappedTerminalLinkLine(bufferLineNumber, (bufferLineIndex) =>
          activeTerminal.buffer.active.getLine(bufferLineIndex),
        );
        if (!wrappedLine) {
          callback(undefined);
          return;
        }

        const links = extractTerminalLinks(wrappedLine.text)
          .map((match) => ({
            match,
            range: resolveWrappedTerminalLinkRange(wrappedLine, match),
          }))
          .filter(({ range }) =>
            wrappedTerminalLinkRangeIntersectsBufferLine(range, bufferLineNumber),
          );
        if (links.length === 0) {
          callback(undefined);
          return;
        }

        callback(
          links.map(({ match, range }) => ({
            text: match.text,
            range,
            activate: (event: MouseEvent) => {
              if (!isTerminalLinkActivation(event)) return;

              const latestTerminal = terminalRef.current;
              if (!latestTerminal) return;

              if (match.kind === "url") {
                if (openTerminalArtifactLink(match.text)) return;
                if (!localApi) {
                  writeSystemMessage(
                    latestTerminal,
                    "Opening links is unavailable in this browser.",
                  );
                  return;
                }
                const fallbackToBrowser = () => {
                  void localApi.shell.openExternal(match.text).catch((error: unknown) => {
                    writeSystemMessage(
                      latestTerminal,
                      error instanceof Error ? error.message : "Unable to open link",
                    );
                  });
                };
                void openTerminalLinkInPreview({
                  url: match.text,
                  isRemoteClient: remoteClientRef.current,
                  reportPreviewFailure: () =>
                    writeSystemMessage(latestTerminal, "Unable to open link in the host preview."),
                  position: { x: event.clientX, y: event.clientY },
                  threadRef,
                  openPreview,
                  localApi,
                  fallbackToBrowser,
                });
                return;
              }

              const target = resolvePathLinkTarget(match.text, cwd);
              void (async () => {
                const result = await openTerminalPath(target);
                if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
                  return;
                }
                const error = squashAtomCommandFailure(result);
                writeSystemMessage(
                  latestTerminal,
                  error instanceof Error ? error.message : "Unable to open path",
                );
              })();
            },
          })),
        );
      },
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

    const selectionDisposable = terminal.onSelectionChange(() => {
      if (terminalRef.current?.hasSelection()) {
        return;
      }
      clearSelectionAction();
    });

    const handleMouseUp = (event: MouseEvent) => {
      const shouldHandle = shouldHandleTerminalSelectionMouseUp(
        selectionGestureActiveRef.current,
        event.button,
      );
      selectionGestureActiveRef.current = false;
      if (!shouldHandle) {
        return;
      }
      selectionPointerRef.current = { x: event.clientX, y: event.clientY };
      const delay = terminalSelectionActionDelayForClickCount(event.detail);
      selectionActionTimerRef.current = window.setTimeout(() => {
        selectionActionTimerRef.current = null;
        window.requestAnimationFrame(() => {
          void showSelectionAction();
        });
      }, delay);
    };
    const handlePointerDown = (event: PointerEvent) => {
      clearSelectionAction();
      selectionGestureActiveRef.current = event.button === 0;
    };
    window.addEventListener("mouseup", handleMouseUp);
    mount.addEventListener("pointerdown", handlePointerDown);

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

    layoutScheduler.schedule();
    const fitTimer = window.setTimeout(layoutScheduler.schedule, 30);

    // Focus schedules a size check without forcing another PTY repaint.
    const handleWindowFocusNudge = () => {
      layoutScheduler.schedule();
    };
    window.addEventListener("focus", handleWindowFocusNudge);
    window.addEventListener("blur", handleWindowFocusNudge);
    const handleLayoutPointerRelease = () => {
      if (settleCommitPending) layoutScheduler.schedule();
    };
    window.addEventListener("pointerup", handleLayoutPointerRelease);
    window.addEventListener("pointercancel", handleLayoutPointerRelease);
    // Becoming the driver happens on the first real interaction after a
    // focus switch; re-run layout then so this pane reclaims its fit (the
    // scheduler coalesces to a no-op when nothing changed).
    const handleUserActivityLayout = () => {
      claimTerminalGeometry();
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
      cancelSettleCommit();
      clearPreviewScale();
      resizeObserver?.disconnect();
      layoutScheduler.dispose();
      inputDisposable.dispose();
      if (keyboardInputRef.current === inputDisposable) keyboardInputRef.current = null;
      selectionDisposable.dispose();
      terminalLinksDisposable.dispose();
      if (selectionActionTimerRef.current !== null) {
        window.clearTimeout(selectionActionTimerRef.current);
      }
      window.removeEventListener("mouseup", handleMouseUp);
      mount.removeEventListener("pointerdown", handlePointerDown);
      themeObserver.disconnect();
      if (scheduleTerminalLayoutRef.current === layoutScheduler.schedule) {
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

interface ThreadTerminalDrawerProps {
  mode?: "drawer" | "panel";
  /**
   * Overrides the keyboard-shortcut owner attribute. The terminal-mode main
   * surface renders in panel mode but its layout lives in the drawer store,
   * so its shortcuts must route through the drawer actions.
   */
  focusOwner?: "drawer" | "right-panel";
  /** Show a per-pane title bar with a drag handle for swapping panes. */
  showPaneHeaders?: boolean;
  /**
   * `tabs` is opt-in fullscreen chrome: one visible pane and a top tab strip.
   * The default `split` layout keeps the nested pane workspace.
   */
  paneLayout?: "split" | "tabs";
  tabStripTrailing?: ReactNode;
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  visible?: boolean;
  /** Bumped by the container when the surface returns to view; see TerminalViewport.nudgeEpoch. */
  nudgeEpoch?: number;
  height: number;
  terminalIds: string[];
  activeTerminalId: string;
  terminalGroups: ThreadTerminalGroup[];
  activeTerminalGroupId: string;
  focusRequestId: number;
  onSplitTerminal: (terminalId: string) => void;
  onSplitTerminalVertical: (terminalId: string) => void;
  /**
   * Whether panes may be split. The right panel sets this false: it shows one
   * terminal per tab, and a split would put two terminals behind one tab where
   * only one of them could be named or closed.
   */
  allowSplit?: boolean | undefined;
  /** Add a pane to the layout; the drawer picks the split direction from the active pane's shape. */
  onNewTerminal: (direction?: "horizontal" | "vertical") => void;
  /** Launch pad: open several panes at once, typing each non-null command into its shell. */
  onLaunchTerminals?: ((commands: ReadonlyArray<string | null>) => void) | undefined;
  /** Installed provider CLIs offered by the launch pad. */
  launchProviders?: ReadonlyArray<TerminalLaunchProvider> | undefined;
  /** Dock the thread's browser as a pane; absent hides the Browser option. */
  onAddBrowserPane?: ((direction?: "horizontal" | "vertical") => void) | undefined;
  /** Renders the browser surface inside a docked pane. */
  renderBrowserPane?: (() => ReactNode) | undefined;
  splitShortcutLabel?: string | undefined;
  splitVerticalShortcutLabel?: string | undefined;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string) => void;
  onHeightChange: (height: number) => void;
  /**
   * Drag-drop one pane onto another: a center drop swaps them, an edge drop
   * splits the target pane and places the dragged terminal on that side.
   */
  onMoveTerminal?: (
    groupId: string,
    terminalId: string,
    targetTerminalId: string,
    zone: PaneDropZone,
  ) => void;
  /** Sidebar list: drop a terminal before/after another, or onto a group. */
  onMoveTerminalToGroup?: (
    terminalId: string,
    destinationGroupId: string,
    placement: TerminalSidebarPlacement,
  ) => void;
  /** Sidebar list: drop a group before/after another group. */
  onReorderTerminalGroups?: (groupId: string, placement: TerminalGroupListPlacement) => void;
  /** Terminal-mode fullscreen toggle; absent hides the control. */
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  /** Persist dragged fractions for the split node at `path`; absent disables the dividers. */
  onSplitSizesChange?: (groupId: string, path: number[], sizes: number[]) => void;
  /** Rename a group from its sidebar header; absent disables renaming. */
  onRenameGroup?: (groupId: string, name: string) => void;
  /** Width of the group sidebar in pixels. */
  sidebarWidth?: number;
  /** Persist a dragged sidebar width; absent keeps the sidebar fixed. */
  onSidebarWidthChange?: (width: number) => void;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  keybindings: ResolvedKeybindingsConfig;
  /** Prefer server-provided tab titles when present (e.g. active subprocess name). */
  terminalLabelsById?: ReadonlyMap<string, string>;
  /** Prefer per-session launch locations when the server already knows a terminal. */
  terminalLaunchLocationsById?: ReadonlyMap<string, TerminalLaunchLocation>;
}

interface TerminalActionButtonProps {
  label: string;
  className: string;
  onClick: () => void;
  children: ReactNode;
}

/** Full-pane overlay while dragging files, images, or text onto a terminal. */
function TerminalFileDropOverlay({ preview }: { preview: TerminalFileDropPreview }) {
  const accepted = preview.kind === "accept";
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-1 z-30 flex items-center justify-center rounded-sm border-2",
        accepted
          ? "border-primary/70 bg-primary/15 text-foreground"
          : "border-destructive/70 bg-destructive/15 text-foreground",
      )}
    >
      <div className="flex max-w-sm flex-col items-center gap-1 px-3 text-center">
        {accepted ? (
          <FilesIcon className="size-5 text-primary" />
        ) : (
          <BanIcon className="size-5 text-destructive" />
        )}
        <span className="text-sm font-medium">{preview.title}</span>
        <span className="text-xs text-muted-foreground">{preview.description}</span>
      </div>
    </div>
  );
}

/**
 * Drop preview while dragging a pane: the center highlights the whole target
 * (swap), an edge highlights the half the dragged terminal would occupy
 * after splitting the target on that side.
 */
function TerminalPaneDropOverlay({ zone }: { zone: PaneDropZone }) {
  const zoneClassName =
    zone === "center"
      ? "inset-1"
      : zone === "left"
        ? "inset-y-1 left-1 w-1/2"
        : zone === "right"
          ? "inset-y-1 right-1 w-1/2"
          : zone === "top"
            ? "inset-x-1 top-1 h-1/2"
            : "inset-x-1 bottom-1 h-1/2";
  return (
    <div
      className={cn(
        "pointer-events-none absolute z-20 rounded-sm border-2 border-primary/60 bg-primary/15",
        zoneClassName,
      )}
    />
  );
}

interface TerminalPaneHeaderProps {
  terminalLabel: string;
  working: boolean;
  driverKind: ReturnType<typeof terminalCommandProviderDriver>;
  draggable: boolean;
  canSplit: boolean;
  splitHorizontalLabel: string;
  splitVerticalLabel: string;
  newTerminalLabel: string;
  closeTerminalLabel: string;
  fullscreen?: boolean;
  /** The focused pane: gold header so the selection reads at a glance. */
  active?: boolean;
  /** Fullscreen only means something with several panes; disabled with one. */
  fullscreenDisabled?: boolean;
  onDragStart?: (event: ReactDragEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
  onSplitHorizontal: () => void;
  onSplitVertical: () => void;
  onNew: () => void;
  /** Present when a browser pane can be docked; turns the plus into a menu. */
  onNewBrowser?: (() => void) | undefined;
  onClose: () => void;
  onToggleFullscreen?: () => void;
}

const FULLSCREEN_NEEDS_PANES_LABEL = "Fullscreen needs more than one terminal";

/**
 * The plus control: a plain "new terminal" button, or a Terminal/Browser
 * menu when the layout can also dock the thread's browser.
 */
function NewPaneButton({
  className,
  iconClassName,
  label,
  onNewTerminal,
  onNewBrowser,
}: {
  className: string;
  iconClassName: string;
  label: string;
  onNewTerminal: () => void;
  onNewBrowser?: (() => void) | undefined;
}) {
  if (!onNewBrowser) {
    return (
      <TerminalActionButton className={className} onClick={onNewTerminal} label={label}>
        <Plus className={iconClassName} />
      </TerminalActionButton>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        render={<button type="button" className={className} aria-label={label} title={label} />}
      >
        <Plus className={iconClassName} />
      </MenuTrigger>
      <MenuPopup align="end" sideOffset={6} className="min-w-40">
        <MenuItem onClick={onNewTerminal}>
          <SquareSplitHorizontal className="size-3.5" />
          Terminal
        </MenuItem>
        <MenuItem onClick={onNewBrowser}>
          <Globe className="size-3.5" />
          Browser
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** Pane title bar for the terminal main surface: shows the tab heading and doubles as the swap drag handle. */
function TerminalPaneHeader({
  terminalLabel,
  working,
  driverKind,
  draggable,
  canSplit,
  splitHorizontalLabel,
  splitVerticalLabel,
  newTerminalLabel,
  closeTerminalLabel,
  fullscreen = false,
  active = false,
  fullscreenDisabled = false,
  onDragStart,
  onDragEnd,
  onSplitHorizontal,
  onSplitVertical,
  onNew,
  onNewBrowser,
  onClose,
  onToggleFullscreen,
}: TerminalPaneHeaderProps) {
  const actionClassName =
    "rounded-md p-0.5 text-foreground/55 transition-colors hover:bg-surface-hover hover:text-foreground";
  const disabledSplitClassName = "cursor-not-allowed opacity-45 hover:bg-transparent";
  return (
    <div
      className={cn(
        "flex h-6 shrink-0 items-center gap-1.5 border-b px-2 text-[11px] select-none transition-colors",
        active
          ? "border-gold-500/40 bg-gold-500/12 text-gold-200"
          : "border-[var(--line)] bg-surface-row text-foreground/75",
        draggable && "cursor-grab active:cursor-grabbing",
      )}
      draggable={draggable}
      {...(onDragStart ? { onDragStart } : {})}
      {...(onDragEnd ? { onDragEnd } : {})}
      title={
        draggable
          ? `${terminalLabel} — drop on a pane to swap, or on its edge to split it`
          : terminalLabel
      }
    >
      <TerminalSessionIcon
        className="size-3"
        working={working}
        driverKind={driverKind}
        displayName={terminalLabel}
      />
      <span className="min-w-0 truncate">{terminalLabel}</span>
      <div
        className="ml-auto flex shrink-0 items-center gap-0.5"
        onMouseDown={(event) => event.stopPropagation()}
        onDragStart={(event) => event.preventDefault()}
      >
        <TerminalActionButton
          className={cn(actionClassName, !canSplit && disabledSplitClassName)}
          onClick={onSplitHorizontal}
          label={splitHorizontalLabel}
        >
          <SquareSplitHorizontal className="size-3" />
        </TerminalActionButton>
        <TerminalActionButton
          className={cn(actionClassName, !canSplit && disabledSplitClassName)}
          onClick={onSplitVertical}
          label={splitVerticalLabel}
        >
          <SquareSplitVertical className="size-3" />
        </TerminalActionButton>
        <NewPaneButton
          className={actionClassName}
          iconClassName="size-3"
          label={newTerminalLabel}
          onNewTerminal={onNew}
          onNewBrowser={onNewBrowser}
        />
        <TerminalActionButton
          className={actionClassName}
          onClick={onClose}
          label={closeTerminalLabel}
        >
          <Trash2 className="size-3" />
        </TerminalActionButton>
        {onToggleFullscreen ? (
          <TerminalActionButton
            className={cn(actionClassName, fullscreenDisabled && disabledSplitClassName)}
            onClick={fullscreenDisabled ? () => {} : onToggleFullscreen}
            label={
              fullscreenDisabled
                ? FULLSCREEN_NEEDS_PANES_LABEL
                : fullscreen
                  ? "Exit terminal fullscreen"
                  : "Enter terminal fullscreen"
            }
          >
            {fullscreen ? (
              <Minimize2Icon className="size-3" />
            ) : (
              <Maximize2Icon className="size-3" />
            )}
          </TerminalActionButton>
        ) : null}
      </div>
    </div>
  );
}

function TerminalActionButton({ label, className, onClick, children }: TerminalActionButtonProps) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<button type="button" className={className} onClick={onClick} aria-label={label} />}
      >
        {children}
      </PopoverTrigger>
      <PopoverPopup
        tooltipStyle
        side="bottom"
        sideOffset={6}
        align="center"
        className="pointer-events-none select-none"
      >
        {label}
      </PopoverPopup>
    </Popover>
  );
}

export default function ThreadTerminalDrawer({
  mode = "drawer",
  focusOwner,
  showPaneHeaders = false,
  allowSplit = true,
  paneLayout = "split",
  tabStripTrailing,
  threadRef,
  threadId,
  cwd,
  worktreePath,
  runtimeEnv,
  visible = true,
  nudgeEpoch,
  height,
  terminalIds,
  activeTerminalId,
  terminalGroups,
  activeTerminalGroupId,
  focusRequestId,
  onSplitTerminal,
  onSplitTerminalVertical,
  onNewTerminal,
  onLaunchTerminals,
  launchProviders,
  onAddBrowserPane,
  renderBrowserPane,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
  onActiveTerminalChange,
  onCloseTerminal,
  onHeightChange,
  onMoveTerminal,
  onMoveTerminalToGroup,
  onReorderTerminalGroups,
  fullscreen = false,
  onToggleFullscreen,
  onSplitSizesChange,
  onRenameGroup,
  sidebarWidth,
  onSidebarWidthChange,
  onAddTerminalContext,
  keybindings,
  terminalLabelsById,
  terminalLaunchLocationsById,
}: ThreadTerminalDrawerProps) {
  const isPanel = mode === "panel";
  const isNarrowScreen = useIsMobile();
  const terminalThreadStateKey = scopedThreadKey(threadRef);
  const locallyOpeningTerminalIds = useTerminalUiStateStore(
    (state) =>
      state.pendingOpenTerminalIdsByThreadKey[terminalThreadStateKey] ?? EMPTY_TERMINAL_IDS,
  );
  const locallyOpeningTerminalIdSet = useMemo(
    () => new Set(locallyOpeningTerminalIds),
    [locallyOpeningTerminalIds],
  );
  const controlledDrawerHeight = clampDrawerHeight(height);
  const [drawerHeightState, setDrawerHeightState] = useState(() => ({
    threadId,
    height: controlledDrawerHeight,
  }));
  const drawerHeight =
    drawerHeightState.threadId === threadId ? drawerHeightState.height : controlledDrawerHeight;
  const setDrawerHeight = useCallback(
    (update: SetStateAction<number>) => {
      setDrawerHeightState((current) => {
        const currentHeight =
          current.threadId === threadId ? current.height : controlledDrawerHeight;
        const nextHeight = typeof update === "function" ? update(currentHeight) : update;
        return nextHeight === currentHeight && current.threadId === threadId
          ? current
          : { threadId, height: nextHeight };
      });
    },
    [controlledDrawerHeight, threadId],
  );
  const setDrawerHeightFromWindowResize = useEffectEvent((nextHeight: number) => {
    setDrawerHeight(nextHeight);
  });
  const [resizeEpoch, setResizeEpoch] = useState(0);
  const drawerHeightRef = useRef(drawerHeight);
  const lastSyncedHeightRef = useRef(controlledDrawerHeight);
  const onHeightChangeRef = useRef(onHeightChange);
  const resizeStateRef = useRef<{
    pointerId: number;
    startY: number;
    startHeight: number;
  } | null>(null);
  const didResizeDuringDragRef = useRef(false);
  const [groupRenameDraft, setGroupRenameDraft] = useState<{
    groupId: string;
    name: string;
  } | null>(null);
  const [sidebarWidthDraft, setSidebarWidthDraft] = useState<number | null>(null);
  const sidebarResizeRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);
  const clampSidebarWidth = (width: number) =>
    Math.min(MAX_TERMINAL_SIDEBAR_WIDTH, Math.max(MIN_TERMINAL_SIDEBAR_WIDTH, width));
  const effectiveSidebarWidth = clampSidebarWidth(
    sidebarWidthDraft ?? sidebarWidth ?? DEFAULT_TERMINAL_SIDEBAR_WIDTH,
  );
  const handleSidebarResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!onSidebarWidthChange) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    sidebarResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: effectiveSidebarWidth,
    };
  };
  const handleSidebarResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = sidebarResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    // The sidebar sits on the right edge, so dragging its left edge leftward
    // widens it.
    setSidebarWidthDraft(clampSidebarWidth(drag.startWidth + (drag.startX - event.clientX)));
  };
  const handleSidebarResizePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = sidebarResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    sidebarResizeRef.current = null;
    setSidebarWidthDraft(null);
    onSidebarWidthChange?.(clampSidebarWidth(drag.startWidth + (drag.startX - event.clientX)));
  };
  const commitGroupRename = () => {
    if (groupRenameDraft === null) return;
    onRenameGroup?.(groupRenameDraft.groupId, groupRenameDraft.name);
    setGroupRenameDraft(null);
  };

  const normalizedTerminalIds = useMemo(() => {
    const normalizedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of terminalIds) {
      const trimmedId = id.trim();
      if (trimmedId.length === 0 || seen.has(trimmedId)) continue;
      seen.add(trimmedId);
      normalizedIds.push(trimmedId);
    }
    return normalizedIds;
  }, [terminalIds]);

  const resolvedActiveTerminalId =
    normalizedTerminalIds.length === 0
      ? ""
      : normalizedTerminalIds.includes(activeTerminalId)
        ? activeTerminalId
        : (normalizedTerminalIds[0] ?? "");

  const resolvedTerminalGroups = useMemo(() => {
    if (normalizedTerminalIds.length === 0) {
      return [];
    }
    const validTerminalIdSet = new Set(normalizedTerminalIds);
    const assignedTerminalIds = new Set<string>();
    const usedGroupIds = new Set<string>();
    const nextGroups: ThreadTerminalGroup[] = [];

    const assignUniqueGroupId = (groupId: string): string => {
      if (!usedGroupIds.has(groupId)) {
        usedGroupIds.add(groupId);
        return groupId;
      }
      let suffix = 2;
      while (usedGroupIds.has(`${groupId}-${suffix}`)) {
        suffix += 1;
      }
      const uniqueGroupId = `${groupId}-${suffix}`;
      usedGroupIds.add(uniqueGroupId);
      return uniqueGroupId;
    };

    for (const terminalGroup of terminalGroups) {
      const nextTerminalIds: string[] = [];
      const seenGroupTerminalIds = new Set<string>();
      for (const id of terminalGroup.terminalIds) {
        const terminalId = id.trim();
        if (terminalId.length === 0) continue;
        if (seenGroupTerminalIds.has(terminalId)) continue;
        seenGroupTerminalIds.add(terminalId);
        if (!validTerminalIdSet.has(terminalId)) continue;
        if (assignedTerminalIds.has(terminalId)) continue;
        nextTerminalIds.push(terminalId);
      }
      if (nextTerminalIds.length === 0) continue;

      for (const terminalId of nextTerminalIds) {
        assignedTerminalIds.add(terminalId);
      }

      const baseGroupId =
        terminalGroup.id.trim().length > 0
          ? terminalGroup.id.trim()
          : `group-${nextTerminalIds[0] ?? normalizedTerminalIds[0] ?? ""}`;
      nextGroups.push({
        id: assignUniqueGroupId(baseGroupId),
        terminalIds: nextTerminalIds,
        ...(terminalGroup.splitDirection === "vertical"
          ? { splitDirection: "vertical" as const }
          : {}),
        ...(terminalGroup.paneSizes && terminalGroup.paneSizes.length === nextTerminalIds.length
          ? { paneSizes: [...terminalGroup.paneSizes] }
          : {}),
        ...(terminalGroup.layout ? { layout: terminalGroup.layout } : {}),
      });
    }

    for (const terminalId of normalizedTerminalIds) {
      if (assignedTerminalIds.has(terminalId)) continue;
      nextGroups.push({
        id: assignUniqueGroupId(`group-${terminalId}`),
        terminalIds: [terminalId],
      });
    }

    const terminalOrderIndex = new Map(
      normalizedTerminalIds.map((id, index) => [id, index] as const),
    );
    nextGroups.sort((left, right) => {
      const rank = (ids: readonly string[]) =>
        Math.min(...ids.map((id) => terminalOrderIndex.get(id) ?? Number.POSITIVE_INFINITY));
      return rank(left.terminalIds) - rank(right.terminalIds);
    });

    return nextGroups;
  }, [normalizedTerminalIds, terminalGroups]);

  const resolvedActiveGroupIndex = useMemo(() => {
    const indexById = resolvedTerminalGroups.findIndex(
      (terminalGroup) => terminalGroup.id === activeTerminalGroupId,
    );
    if (indexById >= 0) return indexById;
    const indexByTerminal = resolvedTerminalGroups.findIndex((terminalGroup) =>
      terminalGroup.terminalIds.includes(resolvedActiveTerminalId),
    );
    return indexByTerminal >= 0 ? indexByTerminal : 0;
  }, [activeTerminalGroupId, resolvedActiveTerminalId, resolvedTerminalGroups]);

  const visibleTerminalIds =
    resolvedTerminalGroups[resolvedActiveGroupIndex]?.terminalIds ??
    (normalizedTerminalIds.length > 0 ? [resolvedActiveTerminalId] : []);
  const activeTerminalGroup = resolvedTerminalGroups[resolvedActiveGroupIndex];
  const activeGroupIdResolved = activeTerminalGroup?.id ?? "";
  const activeGroupLayout = useMemo(
    () =>
      activeTerminalGroup
        ? normalizeGroupLayout(activeTerminalGroup.layout, activeTerminalGroup.terminalIds, {
            ...(activeTerminalGroup.splitDirection !== undefined
              ? { splitDirection: activeTerminalGroup.splitDirection }
              : {}),
            ...(activeTerminalGroup.paneSizes !== undefined
              ? { paneSizes: activeTerminalGroup.paneSizes }
              : {}),
          })
        : undefined,
    [activeTerminalGroup],
  );
  const [splitSizesDraft, setSplitSizesDraft] = useState<{
    groupId: string;
    pathKey: string;
    sizes: number[];
  } | null>(null);
  const splitSizesDraftRef = useRef(splitSizesDraft);
  splitSizesDraftRef.current = splitSizesDraft;
  const splitDividerDragRef = useRef<{
    pointerId: number;
    path: number[];
    pathKey: string;
    index: number;
    direction: "horizontal" | "vertical";
    startCoord: number;
    startSizes: number[];
    containerSpan: number;
  } | null>(null);
  const handleSplitDividerPointerDown =
    (path: number[], index: number, direction: "horizontal" | "vertical", sizes: number[]) =>
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const container = event.currentTarget.parentElement;
      if (!container) return;
      const bounds = container.getBoundingClientRect();
      const containerSpan = direction === "vertical" ? bounds.height : bounds.width;
      if (containerSpan <= 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      splitDividerDragRef.current = {
        pointerId: event.pointerId,
        path,
        pathKey: path.join("."),
        index,
        direction,
        startCoord: direction === "vertical" ? event.clientY : event.clientX,
        startSizes: [...sizes],
        containerSpan,
      };
    };
  const handleSplitDividerPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = splitDividerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const coord = drag.direction === "vertical" ? event.clientY : event.clientX;
    const deltaFraction = (coord - drag.startCoord) / drag.containerSpan;
    const sizes = [...drag.startSizes];
    const nearSize = sizes[drag.index] ?? 0;
    const farSize = sizes[drag.index + 1] ?? 0;
    const pairTotal = nearSize + farSize;
    if (pairTotal <= MIN_PANE_FRACTION * 2) return;
    const nextNearSize = Math.min(
      Math.max(nearSize + deltaFraction, MIN_PANE_FRACTION),
      pairTotal - MIN_PANE_FRACTION,
    );
    sizes[drag.index] = nextNearSize;
    sizes[drag.index + 1] = pairTotal - nextNearSize;
    setSplitSizesDraft({ groupId: activeGroupIdResolved, pathKey: drag.pathKey, sizes });
  };
  const handleSplitDividerPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = splitDividerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    splitDividerDragRef.current = null;
    const draft = splitSizesDraftRef.current;
    if (draft && draft.groupId === activeGroupIdResolved && draft.pathKey === drag.pathKey) {
      onSplitSizesChange?.(activeGroupIdResolved, drag.path, draft.sizes);
    }
    setSplitSizesDraft(null);
  };
  const draggedTerminalIdRef = useRef<string | null>(null);
  const draggedGroupIdRef = useRef<string | null>(null);
  const [paneDropTarget, setPaneDropTarget] = useState<{
    terminalId: string;
    zone: PaneDropZone;
  } | null>(null);
  const [sidebarDropTarget, setSidebarDropTargetState] = useState<SidebarDropTarget | null>(null);
  const sidebarDropTargetRef = useRef<SidebarDropTarget | null>(null);
  const setSidebarDropTarget = (update: SetStateAction<SidebarDropTarget | null>) => {
    setSidebarDropTargetState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      sidebarDropTargetRef.current = next;
      return next;
    });
  };
  const canDragSidebarTerminals = onMoveTerminalToGroup !== undefined;
  // Groups still exist in the data (a group is the set of panes a split shows
  // together) but the list never shows them: one flat list of terminals,
  // no headers, no group drag. Grouping was a concept nobody asked for.
  const canDragSidebarGroups = false;
  const clearSidebarDrag = () => {
    draggedGroupIdRef.current = null;
    setSidebarDropTarget(null);
  };
  const groupCanAcceptTerminal = (group: ThreadTerminalGroup, terminalId: string) =>
    group.terminalIds.includes(terminalId) || group.terminalIds.length < MAX_TERMINALS_PER_GROUP;
  const beginTerminalDrag = (event: ReactDragEvent, terminalId: string) => {
    draggedTerminalIdRef.current = terminalId;
    draggedGroupIdRef.current = null;
    event.dataTransfer.setData(TERMINAL_PANE_DRAG_MIME, terminalId);
    event.dataTransfer.effectAllowed = "move";
  };
  const beginGroupDrag = (event: ReactDragEvent, groupId: string) => {
    draggedGroupIdRef.current = groupId;
    draggedTerminalIdRef.current = null;
    event.dataTransfer.setData(TERMINAL_GROUP_DRAG_MIME, groupId);
    event.dataTransfer.effectAllowed = "move";
  };
  const commitSidebarDrop = () => {
    const target = sidebarDropTargetRef.current;
    const draggedTerminalId = draggedTerminalIdRef.current;
    const draggedGroupId = draggedGroupIdRef.current;
    draggedTerminalIdRef.current = null;
    clearSidebarDrag();
    if (!target) {
      return;
    }
    if (draggedTerminalId && onMoveTerminalToGroup) {
      if (target.kind === "terminal") {
        onMoveTerminalToGroup(draggedTerminalId, target.groupId, {
          type: target.placement,
          terminalId: target.terminalId,
        });
        return;
      }
      onMoveTerminalToGroup(draggedTerminalId, target.groupId, { type: "end" });
      return;
    }
    if (draggedGroupId && onReorderTerminalGroups && target.kind === "group") {
      if (target.placement === "into" || target.groupId === draggedGroupId) {
        return;
      }
      onReorderTerminalGroups(draggedGroupId, {
        type: target.placement,
        groupId: target.groupId,
      });
    }
  };
  const isTabLayout = isNarrowScreen || paneLayout === "tabs";
  const hasTerminalSidebar = !isTabLayout && normalizedTerminalIds.length > 1;
  const isSplitView = !isTabLayout && visibleTerminalIds.length > 1;
  const showGroupHeaders = false;
  const hasReachedSplitLimit = !allowSplit || visibleTerminalIds.length >= MAX_TERMINALS_PER_GROUP;
  const terminalLabelById = useMemo(() => {
    const next = new Map<string, string>();
    for (const terminalId of normalizedTerminalIds) {
      next.set(terminalId, terminalLabelsById?.get(terminalId) ?? getTerminalLabel(terminalId));
    }
    return next;
  }, [normalizedTerminalIds, terminalLabelsById]);
  const knownSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId,
  });
  const terminalAppearanceById = useMemo(() => {
    const next = new Map<
      string,
      { working: boolean; driverKind: ReturnType<typeof terminalCommandProviderDriver> }
    >();
    for (const session of knownSessions) {
      next.set(session.target.terminalId, {
        working: session.state.working,
        driverKind: terminalCommandProviderDriver(session.state.summary?.label),
      });
    }
    return next;
  }, [knownSessions]);
  const resolveTerminalLaunchLocation = useCallback(
    (terminalId: string): TerminalLaunchLocation => {
      return (
        terminalLaunchLocationsById?.get(terminalId) ?? {
          cwd,
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(runtimeEnv ? { runtimeEnv } : {}),
        }
      );
    },
    [cwd, runtimeEnv, terminalLaunchLocationsById, worktreePath],
  );
  const splitTerminalActionLabel = hasReachedSplitLimit
    ? `Split Terminal Horizontally (max ${MAX_TERMINALS_PER_GROUP} panes)`
    : splitShortcutLabel
      ? `Split Terminal Horizontally (${splitShortcutLabel})`
      : "Split Terminal Horizontally";
  const splitTerminalVerticalActionLabel = hasReachedSplitLimit
    ? `Split Terminal Vertically (max ${MAX_TERMINALS_PER_GROUP} panes)`
    : splitVerticalShortcutLabel
      ? `Split Terminal Vertically (${splitVerticalShortcutLabel})`
      : "Split Terminal Vertically";
  const canAddPane =
    isPanel || (activeTerminalGroup?.terminalIds.length ?? 0) < MAX_TERMINALS_PER_GROUP;
  // A lone pane already fills the workspace, so fullscreen has nothing to do.
  const canToggleFullscreen = normalizedTerminalIds.length > 1;
  const newTerminalActionLabel = !canAddPane
    ? `New Terminal (max ${MAX_TERMINALS_PER_GROUP} panes)`
    : newShortcutLabel
      ? `New Terminal (${newShortcutLabel})`
      : "New Terminal";
  const closeTerminalActionLabel = closeShortcutLabel
    ? `Close Terminal (${closeShortcutLabel})`
    : "Close Terminal";
  const canSplitTerminal = useCallback(
    (terminalId: string) => {
      const group = resolvedTerminalGroups.find((candidate) =>
        candidate.terminalIds.includes(terminalId),
      );
      return canSplitTerminalGroup({
        allowSplit,
        groupSize: group?.terminalIds.length ?? 0,
      });
    },
    [allowSplit, resolvedTerminalGroups],
  );
  const splitHorizontalLabelFor = useCallback(
    (terminalId: string) =>
      canSplitTerminal(terminalId)
        ? splitShortcutLabel
          ? `Split Terminal Horizontally (${splitShortcutLabel})`
          : "Split Terminal Horizontally"
        : `Split Terminal Horizontally (max ${MAX_TERMINALS_PER_GROUP} panes)`,
    [canSplitTerminal, splitShortcutLabel],
  );
  const splitVerticalLabelFor = useCallback(
    (terminalId: string) =>
      canSplitTerminal(terminalId)
        ? splitVerticalShortcutLabel
          ? `Split Terminal Vertically (${splitVerticalShortcutLabel})`
          : "Split Terminal Vertically"
        : `Split Terminal Vertically (max ${MAX_TERMINALS_PER_GROUP} panes)`,
    [canSplitTerminal, splitVerticalShortcutLabel],
  );
  const onSplitTerminalAction = useCallback(
    (terminalId: string) => {
      if (!canSplitTerminal(terminalId)) return;
      onSplitTerminal(terminalId);
    },
    [canSplitTerminal, onSplitTerminal],
  );
  const onSplitTerminalVerticalAction = useCallback(
    (terminalId: string) => {
      if (!canSplitTerminal(terminalId)) return;
      onSplitTerminalVertical(terminalId);
    },
    [canSplitTerminal, onSplitTerminalVertical],
  );
  // Side by side when the active pane is wide, stacked when it is tall, so a
  // fresh pane lands where there is room instead of always slicing one axis.
  const resolveNewPaneDirection = useCallback((): "horizontal" | "vertical" => {
    const pane =
      typeof document === "undefined"
        ? null
        : document.querySelector<HTMLElement>(
            `[data-terminal-pane-id="${CSS.escape(resolvedActiveTerminalId)}"]`,
          );
    if (!pane) return "horizontal";
    const rect = pane.getBoundingClientRect();
    return rect.width >= rect.height * 1.2 ? "horizontal" : "vertical";
  }, [resolvedActiveTerminalId]);
  const onNewTerminalAction = useCallback(() => {
    if (!canAddPane) return;
    onNewTerminal(resolveNewPaneDirection());
  }, [canAddPane, onNewTerminal, resolveNewPaneDirection]);
  const onNewBrowserAction = useMemo(
    () =>
      onAddBrowserPane
        ? () => {
            onAddBrowserPane(resolveNewPaneDirection());
          }
        : undefined,
    [onAddBrowserPane, resolveNewPaneDirection],
  );
  const paneHeaderProps = (terminalId: string) => ({
    terminalLabel: terminalLabelById.get(terminalId) ?? "Terminal",
    working: terminalAppearanceById.get(terminalId)?.working === true,
    driverKind: terminalAppearanceById.get(terminalId)?.driverKind ?? null,
    canSplit: canSplitTerminal(terminalId),
    splitHorizontalLabel: splitHorizontalLabelFor(terminalId),
    splitVerticalLabel: splitVerticalLabelFor(terminalId),
    newTerminalLabel: newTerminalActionLabel,
    closeTerminalLabel: `Close ${terminalLabelById.get(terminalId) ?? "terminal"}${
      terminalId === resolvedActiveTerminalId && closeShortcutLabel
        ? ` (${closeShortcutLabel})`
        : ""
    }`,
    ...(onToggleFullscreen !== undefined
      ? { fullscreen, onToggleFullscreen, fullscreenDisabled: !canToggleFullscreen }
      : {}),
    onSplitHorizontal: () => onSplitTerminalAction(terminalId),
    onSplitVertical: () => onSplitTerminalVerticalAction(terminalId),
    onNew: onNewTerminalAction,
    onNewBrowser: onNewBrowserAction,
    active: terminalId === resolvedActiveTerminalId,
    onClose: () => onCloseTerminal(terminalId),
  });

  useEffect(() => {
    onHeightChangeRef.current = onHeightChange;
  }, [onHeightChange]);

  useEffect(() => {
    drawerHeightRef.current = drawerHeight;
  }, [drawerHeight]);

  const syncHeight = useCallback((nextHeight: number) => {
    const clampedHeight = clampDrawerHeight(nextHeight);
    if (lastSyncedHeightRef.current === clampedHeight) return;
    lastSyncedHeightRef.current = clampedHeight;
    onHeightChangeRef.current(clampedHeight);
  }, []);

  useEffect(() => {
    lastSyncedHeightRef.current = controlledDrawerHeight;
  }, [controlledDrawerHeight, threadId]);

  const handleResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    didResizeDuringDragRef.current = false;
    resizeStateRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: drawerHeightRef.current,
    };
  }, []);

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const resizeState = resizeStateRef.current;
      if (!resizeState || resizeState.pointerId !== event.pointerId) return;
      event.preventDefault();
      const clampedHeight = clampDrawerHeight(
        resizeState.startHeight + (resizeState.startY - event.clientY),
      );
      if (clampedHeight === drawerHeightRef.current) {
        return;
      }
      didResizeDuringDragRef.current = true;
      drawerHeightRef.current = clampedHeight;
      setDrawerHeight(clampedHeight);
    },
    [setDrawerHeight],
  );

  const handleResizePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const resizeState = resizeStateRef.current;
      if (!resizeState || resizeState.pointerId !== event.pointerId) return;
      resizeStateRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (!didResizeDuringDragRef.current) {
        return;
      }
      syncHeight(drawerHeightRef.current);
      setResizeEpoch((value) => value + 1);
    },
    [syncHeight],
  );

  useEffect(() => {
    if (!visible) {
      return;
    }

    const onWindowResize = () => {
      const clampedHeight = clampDrawerHeight(drawerHeightRef.current);
      const changed = clampedHeight !== drawerHeightRef.current;
      if (changed) {
        setDrawerHeightFromWindowResize(clampedHeight);
        drawerHeightRef.current = clampedHeight;
      }
      if (!resizeStateRef.current) {
        syncHeight(clampedHeight);
      }
      setResizeEpoch((value) => value + 1);
    };
    window.addEventListener("resize", onWindowResize);
    return () => {
      window.removeEventListener("resize", onWindowResize);
    };
  }, [syncHeight, visible]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setResizeEpoch((value) => value + 1);
  }, [visible]);

  useEffect(() => {
    return () => {
      syncHeight(drawerHeightRef.current);
    };
  }, [syncHeight]);

  if (normalizedTerminalIds.length === 0) {
    return (
      <aside
        data-terminal-owner={focusOwner ?? (isPanel ? "right-panel" : "drawer")}
        className={cn(
          "thread-terminal-drawer relative flex min-w-0 flex-col overflow-hidden bg-background",
          isPanel ? "h-full flex-1" : "shrink-0 border-t border-[var(--line)]",
        )}
        style={isPanel ? undefined : { height: `${drawerHeight}px` }}
      >
        {!isPanel ? (
          <div
            className="absolute inset-x-0 top-0 z-20 h-1.5 cursor-row-resize"
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerEnd}
            onPointerCancel={handleResizePointerEnd}
          />
        ) : null}
        {isTabLayout ? (
          <div className="flex h-8 shrink-0 items-center justify-end gap-0.5 border-b border-[var(--line)] px-1.5">
            {tabStripTrailing}
          </div>
        ) : null}
        {onLaunchTerminals ? (
          <TerminalLaunchPad
            providers={launchProviders ?? []}
            maxTerminals={MAX_TERMINALS_PER_GROUP}
            onLaunch={onLaunchTerminals}
            onAddBrowser={onNewBrowserAction}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-6 text-center text-sm text-muted-foreground">
            <p>No terminal sessions for this thread yet.</p>
            <button
              type="button"
              className="rounded-[10px] border border-[var(--line)] bg-surface-row px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
              onClick={onNewTerminalAction}
            >
              {newTerminalActionLabel}
            </button>
          </div>
        )}
      </aside>
    );
  }

  const activeTerminalLaunchLocation = resolveTerminalLaunchLocation(resolvedActiveTerminalId);

  const renderTerminalPane = (terminalId: string): ReactNode => {
    const terminalLaunchLocation = resolveTerminalLaunchLocation(terminalId);
    const dropZone = paneDropTarget?.terminalId === terminalId ? paneDropTarget.zone : null;
    return (
      <div
        data-terminal-pane-id={terminalId}
        data-active={terminalId === resolvedActiveTerminalId ? "true" : undefined}
        className={`relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[8px] border transition-[border-color,box-shadow] ${
          terminalId === resolvedActiveTerminalId
            ? "border-gold-500/70 shadow-[0_0_0_1px_color-mix(in_srgb,var(--gold-500)_28%,transparent),0_0_28px_-6px_color-mix(in_srgb,var(--gold-500)_55%,transparent)]"
            : "border-[var(--line)]"
        }`}
        onMouseDown={() => {
          if (terminalId !== resolvedActiveTerminalId) {
            onActiveTerminalChange(terminalId);
          }
        }}
        {...(onMoveTerminal
          ? {
              onDragOver: (event: ReactDragEvent<HTMLDivElement>) => {
                if (!event.dataTransfer.types.includes(TERMINAL_PANE_DRAG_MIME)) {
                  return;
                }
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (draggedTerminalIdRef.current === terminalId) {
                  setPaneDropTarget((current) => (current === null ? current : null));
                  return;
                }
                const bounds = event.currentTarget.getBoundingClientRect();
                const zone = paneDropZoneForPoint({
                  x: event.clientX - bounds.left,
                  y: event.clientY - bounds.top,
                  width: bounds.width,
                  height: bounds.height,
                });
                setPaneDropTarget((current) =>
                  current?.terminalId === terminalId && current.zone === zone
                    ? current
                    : { terminalId, zone },
                );
              },
              onDragLeave: (event: ReactDragEvent<HTMLDivElement>) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  return;
                }
                setPaneDropTarget((current) =>
                  current?.terminalId === terminalId ? null : current,
                );
              },
              onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
                const draggedTerminalId =
                  event.dataTransfer.getData(TERMINAL_PANE_DRAG_MIME) ||
                  draggedTerminalIdRef.current;
                const zone =
                  paneDropTarget?.terminalId === terminalId ? paneDropTarget.zone : "center";
                draggedTerminalIdRef.current = null;
                setPaneDropTarget(null);
                if (!draggedTerminalId || draggedTerminalId === terminalId) {
                  return;
                }
                event.preventDefault();
                onMoveTerminal(activeGroupIdResolved, draggedTerminalId, terminalId, zone);
              },
            }
          : {})}
      >
        {showPaneHeaders ? (
          <TerminalPaneHeader
            {...paneHeaderProps(terminalId)}
            draggable={onMoveTerminal !== undefined}
            onDragStart={(event) => {
              beginTerminalDrag(event, terminalId);
            }}
            onDragEnd={() => {
              draggedTerminalIdRef.current = null;
              setPaneDropTarget(null);
              clearSidebarDrag();
            }}
          />
        ) : null}
        {isBrowserPaneId(terminalId) ? (
          <div className="min-h-0 flex-1 overflow-hidden">
            {renderBrowserPane ? (
              renderBrowserPane()
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                Browser is not available here.
              </div>
            )}
          </div>
        ) : (
          <div className="min-h-0 flex-1 p-1">
            <TerminalViewport
              threadRef={threadRef}
              threadId={threadId}
              terminalId={terminalId}
              terminalLabel={terminalLabelById.get(terminalId) ?? "Terminal"}
              cwd={terminalLaunchLocation.cwd}
              {...(terminalLaunchLocation.worktreePath !== undefined
                ? { worktreePath: terminalLaunchLocation.worktreePath }
                : {})}
              {...(terminalLaunchLocation.runtimeEnv
                ? { runtimeEnv: terminalLaunchLocation.runtimeEnv }
                : {})}
              onSessionExited={() => onCloseTerminal(terminalId)}
              onAddTerminalContext={onAddTerminalContext}
              focusRequestId={focusRequestId}
              autoFocus={terminalId === resolvedActiveTerminalId}
              surfaceVisible={visible}
              geometrySurface={focusOwner ?? (isPanel ? "right-panel" : "drawer")}
              locallyOpening={locallyOpeningTerminalIdSet.has(terminalId)}
              resizeEpoch={resizeEpoch}
              {...(nudgeEpoch !== undefined ? { nudgeEpoch } : {})}
              drawerHeight={drawerHeight}
              keybindings={keybindings}
            />
          </div>
        )}
        {dropZone ? <TerminalPaneDropOverlay zone={dropZone} /> : null}
      </div>
    );
  };

  const renderLayoutNode = (node: TerminalPaneLayout, path: number[]): ReactNode => {
    if (node.kind === "terminal") {
      return renderTerminalPane(node.terminalId);
    }
    const pathKey = path.join(".");
    const draftSizes =
      splitSizesDraft &&
      splitSizesDraft.groupId === activeGroupIdResolved &&
      splitSizesDraft.pathKey === pathKey &&
      splitSizesDraft.sizes.length === node.children.length
        ? splitSizesDraft.sizes
        : null;
    const sizes =
      draftSizes ??
      (node.sizes && node.sizes.length === node.children.length
        ? node.sizes
        : node.children.map(() => 1 / node.children.length));
    return (
      <div
        className={`flex h-full min-h-0 w-full min-w-0 overflow-hidden ${
          node.direction === "vertical" ? "flex-col" : "flex-row"
        }`}
      >
        {node.children.map((child, index) => {
          const childKey =
            child.kind === "terminal"
              ? child.terminalId
              : `split:${layoutLeafIds(child)[0] ?? index}`;
          return (
            <Fragment key={childKey}>
              {index > 0 ? (
                // Dragging only makes sense when the container can persist
                // the fractions; otherwise render a plain separator instead
                // of a divider that snaps back.
                <div
                  className={`z-10 shrink-0 bg-border/70 ${
                    node.direction === "vertical" ? "h-1 w-full" : "h-full w-1"
                  } ${
                    onSplitSizesChange
                      ? `transition-colors hover:bg-gold-500/70 ${
                          node.direction === "vertical" ? "cursor-row-resize" : "cursor-col-resize"
                        }`
                      : ""
                  }`}
                  {...(onSplitSizesChange
                    ? {
                        onPointerDown: handleSplitDividerPointerDown(
                          path,
                          index - 1,
                          node.direction,
                          sizes,
                        ),
                        onPointerMove: handleSplitDividerPointerMove,
                        onPointerUp: handleSplitDividerPointerEnd,
                        onPointerCancel: handleSplitDividerPointerEnd,
                      }
                    : {})}
                />
              ) : null}
              <div
                className="flex min-h-0 min-w-0"
                style={{ flexGrow: sizes[index] ?? 1, flexShrink: 1, flexBasis: 0 }}
              >
                {renderLayoutNode(child, [...path, index])}
              </div>
            </Fragment>
          );
        })}
      </div>
    );
  };

  return (
    <aside
      data-terminal-owner={focusOwner ?? (isPanel ? "right-panel" : "drawer")}
      className={cn(
        "thread-terminal-drawer relative flex min-w-0 flex-col overflow-hidden bg-background",
        isPanel ? "h-full flex-1" : "shrink-0 border-t border-[var(--line)]",
      )}
      style={isPanel ? undefined : { height: `${drawerHeight}px` }}
    >
      {!isPanel ? (
        <div
          className="absolute inset-x-0 top-0 z-20 h-1.5 cursor-row-resize"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerEnd}
          onPointerCancel={handleResizePointerEnd}
        />
      ) : null}

      {isTabLayout ? (
        <div className="flex h-8 shrink-0 items-center gap-0.5 pointer-coarse:h-11 border-b border-[var(--line)] px-1.5">
          <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto">
            {normalizedTerminalIds.map((terminalId) => {
              const isActive = terminalId === resolvedActiveTerminalId;
              const label = terminalLabelById.get(terminalId) ?? "Terminal";
              const appearance = terminalAppearanceById.get(terminalId);
              return (
                <div
                  key={terminalId}
                  className={cn(
                    // A tab is text with a gold hairline beneath the active one;
                    // no boxes, so switching reads as instant.
                    "group relative flex h-full max-w-48 min-w-0 shrink-0 items-center gap-1 px-2.5 text-xs font-medium transition-colors after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:transition-colors",
                    isActive
                      ? "bg-gold-500/10 text-gold-700 after:bg-gold-500 dark:text-gold-200"
                      : "text-muted-foreground after:bg-transparent hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    onClick={() => onActiveTerminalChange(terminalId)}
                  >
                    <TerminalSessionIcon
                      className="size-3.5"
                      working={appearance?.working === true}
                      driverKind={appearance?.driverKind ?? null}
                      displayName={label}
                    />
                    <span className="truncate">{label}</span>
                  </button>
                  {normalizedTerminalIds.length > 1 ? (
                    <button
                      type="button"
                      className="rounded-md p-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                      aria-label={`Close ${label}`}
                      onClick={() => onCloseTerminal(terminalId)}
                    >
                      <XIcon className="size-3" />
                    </button>
                  ) : null}
                </div>
              );
            })}
            <NewPaneButton
              className="mx-0.5 rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
              iconClassName="size-3.5"
              label={newTerminalActionLabel}
              onNewTerminal={onNewTerminalAction}
              onNewBrowser={onNewBrowserAction}
            />
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {tabStripTrailing}
            {onToggleFullscreen ? (
              <TerminalActionButton
                className={cn(
                  "rounded-md p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                  !canToggleFullscreen && "cursor-not-allowed opacity-45 hover:bg-transparent",
                )}
                onClick={canToggleFullscreen ? onToggleFullscreen : () => {}}
                label={
                  !canToggleFullscreen
                    ? FULLSCREEN_NEEDS_PANES_LABEL
                    : fullscreen
                      ? "Exit terminal fullscreen"
                      : "Enter terminal fullscreen"
                }
              >
                {fullscreen ? (
                  <Minimize2Icon className="size-3.5" />
                ) : (
                  <Maximize2Icon className="size-3.5" />
                )}
              </TerminalActionButton>
            ) : null}
          </div>
        </div>
      ) : null}

      {!hasTerminalSidebar && !isTabLayout && !showPaneHeaders && (
        <div className="pointer-events-none absolute right-2 top-2 z-20">
          <div className="pointer-events-auto inline-flex items-center gap-0.5 rounded-full border border-[var(--line)] bg-[var(--card)] px-1 py-0.5">
            <TerminalActionButton
              className={`rounded-full p-1 text-foreground/70 transition-colors ${
                hasReachedSplitLimit
                  ? "cursor-not-allowed opacity-45 hover:bg-transparent"
                  : "hover:bg-surface-hover hover:text-foreground"
              }`}
              onClick={() => onSplitTerminalAction(resolvedActiveTerminalId)}
              label={splitTerminalActionLabel}
            >
              <SquareSplitHorizontal className="size-3.5" />
            </TerminalActionButton>
            <div className="h-3.5 w-px bg-[var(--line)]" />
            <TerminalActionButton
              className={`rounded-full p-1 text-foreground/70 transition-colors ${
                hasReachedSplitLimit
                  ? "cursor-not-allowed opacity-45 hover:bg-transparent"
                  : "hover:bg-surface-hover hover:text-foreground"
              }`}
              onClick={() => onSplitTerminalVerticalAction(resolvedActiveTerminalId)}
              label={splitTerminalVerticalActionLabel}
            >
              <SquareSplitVertical className="size-3.5" />
            </TerminalActionButton>
            <div className="h-3.5 w-px bg-[var(--line)]" />
            <NewPaneButton
              className="rounded-full p-1 text-foreground/70 transition-colors hover:bg-surface-hover hover:text-foreground"
              iconClassName="size-3.5"
              label={newTerminalActionLabel}
              onNewTerminal={onNewTerminalAction}
              onNewBrowser={onNewBrowserAction}
            />
            <div className="h-3.5 w-px bg-[var(--line)]" />
            <TerminalActionButton
              className="rounded-full p-1 text-foreground/70 transition-colors hover:bg-surface-hover hover:text-foreground"
              onClick={() => onCloseTerminal(resolvedActiveTerminalId)}
              label={closeTerminalActionLabel}
            >
              <Trash2 className="size-3.5" />
            </TerminalActionButton>
            {onToggleFullscreen ? (
              <>
                <div className="h-3.5 w-px bg-[var(--line)]" />
                <TerminalActionButton
                  className={cn(
                    "rounded-full p-1 text-foreground/70 transition-colors hover:bg-surface-hover hover:text-foreground",
                    !canToggleFullscreen && "cursor-not-allowed opacity-45 hover:bg-transparent",
                  )}
                  onClick={canToggleFullscreen ? onToggleFullscreen : () => {}}
                  label={
                    !canToggleFullscreen
                      ? FULLSCREEN_NEEDS_PANES_LABEL
                      : fullscreen
                        ? "Exit terminal fullscreen"
                        : "Enter terminal fullscreen"
                  }
                >
                  {fullscreen ? (
                    <Minimize2Icon className="size-3.5" />
                  ) : (
                    <Maximize2Icon className="size-3.5" />
                  )}
                </TerminalActionButton>
              </>
            ) : null}
          </div>
        </div>
      )}

      <div className="min-h-0 w-full flex-1 p-1.5">
        <div className={`flex h-full min-h-0 ${hasTerminalSidebar ? "gap-1.5" : ""}`}>
          <div className="min-w-0 flex-1">
            {isSplitView && activeGroupLayout ? (
              renderLayoutNode(activeGroupLayout, [])
            ) : isBrowserPaneId(resolvedActiveTerminalId) ? (
              renderTerminalPane(resolvedActiveTerminalId)
            ) : (
              <div
                data-terminal-pane-id={resolvedActiveTerminalId}
                className="flex h-full min-h-0 flex-col overflow-hidden rounded-[8px] border border-[var(--line)]"
              >
                {showPaneHeaders && resolvedActiveTerminalId ? (
                  <TerminalPaneHeader
                    {...paneHeaderProps(resolvedActiveTerminalId)}
                    draggable={false}
                  />
                ) : null}
                <div className="min-h-0 flex-1 p-1">
                  <TerminalViewport
                    key={resolvedActiveTerminalId}
                    threadRef={threadRef}
                    threadId={threadId}
                    terminalId={resolvedActiveTerminalId}
                    terminalLabel={terminalLabelById.get(resolvedActiveTerminalId) ?? "Terminal"}
                    cwd={activeTerminalLaunchLocation.cwd}
                    {...(activeTerminalLaunchLocation.worktreePath !== undefined
                      ? { worktreePath: activeTerminalLaunchLocation.worktreePath }
                      : {})}
                    {...(activeTerminalLaunchLocation.runtimeEnv
                      ? { runtimeEnv: activeTerminalLaunchLocation.runtimeEnv }
                      : {})}
                    onSessionExited={() => onCloseTerminal(resolvedActiveTerminalId)}
                    onAddTerminalContext={onAddTerminalContext}
                    focusRequestId={focusRequestId}
                    autoFocus
                    surfaceVisible={visible}
                    geometrySurface={focusOwner ?? (isPanel ? "right-panel" : "drawer")}
                    locallyOpening={locallyOpeningTerminalIdSet.has(resolvedActiveTerminalId)}
                    resizeEpoch={resizeEpoch}
                    {...(nudgeEpoch !== undefined ? { nudgeEpoch } : {})}
                    drawerHeight={drawerHeight}
                    keybindings={keybindings}
                  />
                </div>
              </div>
            )}
          </div>

          {hasTerminalSidebar && (
            <aside
              className="relative flex shrink-0 flex-col border-r border-[var(--line)]"
              style={{ width: `${effectiveSidebarWidth}px` }}
            >
              {onSidebarWidthChange ? (
                <div
                  className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize"
                  onPointerDown={handleSidebarResizePointerDown}
                  onPointerMove={handleSidebarResizePointerMove}
                  onPointerUp={handleSidebarResizePointerEnd}
                  onPointerCancel={handleSidebarResizePointerEnd}
                />
              ) : null}

              <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1">
                {resolvedTerminalGroups.map((terminalGroup, groupIndex) => {
                  const isGroupActive =
                    terminalGroup.terminalIds.includes(resolvedActiveTerminalId);
                  const groupActiveTerminalId = isGroupActive
                    ? resolvedActiveTerminalId
                    : (terminalGroup.terminalIds[0] ?? resolvedActiveTerminalId);
                  const groupDrop =
                    sidebarDropTarget?.kind === "group" &&
                    sidebarDropTarget.groupId === terminalGroup.id
                      ? sidebarDropTarget
                      : null;

                  return (
                    <div
                      key={terminalGroup.id}
                      className={cn(
                        "relative pb-0.5",
                        groupDrop?.placement === "into" && "rounded bg-primary/10",
                      )}
                      onDragOver={
                        canDragSidebarTerminals || canDragSidebarGroups
                          ? (event) => {
                              const draggingTerminal = dataTransferHasType(
                                event.dataTransfer.types,
                                TERMINAL_PANE_DRAG_MIME,
                              );
                              const draggingGroup = dataTransferHasType(
                                event.dataTransfer.types,
                                TERMINAL_GROUP_DRAG_MIME,
                              );
                              if (draggingGroup && canDragSidebarGroups) {
                                if (draggedGroupIdRef.current === terminalGroup.id) {
                                  return;
                                }
                                event.preventDefault();
                                event.dataTransfer.dropEffect = "move";
                                const bounds = event.currentTarget.getBoundingClientRect();
                                const placement = listDropPlacementForPoint(
                                  event.clientY - bounds.top,
                                  bounds.height,
                                );
                                setSidebarDropTarget((current) =>
                                  current?.kind === "group" &&
                                  current.groupId === terminalGroup.id &&
                                  current.placement === placement
                                    ? current
                                    : { kind: "group", groupId: terminalGroup.id, placement },
                                );
                                return;
                              }
                              if (!draggingTerminal || !canDragSidebarTerminals) {
                                return;
                              }
                              const incomingTerminalId = draggedTerminalIdRef.current;
                              if (
                                !incomingTerminalId ||
                                !groupCanAcceptTerminal(terminalGroup, incomingTerminalId)
                              ) {
                                return;
                              }
                              if (event.currentTarget !== event.target) {
                                return;
                              }
                              event.preventDefault();
                              event.dataTransfer.dropEffect = "move";
                              setSidebarDropTarget((current) =>
                                current?.kind === "group" &&
                                current.groupId === terminalGroup.id &&
                                current.placement === "into"
                                  ? current
                                  : {
                                      kind: "group",
                                      groupId: terminalGroup.id,
                                      placement: "into",
                                    },
                              );
                            }
                          : undefined
                      }
                      onDrop={
                        canDragSidebarTerminals || canDragSidebarGroups
                          ? (event) => {
                              event.preventDefault();
                              commitSidebarDrop();
                            }
                          : undefined
                      }
                      onDragLeave={
                        canDragSidebarTerminals || canDragSidebarGroups
                          ? (event) => {
                              if (
                                event.currentTarget.contains(event.relatedTarget as Node | null)
                              ) {
                                return;
                              }
                              setSidebarDropTarget((current) =>
                                current?.kind === "group" && current.groupId === terminalGroup.id
                                  ? null
                                  : current,
                              );
                            }
                          : undefined
                      }
                    >
                      {groupDrop && groupDrop.placement !== "into" ? (
                        <SidebarDropLine placement={groupDrop.placement} />
                      ) : null}
                      {showGroupHeaders &&
                        (groupRenameDraft?.groupId === terminalGroup.id ? (
                          <input
                            autoFocus
                            value={groupRenameDraft.name}
                            aria-label="Group name"
                            className="w-full rounded-md border border-[var(--gold-line)] bg-background px-1.5 py-0.5 text-[10px] uppercase tracking-[0.08em] text-foreground outline-none"
                            onChange={(event) =>
                              setGroupRenameDraft({
                                groupId: terminalGroup.id,
                                name: event.target.value,
                              })
                            }
                            onKeyDown={(event) => {
                              event.stopPropagation();
                              if (event.key === "Enter") commitGroupRename();
                              else if (event.key === "Escape") setGroupRenameDraft(null);
                            }}
                            onBlur={commitGroupRename}
                          />
                        ) : (
                          <button
                            type="button"
                            className={cn(
                              "relative flex w-full items-center rounded-md px-1.5 py-1 text-[10px] font-semibold uppercase tracking-[0.08em] transition-colors",
                              isGroupActive
                                ? "text-gold-600 dark:text-gold-400"
                                : "text-muted-foreground/80 hover:bg-surface-hover hover:text-foreground",
                              canDragSidebarGroups && "cursor-grab active:cursor-grabbing",
                            )}
                            draggable={canDragSidebarGroups}
                            onDragStart={
                              canDragSidebarGroups
                                ? (event) => {
                                    beginGroupDrag(event, terminalGroup.id);
                                  }
                                : undefined
                            }
                            onDragEnd={clearSidebarDrag}
                            onClick={() => onActiveTerminalChange(groupActiveTerminalId)}
                            onDragOver={
                              canDragSidebarTerminals
                                ? (event) => {
                                    if (
                                      !dataTransferHasType(
                                        event.dataTransfer.types,
                                        TERMINAL_PANE_DRAG_MIME,
                                      )
                                    ) {
                                      return;
                                    }
                                    const incomingTerminalId = draggedTerminalIdRef.current;
                                    if (
                                      !incomingTerminalId ||
                                      !groupCanAcceptTerminal(terminalGroup, incomingTerminalId)
                                    ) {
                                      return;
                                    }
                                    event.preventDefault();
                                    event.stopPropagation();
                                    event.dataTransfer.dropEffect = "move";
                                    setSidebarDropTarget((current) =>
                                      current?.kind === "group" &&
                                      current.groupId === terminalGroup.id &&
                                      current.placement === "into"
                                        ? current
                                        : {
                                            kind: "group",
                                            groupId: terminalGroup.id,
                                            placement: "into",
                                          },
                                    );
                                  }
                                : undefined
                            }
                            {...(onRenameGroup
                              ? {
                                  onDoubleClick: () =>
                                    setGroupRenameDraft({
                                      groupId: terminalGroup.id,
                                      name: terminalGroup.name ?? "",
                                    }),
                                  title: canDragSidebarGroups
                                    ? "Drag to reorder groups. Double-click to rename."
                                    : "Double-click to rename",
                                }
                              : canDragSidebarGroups
                                ? { title: "Drag to reorder groups" }
                                : {})}
                          >
                            <span className="truncate">
                              {terminalGroup.name ?? `Group ${groupIndex + 1}`}
                            </span>
                          </button>
                        ))}

                      <div
                        className={
                          showGroupHeaders ? "ml-1.5 border-l border-[var(--line)] pl-1.5" : ""
                        }
                      >
                        {terminalGroup.terminalIds.map((terminalId) => {
                          const isActive = terminalId === resolvedActiveTerminalId;
                          const closeTerminalLabel = `Close ${
                            terminalLabelById.get(terminalId) ?? "terminal"
                          }${isActive && closeShortcutLabel ? ` (${closeShortcutLabel})` : ""}`;
                          const rowDrop =
                            sidebarDropTarget?.kind === "terminal" &&
                            sidebarDropTarget.terminalId === terminalId
                              ? sidebarDropTarget
                              : null;
                          return (
                            <div
                              key={terminalId}
                              className={cn(
                                "group relative flex h-6 items-center gap-1.5 rounded-md border px-1.5 text-xs transition-colors",
                                isActive
                                  ? "border-gold-500/60 bg-gold-500/15 font-medium text-gold-800 shadow-[inset_2px_0_0_0_var(--gold-500)] dark:text-gold-100"
                                  : "border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                                canDragSidebarTerminals && "cursor-grab active:cursor-grabbing",
                              )}
                              draggable={canDragSidebarTerminals}
                              onDragStart={
                                canDragSidebarTerminals
                                  ? (event) => {
                                      beginTerminalDrag(event, terminalId);
                                    }
                                  : undefined
                              }
                              onDragEnd={() => {
                                draggedTerminalIdRef.current = null;
                                clearSidebarDrag();
                              }}
                              onDragOver={
                                canDragSidebarTerminals
                                  ? (event) => {
                                      if (
                                        !dataTransferHasType(
                                          event.dataTransfer.types,
                                          TERMINAL_PANE_DRAG_MIME,
                                        )
                                      ) {
                                        return;
                                      }
                                      const incomingTerminalId = draggedTerminalIdRef.current;
                                      if (
                                        !incomingTerminalId ||
                                        incomingTerminalId === terminalId ||
                                        !groupCanAcceptTerminal(terminalGroup, incomingTerminalId)
                                      ) {
                                        return;
                                      }
                                      event.preventDefault();
                                      event.stopPropagation();
                                      event.dataTransfer.dropEffect = "move";
                                      const bounds = event.currentTarget.getBoundingClientRect();
                                      const placement = listDropPlacementForPoint(
                                        event.clientY - bounds.top,
                                        bounds.height,
                                      );
                                      setSidebarDropTarget((current) =>
                                        current?.kind === "terminal" &&
                                        current.terminalId === terminalId &&
                                        current.placement === placement
                                          ? current
                                          : {
                                              kind: "terminal",
                                              groupId: terminalGroup.id,
                                              terminalId,
                                              placement,
                                            },
                                      );
                                    }
                                  : undefined
                              }
                              onDrop={
                                canDragSidebarTerminals
                                  ? (event) => {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      commitSidebarDrop();
                                    }
                                  : undefined
                              }
                            >
                              {rowDrop ? <SidebarDropLine placement={rowDrop.placement} /> : null}
                              {showGroupHeaders && (
                                <span className="text-[10px] text-muted-foreground/80">└</span>
                              )}
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 items-center gap-1 text-left"
                                onClick={() => onActiveTerminalChange(terminalId)}
                              >
                                <TerminalSessionIcon
                                  className="size-3"
                                  working={terminalAppearanceById.get(terminalId)?.working === true}
                                  driverKind={
                                    terminalAppearanceById.get(terminalId)?.driverKind ?? null
                                  }
                                  displayName={terminalLabelById.get(terminalId) ?? "Terminal"}
                                />
                                <span className="truncate">
                                  {terminalLabelById.get(terminalId) ?? "Terminal"}
                                </span>
                              </button>
                              {normalizedTerminalIds.length > 1 && (
                                <Popover>
                                  <PopoverTrigger
                                    openOnHover
                                    render={
                                      <button
                                        type="button"
                                        draggable={false}
                                        className="relative inline-flex size-6 items-center justify-center rounded-md text-xs font-medium leading-none text-muted-foreground transition pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                        onClick={() => onCloseTerminal(terminalId)}
                                        onMouseDown={(event) => event.stopPropagation()}
                                        aria-label={closeTerminalLabel}
                                      />
                                    }
                                  >
                                    <XIcon className="size-3" />
                                  </PopoverTrigger>
                                  <PopoverPopup
                                    tooltipStyle
                                    side="bottom"
                                    sideOffset={6}
                                    align="center"
                                    className="pointer-events-none select-none"
                                  >
                                    {closeTerminalLabel}
                                  </PopoverPopup>
                                </Popover>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </aside>
          )}
        </div>
      </div>
    </aside>
  );
}
