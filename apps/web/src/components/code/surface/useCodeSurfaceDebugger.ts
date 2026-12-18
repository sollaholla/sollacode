import type { CodeDebugSessionSnapshot, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import type { ComposerHandleRef } from "~/composerHandleContext";
import { codeIdeRpc } from "~/state/code";
import { useAtomCommand } from "~/state/use-atom-command";

import type { CodeBreakpoint } from "../codeIdeStore";
import { isDebugSnapshotUnchanged } from "./codeSurfaceUtils";

export interface DebugStartInput {
  readonly runtime: "node" | "python";
  readonly program?: string;
  readonly args?: ReadonlyArray<string>;
  readonly attachPort?: number;
}

export type DebugControlAction =
  | "continue"
  | "pause"
  | "stepOver"
  | "stepInto"
  | "stepOut"
  | "stop";

export interface UseCodeSurfaceDebuggerOptions {
  readonly environmentId: EnvironmentId;
  readonly effectiveCwd: string;
  readonly threadRef: ScopedThreadRef;
  readonly activeTabPath: string | null;
  readonly isMobilePortrait: boolean;
  readonly workspaceBreakpoints: ReadonlyArray<CodeBreakpoint>;
  readonly composerRef: ComposerHandleRef | null;
  readonly formatChatReferencePath: (relativePath: string) => string;
  readonly returnToChatAndFocusComposer: () => void;
  readonly onClearSelectedRevision: () => void;
  readonly openFileAction: (
    threadRef: ScopedThreadRef,
    relativePath: string,
    reveal?: { line?: number; column?: number },
  ) => void;
  readonly setBottomPanelTabAction: (
    threadRef: ScopedThreadRef,
    tab: "problems" | "console",
  ) => void;
}

export interface UseCodeSurfaceDebuggerResult {
  readonly debugSession: CodeDebugSessionSnapshot | null;
  readonly debugBusy: boolean;
  readonly activeDebugLine: number | null;
  readonly handleStartDebugSession: (input: DebugStartInput) => void;
  readonly handleDebugControl: (action: DebugControlAction) => void;
  readonly handleDebugEvaluate: (expression: string) => Promise<void>;
  readonly handleSendDebugStateToChat: () => void;
  readonly resetDebugState: () => void;
  readonly stopAndResetDebugSession: () => void;
}

export function useCodeSurfaceDebugger({
  environmentId,
  effectiveCwd,
  threadRef,
  activeTabPath,
  isMobilePortrait,
  workspaceBreakpoints,
  composerRef,
  formatChatReferencePath,
  returnToChatAndFocusComposer,
  onClearSelectedRevision,
  openFileAction,
  setBottomPanelTabAction,
}: UseCodeSurfaceDebuggerOptions): UseCodeSurfaceDebuggerResult {
  const debugStartCmd = useAtomCommand(codeIdeRpc.debugStart, { reportFailure: false });
  const debugControlCmd = useAtomCommand(codeIdeRpc.debugControl, { reportFailure: false });
  const debugSetBreakpointsCmd = useAtomCommand(codeIdeRpc.debugSetBreakpoints, {
    reportFailure: false,
  });
  const debugEvaluateCmd = useAtomCommand(codeIdeRpc.debugEvaluate, { reportFailure: false });
  const debugGetStateCmd = useAtomCommand(codeIdeRpc.debugGetState, { reportFailure: false });

  const [debugSession, setDebugSession] = useState<CodeDebugSessionSnapshot | null>(null);
  const [debugBusy, setDebugBusy] = useState(false);
  const lastPausedFrameKeyRef = useRef<string | null>(null);

  const activeDebugSessionId =
    debugSession &&
    (debugSession.status === "starting" ||
      debugSession.status === "running" ||
      debugSession.status === "paused")
      ? debugSession.sessionId
      : null;

  const debugStartGenRef = useRef(0);
  const activeDebugSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeDebugSessionIdRef.current = activeDebugSessionId;
  }, [activeDebugSessionId]);

  useEffect(
    () => () => {
      debugStartGenRef.current += 1;
      const sessionId = activeDebugSessionIdRef.current;
      if (sessionId) {
        void debugControlCmd({
          environmentId,
          input: { sessionId, action: "stop" },
        });
      }
    },
    [debugControlCmd, effectiveCwd, environmentId],
  );

  // Poll active debug session state only while alive; recursive timeout guarantees
  // non-overlapping requests even over high-latency remote links.
  useEffect(() => {
    if (!activeDebugSessionId) return;
    let cancelled = false;
    let consecutiveFailures = 0;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      timeoutId = setTimeout(poll, delayMs);
    };
    const poll = () => {
      if (cancelled) return;
      void debugGetStateCmd({
        environmentId,
        input: { sessionId: activeDebugSessionId },
      })
        .then((res) => {
          if (cancelled) return;
          if (res._tag === "Success") {
            consecutiveFailures = 0;
            setDebugSession((prev) =>
              isDebugSnapshotUnchanged(prev, res.value) ? prev : res.value,
            );
            scheduleNext(450);
            return;
          }
          consecutiveFailures += 1;
          if (consecutiveFailures >= 2) {
            const cause = squashAtomCommandFailure(res);
            const detail =
              cause instanceof Error ? cause.message : "Debug session is no longer reachable.";
            setDebugSession((prev) =>
              prev && prev.sessionId === activeDebugSessionId
                ? {
                    ...prev,
                    status: "stopped",
                    callFrames: [],
                    scopes: [],
                    errorMessage: detail,
                  }
                : prev,
            );
            return;
          }
          scheduleNext(1_500);
        })
        .catch(() => {
          if (cancelled) return;
          consecutiveFailures += 1;
          if (consecutiveFailures < 2) {
            scheduleNext(1_500);
          }
        });
    };
    scheduleNext(450);
    return () => {
      cancelled = true;
      if (timeoutId !== null) clearTimeout(timeoutId);
    };
  }, [activeDebugSessionId, debugGetStateCmd, environmentId]);

  // Sync breakpoints into active debug session whenever they change
  useEffect(() => {
    if (!activeDebugSessionId) return;
    const enabledBps = workspaceBreakpoints
      .filter((bp) => bp.enabled)
      .map((bp) => ({
        relativePath: bp.relativePath,
        line: bp.line,
        ...(bp.condition ? { condition: bp.condition } : {}),
      }));
    void debugSetBreakpointsCmd({
      environmentId,
      input: { sessionId: activeDebugSessionId, breakpoints: enabledBps },
    });
  }, [activeDebugSessionId, debugSetBreakpointsCmd, environmentId, workspaceBreakpoints]);

  // Jump editor to top workspace frame when a new pause lands
  useEffect(() => {
    if (debugSession?.status !== "paused") {
      lastPausedFrameKeyRef.current = null;
      return;
    }
    const topFrame = debugSession.callFrames.find((frame) => frame.relativePath !== null);
    if (!topFrame || !topFrame.relativePath) return;
    const key = `${debugSession.sessionId}:${topFrame.id}:${topFrame.relativePath}:${topFrame.line}`;
    if (lastPausedFrameKeyRef.current === key) return;
    lastPausedFrameKeyRef.current = key;
    onClearSelectedRevision();
    openFileAction(threadRef, topFrame.relativePath, {
      line: topFrame.line,
      column: topFrame.column,
    });
  }, [debugSession, onClearSelectedRevision, openFileAction, threadRef]);

  const activeDebugLine = useMemo(() => {
    if (debugSession?.status !== "paused" || !activeTabPath) return null;
    const frame = debugSession.callFrames.find((f) => f.relativePath === activeTabPath);
    return frame ? frame.line : null;
  }, [activeTabPath, debugSession]);

  const handleStartDebugSession = useCallback(
    (input: DebugStartInput) => {
      setDebugBusy(true);
      const launchGen = ++debugStartGenRef.current;
      const enabledBps = workspaceBreakpoints
        .filter((bp) => bp.enabled)
        .map((bp) => ({
          relativePath: bp.relativePath,
          line: bp.line,
          ...(bp.condition ? { condition: bp.condition } : {}),
        }));
      void debugStartCmd({
        environmentId,
        input: {
          cwd: effectiveCwd,
          runtime: input.runtime,
          ...(input.program ? { program: input.program } : {}),
          ...(input.args ? { args: [...input.args] } : {}),
          ...(input.attachPort !== undefined ? { attachPort: input.attachPort } : {}),
          breakpoints: enabledBps,
        },
      }).then((res) => {
        if (debugStartGenRef.current !== launchGen) {
          if (res._tag === "Success") {
            void debugControlCmd({
              environmentId,
              input: { sessionId: res.value.sessionId, action: "stop" },
            });
          }
          return;
        }
        setDebugBusy(false);
        if (res._tag === "Success") {
          setDebugSession(res.value);
          if (!isMobilePortrait) {
            setBottomPanelTabAction(threadRef, "console");
          }
        } else {
          const err = squashAtomCommandFailure(res);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to start debugger",
              description: err instanceof Error ? err.message : "Could not launch debug session.",
            }),
          );
        }
      });
    },
    [
      debugControlCmd,
      debugStartCmd,
      effectiveCwd,
      environmentId,
      isMobilePortrait,
      setBottomPanelTabAction,
      threadRef,
      workspaceBreakpoints,
    ],
  );

  const handleDebugControl = useCallback(
    (action: DebugControlAction) => {
      if (!debugSession) return;
      void debugControlCmd({
        environmentId,
        input: { sessionId: debugSession.sessionId, action },
      }).then((res) => {
        if (res._tag === "Success") {
          setDebugSession(res.value);
        }
      });
    },
    [debugControlCmd, debugSession, environmentId],
  );

  const handleDebugEvaluate = useCallback(
    async (expression: string) => {
      if (!debugSession) return;
      const topFrameId = debugSession.callFrames[0]?.id;
      await debugEvaluateCmd({
        environmentId,
        input: {
          sessionId: debugSession.sessionId,
          expression,
          ...(topFrameId ? { callFrameId: topFrameId } : {}),
        },
      });
      const latest = await debugGetStateCmd({
        environmentId,
        input: { sessionId: debugSession.sessionId },
      });
      if (latest._tag === "Success") setDebugSession(latest.value);
    },
    [debugEvaluateCmd, debugGetStateCmd, debugSession, environmentId],
  );

  const handleSendDebugStateToChat = useCallback(() => {
    if (!debugSession || !composerRef?.current) return;
    const framesText = debugSession.callFrames
      .slice(0, 10)
      .map(
        (f, i) =>
          `  #${i} ${f.name} (${f.relativePath ? `${formatChatReferencePath(f.relativePath)}:${f.line}` : "internal"})`,
      )
      .join("\n");
    const varsText = debugSession.scopes
      .slice(0, 2)
      .map(
        (scope) =>
          `  [${scope.name}]\n` +
          scope.variables
            .slice(0, 15)
            .map((v) => `    ${v.name} = ${v.value}`)
            .join("\n"),
      )
      .join("\n");
    const summary = [
      `Debugger state (${debugSession.runtime}, ${debugSession.program || "attached"}, status: ${debugSession.status}${
        debugSession.stopReason ? `, reason: ${debugSession.stopReason}` : ""
      }):`,
      framesText ? `Call stack:\n${framesText}` : "",
      varsText ? `Variables:\n${varsText}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    composerRef.current.insertTextAtEnd(`${summary}\n`, { ensureLeadingBoundary: true });
    returnToChatAndFocusComposer();
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: "Debug state added to chat",
        description: "Stack frames and local variables inserted into composer.",
      }),
    );
  }, [composerRef, debugSession, formatChatReferencePath, returnToChatAndFocusComposer]);

  const resetDebugState = useCallback(() => {
    setDebugSession(null);
    setDebugBusy(false);
  }, []);

  const stopAndResetDebugSession = useCallback(() => {
    debugStartGenRef.current += 1;
    const runningDebugId = activeDebugSessionIdRef.current;
    if (runningDebugId) {
      void debugControlCmd({
        environmentId,
        input: { sessionId: runningDebugId, action: "stop" },
      });
    }
    setDebugSession(null);
    setDebugBusy(false);
  }, [debugControlCmd, environmentId]);

  return {
    debugSession,
    debugBusy,
    activeDebugLine,
    handleStartDebugSession,
    handleDebugControl,
    handleDebugEvaluate,
    handleSendDebugStateToChat,
    resetDebugState,
    stopAndResetDebugSession,
  };
}
