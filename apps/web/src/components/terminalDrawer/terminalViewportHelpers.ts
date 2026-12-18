import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ResolvedKeybindingsConfig, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import type { FitAddon } from "@xterm/addon-fit";
import type { IDisposable, Terminal } from "@xterm/xterm";
import type { RefObject } from "react";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import type { TerminalContextSelection } from "~/lib/terminalContext";
import type { readLocalApi } from "~/localApi";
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
} from "../../keybindings";
import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalLinkActivation,
  resolvePathLinkTarget,
  resolveWrappedTerminalLinkRange,
  wrappedTerminalLinkRangeIntersectsBufferLine,
} from "../../terminal-links";
import { clientOwnsTerminalGeometry, terminalClientId } from "../../terminalClientIdentity";
import type { TerminalGeometrySurface } from "../../terminalGeometryActivation";
import { openTerminalLinkInPreview } from "../preview/openTerminalLinkInPreview";
import {
  applyTerminalViewportPreviewScale,
  clientIsGeometryDriver,
  createTerminalLayoutScheduler,
  fitAndRefreshTerminalViewport,
  getTerminalSelectionRect,
  hasRenderableTerminalViewportSize,
  isReportablePtyGeometry,
  isTerminalPointerHeld,
  lastTerminalUserActivityAt,
  noteTerminalUserActivity,
  planTerminalResizeSync,
  proposeTerminalDimensions,
  resolveTerminalSelectionActionPosition,
  shouldHandleTerminalSelectionMouseUp,
  TERMINAL_PTY_RESIZE_SETTLE_MS,
  terminalLayoutChangeClaimsGeometry,
  terminalSelectionActionDelayForClickCount,
  terminalViewportPreviewScale,
  writeSystemMessage,
} from "../ThreadTerminalDrawer.logic";

export interface TerminalViewportProps {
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

export interface TerminalLaunchLocation {
  readonly cwd: string;
  readonly worktreePath?: string | null;
  readonly runtimeEnv?: Record<string, string>;
}

type LocalApi = ReturnType<typeof readLocalApi>;

export function createTerminalOscLinkHandler(params: {
  readonly localApi: LocalApi;
  readonly getTerminal: () => Terminal | null;
}) {
  const { localApi, getTerminal } = params;
  return {
    activate: async (_event: MouseEvent, uri: string) => {
      const url = URL.canParse(uri) ? new URL(uri) : null;
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        return;
      }
      const terminal = getTerminal();
      if (!localApi) {
        if (terminal) {
          writeSystemMessage(terminal, "Opening links is unavailable in this browser.");
        }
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
          const activeTerminal = getTerminal();
          if (activeTerminal) {
            writeSystemMessage(activeTerminal, "The browser could not open this terminal link.");
          }
        }
      }
    },
  };
}

