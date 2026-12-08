/**
 * The thread's terminal surfaces, kept mounted across navigation.
 *
 * - `PersistentThreadTerminalDrawer` is the full terminals view: one split
 *   layout of PTY panes (and an optional browser pane) for the thread. It owns
 *   pane creation, splitting, closing, the launch pad, and the provider
 *   sign-in fallback that runs a login command in a real pane.
 * - `PersistentThreadTerminalPanel` is the right-panel variant: the same
 *   terminals as tabs, without splits.
 *
 * Both render through `ThreadTerminalDrawerMount`, which lazy-loads the xterm
 * drawer behind an error boundary.
 */
import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
  ServerProvider,
  TerminalOpenInput,
  ThreadId,
} from "@t3tools/contracts";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId, resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabels";
import { providerDriverLaunchCommand } from "@t3tools/shared/terminalProvider";
import {
  type ComponentProps,
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useTerminalLayoutSync } from "../../hooks/useTerminalLayoutSync";
import { useTerminalSessionReconciliation } from "../../hooks/useTerminalSessionReconciliation";
import type { TerminalContextSelection } from "../../lib/terminalContext";
import { useProviderSignInRequestStore } from "../../providerSignInRequestStore";
import type { RightPanelSurface } from "../../rightPanelStore";
import { useProject, useThread } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { terminalEnvironment } from "../../state/terminal";
import { useKnownTerminalSessions, useTerminalMetadataLoaded } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import {
  localTerminalGroupsToRemote,
  selectThreadTerminalUiState,
  useTerminalUiStateStore,
} from "../../terminalUiStateStore";
import { BROWSER_PANE_ID, isBrowserPaneId, MAX_TERMINALS_PER_GROUP } from "../../types";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import type { TerminalLaunchProvider } from "../terminal/TerminalLaunchPad";

const PreviewPanel = lazy(() =>
  import("../preview/PreviewPanel").then((module) => ({ default: module.PreviewPanel })),
);
const ThreadTerminalDrawer = lazy(() => import("../ThreadTerminalDrawer"));

const EMPTY_PROVIDERS: ServerProvider[] = [];

/** Where new panes start when the thread pins a launch location. */
export interface PersistentTerminalLaunchContext {
  readonly cwd: string;
  readonly worktreePath: string | null;
}

export function ThreadTerminalDrawerMount(props: ComponentProps<typeof ThreadTerminalDrawer>) {
  return (
    <RenderErrorBoundary
      resetKey={`${props.threadRef.environmentId}:${props.threadId}:${props.activeTerminalGroupId ?? ""}`}
      fallback={
        <div className="flex h-full min-h-0 items-center justify-center px-4 text-center text-sm text-muted-foreground">
          Couldn’t load the terminal. Close it and open it again.
        </div>
      }
    >
      <Suspense
        fallback={
          <div
            role="status"
            aria-label="Loading terminal"
            className="flex h-full min-h-0 items-center justify-center px-4 text-center text-xs text-muted-foreground"
          >
            Loading terminal…
          </div>
        }
      >
        <ThreadTerminalDrawer {...props} />
      </Suspense>
    </RenderErrorBoundary>
  );
}

export function EmbeddedPreviewPaneMount(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  return (
    <RenderErrorBoundary
      resetKey={`${props.threadRef.environmentId}:${props.threadRef.threadId}`}
      fallback={
        <div className="flex h-full min-h-0 items-center justify-center px-4 text-center text-sm text-muted-foreground">
          Couldn’t load the preview pane. Close it and open it again.
        </div>
      }
    >
      <Suspense
        fallback={
          <div
            role="status"
            aria-label="Loading preview"
            className="flex h-full min-h-0 items-center justify-center px-4 text-center text-xs text-muted-foreground"
          >
            Loading preview…
          </div>
        }
      >
        <PreviewPanel
          mode="embedded"
          threadRef={props.threadRef}
          tabId={null}
          visible={props.visible}
        />
      </Suspense>
    </RenderErrorBoundary>
  );
}

