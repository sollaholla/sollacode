import { ProviderAccountRecoveryButton } from "../chat/ProviderAccountActionDialog";
import type { RequestProviderAccountAction } from "../chat/providerAccountActions";
import {
  CommandId,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProjectScript,
  type ProviderInteractionMode,
  type ProviderInstanceId,
  type RuntimeMode,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommand,
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type ChatLoadTransitionPhase } from "@t3tools/shared/chatLoadOverlay";
import { type useNavigate } from "@tanstack/react-router";
import { DownloadIcon, LogInIcon, TriangleAlertIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import { canReferenceLocalComposerFiles } from "../../composer-logic";
import {
  type DraftId,
  type DraftThreadEnvMode,
  type useComposerDraftStore,
} from "../../composerDraftStore";
import { environmentCatalog } from "../../connection/catalog";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "../../logicalProject";
import { type DesktopPreviewOverlay } from "../../previewStateStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { useProjects } from "../../state/entities";
import { type useEnvironment, type usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { environmentShell } from "../../state/shell";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildDraftThreadRouteParams } from "../../threadRoutes";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type Project,
  type Thread,
} from "../../types";
import {
  buildVersionMismatchDismissalKey,
  dismissVersionMismatch,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  resolveVersionSkewDirection,
  versionSkewGuidance,
} from "../../versionSkew";
import { newDraftId, newThreadId } from "~/lib/utils";
import { type ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { useConnectionChipShown } from "../chat/ComposerConnectionChip";
import { type OfflineOutboxMessage, useOfflineOutboxChipPhase } from "../chat/OfflineOutbox";
import { pendingSendMessages } from "../chat/pendingSends";
import {
  authoritativeThreadSettingsFingerprint,
  canQueueLocalMessageDuringReconnect,
  deriveActiveSessionProviderDriver,
  deriveLockedProvider,
  type PullRequestDialogState,
} from "../ChatView.logic";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import {
  PreviewDownloadApprovalActions,
  previewDownloadApprovalSource,
} from "../preview/PreviewDownloadApprovalPrompt";
import { ServerUpdateAction } from "../ServerUpdateAction";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  EMPTY_PENDING_FILE_SURFACE_IDS,
  EMPTY_PROVIDERS,
  observedAuthoritativeThreadSettings,
  type EnvironmentUnavailableState,
} from "./chatViewTypes";

type AtomCommandRunner<T> =
  T extends AtomCommand<infer W, infer A, infer E>
    ? (value: W) => Promise<AtomCommandResult<A, E>>
    : never;

type ComposerDraftStoreState = ReturnType<typeof useComposerDraftStore.getState>;

export interface UseChatViewEnvironmentAndBannerStateOptions {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly routeKind: "server" | "draft";
  readonly draftId: DraftId | null;
  readonly chatTransitionPhase: ChatLoadTransitionPhase;
  readonly threadDetailLoading: boolean;
  readonly showScrollToBottom: boolean;
  readonly isServerThread: boolean;
  readonly activeThread: Thread | undefined;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadKey: string | null;
  readonly activeProject: Project | null;
  readonly visibleProjectScripts: ReadonlyArray<ProjectScript>;
  readonly routeEnvironment: ReturnType<typeof useEnvironment>;
  readonly activeEnvironment: ReturnType<typeof useEnvironment>;
  readonly primaryEnvironment: ReturnType<typeof usePrimaryEnvironment>;
  readonly environmentLabelsById: ReadonlyMap<EnvironmentId, string>;
  readonly activeEnvironmentBootstrapComplete: boolean;
  readonly activeProviderAuthenticationPaused: boolean;
  readonly pendingPreviewDownloadApprovals: ReadonlyArray<
    DesktopPreviewOverlay["pendingDownloadApprovals"][number]
  >;
  readonly canCheckoutPullRequestIntoThread: boolean;
  readonly setPullRequestDialogState: Dispatch<SetStateAction<PullRequestDialogState | null>>;
  readonly settings: UnifiedSettings;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly composerActiveProvider: ProviderInstanceId | null;
  readonly setComposerDraftModelSelection: (
    target: ScopedThreadRef | DraftId,
    selection: ModelSelection,
    options?: { readonly replaceOptions?: boolean },
  ) => void;
  readonly setComposerDraftRuntimeMode: (
    target: ScopedThreadRef | DraftId,
    mode: RuntimeMode,
  ) => void;
  readonly setComposerDraftInteractionMode: (
    target: ScopedThreadRef | DraftId,
    mode: ProviderInteractionMode,
  ) => void;
  readonly setDraftThreadContext: ComposerDraftStoreState["setDraftThreadContext"];
  readonly getDraftSessionByLogicalProjectKey: ComposerDraftStoreState["getDraftSessionByLogicalProjectKey"];
  readonly getDraftSession: ComposerDraftStoreState["getDraftSession"];
  readonly setLogicalProjectDraftThreadId: (
    logicalProjectKey: string,
    projectRef: ScopedProjectRef,
    draftId: DraftId,
    input: Parameters<ComposerDraftStoreState["setLogicalProjectDraftThreadId"]>[3],
  ) => void;
  readonly requestProviderAccountSwitchRef: RefObject<RequestProviderAccountAction>;
  readonly retryEnvironment: AtomCommandRunner<typeof environmentCatalog.retryNow>;
  readonly navigate: ReturnType<typeof useNavigate>;
}