export function createTerminalViewportLayoutController(params: {
  readonly mount: HTMLDivElement;
  readonly terminal: Terminal;
  readonly terminalRef: RefObject<Terminal | null>;
  readonly fitAddonRef: RefObject<FitAddon | null>;
  readonly surfaceVisibleRef: RefObject<boolean>;
  readonly serverGeometryRef: RefObject<{ cols: number; rows: number } | null>;
  readonly serverGeometryOwnerRef: RefObject<string | undefined>;
  readonly resizeTerminal: (
    cols: number,
    rows: number,
    claimGeometry?: boolean,
  ) => Promise<{ readonly _tag: string }>;
}) {
  const {
    mount,
    terminal,
    terminalRef,
    fitAddonRef,
    surfaceVisibleRef,
    serverGeometryRef,
    serverGeometryOwnerRef,
    resizeTerminal,
  } = params;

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
    if (!pendingGeometryClaim && server?.cols === geometry.cols && server.rows === geometry.rows) {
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
  const claimGeometry = () => {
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
  // Reattachment is restored from the server's parsed screen. Revealing or
  // focusing a pane only refreshes its renderer; synthetic size detours made
  // every attached CLI clear and redraw twice, with moving cursors in between.
  const refresh = () => {
    layoutScheduler.schedule();
    terminal.refresh(0, terminal.rows - 1);
  };
  return {
    schedule: layoutScheduler.schedule,
    refresh,
    claimGeometry,
    hasPendingSettleCommit: () => settleCommitPending,
    dispose: () => {
      cancelSettleCommit();
      clearPreviewScale();
      layoutScheduler.dispose();
    },
  };
}

export function attachTerminalCustomKeyHandler(params: {
  readonly terminal: Terminal;
  readonly keybindingsRef: RefObject<ResolvedKeybindingsConfig>;
  readonly sendTerminalInput: (data: string, fallbackError: string) => Promise<void>;
}) {
  const { terminal, keybindingsRef, sendTerminalInput } = params;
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
}

export function registerTerminalLinkProvider(params: {
  readonly terminal: Terminal;
  readonly terminalRef: RefObject<Terminal | null>;
  readonly cwd: string;
  readonly threadRef: ScopedThreadRef;
  readonly localApi: LocalApi;
  readonly remoteClientRef: RefObject<boolean>;
  readonly openTerminalArtifactLink: (url: string) => boolean;
  readonly openPreview: Parameters<typeof openTerminalLinkInPreview>[0]["openPreview"];
  readonly openTerminalPath: (
    target: string,
  ) => ReturnType<ReturnType<typeof import("../../editorPreferences").useOpenInPreferredEditor>>;
}): IDisposable {
  const {
    terminal,
    terminalRef,
    cwd,
    threadRef,
    localApi,
    remoteClientRef,
    openTerminalArtifactLink,
    openPreview,
    openTerminalPath,
  } = params;

  return terminal.registerLinkProvider({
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
                writeSystemMessage(latestTerminal, "Opening links is unavailable in this browser.");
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
}

export function attachTerminalSelectionActions(params: {
  readonly mount: HTMLDivElement;
  readonly terminal: Terminal;
  readonly terminalRef: RefObject<Terminal | null>;
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly localApi: LocalApi;
  readonly terminalId: string;
  readonly readTerminalLabel: () => string;
  readonly onAddTerminalContext: (selection: TerminalContextSelection) => void;
}) {
  const {
    mount,
    terminal,
    terminalRef,
    containerRef,
    localApi,
    terminalId,
    readTerminalLabel,
    onAddTerminalContext,
  } = params;

  let selectionPointer: { x: number; y: number } | null = null;
  let selectionGestureActive = false;
  let selectionActionRequestId = 0;
  let selectionActionMenuOpen = false;
  let selectionActionTimer: number | null = null;

  const clearSelectionAction = () => {
    selectionActionRequestId += 1;
    if (selectionActionTimer !== null) {
      window.clearTimeout(selectionActionTimer);
      selectionActionTimer = null;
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
      pointer: selectionPointer,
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
    if (selectionActionMenuOpen) {
      return;
    }
    const nextAction = readSelectionAction();
    if (!nextAction) {
      clearSelectionAction();
      return;
    }
    const requestId = ++selectionActionRequestId;
    selectionActionMenuOpen = true;
    const clicked = await localApi.contextMenu
      .show(
        [
          { id: "add-to-chat", label: "Add to chat" },
          { id: "copy", label: "Copy" },
        ],
        nextAction.position,
      )
      .finally(() => {
        selectionActionMenuOpen = false;
      });
    if (requestId !== selectionActionRequestId || clicked === null) {
      return;
    }
    switch (clicked) {
      case "add-to-chat":
        onAddTerminalContext(nextAction.selection);
        terminalRef.current?.clearSelection();
        terminalRef.current?.focus();
        return;
      case "copy":
        try {
          await writeTextToClipboard(nextAction.clipboardText, "terminal selection");
        } catch (error) {
          if (requestId !== selectionActionRequestId) {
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
        if (requestId === selectionActionRequestId) {
          terminalRef.current?.focus();
        }
        return;
    }
  };

  const selectionDisposable = terminal.onSelectionChange(() => {
    if (terminalRef.current?.hasSelection()) {
      return;
    }
    clearSelectionAction();
  });

  const handleMouseUp = (event: MouseEvent) => {
    const shouldHandle = shouldHandleTerminalSelectionMouseUp(selectionGestureActive, event.button);
    selectionGestureActive = false;
    if (!shouldHandle) {
      return;
    }
    selectionPointer = { x: event.clientX, y: event.clientY };
    const delay = terminalSelectionActionDelayForClickCount(event.detail);
    selectionActionTimer = window.setTimeout(() => {
      selectionActionTimer = null;
      window.requestAnimationFrame(() => {
        void showSelectionAction();
      });
    }, delay);
  };
  const handlePointerDown = (event: PointerEvent) => {
    clearSelectionAction();
    selectionGestureActive = event.button === 0;
  };
  window.addEventListener("mouseup", handleMouseUp);
  mount.addEventListener("pointerdown", handlePointerDown);

  return {
    dispose: () => {
      selectionDisposable.dispose();
      if (selectionActionTimer !== null) {
        window.clearTimeout(selectionActionTimer);
      }
      window.removeEventListener("mouseup", handleMouseUp);
      mount.removeEventListener("pointerdown", handlePointerDown);
    },
  };
}