interface PersistentThreadTerminalDrawerProps {
  threadRef: { environmentId: EnvironmentId; threadId: ThreadId };
  threadId: ThreadId;
  paneLayout?: "split" | "tabs";
  tabStripTrailing?: ReactNode;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  visible: boolean;
  launchContext: PersistentTerminalLaunchContext | null;
  focusRequestId: number;
  splitShortcutLabel: string | undefined;
  splitVerticalShortcutLabel: string | undefined;
  newShortcutLabel: string | undefined;
  closeShortcutLabel: string | undefined;
  keybindings: ResolvedKeybindingsConfig;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
}

const EMPTY_PERSISTED_TERMINAL_IDS: readonly string[] = [];

export const PersistentThreadTerminalDrawer = memo(function PersistentThreadTerminalDrawer({
  threadRef,
  threadId,
  paneLayout,
  tabStripTrailing,
  fullscreen,
  onToggleFullscreen,
  visible,
  launchContext,
  focusRequestId,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
  keybindings,
  onAddTerminalContext,
}: PersistentThreadTerminalDrawerProps) {
  const openTerminal = useAtomCommand(terminalEnvironment.open, "terminal open");
  const publishTerminalLayout = useAtomCommand(
    terminalEnvironment.setLayout,
    "terminal launch layout",
  );
  const writeTerminal = useAtomCommand(terminalEnvironment.write, "terminal write");
  const closeTerminalMutation = useAtomCommand(terminalEnvironment.close, "terminal close");
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const serverThread = useThread(threadRef, { waitForShell: draftThread !== null });
  const projectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const project = useProject(projectRef);
  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef),
  );
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId,
  });
  const terminalMetadataLoaded = useTerminalMetadataLoaded(threadRef.environmentId);
  const terminalThreadStateKey = useMemo(() => scopedThreadKey(threadRef), [threadRef]);
  const suppressedTerminalIds = useTerminalUiStateStore(
    (state) =>
      state.suppressedTerminalIdsByThreadKey[terminalThreadStateKey] ??
      EMPTY_PERSISTED_TERMINAL_IDS,
  );
  const closeRetriesInFlightRef = useRef(new Set<string>());
  useEffect(() => {
    if (!terminalMetadataLoaded || suppressedTerminalIds.length === 0) {
      return;
    }
    const serverTerminalIds = new Set(
      knownTerminalSessions.map((session) => session.target.terminalId),
    );
    for (const terminalId of suppressedTerminalIds) {
      if (!serverTerminalIds.has(terminalId) || closeRetriesInFlightRef.current.has(terminalId)) {
        continue;
      }
      closeRetriesInFlightRef.current.add(terminalId);
      void closeTerminalMutation({
        environmentId: threadRef.environmentId,
        input: { threadId, terminalId, deleteHistory: true },
      }).finally(() => {
        closeRetriesInFlightRef.current.delete(terminalId);
      });
    }
  }, [
    closeTerminalMutation,
    knownTerminalSessions,
    suppressedTerminalIds,
    terminalMetadataLoaded,
    threadId,
    threadRef.environmentId,
  ]);
  // Every terminal in the thread, including the ones the right panel is
  // showing. The two surfaces used to partition this list — a terminal open in
  // the panel was filtered out of the terminals view and vice versa — so the
  // same thread showed two different sets depending on where you looked. They
  // are one list now, and the panel renders it as tabs.
  const drawerTerminalSessions = knownTerminalSessions;
  const terminalLabelsById = useMemo(() => {
    const next = new Map<string, string>();
    for (const session of drawerTerminalSessions) {
      next.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary),
      );
    }
    next.set(BROWSER_PANE_ID, "Browser");
    return next;
  }, [drawerTerminalSessions]);
  const terminalLaunchLocationsById = useMemo(() => {
    const next = new Map<
      string,
      {
        readonly cwd: string;
        readonly worktreePath: string | null;
        readonly runtimeEnv: Record<string, string>;
      }
    >();
    if (!project) {
      return next;
    }

    for (const session of drawerTerminalSessions) {
      const summary = session.state.summary;
      if (!summary) {
        continue;
      }
      const worktreePathForLaunch =
        launchContext !== null ? launchContext.worktreePath : summary.worktreePath;
      next.set(session.target.terminalId, {
        cwd: launchContext?.cwd ?? summary.cwd,
        worktreePath: worktreePathForLaunch,
        runtimeEnv: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath: worktreePathForLaunch,
        }),
      });
    }

    return next;
  }, [drawerTerminalSessions, launchContext, project]);
  const serverOrderedTerminalIds = useMemo(
    () => drawerTerminalSessions.map((session) => session.target.terminalId),
    [drawerTerminalSessions],
  );
  const knownTerminalIds = useMemo(
    () => [...new Set([...serverOrderedTerminalIds, ...terminalUiState.terminalIds])],
    [serverOrderedTerminalIds, terminalUiState.terminalIds],
  );
  const storeSetTerminalHeight = useTerminalUiStateStore((state) => state.setTerminalHeight);
  const storeSplitTerminal = useTerminalUiStateStore((state) => state.splitTerminal);
  const storeSplitTerminalVertical = useTerminalUiStateStore(
    (state) => state.splitTerminalVertical,
  );
  const storeNewTerminal = useTerminalUiStateStore((state) => state.newTerminal);
  const storeFlattenTerminalGroups = useTerminalUiStateStore(
    (state) => state.flattenTerminalGroups,
  );
  const storeLaunchTerminalGrid = useTerminalUiStateStore((state) => state.launchTerminalGrid);
  const storeAddBrowserPane = useTerminalUiStateStore((state) => state.addBrowserPane);
  const serverProviders =
    useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId)) ?? EMPTY_PROVIDERS;
  const storeSetActiveTerminal = useTerminalUiStateStore((state) => state.setActiveTerminal);
  const storeCloseTerminal = useTerminalUiStateStore((state) => state.closeTerminal);
  const storeRejectPendingTerminalOpen = useTerminalUiStateStore(
    (state) => state.rejectPendingTerminalOpen,
  );
  const storeMoveTerminalInGroup = useTerminalUiStateStore((state) => state.moveTerminalInGroup);
  const storeMoveTerminalToGroup = useTerminalUiStateStore((state) => state.moveTerminalToGroup);
  const storeReorderTerminalGroups = useTerminalUiStateStore(
    (state) => state.reorderTerminalGroups,
  );
  const storeSetGroupSplitSizes = useTerminalUiStateStore((state) => state.setGroupSplitSizes);
  const storeRenameTerminalGroup = useTerminalUiStateStore((state) => state.renameTerminalGroup);
  const storeSetTerminalSidebarWidth = useTerminalUiStateStore(
    (state) => state.setTerminalSidebarWidth,
  );

  // Full-screen programs in a background-mounted terminal need a repaint when
  // the thread returns to view; count reveals so viewports can nudge the PTY.
  const [revealNudgeEpoch, setRevealNudgeEpoch] = useState(0);
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      setRevealNudgeEpoch((value) => value + 1);
    }
    wasVisibleRef.current = visible;
  }, [visible]);

  useTerminalSessionReconciliation(
    threadRef,
    serverOrderedTerminalIds,
    terminalUiState.terminalIds,
    terminalMetadataLoaded,
  );
  useTerminalLayoutSync({
    threadRef,
    terminalIds: terminalUiState.terminalIds,
    terminalGroups: terminalUiState.terminalGroups,
  });
  // The main terminal surface is one layout. Groups from older builds (or
  // right-panel surfaces) would otherwise hide behind the active one, which
  // is exactly the "which group am I in" confusion this removes.
  useEffect(() => {
    if (terminalUiState.terminalGroups.length > 1) {
      storeFlattenTerminalGroups(threadRef);
    }
  }, [storeFlattenTerminalGroups, terminalUiState.terminalGroups.length, threadRef]);
  const [localFocusRequestId, setLocalFocusRequestId] = useState(0);
  const worktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  const effectiveWorktreePath = useMemo(() => {
    if (launchContext !== null) {
      return launchContext.worktreePath;
    }
    return worktreePath;
  }, [launchContext, worktreePath]);
  const cwd = useMemo(
    () =>
      launchContext?.cwd ??
      (project
        ? projectScriptCwd({
            project: { cwd: project.workspaceRoot },
            worktreePath: effectiveWorktreePath,
          })
        : null),
    [effectiveWorktreePath, launchContext?.cwd, project],
  );
  const runtimeEnv = useMemo(
    () =>
      project
        ? projectScriptRuntimeEnv({
            project: { cwd: project.workspaceRoot },
            worktreePath: effectiveWorktreePath,
          })
        : {},
    [effectiveWorktreePath, project],
  );

  const openTerminalWithRollback = useCallback(
    async (terminalId: string, input: TerminalOpenInput) => {
      requestTerminalGeometryActivation(threadRef, terminalId);
      const result = await openTerminal({ environmentId: threadRef.environmentId, input });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        storeRejectPendingTerminalOpen(threadRef, terminalId);
      }
      return result;
    },
    [openTerminal, storeRejectPendingTerminalOpen, threadRef],
  );

  const bumpFocusRequestId = useCallback(() => {
    if (!visible) {
      return;
    }
    setLocalFocusRequestId((value) => value + 1);
  }, [visible]);

  const setTerminalHeight = useCallback(
    (height: number) => {
      storeSetTerminalHeight(threadRef, height);
    },
    [storeSetTerminalHeight, threadRef],
  );

  // Both split directions share everything but the store action.
  const splitTerminalWith = useCallback(
    (
      storeSplit: typeof storeSplitTerminal | typeof storeSplitTerminalVertical,
      sourceTerminalId?: string,
    ) => {
      if (!cwd) {
        return;
      }
      if (sourceTerminalId) {
        storeSetActiveTerminal(threadRef, sourceTerminalId);
      }
      const terminalId = nextTerminalId(knownTerminalIds);
      storeSplit(threadRef, terminalId);
      bumpFocusRequestId();
      void openTerminalWithRollback(terminalId, {
        threadId,
        terminalId,
        cwd,
        ...(effectiveWorktreePath != null ? { worktreePath: effectiveWorktreePath } : {}),
        env: runtimeEnv,
      });
    },
    [
      bumpFocusRequestId,
      cwd,
      effectiveWorktreePath,
      knownTerminalIds,
      openTerminalWithRollback,
      runtimeEnv,
      storeSetActiveTerminal,
      threadId,
      threadRef,
    ],
  );
  const splitTerminal = useCallback(
    (sourceTerminalId?: string) => splitTerminalWith(storeSplitTerminal, sourceTerminalId),
    [splitTerminalWith, storeSplitTerminal],
  );
  const splitTerminalVertical = useCallback(
    (sourceTerminalId?: string) => splitTerminalWith(storeSplitTerminalVertical, sourceTerminalId),
    [splitTerminalWith, storeSplitTerminalVertical],
  );

  const activeLayoutPaneCount = useMemo(() => {
    const group =
      terminalUiState.terminalGroups.find(
        (candidate) => candidate.id === terminalUiState.activeTerminalGroupId,
      ) ??
      terminalUiState.terminalGroups.find((candidate) =>
        candidate.terminalIds.includes(terminalUiState.activeTerminalId),
      );
    return group?.terminalIds.length ?? 0;
  }, [
    terminalUiState.activeTerminalGroupId,
    terminalUiState.activeTerminalId,
    terminalUiState.terminalGroups,
  ]);
  const openTerminalPane = useCallback(
    (terminalId: string, apiKeyInstanceId?: ProviderInstanceId) =>
      openTerminalWithRollback(terminalId, {
        threadId,
        terminalId,
        cwd: cwd ?? "",
        ...(effectiveWorktreePath != null ? { worktreePath: effectiveWorktreePath } : {}),
        env: apiKeyInstanceId
          ? { ...runtimeEnv, SOLLA_API_KEY_ACCOUNT_INSTANCE: apiKeyInstanceId }
          : runtimeEnv,
      }),
    [cwd, effectiveWorktreePath, openTerminalWithRollback, runtimeEnv, threadId],
  );
  // "New terminal" adds a pane to the thread's one layout — beside the active
  // pane when it is wide, beneath it otherwise — rather than opening a second
  // group that hides the panes already on screen.
  const createNewTerminal = useCallback(
    (direction: "horizontal" | "vertical" = "horizontal") => {
      if (!cwd) {
        return;
      }
      const terminalId = nextTerminalId([...knownTerminalIds, ...terminalUiState.terminalIds]);
      if (terminalUiState.terminalIds.length === 0) {
        storeNewTerminal(threadRef, terminalId);
      } else {
        if (activeLayoutPaneCount >= MAX_TERMINALS_PER_GROUP) {
          return;
        }
        if (direction === "vertical") {
          storeSplitTerminalVertical(threadRef, terminalId);
        } else {
          storeSplitTerminal(threadRef, terminalId);
        }
      }
      bumpFocusRequestId();
      void openTerminalPane(terminalId);
    },
    [
      activeLayoutPaneCount,
      bumpFocusRequestId,
      cwd,
      knownTerminalIds,
      openTerminalPane,
      storeNewTerminal,
      storeSplitTerminal,
      storeSplitTerminalVertical,
      terminalUiState.terminalIds,
      threadRef,
    ],
  );
  // Launch pad: open every pane as one grid, then type each provider's CLI
  // command into its pane once the shell is up.
  const launchTerminals = useCallback(
    (commands: ReadonlyArray<string | null>) => {
      if (!cwd || commands.length === 0) {
        return;
      }
      const used = [...knownTerminalIds, ...terminalUiState.terminalIds];
      const terminalIds: string[] = [];
      for (let index = 0; index < commands.length; index += 1) {
        const terminalId = nextTerminalId(used);
        used.push(terminalId);
        terminalIds.push(terminalId);
      }
      storeLaunchTerminalGrid(threadRef, terminalIds);
      // Persist the complete batch before the first open can announce a partial layout.
      const launchState = selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        threadRef,
      );
      const layoutReady = publishTerminalLayout({
        environmentId: threadRef.environmentId,
        input: { threadId, groups: localTerminalGroupsToRemote(launchState.terminalGroups) },
      });
      bumpFocusRequestId();
      terminalIds.forEach((terminalId, index) => {
        const command = commands[index] ?? null;
        void (async () => {
          const layoutResult = await layoutReady;
          if (layoutResult._tag === "Failure") {
            storeRejectPendingTerminalOpen(threadRef, terminalId);
            return;
          }
          const apiKeyInstanceId =
            command === "deepcode"
              ? serverProviders.find(
                  (provider) =>
                    provider.driver === "deepcode" &&
                    provider.installed &&
                    provider.enabled &&
                    (provider.availability ?? "available") === "available",
                )?.instanceId
              : undefined;
          const result = await openTerminalPane(terminalId, apiKeyInstanceId);
          if (result._tag === "Failure" || command === null) {
            return;
          }
          // Give the shell a beat to print its prompt so the command lands
          // on a fresh line instead of racing the login banner.
          await new Promise((resolve) => setTimeout(resolve, 400));
          await writeTerminal({
            environmentId: threadRef.environmentId,
            input: { threadId, terminalId, data: `${command}\r` },
          });
        })();
      });
    },
    [
      bumpFocusRequestId,
      cwd,
      knownTerminalIds,
      openTerminalPane,
      storeLaunchTerminalGrid,
      publishTerminalLayout,
      storeRejectPendingTerminalOpen,
      serverProviders,
      terminalUiState.terminalIds,
      threadId,
      threadRef,
      writeTerminal,
    ],
  );
  const addBrowserPane = useCallback(
    (direction: "horizontal" | "vertical" = "horizontal") => {
      if (
        !terminalUiState.terminalIds.includes(BROWSER_PANE_ID) &&
        activeLayoutPaneCount >= MAX_TERMINALS_PER_GROUP
      ) {
        return;
      }
      storeAddBrowserPane(threadRef, direction);
      bumpFocusRequestId();
    },
    [
      activeLayoutPaneCount,
      bumpFocusRequestId,
      storeAddBrowserPane,
      terminalUiState.terminalIds,
      threadRef,
    ],
  );

  /**
   * The fallback half of the settings sign-in: providers with no in-app flow
   * get their login command run in a real pane, where the CLI prints its URL
   * and takes input exactly as it would anywhere else.
   *
   * Waits for `cwd`. Servicing the request before the thread has one opens a
   * pane that immediately fails, and the request is already gone.
   */
  const pendingTerminalSignIn = useProviderSignInRequestStore((state) => state.pending);
  const consumeTerminalSignIn = useProviderSignInRequestStore((state) => state.consumeIf);
  useEffect(() => {
    if (pendingTerminalSignIn === null || pendingTerminalSignIn.supportsAccountSwitch) return;
    if (pendingTerminalSignIn.environmentId !== threadRef.environmentId) return;
    if (!cwd || !visible) return;
    const request = consumeTerminalSignIn(
      (candidate) =>
        !candidate.supportsAccountSwitch && candidate.environmentId === threadRef.environmentId,
    );
    if (request === null) return;
    launchTerminals([request.command]);
  }, [
    consumeTerminalSignIn,
    cwd,
    launchTerminals,
    pendingTerminalSignIn,
    threadRef.environmentId,
    visible,
  ]);

  const launchProviders = useMemo<ReadonlyArray<TerminalLaunchProvider>>(() => {
    const byDriver = new Map<string, TerminalLaunchProvider>();
    for (const provider of serverProviders) {
      if (!provider.installed || !provider.enabled) continue;
      if ((provider.availability ?? "available") !== "available") continue;
      const command = providerDriverLaunchCommand(provider.driver);
      if (command === null || byDriver.has(provider.driver)) continue;
      byDriver.set(provider.driver, {
        driverKind: provider.driver,
        label: provider.displayName ?? provider.driver,
        command,
      });
    }
    return [...byDriver.values()];
  }, [serverProviders]);
  const renderBrowserPane = useCallback(
    () => <EmbeddedPreviewPaneMount threadRef={threadRef} visible={visible} />,
    [threadRef, visible],
  );

  const activateTerminal = useCallback(
    (terminalId: string) => {
      requestTerminalGeometryActivation(threadRef, terminalId);
      storeSetActiveTerminal(threadRef, terminalId);
      bumpFocusRequestId();
    },
    [bumpFocusRequestId, storeSetActiveTerminal, threadRef],
  );

  const closeTerminal = useCallback(
    (terminalId: string) => {
      if (isBrowserPaneId(terminalId)) {
        // No PTY behind a browser pane: just take it out of the layout.
        storeCloseTerminal(threadRef, terminalId);
        bumpFocusRequestId();
        return;
      }
      const fallbackExitWrite = () =>
        writeTerminal({
          environmentId: threadRef.environmentId,
          input: { threadId, terminalId, data: "exit\n" },
        });

      void (async () => {
        const closeResult = await closeTerminalMutation({
          environmentId: threadRef.environmentId,
          input: {
            threadId,
            terminalId,
            deleteHistory: true,
          },
        });
        if (closeResult._tag === "Failure" && !isAtomCommandInterrupted(closeResult)) {
          await fallbackExitWrite();
        }
      })();

      storeCloseTerminal(threadRef, terminalId);
      bumpFocusRequestId();
    },
    [
      bumpFocusRequestId,
      storeCloseTerminal,
      threadId,
      threadRef,
      closeTerminalMutation,
      writeTerminal,
    ],
  );

  const handleAddTerminalContext = useCallback(
    (selection: TerminalContextSelection) => {
      if (!visible) {
        return;
      }
      onAddTerminalContext(selection);
    },
    [onAddTerminalContext, visible],
  );

  if (!project || !cwd) {
    return null;
  }
  // The terminal is only ever the main surface; the drawer variant that used
  // to render under the chat is gone.
  return (
    <div className={visible ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
      <ThreadTerminalDrawerMount
        showPaneHeaders={paneLayout !== "tabs"}
        mode="panel"
        focusOwner="drawer"
        {...(paneLayout !== undefined ? { paneLayout } : {})}
        {...(tabStripTrailing !== undefined ? { tabStripTrailing } : {})}
        threadRef={threadRef}
        threadId={threadId}
        cwd={cwd}
        worktreePath={effectiveWorktreePath}
        runtimeEnv={runtimeEnv}
        visible={visible}
        nudgeEpoch={revealNudgeEpoch}
        height={terminalUiState.terminalHeight}
        // Known-session order is MRU and changes on focus; persisted store order keeps sidebar labels stable.
        terminalIds={terminalUiState.terminalIds}
        activeTerminalId={terminalUiState.activeTerminalId}
        terminalGroups={terminalUiState.terminalGroups}
        activeTerminalGroupId={terminalUiState.activeTerminalGroupId}
        focusRequestId={focusRequestId + localFocusRequestId + (visible ? 1 : 0)}
        onSplitTerminal={splitTerminal}
        onSplitTerminalVertical={splitTerminalVertical}
        onNewTerminal={createNewTerminal}
        onLaunchTerminals={launchTerminals}
        launchProviders={launchProviders}
        onAddBrowserPane={addBrowserPane}
        renderBrowserPane={renderBrowserPane}
        splitShortcutLabel={visible ? splitShortcutLabel : undefined}
        splitVerticalShortcutLabel={visible ? splitVerticalShortcutLabel : undefined}
        newShortcutLabel={visible ? newShortcutLabel : undefined}
        closeShortcutLabel={visible ? closeShortcutLabel : undefined}
        keybindings={keybindings}
        onActiveTerminalChange={activateTerminal}
        onCloseTerminal={closeTerminal}
        onHeightChange={setTerminalHeight}
        onMoveTerminal={(groupId, terminalId, targetTerminalId, zone) =>
          storeMoveTerminalInGroup(threadRef, groupId, terminalId, targetTerminalId, zone)
        }
        onMoveTerminalToGroup={(terminalId, destinationGroupId, placement) =>
          storeMoveTerminalToGroup(threadRef, terminalId, destinationGroupId, placement)
        }
        onReorderTerminalGroups={(groupId, placement) =>
          storeReorderTerminalGroups(threadRef, groupId, placement)
        }
        {...(onToggleFullscreen !== undefined
          ? { fullscreen: fullscreen === true, onToggleFullscreen }
          : {})}
        onSplitSizesChange={(groupId, path, sizes) =>
          storeSetGroupSplitSizes(threadRef, groupId, path, sizes)
        }
        onRenameGroup={(groupId, name) => storeRenameTerminalGroup(threadRef, groupId, name)}
        sidebarWidth={terminalUiState.sidebarWidth}
        onSidebarWidthChange={(width) => storeSetTerminalSidebarWidth(threadRef, width)}
        onAddTerminalContext={handleAddTerminalContext}
        terminalLabelsById={terminalLabelsById}
        terminalLaunchLocationsById={terminalLaunchLocationsById}
      />
    </div>
  );
});

