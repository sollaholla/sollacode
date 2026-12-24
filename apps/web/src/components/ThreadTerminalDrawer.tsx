import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readTextFromClipboard } from "~/hooks/useCopyToClipboard";
import { useIsomorphicLayoutEffect, useLatestRef } from "~/hooks/useLatestRef";
import type { TerminalContextSelection } from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { consumeTerminalGeometryActivation } from "../terminalGeometryActivation";
import { TerminalSessionIcon } from "./chat/TerminalSessionIcon";
import type { installConptyCursorStability } from "./terminal/cursorStability";
import { subscribeTerminalKeyboardInput } from "./terminal/keyboardInput";
import { resolveTerminalKeyboardInset } from "./terminal/terminalKeyboardInset";
import { TerminalMobileKeyBar } from "./terminal/TerminalMobileKeyBar";
import {
  TerminalDrawerWorkspace,
  type ThreadTerminalDrawerProps,
} from "./terminalDrawer/TerminalDrawerWorkspace";
import { TerminalFileDropOverlay } from "./terminalDrawer/TerminalPaneChrome";
import type { TerminalViewportProps } from "./terminalDrawer/terminalViewportHelpers";
import {
  mountTerminalViewport,
  type PreviousTerminalSessionSnapshot,
  type TerminalKeyboardInputHandle,
} from "./terminalDrawer/terminalViewportMount";
import { useTerminalFileDrop } from "./terminalDrawer/useTerminalFileDrop";
import {
  useTerminalReplayOverlayState,
  useTerminalVisibilityRestoreEffects,
} from "./terminalDrawer/useTerminalReplayOverlay";
import { useTerminalSessionSync } from "./terminalDrawer/useTerminalSessionSync";
import { useTerminalViewportSession } from "./terminalDrawer/useTerminalViewportSession";
import {
  type createMissingTerminalSessionRecovery,
  type createTerminalInitialFollowTail,
  runtimeEnvSignature,
} from "./ThreadTerminalDrawer.logic";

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
  const hasHandledExitRef = useRef(false);
  const keybindingsRef = useRef(keybindings);
  const runtimeEnvKey = useMemo(() => runtimeEnvSignature(runtimeEnv), [runtimeEnv]);

  const onSessionExitedRef = useLatestRef(onSessionExited);
  const handleSessionExited = useCallback(() => {
    onSessionExitedRef.current();
  }, [onSessionExitedRef]);
  const onAddTerminalContextRef = useLatestRef(onAddTerminalContext);
  const handleAddTerminalContext = useCallback(
    (selection: TerminalContextSelection) => {
      onAddTerminalContextRef.current(selection);
    },
    [onAddTerminalContextRef],
  );
  const terminalLabelRef = useLatestRef(terminalLabel);
  const readTerminalLabel = useCallback(() => terminalLabelRef.current, [terminalLabelRef]);

  const {
    environmentId,
    remoteClientRef,
    openTerminalArtifactLink,
    openTerminalPath,
    openPreview,
    terminalSession,
    refreshTerminalSession,
    writeTerminal,
    openTerminalSession,
    resizeTerminal,
  } = useTerminalViewportSession({
    threadRef,
    threadId,
    terminalId,
    cwd,
    worktreePath,
    runtimeEnv,
    fitAddonRef,
  });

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
  const surfaceVisibleRef = useLatestRef(surfaceVisible);

  const {
    replayOverlayVisible,
    replayOverlayGateRef,
    visibilityRestorePendingRef,
    replaceReplayOverlayGate,
    beginVisibilityRestore,
    settleVisibilityRestore,
    disposeReplayOverlay,
  } = useTerminalReplayOverlayState({
    locallyOpeningAtMount: locallyOpeningAtMountRef.current,
    surfaceVisibleRef,
    terminalRef,
    scheduleTerminalLayoutRef,
  });

  const terminalHasRunningSubprocessRef = useLatestRef(terminalHasRunningSubprocess);
  const keyboardInputRef = useRef<TerminalKeyboardInputHandle | null>(null);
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

  const previousSessionRef = useRef<PreviousTerminalSessionSnapshot>({
    streamCursor: terminalSession.streamCursor,
    buffer: terminalSession.buffer,
    error: terminalSession.error,
    status: terminalStatus,
    version: terminalVersion,
  });

  useEffect(() => {
    keybindingsRef.current = keybindings;
  }, [keybindings]);

  useEffect(() => {
    const mount = containerRef.current;
    if (!mount) return;
    const usesTouchKeyboard =
      typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
    const mounted = mountTerminalViewport({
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
      onSessionExited: handleSessionExited,
      onAddTerminalContext: handleAddTerminalContext,
      subscribeKeyboardInput: (terminal, onInput) =>
        subscribeTerminalKeyboardInput(terminal, usesTouchKeyboard, onInput),
    });
    return () => {
      mounted.dispose();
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

  useTerminalVisibilityRestoreEffects({
    environmentId,
    terminalId,
    threadId,
    surfaceVisible,
    beginVisibilityRestore,
    settleVisibilityRestore,
  });

  useTerminalSessionSync({
    cwd,
    environmentId,
    runtimeEnvKey,
    terminalId,
    threadId,
    worktreePath,
    autoFocus,
    terminalSession,
    terminalRef,
    cursorStabilityRef,
    scheduleTerminalLayoutRef,
    refreshTerminalLayoutRef,
    initialFollowTailRef,
    missingSessionRecoveryRef,
    replayOverlayGateRef,
    replayParseInFlightRef,
    surfaceVisibleRef,
    visibilityRestorePendingRef,
    serverWindowsPtyRef,
    previousSessionRef,
    hasHandledExitRef,
    refreshTerminalSession,
    onSessionExited: handleSessionExited,
  });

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

  const { fileDropPreview, handleFileDragOver, handleFileDragLeave, handleFileDrop } =
    useTerminalFileDrop({
      terminalRef,
      writeTerminal,
    });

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
        onReadClipboard={() => readTextFromClipboard("terminal paste")}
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
            <p className="mt-0.5 text-caption text-muted-foreground">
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
