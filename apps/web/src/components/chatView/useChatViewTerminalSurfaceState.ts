import {
  type EnvironmentId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type TerminalOpenInput,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommand,
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { truncate } from "@t3tools/shared/String";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabels";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import { markPromotedDraftThreadByRef } from "../../composerDraftStore";
import { type useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { shouldRouteTranscriptToTerminal } from "../../pushToTalk";
import { terminalEnvironment } from "../../state/terminal";
import {
  useKnownTerminalSessions,
  useThreadRunningTerminalIds,
} from "../../state/terminalSessions";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { deriveWorkingTerminalActivity } from "../../terminalActivity";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import {
  PHONE_TERMINAL_LAYOUT_MEDIA_QUERY,
  resolveTerminalModeFullscreen,
} from "../../terminalModeLayout";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import type { Project, Thread } from "../../types";
import type { ChatComposerHandle } from "../chat/ChatComposer";
import type { PushToTalkTerminalTarget } from "../chat/useChatPushToTalk";
import {
  isThreadAlreadyExistsError,
  resolveDraftThreadCreateModelSelection,
  shouldCreateServerThreadForTerminalStart,
  startNewThreadForProject,
} from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

type AtomCommandRunner<T> =
  T extends AtomCommand<infer W, infer A, infer E>
    ? (value: W) => Promise<AtomCommandResult<A, E>>
    : never;

export interface UseChatViewTerminalSurfaceStateOptions {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly agentSurfaces: boolean;
  readonly isServerThread: boolean;
  readonly isLocalDraftThread: boolean;
  readonly activeThread: Thread | undefined;
  readonly activeThreadId: ThreadId | null;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadIdRef: RefObject<ThreadId>;
  readonly activeProject: Project | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly draftThreadPersistedRef: RefObject<boolean>;
  readonly persistDraftThreadPromiseRef: RefObject<Promise<boolean> | null>;
  readonly resolvePushToTalkTerminalTargetRef: RefObject<
    (eventTarget: EventTarget | null) => PushToTalkTerminalTarget | null
  >;
  readonly writePushToTalkTranscriptRef: RefObject<
    (target: PushToTalkTerminalTarget, transcript: string) => Promise<void>
  >;
  readonly setTerminalFocusRequestId: Dispatch<SetStateAction<number>>;
  readonly handleNewThread: ReturnType<typeof useNewThreadHandler>;
  readonly openTerminal: AtomCommandRunner<typeof terminalEnvironment.open>;
  readonly createThread: AtomCommandRunner<typeof threadEnvironment.create>;
}

/**
 * Owns terminal surface store selectors, active terminal session metadata,
 * push-to-talk terminal routing, draft thread persistence for terminal starts,
 * and main chat/terminal surface switching.
 */
export function useChatViewTerminalSurfaceState(options: UseChatViewTerminalSurfaceStateOptions) {
  const {
    environmentId,
    threadId,
    routeThreadRef,
    agentSurfaces,
    isServerThread,
    isLocalDraftThread,
    activeThread,
    activeThreadId,
    activeThreadRef,
    activeThreadIdRef,
    activeProject,
    activeProjectRef,
    runtimeMode,
    interactionMode,
    composerRef,
    draftThreadPersistedRef,
    persistDraftThreadPromiseRef,
    resolvePushToTalkTerminalTargetRef,
    writePushToTalkTranscriptRef,
    setTerminalFocusRequestId,
    handleNewThread,
    openTerminal,
    createThread,
  } = options;

  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef),
  );
  const storeSetMainSurface = useTerminalUiStateStore((state) => state.setMainSurface);
  const storeSetTerminalFullscreen = useTerminalUiStateStore(
    (state) => state.setTerminalFullscreen,
  );
  const terminalMainSurfaceActive = !agentSurfaces && terminalUiState.mainSurface === "terminal";
  const phoneTerminalLayout = useMediaQuery(PHONE_TERMINAL_LAYOUT_MEDIA_QUERY);
  const terminalFullscreen = resolveTerminalModeFullscreen({
    phoneLayout: phoneTerminalLayout,
    storedFullscreen: terminalUiState.terminalFullscreen,
  });
  const storeSplitTerminal = useTerminalUiStateStore((s) => s.splitTerminal);
  const storeSplitTerminalVertical = useTerminalUiStateStore((s) => s.splitTerminalVertical);
  const storeNewTerminal = useTerminalUiStateStore((s) => s.newTerminal);
  const storeSetActiveTerminal = useTerminalUiStateStore((s) => s.setActiveTerminal);
  const storeCloseTerminal = useTerminalUiStateStore((s) => s.closeTerminal);
  const storeRejectPendingTerminalOpen = useTerminalUiStateStore(
    (state) => state.rejectPendingTerminalOpen,
  );

  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessionsRaw = useKnownTerminalSessions({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessions = useMemo(() => {
    if (activeThreadId === null) {
      return [];
    }
    return activeThreadKnownSessionsRaw.filter(
      (session) => session.target.threadId === activeThreadId,
    );
  }, [activeThreadId, activeThreadKnownSessionsRaw]);
  const activeServerOrderedTerminalIds = useMemo(
    () => activeThreadKnownSessions.map((session) => session.target.terminalId),
    [activeThreadKnownSessions],
  );
  const activeKnownTerminalIds = useMemo(
    () => [...new Set([...activeServerOrderedTerminalIds, ...terminalUiState.terminalIds])],
    [activeServerOrderedTerminalIds, terminalUiState.terminalIds],
  );
  const activeTerminalLabelsById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const session of activeThreadKnownSessions) {
      labels.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary),
      );
    }
    return labels;
  }, [activeThreadKnownSessions]);
  const activeTerminalActivity = useMemo(
    () => deriveWorkingTerminalActivity(activeThreadKnownSessions),
    [activeThreadKnownSessions],
  );

  // Fullscreen is a multi-pane affordance: once a single terminal remains the
  // layout drops back so the pane never sits maximised with nothing to hide.
  // A phone is exempt. There the tabbed layout is the only readable one, and a
  // phone is usually down to exactly one terminal -- so this rule fired on the
  // common case and kept pulling terminal mode back out of full screen.
  useEffect(() => {
    if (
      !phoneTerminalLayout &&
      terminalFullscreen &&
      activeThreadRef &&
      terminalUiState.terminalIds.length <= 1
    ) {
      storeSetTerminalFullscreen(activeThreadRef, false);
    }
  }, [
    activeThreadRef,
    phoneTerminalLayout,
    storeSetTerminalFullscreen,
    terminalFullscreen,
    terminalUiState.terminalIds.length,
  ]);

  const runPushToTalkTerminalWrite = useAtomCommand(terminalEnvironment.write, "terminal write");
  useLayoutEffect(() => {
    resolvePushToTalkTerminalTargetRef.current = (eventTarget) => {
      if (!activeThreadRef) return null;
      const targetNode = eventTarget instanceof Node ? eventTarget : document.activeElement;
      const targetElement =
        targetNode instanceof Element ? targetNode : (targetNode?.parentElement ?? null);
      const paneTerminalId = targetElement
        ?.closest("[data-terminal-pane-id]")
        ?.getAttribute("data-terminal-pane-id");
      const terminalId = paneTerminalId || terminalUiState.activeTerminalId;
      if (
        !shouldRouteTranscriptToTerminal({
          targetWithinTerminalSurface: Boolean(targetElement?.closest("[data-terminal-owner]")),
          terminalMainSurfaceActive,
          activeTerminalId: terminalId,
        })
      ) {
        return null;
      }
      return {
        environmentId: activeThreadRef.environmentId,
        threadId: activeThreadRef.threadId,
        terminalId,
      };
    };
    writePushToTalkTranscriptRef.current = async (target, transcript) => {
      const result = await runPushToTalkTerminalWrite({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, terminalId: target.terminalId, data: transcript },
      });
      if (result._tag === "Failure") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Transcript not delivered",
            description: "The transcribed text could not be typed into the terminal.",
          }),
        );
      }
    };
  }, [
    activeThreadRef,
    resolvePushToTalkTerminalTargetRef,
    runPushToTalkTerminalWrite,
    terminalMainSurfaceActive,
    terminalUiState.activeTerminalId,
    writePushToTalkTranscriptRef,
  ]);

  const openTerminalWithRollback = useCallback(
    async (
      threadRef: ScopedThreadRef,
      terminalId: string,
      input: TerminalOpenInput,
      rollbackSurface?: () => void,
    ) => {
      const result = await openTerminal({ environmentId: threadRef.environmentId, input });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        storeRejectPendingTerminalOpen(threadRef, terminalId);
        rollbackSurface?.();
      }
      return result;
    },
    [openTerminal, storeRejectPendingTerminalOpen],
  );

  const handleNewThreadInActiveProject = useCallback(() => {
    startNewThreadForProject(activeProjectRef, handleNewThread);
  }, [activeProjectRef, handleNewThread]);

  const persistLocalDraftThread = useCallback(
    (persistOptions?: { notify?: boolean }): Promise<boolean> => {
      if (draftThreadPersistedRef.current || isServerThread) {
        return Promise.resolve(true);
      }
      if (persistDraftThreadPromiseRef.current) {
        return persistDraftThreadPromiseRef.current;
      }
      if (
        !shouldCreateServerThreadForTerminalStart({
          isLocalDraftThread,
          isServerThread,
        }) ||
        !activeThread ||
        !activeProject
      ) {
        return Promise.resolve(false);
      }
      const notify = persistOptions?.notify !== false;
      const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
      const persistedThreadId = activeThread.id;
      const promise = (async () => {
        const sendCtx = composerRef.current?.getSendContext();
        const modelSelection = resolveDraftThreadCreateModelSelection({
          composerModelSelection: sendCtx?.selectedModelSelection,
          projectDefaultModelSelection: activeProject.defaultModelSelection,
        });
        if (modelSelection === null) {
          if (notify) {
            toastManager.add(
              stackedThreadToast({
                type: "warning",
                title: "Could not save thread",
                description: "No model is configured, so this workspace was not stored.",
              }),
            );
          }
          return false;
        }
        const createResult = await createThread({
          environmentId,
          input: {
            threadId: persistedThreadId,
            projectId: activeProject.id,
            title: truncate(activeThread.title || "New thread"),
            modelSelection,
            runtimeMode,
            interactionMode,
            branch: activeThread.branch,
            worktreePath: activeThread.worktreePath,
            createdAt: activeThread.createdAt,
          },
        });
        if (activeThreadIdRef.current !== persistedThreadId) {
          return false;
        }
        if (createResult._tag === "Failure") {
          if (isAtomCommandInterrupted(createResult)) {
            return false;
          }
          const error = squashAtomCommandFailure(createResult);
          if (isThreadAlreadyExistsError(error)) {
            draftThreadPersistedRef.current = true;
            markPromotedDraftThreadByRef(threadRef);
            return true;
          }
          if (notify) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Could not save thread",
                description:
                  error instanceof Error ? error.message : "The terminal workspace was not stored.",
              }),
            );
          }
          return false;
        }
        draftThreadPersistedRef.current = true;
        markPromotedDraftThreadByRef(threadRef);
        return true;
      })();
      persistDraftThreadPromiseRef.current = promise;
      void promise.finally(() => {
        if (persistDraftThreadPromiseRef.current === promise) {
          persistDraftThreadPromiseRef.current = null;
        }
      });
      return promise;
    },
    [
      activeProject,
      activeThread,
      activeThreadIdRef,
      composerRef,
      createThread,
      draftThreadPersistedRef,
      environmentId,
      interactionMode,
      isLocalDraftThread,
      isServerThread,
      persistDraftThreadPromiseRef,
      runtimeMode,
    ],
  );

  useEffect(() => {
    draftThreadPersistedRef.current = false;
    persistDraftThreadPromiseRef.current = null;
  }, [draftThreadPersistedRef, persistDraftThreadPromiseRef, threadId]);

  useEffect(() => {
    if (isServerThread) {
      draftThreadPersistedRef.current = true;
    }
  }, [draftThreadPersistedRef, isServerThread]);

  const persistLocalDraftThreadRef = useRef(persistLocalDraftThread);
  useLayoutEffect(() => {
    persistLocalDraftThreadRef.current = persistLocalDraftThread;
  }, [persistLocalDraftThread]);

  const handleMainSurfaceChange = useCallback(
    (surface: "chat" | "terminal") => {
      if (!routeThreadRef || agentSurfaces) {
        return;
      }
      // A thread with no terminals shows the launch pad instead of an
      // auto-opened shell, so the first switch never spawns anything.
      if (surface === "terminal") {
        requestTerminalGeometryActivation(routeThreadRef);
        setTerminalFocusRequestId((value) => value + 1);
      }
      storeSetMainSurface(routeThreadRef, surface);
      if (surface === "terminal") {
        void persistLocalDraftThreadRef.current();
      }
    },
    [agentSurfaces, routeThreadRef, setTerminalFocusRequestId, storeSetMainSurface],
  );

  useEffect(() => {
    if (terminalMainSurfaceActive) {
      void persistLocalDraftThreadRef.current({ notify: false });
    }
  }, [terminalMainSurfaceActive]);

  return {
    terminalUiState,
    storeSetMainSurface,
    storeSetTerminalFullscreen,
    terminalMainSurfaceActive,
    phoneTerminalLayout,
    terminalFullscreen,
    storeSplitTerminal,
    storeSplitTerminalVertical,
    storeNewTerminal,
    storeSetActiveTerminal,
    storeCloseTerminal,
    storeRejectPendingTerminalOpen,
    runningTerminalIds,
    activeThreadKnownSessionsRaw,
    activeThreadKnownSessions,
    activeServerOrderedTerminalIds,
    activeKnownTerminalIds,
    activeTerminalLabelsById,
    activeTerminalActivity,
    runPushToTalkTerminalWrite,
    openTerminalWithRollback,
    handleNewThreadInActiveProject,
    persistLocalDraftThread,
    persistLocalDraftThreadRef,
    handleMainSurfaceChange,
  };
}