interface PersistentThreadTerminalPanelProps {
  threadRef: ScopedThreadRef;
  surface: Extract<RightPanelSurface, { kind: "terminal" }>;
  launchContext: PersistentTerminalLaunchContext | null;
  focusRequestId: number;
  keybindings: ResolvedKeybindingsConfig;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  onNewTerminal: () => void;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string) => void;
  splitShortcutLabel?: string | undefined;
  splitVerticalShortcutLabel?: string | undefined;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
}

export const PersistentThreadTerminalPanel = memo(function PersistentThreadTerminalPanel({
  threadRef,
  surface,
  launchContext,
  focusRequestId,
  keybindings,
  onAddTerminalContext,
  onNewTerminal,
  onActiveTerminalChange,
  onCloseTerminal,
  newShortcutLabel,
  closeShortcutLabel,
}: PersistentThreadTerminalPanelProps) {
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const serverThread = useThread(threadRef, { waitForShell: draftThread !== null });
  const projectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const project = useProject(projectRef);
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  });
  const threadWorktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  // The terminals view's own list, so the panel and the view show the same
  // terminals in the same order. Known-session order is MRU and reshuffles on
  // focus, which would make the tabs jump around as you use them.
  const panelTerminalIds = useTerminalUiStateStore(
    (state) => selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef).terminalIds,
  );
  const terminalMetadataLoaded = useTerminalMetadataLoaded(threadRef.environmentId);
  const serverTerminalIds = useMemo(
    () => knownTerminalSessions.map((session) => session.target.terminalId),
    [knownTerminalSessions],
  );
  useTerminalSessionReconciliation(
    threadRef,
    serverTerminalIds,
    panelTerminalIds,
    terminalMetadataLoaded,
  );
  const activePanelTerminalId = panelTerminalIds.includes(surface.activeTerminalId)
    ? surface.activeTerminalId
    : (panelTerminalIds[0] ?? surface.activeTerminalId);
  const activeSummary =
    knownTerminalSessions.find((session) => session.target.terminalId === activePanelTerminalId)
      ?.state.summary ?? null;
  const worktreePath =
    launchContext?.worktreePath ?? activeSummary?.worktreePath ?? threadWorktreePath;
  const cwd = useMemo(
    () =>
      launchContext?.cwd ??
      activeSummary?.cwd ??
      (project
        ? projectScriptCwd({
            project: { cwd: project.workspaceRoot },
            worktreePath,
          })
        : null),
    [activeSummary?.cwd, launchContext?.cwd, project, worktreePath],
  );
  const runtimeEnv = useMemo(
    () =>
      project
        ? projectScriptRuntimeEnv({
            project: { cwd: project.workspaceRoot },
            worktreePath,
          })
        : {},
    [project, worktreePath],
  );
  const terminalLabelsById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const terminalId of panelTerminalIds) {
      const summary =
        knownTerminalSessions.find((session) => session.target.terminalId === terminalId)?.state
          .summary ?? null;
      labels.set(terminalId, resolveTerminalSessionLabel(terminalId, summary));
    }
    return labels;
  }, [knownTerminalSessions, panelTerminalIds]);
  const terminalLaunchLocationsById = useMemo(() => {
    const locations = new Map<
      string,
      {
        readonly cwd: string;
        readonly worktreePath: string | null;
        readonly runtimeEnv: Record<string, string>;
      }
    >();
    for (const terminalId of panelTerminalIds) {
      const summary =
        knownTerminalSessions.find((session) => session.target.terminalId === terminalId)?.state
          .summary ?? null;
      const terminalWorktreePath =
        launchContext?.worktreePath ?? summary?.worktreePath ?? threadWorktreePath;
      const terminalCwd =
        launchContext?.cwd ??
        summary?.cwd ??
        (project
          ? projectScriptCwd({
              project: { cwd: project.workspaceRoot },
              worktreePath: terminalWorktreePath,
            })
          : null);
      if (!terminalCwd || !project) continue;
      locations.set(terminalId, {
        cwd: terminalCwd,
        worktreePath: terminalWorktreePath,
        runtimeEnv: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath: terminalWorktreePath,
        }),
      });
    }
    return locations;
  }, [
    knownTerminalSessions,
    launchContext?.cwd,
    launchContext?.worktreePath,
    panelTerminalIds,
    project,
    threadWorktreePath,
  ]);

  if (!project || !cwd) return null;

  return (
    <ThreadTerminalDrawerMount
      mode="panel"
      threadRef={threadRef}
      threadId={threadRef.threadId}
      cwd={cwd}
      worktreePath={worktreePath}
      runtimeEnv={runtimeEnv}
      height={0}
      // One terminal per tab, the same chrome the fullscreen terminals view
      // uses. Pane headers belong to the split workspace, which the panel no
      // longer has.
      paneLayout="tabs"
      showPaneHeaders={false}
      allowSplit={false}
      terminalIds={panelTerminalIds}
      activeTerminalId={activePanelTerminalId}
      terminalGroups={[{ id: surface.id, terminalIds: panelTerminalIds }]}
      activeTerminalGroupId={surface.id}
      focusRequestId={focusRequestId}
      // Unreachable while allowSplit is false; the drawer still requires them.
      onSplitTerminal={() => undefined}
      onSplitTerminalVertical={() => undefined}
      onNewTerminal={onNewTerminal}
      newShortcutLabel={newShortcutLabel}
      closeShortcutLabel={closeShortcutLabel}
      onActiveTerminalChange={onActiveTerminalChange}
      onCloseTerminal={onCloseTerminal}
      onHeightChange={() => undefined}
      onAddTerminalContext={onAddTerminalContext}
      terminalLabelsById={terminalLabelsById}
      terminalLaunchLocationsById={terminalLaunchLocationsById}
      keybindings={keybindings}
    />
  );
});