/**
 * Coordinates outbox/deferred send tracking, pending file/code surface dirty
 * indicators, environment reachability and multi-environment grouping, pull
 * request draft creation, authoritative thread setting synchronization, and
 * system composer banners (auth pause, download approvals, version skew).
 */
export function useChatViewEnvironmentAndBannerState(
  options: UseChatViewEnvironmentAndBannerStateOptions,
) {
  const {
    environmentId,
    threadId,
    routeKind,
    draftId,
    chatTransitionPhase,
    threadDetailLoading,
    showScrollToBottom,
    isServerThread,
    activeThread,
    activeThreadRef,
    activeThreadKey,
    activeProject,
    visibleProjectScripts,
    routeEnvironment,
    activeEnvironment,
    primaryEnvironment,
    environmentLabelsById,
    activeEnvironmentBootstrapComplete,
    activeProviderAuthenticationPaused,
    pendingPreviewDownloadApprovals,
    canCheckoutPullRequestIntoThread,
    setPullRequestDialogState,
    settings,
    composerDraftTarget,
    composerActiveProvider,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    setDraftThreadContext,
    getDraftSessionByLogicalProjectKey,
    getDraftSession,
    setLogicalProjectDraftThreadId,
    requestProviderAccountSwitchRef,
    retryEnvironment,
    navigate,
  } = options;

  const deferredCommands = useEnvironmentQuery(environmentShell.deferredAtom(environmentId));
  const pendingSends = useMemo(
    () =>
      (deferredCommands.data ?? []).filter(
        (entry) =>
          entry.command.type === "thread.turn.start" && entry.command.threadId === threadId,
      ),
    [deferredCommands.data, threadId],
  );
  const recoveredSendMessages = useMemo(
    () => pendingSendMessages(pendingSends, threadId),
    [pendingSends, threadId],
  );
  const outboxMessages = useMemo(
    () =>
      pendingSends.flatMap((entry): OfflineOutboxMessage[] =>
        !entry.accepted && entry.command.type === "thread.turn.start"
          ? [
              {
                id: entry.command.commandId,
                text: entry.command.message.text,
                attachmentCount: entry.command.message.attachments.length,
                savedAt: entry.enqueuedAt,
                error: entry.error,
                sent: entry.sent === true,
              },
            ]
          : [],
      ),
    [pendingSends],
  );
  const updateOutboxMessage = useAtomCommand(threadEnvironment.updateOutboxMessage);
  // Saved messages the user took back out, so the chip doesn't call them sent.
  const [removedOutboxIds, setRemovedOutboxIds] = useState<ReadonlySet<string>>(() => new Set());
  const outboxChipPhase = useOfflineOutboxChipPhase(outboxMessages, removedOutboxIds);
  const retryOutboxMessage = (commandId: string) =>
    void updateOutboxMessage({
      environmentId,
      input: { threadId, commandId: CommandId.make(commandId), action: "retry" },
    });

  const activeProjectKey = activeProject
    ? `${activeProject.environmentId}:${activeProject.workspaceRoot}`
    : null;
  const [pendingFileSurfaceIdsByProject, setPendingFileSurfaceIdsByProject] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const [pendingCodePathsByThreadKey, setPendingCodePathsByThreadKey] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const pendingCodePathsByThreadKeyRef = useRef(pendingCodePathsByThreadKey);
  useLayoutEffect(() => {
    pendingCodePathsByThreadKeyRef.current = pendingCodePathsByThreadKey;
  }, [pendingCodePathsByThreadKey]);
  const codeSurfaceSaveControlRef = useRef<{
    readonly pauseAutoSave: () => void;
    readonly resumeAutoSave: () => void;
    readonly discard: () => void;
  } | null>(null);
  const pendingFileSurfaceIds = useMemo(() => {
    const fileSet = activeProjectKey
      ? (pendingFileSurfaceIdsByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS)
      : EMPTY_PENDING_FILE_SURFACE_IDS;
    const codePendingCount = activeThreadKey
      ? (pendingCodePathsByThreadKey.get(activeThreadKey)?.size ?? 0)
      : 0;
    if (codePendingCount === 0) return fileSet;
    const combined = new Set(fileSet);
    combined.add("code");
    return combined;
  }, [
    activeProjectKey,
    activeThreadKey,
    pendingCodePathsByThreadKey,
    pendingFileSurfaceIdsByProject,
  ]);
  const clearCodePendingForThread = useCallback((threadKey: string) => {
    setPendingCodePathsByThreadKey((currentByThread) => {
      if (!currentByThread.has(threadKey)) return currentByThread;
      const nextByThread = new Map(currentByThread);
      nextByThread.delete(threadKey);
      return nextByThread;
    });
  }, []);
  const handleCodePendingChange = useCallback(
    (relativePath: string, pending: boolean) => {
      if (!activeThreadKey) return;
      setPendingCodePathsByThreadKey((currentByThread) => {
        const current = currentByThread.get(activeThreadKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS;
        if (current.has(relativePath) === pending) return currentByThread;
        const next = new Set(current);
        if (pending) next.add(relativePath);
        else next.delete(relativePath);
        const nextByThread = new Map(currentByThread);
        if (next.size === 0) nextByThread.delete(activeThreadKey);
        else nextByThread.set(activeThreadKey, next);
        return nextByThread;
      });
    },
    [activeThreadKey],
  );
  const handleFilePendingChange = useCallback(
    (relativePath: string, pending: boolean) => {
      if (!activeProjectKey) return;
      setPendingFileSurfaceIdsByProject((currentByProject) => {
        const current = currentByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS;
        const surfaceId = `file:${relativePath}`;
        if (current.has(surfaceId) === pending) return currentByProject;
        const next = new Set(current);
        if (pending) next.add(surfaceId);
        else next.delete(surfaceId);
        const nextByProject = new Map(currentByProject);
        if (next.size === 0) nextByProject.delete(activeProjectKey);
        else nextByProject.set(activeProjectKey, next);
        return nextByProject;
      });
    },
    [activeProjectKey],
  );
  const configuredPreviewUrls = useMemo(
    () => getConfiguredPreviewUrls(visibleProjectScripts),
    [visibleProjectScripts],
  );

  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProject !== null);
  }, [activeEnvironmentBootstrapComplete, activeProject, activeThreadRef]);

  // Compute the list of environments this logical project spans, used to
  // drive the environment picker in BranchToolbar.
  const allProjects = useProjects();
  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  const activeEnvironmentConnectionPhase = activeEnvironment?.connection.phase ?? "available";
  const composerEnvironment = routeEnvironment;
  const canReferenceLocalFiles = canReferenceLocalComposerFiles({
    hasDesktopPathResolver:
      typeof window !== "undefined" && typeof window.desktopBridge?.getPathForFile === "function",
    // Drafts do not have an active thread yet, so resolve against the route's
    // environment instead of the thread-derived environment.
    environmentTargetKind: composerEnvironment?.entry.target._tag ?? null,
  });
  const activeEnvironmentUnavailable =
    activeEnvironment !== null && activeEnvironmentConnectionPhase !== "connected";
  const canQueueLocalMessage = canQueueLocalMessageDuringReconnect({
    targetKind: activeEnvironment?.entry.target._tag ?? null,
    phase: activeEnvironmentConnectionPhase,
    threadDetailLoaded: activeThread !== null && !threadDetailLoading,
  });
  const showThreadSyncOverlay = threadDetailLoading && !activeEnvironmentUnavailable;
  const scrollToEndChipVisible =
    showScrollToBottom && !showThreadSyncOverlay && chatTransitionPhase === "visible";
  const activeEnvironmentUnavailableLabel = activeEnvironment?.label ?? null;
  const activeEnvironmentUnavailableState = useMemo<EnvironmentUnavailableState | null>(() => {
    if (!activeEnvironmentUnavailable || !activeEnvironmentUnavailableLabel || !activeEnvironment) {
      return null;
    }

    return {
      environmentId: activeEnvironment.environmentId,
      label: activeEnvironmentUnavailableLabel,
      connection: activeEnvironment.connection,
    };
  }, [activeEnvironment, activeEnvironmentUnavailable, activeEnvironmentUnavailableLabel]);
  const connectionChipShown = useConnectionChipShown(
    activeEnvironmentUnavailableState !== null,
    activeEnvironmentUnavailableState?.connection.phase === "error",
  );
  const handleReconnectActiveEnvironment = useCallback(
    async (targetEnvironmentId: EnvironmentId) => {
      const result = await retryEnvironment(targetEnvironmentId);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not reconnect environment",
            description: error instanceof Error ? error.message : "Failed to reconnect.",
          }),
        );
      }
    },
    [retryEnvironment],
  );
  const projectGroupingSettings = selectProjectGroupingSettings(settings);
  const logicalProjectEnvironments = useMemo(() => {
    if (!activeProject) return [];
    const logicalKey = deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings);
    const memberProjects = allProjects.filter(
      (p) => deriveLogicalProjectKeyFromSettings(p, projectGroupingSettings) === logicalKey,
    );
    const seen = new Set<string>();
    const envs: Array<{
      environmentId: EnvironmentId;
      projectId: ProjectId;
      label: string;
      isPrimary: boolean;
    }> = [];
    for (const p of memberProjects) {
      if (seen.has(p.environmentId)) continue;
      seen.add(p.environmentId);
      const isPrimary = p.environmentId === primaryEnvironmentId;
      const label = environmentLabelsById.get(p.environmentId) ?? p.environmentId;
      envs.push({
        environmentId: p.environmentId,
        projectId: p.id,
        label,
        isPrimary,
      });
    }
    // Sort: primary first, then alphabetical
    envs.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return envs;
  }, [
    activeProject,
    allProjects,
    projectGroupingSettings,
    primaryEnvironmentId,
    environmentLabelsById,
  ]);
  const hasMultipleEnvironments = logicalProjectEnvironments.length > 1;

  const openPullRequestDialog = useCallback(
    (reference?: string) => {
      if (!canCheckoutPullRequestIntoThread) {
        return;
      }
      setPullRequestDialogState({
        initialReference: reference ?? null,
        key: Date.now(),
      });
    },
    [canCheckoutPullRequestIntoThread, setPullRequestDialogState],
  );

  const closePullRequestDialog = useCallback(() => {
    setPullRequestDialogState(null);
  }, [setPullRequestDialogState]);

  const openOrReuseProjectDraftThread = useCallback(
    async (input: { branch: string; worktreePath: string | null; envMode: DraftThreadEnvMode }) => {
      if (!activeProject) {
        throw new Error("No active project is available for this pull request.");
      }
      const activeProjectRef = scopeProjectRef(activeProject.environmentId, activeProject.id);
      const logicalProjectKey = deriveLogicalProjectKeyFromSettings(
        activeProject,
        projectGroupingSettings,
      );
      const storedDraftSession = getDraftSessionByLogicalProjectKey(logicalProjectKey);
      if (storedDraftSession) {
        setDraftThreadContext(storedDraftSession.draftId, input);
        setLogicalProjectDraftThreadId(
          logicalProjectKey,
          activeProjectRef,
          storedDraftSession.draftId,
          {
            threadId: storedDraftSession.threadId,
            ...input,
          },
        );
        if (routeKind !== "draft" || draftId !== storedDraftSession.draftId) {
          await navigate({
            to: "/draft/$draftId",
            params: buildDraftThreadRouteParams(storedDraftSession.draftId),
          });
        }
        return storedDraftSession.threadId;
      }

      const activeDraftSession = routeKind === "draft" && draftId ? getDraftSession(draftId) : null;
      if (
        !isServerThread &&
        activeDraftSession?.logicalProjectKey === logicalProjectKey &&
        draftId
      ) {
        setDraftThreadContext(draftId, input);
        setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, draftId, {
          threadId: activeDraftSession.threadId,
          createdAt: activeDraftSession.createdAt,
          runtimeMode: activeDraftSession.runtimeMode,
          interactionMode: activeDraftSession.interactionMode,
          ...input,
        });
        return activeDraftSession.threadId;
      }

      const nextDraftId = newDraftId();
      const nextThreadId = newThreadId();
      setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, nextDraftId, {
        threadId: nextThreadId,
        createdAt: new Date().toISOString(),
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        ...input,
      });
      await navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(nextDraftId),
      });
      return nextThreadId;
    },
    [
      activeProject,
      draftId,
      getDraftSession,
      getDraftSessionByLogicalProjectKey,
      isServerThread,
      navigate,
      projectGroupingSettings,
      routeKind,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
    ],
  );

  const handlePreparedPullRequestThread = useCallback(
    async (input: { branch: string; worktreePath: string | null }) => {
      await openOrReuseProjectDraftThread({
        branch: input.branch,
        worktreePath: input.worktreePath,
        envMode: input.worktreePath ? "worktree" : "local",
      });
    },
    [openOrReuseProjectDraftThread],
  );

  const selectedProviderByThreadId = composerActiveProvider ?? null;
  useLayoutEffect(() => {
    if (!isServerThread || !activeThread || !activeThreadKey) return;
    const fingerprint = authoritativeThreadSettingsFingerprint(activeThread);
    if (observedAuthoritativeThreadSettings.get(activeThreadKey) === fingerprint) return;
    observedAuthoritativeThreadSettings.set(activeThreadKey, fingerprint);
    const nextSelection = activeThread.modelSelection;
    setComposerDraftModelSelection(
      scopeThreadRef(activeThread.environmentId, activeThread.id),
      nextSelection,
      { replaceOptions: true },
    );
    setComposerDraftRuntimeMode(composerDraftTarget, activeThread.runtimeMode);
    setComposerDraftInteractionMode(composerDraftTarget, activeThread.interactionMode);
  }, [
    activeThread,
    activeThreadKey,
    composerDraftTarget,
    isServerThread,
    setComposerDraftInteractionMode,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
  ]);
  const threadProvider =
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderByThreadId,
    threadProvider,
  });
  // Once a thread or draft selects an environment, never substitute the primary
  // environment's config while the selected environment is still loading.
  const serverConfig =
    activeThread ||
    (activeEnvironment !== null &&
      activeEnvironment.environmentId !== primaryEnvironment?.environmentId)
      ? (activeEnvironment?.serverConfig ?? null)
      : (primaryEnvironment?.serverConfig ?? null);
  const versionMismatch = resolveServerConfigVersionMismatch(serverConfig);
  const versionMismatchDismissKey =
    versionMismatch && activeThread
      ? buildVersionMismatchDismissalKey(activeThread.environmentId, versionMismatch)
      : null;
  const [dismissedVersionMismatchKey, setDismissedVersionMismatchKey] = useState<string | null>(
    null,
  );
  const versionMismatchDismissed =
    versionMismatchDismissKey === dismissedVersionMismatchKey ||
    isVersionMismatchDismissed(versionMismatchDismissKey);
  const showVersionMismatchBanner =
    versionMismatch !== null && versionMismatchDismissKey !== null && !versionMismatchDismissed;
  const hasMultipleRegisteredEnvironments = environmentLabelsById.size > 1;
  const versionMismatchServerLabel =
    hasMultipleRegisteredEnvironments && activeThread
      ? `${environmentLabelsById.get(activeThread.environmentId) ?? serverConfig?.environment.label ?? activeThread.environmentId} server`
      : "server";
  const versionMismatchEnvironmentId =
    versionMismatch && activeThread ? activeThread.environmentId : null;
  const versionMismatchSelfUpdate = resolveServerSelfUpdateCapability(serverConfig);
  const providerStatuses = serverConfig?.providers ?? EMPTY_PROVIDERS;
  const systemComposerBannerItems = useMemo<ComposerBannerStackItem[]>(() => {
    const items: ComposerBannerStackItem[] = [];
    if (activeProviderAuthenticationPaused) {
      const instanceId =
        activeThread?.session?.providerInstanceId ??
        activeThread?.modelSelection.instanceId ??
        null;
      items.push({
        id: `provider-authentication-required:${instanceId ?? "unknown"}`,
        variant: "error",
        icon: <LogInIcon />,
        title: "Provider sign-in required",
        description:
          "This chat is paused because its provider login expired. It will continue automatically after sign-in.",
        actions: (
          <ProviderAccountRecoveryButton
            instanceId={instanceId}
            providers={providerStatuses}
            onRequest={(id, intent) => requestProviderAccountSwitchRef.current(id, intent)}
          />
        ),
      });
    }
    if (pendingPreviewDownloadApprovals.length > 0) {
      const first = pendingPreviewDownloadApprovals[0]!;
      items.push({
        id: `preview-download-approval:${first.id}`,
        variant: "warning",
        icon: <DownloadIcon />,
        title: "Browser download waiting for you",
        description: `${previewDownloadApprovalSource(first)} wants to save ${first.fileName}. The agent is paused until you choose.`,
        actionLayout: "footer-on-narrow",
        actions: <PreviewDownloadApprovalActions approval={first} size="xs" />,
      });
    }
    if (
      showVersionMismatchBanner &&
      versionMismatch &&
      versionMismatchDismissKey &&
      versionMismatchEnvironmentId
    ) {
      const hasServerUpdateAction =
        versionMismatchSelfUpdate !== "desktop-managed" &&
        resolveVersionSkewDirection(versionMismatch) !== "client-behind";
      items.push({
        id: `version-mismatch:${versionMismatchDismissKey}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: "Client and server versions differ",
        description: (
          <>
            Client {versionMismatch.clientVersion} is connected to {versionMismatchServerLabel}{" "}
            {versionMismatch.serverVersion}.{" "}
            {versionSkewGuidance({
              direction: resolveVersionSkewDirection(versionMismatch),
              capability: versionMismatchSelfUpdate,
              serverLabel: versionMismatchServerLabel,
            })}
          </>
        ),
        ...(hasServerUpdateAction ? { actionLayout: "footer-on-narrow" as const } : {}),
        // The desktop-managed guidance is already the description; the action
        // slot would only repeat it. A client that is *behind* gets no server
        // action at all — updating a server that is already ahead cannot clear
        // the banner.
        actions: hasServerUpdateAction ? (
          <ServerUpdateAction
            environmentId={versionMismatchEnvironmentId}
            serverLabel={versionMismatchServerLabel}
            selfUpdate={versionMismatchSelfUpdate}
            targetVersion={versionMismatch.clientVersion}
          />
        ) : undefined,
        dismissLabel: "Dismiss version mismatch warning",
        onDismiss: () => {
          dismissVersionMismatch(versionMismatchDismissKey);
          setDismissedVersionMismatchKey(versionMismatchDismissKey);
        },
      });
    }
    return items;
  }, [
    activeProviderAuthenticationPaused,
    activeThread?.modelSelection.instanceId,
    activeThread?.session?.providerInstanceId,
    pendingPreviewDownloadApprovals,
    providerStatuses,
    requestProviderAccountSwitchRef,
    setDismissedVersionMismatchKey,
    showVersionMismatchBanner,
    versionMismatch,
    versionMismatchDismissKey,
    versionMismatchEnvironmentId,
    versionMismatchSelfUpdate,
    versionMismatchServerLabel,
  ]);
  const activeSessionProviderDriver = deriveActiveSessionProviderDriver({
    thread: activeThread,
    providers: providerStatuses,
  });

  return {
    deferredCommands,
    pendingSends,
    recoveredSendMessages,
    outboxMessages,
    updateOutboxMessage,
    removedOutboxIds,
    setRemovedOutboxIds,
    outboxChipPhase,
    retryOutboxMessage,
    activeProjectKey,
    pendingFileSurfaceIdsByProject,
    setPendingFileSurfaceIdsByProject,
    pendingCodePathsByThreadKey,
    setPendingCodePathsByThreadKey,
    pendingCodePathsByThreadKeyRef,
    codeSurfaceSaveControlRef,
    pendingFileSurfaceIds,
    clearCodePendingForThread,
    handleCodePendingChange,
    handleFilePendingChange,
    configuredPreviewUrls,
    allProjects,
    primaryEnvironmentId,
    activeEnvironmentConnectionPhase,
    composerEnvironment,
    canReferenceLocalFiles,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    showThreadSyncOverlay,
    scrollToEndChipVisible,
    activeEnvironmentUnavailableLabel,
    activeEnvironmentUnavailableState,
    connectionChipShown,
    handleReconnectActiveEnvironment,
    projectGroupingSettings,
    logicalProjectEnvironments,
    hasMultipleEnvironments,
    openPullRequestDialog,
    closePullRequestDialog,
    openOrReuseProjectDraftThread,
    handlePreparedPullRequestThread,
    selectedProviderByThreadId,
    threadProvider,
    lockedProvider,
    serverConfig,
    versionMismatch,
    versionMismatchDismissKey,
    dismissedVersionMismatchKey,
    setDismissedVersionMismatchKey,
    versionMismatchDismissed,
    showVersionMismatchBanner,
    hasMultipleRegisteredEnvironments,
    versionMismatchServerLabel,
    versionMismatchEnvironmentId,
    versionMismatchSelfUpdate,
    systemComposerBannerItems,
    providerStatuses,
    activeSessionProviderDriver,
  };
}
