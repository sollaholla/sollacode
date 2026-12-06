import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { Terminal } from "@xterm/xterm";
import { type RefObject, useEffect, useRef } from "react";
import type { useAttachedTerminalSession } from "../../state/terminalSessions";
import type { installConptyCursorStability } from "../terminal/cursorStability";
import {
  type createMissingTerminalSessionRecovery,
  type createTerminalInitialFollowTail,
  isMissingTerminalSessionError,
  shouldFollowInitialTerminalTail,
  TERMINAL_STALE_TRACKING_RESET,
  terminalBufferWritePlan,
  terminalReplayOverlayDisposition,
  terminalWriteParsesStaleQueries,
  writeSystemMessage,
  writeTerminalBuffer,
} from "../ThreadTerminalDrawer.logic";
import type { PreviousTerminalSessionSnapshot, TerminalWindowsPty } from "./terminalViewportMount";
import type { TerminalReplayOverlayGate } from "./useTerminalReplayOverlay";

export interface UseTerminalSessionSyncParams {
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  readonly runtimeEnvKey: string;
  readonly terminalId: string;
  readonly threadId: ThreadId;
  readonly worktreePath: string | null | undefined;
  readonly autoFocus: boolean;
  readonly terminalSession: ReturnType<typeof useAttachedTerminalSession>;
  readonly terminalRef: RefObject<Terminal | null>;
  readonly cursorStabilityRef: RefObject<ReturnType<typeof installConptyCursorStability> | null>;
  readonly scheduleTerminalLayoutRef: RefObject<(() => void) | null>;
  readonly refreshTerminalLayoutRef: RefObject<(() => void) | null>;
  readonly initialFollowTailRef: RefObject<ReturnType<
    typeof createTerminalInitialFollowTail
  > | null>;
  readonly missingSessionRecoveryRef: RefObject<ReturnType<
    typeof createMissingTerminalSessionRecovery
  > | null>;
  readonly replayOverlayGateRef: RefObject<TerminalReplayOverlayGate | null>;
  readonly replayParseInFlightRef: RefObject<number>;
  readonly surfaceVisibleRef: RefObject<boolean>;
  readonly visibilityRestorePendingRef: RefObject<boolean>;
  readonly serverWindowsPtyRef: RefObject<TerminalWindowsPty | undefined>;
  readonly previousSessionRef: RefObject<PreviousTerminalSessionSnapshot>;
  readonly hasHandledExitRef: RefObject<boolean>;
  readonly refreshTerminalSession: () => void;
  readonly onSessionExited: () => void;
}

/**
 * Streams server session buffer deltas into xterm, reconciles exited or
 * missing sessions, and clears stale mouse/focus tracking once the shell idles.
 */
export function useTerminalSessionSync(params: UseTerminalSessionSyncParams) {
  const {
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
    onSessionExited,
  } = params;

  const terminalBuffer = terminalSession.buffer;
  const terminalStreamCursor = terminalSession.streamCursor;
  const terminalReplayGeometry = terminalSession.replayGeometry;
  const terminalReplayComplete = terminalSession.replayComplete;
  const terminalError = terminalSession.error;
  const terminalStatus = terminalSession.status;
  const terminalVersion = terminalSession.version;
  const terminalHasRunningSubprocess = terminalSession.hasRunningSubprocess;
  const serverWindowsPty = terminalSession.summary?.windowsPty;

  const replayRefreshGenerationRef = useRef<object | null>(null);
  const staleTrackingResetDoneRef = useRef(false);

  useEffect(() => {
    if (terminalRef.current)
      terminalRef.current.options.windowsPty = serverWindowsPtyRef.current ?? {};
  }, [serverWindowsPty?.backend, serverWindowsPty?.buildNumber, serverWindowsPtyRef, terminalRef]);

  useEffect(() => {
    const terminal = terminalRef.current;
    const current: PreviousTerminalSessionSnapshot = {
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
          onSessionExited();
        }
      }, 0);
    }

    previousSessionRef.current = current;
  }, [
    autoFocus,
    cursorStabilityRef,
    cwd,
    environmentId,
    hasHandledExitRef,
    initialFollowTailRef,
    onSessionExited,
    previousSessionRef,
    refreshTerminalLayoutRef,
    refreshTerminalSession,
    replayOverlayGateRef,
    replayParseInFlightRef,
    runtimeEnvKey,
    scheduleTerminalLayoutRef,
    surfaceVisibleRef,
    terminalBuffer,
    terminalError,
    terminalId,
    terminalRef,
    terminalReplayComplete,
    terminalReplayGeometry,
    terminalStatus,
    terminalStreamCursor,
    terminalVersion,
    threadId,
    visibilityRestorePendingRef,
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
    onSessionExited();
  }, [
    missingSessionRecoveryRef,
    onSessionExited,
    terminalError,
    terminalSession.isPending,
    terminalStatus,
    terminalVersion,
  ]);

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
  }, [
    terminalHasRunningSubprocess,
    terminalRef,
    terminalReplayGeometry,
    terminalStatus,
    terminalVersion,
  ]);
}
