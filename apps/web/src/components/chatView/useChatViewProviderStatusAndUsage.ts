import { sharedProviderSelection } from "@t3tools/shared/serverSettings";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import {
  type EnvironmentId,
  type ModelSelection,
  ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { collectThreadFileReferencesByTurnId } from "@t3tools/client-runtime/state/turn-file-references";
import { useAtomValue } from "@effect/atom-react";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";

import { isAutoResumePendingWork } from "../../agentMode";
import { shortcutLabelForCommand } from "../../keybindings";
import { resolveAppModelSelectionForInstance } from "../../modelSelection";
import { formatProviderDriverKindLabel, resolveSelectableProvider } from "../../providerModels";
import { useRightPanelStore } from "../../rightPanelStore";
import { isSideChatActivelyWorking, sideChatParentActivityKey } from "../../sideChat";
import { useEnvironmentQuery } from "../../state/query";
import {
  primaryServerAvailableEditorsAtom,
  primaryServerKeybindingsAtom,
} from "../../state/server";
import { vcsEnvironment } from "../../state/vcs";
import { chatActionErrorMessage } from "../chat/chatViewHelpers";
import {
  getProviderStatusBannerKey,
  shouldShowProviderStatusBanner,
} from "../chat/ProviderStatusBanner";
import { deriveProviderUsageReports } from "../chat/ProviderUsageBar";
import { useChatProviderAccountSwitch } from "../chat/useChatProviderAccountSwitch";
import { type SideChatTabStatus } from "../RightPanelTabs";
import type { ChatViewThreadState } from "./useChatViewThreadState";

/**
 * Derives provider selection, usage refresh/reset handlers, account-switch
 * state, provider status banners, git status & workspace paths, shortcut
 * labels, and diff/environment toggle actions for ChatView.
 */
export function useChatViewProviderStatusAndUsage(threadState: ChatViewThreadState) {
  const {
    environmentId,
    onDiffPanelOpen,
    draftId,
    refreshServerProviders,
    consumeProviderUsageReset,
    newClaudeAccountLoginRef,
    requestProviderAccountSwitchRef,
    providerUsageRefreshRpcRef,
    providerUsageRefreshCoordinatorRef,
    recordProviderUsage,
    settings,
    composerDraftModelState,
    setDraftThreadContext,
    shouldUsePlanSidebarSheet,
    terminalUiLaunchContext,
    terminalUiState,
    terminalMainSurfaceActive,
    isServerThread,
    activeThread,
    activeThreadId,
    activeThreadRef,
    startupResumePendingByThreadKey,
    sideChatChildShells,
    secondaryRightPanelSurface,
    diffOpen,
    activeProject,
    logicalProjectEnvironments,
    selectedProviderByThreadId,
    threadProvider,
    lockedProvider,
    providerStatuses,
  } = threadState;

  const sideChatStatusByThreadId = useMemo(() => {
    const statusByThreadId = new Map<string, SideChatTabStatus>();
    for (const thread of sideChatChildShells) {
      const instanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
      const provider = providerStatuses.find((entry) => entry.instanceId === instanceId) ?? null;
      const persistedProviderName = thread.session?.providerName?.trim() || null;
      statusByThreadId.set(thread.id, {
        hasConversation: thread.latestUserMessageAt !== null,
        pinnedAt: thread.pinnedAt ?? null,
        ...(thread.previousTitles && thread.previousTitles.length > 0
          ? { previousTitles: thread.previousTitles }
          : {}),
        isWorking:
          isSideChatActivelyWorking(thread) ||
          // Server-reported queued work (continuations, resumes) counts as
          // working; the local marker only bridges dispatch on older servers.
          isAutoResumePendingWork(thread.pendingWork) ||
          startupResumePendingByThreadKey[
            sideChatParentActivityKey(thread.environmentId, thread.id)
          ] !== undefined,
        provider: provider
          ? {
              driverKind: provider.driver,
              displayName: provider.displayName ?? String(provider.driver),
              ...(provider.accentColor !== undefined ? { accentColor: provider.accentColor } : {}),
            }
          : persistedProviderName === null
            ? null
            : {
                driverKind: ProviderDriverKind.make(persistedProviderName),
                displayName: persistedProviderName,
              },
      });
    }
    return statusByThreadId;
  }, [providerStatuses, sideChatChildShells, startupResumePendingByThreadKey]);

  useLayoutEffect(() => {
    providerUsageRefreshRpcRef.current = async (instanceId) => {
      const result = await refreshServerProviders({
        environmentId,
        input: { instanceId },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          console.warn("Failed to refresh provider usage", {
            operation: "refresh-provider-usage",
            environmentId,
            providerInstanceId: instanceId,
            error: chatActionErrorMessage(squashAtomCommandFailure(result)),
          });
        }
        throw new Error("Provider usage refresh failed.");
      }
      for (const report of Object.values(
        deriveProviderUsageReports(result.value.providers, [], environmentId),
      )) {
        recordProviderUsage(report);
      }
    };
  }, [environmentId, providerUsageRefreshRpcRef, recordProviderUsage, refreshServerProviders]);

  const refreshProviderUsage = useCallback(
    async (provider: ServerProvider) => {
      const request = providerUsageRefreshCoordinatorRef.current.request(provider);
      if (request === null) {
        throw new Error("Sign in to this enabled provider before refreshing usage.");
      }
      await request;
    },
    [providerUsageRefreshCoordinatorRef],
  );

  const redeemProviderUsageReset = useCallback(
    async (provider: ServerProvider, creditId: string | undefined, idempotencyKey: string) => {
      const result = await consumeProviderUsageReset({
        environmentId,
        input: {
          instanceId: provider.instanceId,
          idempotencyKey,
          ...(creditId ? { creditId } : {}),
        },
      });
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
      for (const report of Object.values(
        deriveProviderUsageReports(result.value.providers, [], environmentId),
      )) {
        recordProviderUsage(report);
      }
      return result.value.outcome;
    },
    [consumeProviderUsageReset, environmentId, recordProviderUsage],
  );

  const unlockedSelectedProvider = resolveSelectableProvider(
    providerStatuses,
    selectedProviderByThreadId ?? threadProvider,
  );
  const selectedProvider: ProviderDriverKind = lockedProvider ?? unlockedSelectedProvider;
  // Claude and Codex pass an answer's text through to the model; other
  // providers match answers to option labels, which an added note would break.
  const askFewerQuestionsAvailable =
    selectedProvider === "claudeAgent" || selectedProvider === "codex";
  // Prefer an instance-id match so a custom provider instance surfaces its
  // own model and usage instead of collapsing into the default driver bucket.
  const selectedProviderInstanceId =
    providerStatuses.find((status) => status.instanceId === selectedProviderByThreadId)
      ?.instanceId ?? null;
  const assignedId =
    selectedProviderInstanceId ??
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId;
  const shared = useMemo(
    () =>
      assignedId ? sharedProviderSelection(settings, assignedId, providerStatuses) : undefined,
    [assignedId, settings, providerStatuses],
  );
  const activeProviderInstanceId =
    shared?.instanceId ??
    selectedProviderInstanceId ??
    activeThread?.session?.providerInstanceId ??
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const providerUsageModelSelection = useMemo<ModelSelection | null>(() => {
    if (shared) return shared;
    const instanceId =
      activeProviderInstanceId ??
      settings.textGenerationModelSelection?.instanceId ??
      defaultInstanceIdForDriver(selectedProvider);
    const candidates = [
      composerDraftModelState.modelSelectionByProvider[instanceId],
      activeThread?.modelSelection,
      activeProject?.defaultModelSelection,
      settings.textGenerationModelSelection,
    ];
    const candidate = candidates.find((selection) => selection?.instanceId === instanceId) ?? null;
    const model = resolveAppModelSelectionForInstance(
      instanceId,
      settings,
      providerStatuses,
      candidate?.model ?? null,
    );
    return model ? { instanceId, model } : null;
  }, [
    activeProject?.defaultModelSelection,
    activeProviderInstanceId,
    activeThread?.modelSelection,
    composerDraftModelState.modelSelectionByProvider,
    shared,
    providerStatuses,
    selectedProvider,
    settings,
  ]);

  const requestedProviderInstanceId =
    shared?.instanceId ?? activeThread?.modelSelection.instanceId ?? null;
  const deliveryInstanceId = activeThread?.session?.providerInstanceId ?? activeProviderInstanceId;
  const deliveryProvider = useMemo(() => {
    const provider = providerStatuses.find((status) => status.instanceId === deliveryInstanceId);
    const driver = provider?.driver ?? selectedProvider;
    // While a provider switch is being applied the live session still belongs
    // to the old provider, so the thread's own selection — not the session —
    // names the one the queued send is starting.
    const requested = providerStatuses.find(
      (status) => status.instanceId === requestedProviderInstanceId,
    );
    const requestedDriver = requested?.driver ?? driver;
    const providerSupportsDeliveryReceipts = (driverKind: string | undefined) =>
      driverKind === "codex" ||
      driverKind === "claudeAgent" ||
      driverKind === "grok" ||
      driverKind === "opencode" ||
      driverKind === "antigravity";
    return {
      name: redactSensitiveTextInline(
        provider?.displayName?.trim() || formatProviderDriverKindLabel(driver),
      ),
      requestedName: redactSensitiveTextInline(
        requested?.displayName?.trim() || formatProviderDriverKindLabel(requestedDriver),
      ),
      requestedInstanceId: requestedProviderInstanceId,
      receiptsExpected: providerSupportsDeliveryReceipts(driver),
      requestedReceiptsExpected: providerSupportsDeliveryReceipts(requestedDriver),
      resolveByInstanceId: (instanceId: string | null | undefined) => {
        if (!instanceId) return null;
        const match = providerStatuses.find((status) => status.instanceId === instanceId);
        if (!match) return null;
        return {
          name: redactSensitiveTextInline(
            match.displayName?.trim() || formatProviderDriverKindLabel(match.driver),
          ),
          receiptsExpected: providerSupportsDeliveryReceipts(match.driver),
        };
      },
    };
  }, [deliveryInstanceId, providerStatuses, requestedProviderInstanceId, selectedProvider]);

  const gitCwd = activeProject
    ? projectScriptCwd({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThread?.worktreePath ?? null,
      })
    : null;
  const gitStatusCwd = activeThread?.worktreePath ?? gitCwd;
  const gitStatusQuery = useEnvironmentQuery(
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        }),
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors = useAtomValue(primaryServerAvailableEditorsAtom);
  const activeProviderStatus = useMemo(() => {
    if (activeProviderInstanceId) {
      return (
        providerStatuses.find((status) => status.instanceId === activeProviderInstanceId) ?? null
      );
    }
    const defaultInstanceId = defaultInstanceIdForDriver(selectedProvider);
    return providerStatuses.find((status) => status.instanceId === defaultInstanceId) ?? null;
  }, [activeProviderInstanceId, providerStatuses, selectedProvider]);
  const {
    providerAccountSwitch,
    providerAccountSwitchCancelling,
    providerAccountSwitchHidden,
    providerAccountSwitchSubmittingCode,
    pendingProviderAccountAction,
    providerAuthOpensHere,
    beginProviderAccountSwitch,
    requestProviderAccountSwitch,
    confirmProviderAccountSwitch,
    clearPendingProviderAccountSwitch,
    dismissProviderAccountSwitch,
    retryProviderAccountSwitch,
    showProviderAccountSwitch,
    cancelActiveProviderAccountSwitch,
    submitActiveProviderAuthenticationCode,
    openProviderAuthenticationLink,
    openProviderAuthenticationLinkHere,
  } = useChatProviderAccountSwitch({
    environmentId,
    providerStatuses,
    activeProviderStatus,
    newClaudeAccountLoginRef,
  });
  useLayoutEffect(() => {
    requestProviderAccountSwitchRef.current = requestProviderAccountSwitch;
  }, [requestProviderAccountSwitch, requestProviderAccountSwitchRef]);

  const providerStatusBannerKey = getProviderStatusBannerKey(activeProviderStatus);
  const providerStatusScopeKey = activeProviderStatus
    ? `${environmentId}:${activeProviderStatus.instanceId}`
    : null;
  const [dismissedProviderBannerByScope, setDismissedProviderBannerByScope] = useState<
    Readonly<Record<string, string>>
  >(() => ({}));
  useEffect(() => {
    if (!providerStatusScopeKey || providerStatusBannerKey !== null) return;
    setDismissedProviderBannerByScope((current) => {
      if (!(providerStatusScopeKey in current)) return current;
      const { [providerStatusScopeKey]: _cleared, ...rest } = current;
      return rest;
    });
  }, [providerStatusBannerKey, providerStatusScopeKey]);
  const dismissedProviderStatusBannerKey = providerStatusScopeKey
    ? (dismissedProviderBannerByScope[providerStatusScopeKey] ?? null)
    : null;
  const visibleProviderStatus = shouldShowProviderStatusBanner(
    activeProviderStatus,
    dismissedProviderStatusBannerKey,
  )
    ? activeProviderStatus
    : null;
  // ProviderStatusBanner overlays the top of the timeline (`absolute top-0`),
  // whereas ThreadErrorBanner sits in normal flow above the scroll container
  // and still benefits from the smooth top scroll fade underneath it.
  const hasOverlayTimelineTopBanner = visibleProviderStatus !== null;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;
  const turnFileReferences = useMemo(
    () =>
      collectThreadFileReferencesByTurnId({
        messages: activeThread?.messages ?? [],
        activities: activeThread?.activities ?? [],
        ...(activeWorkspaceRoot ? { cwd: activeWorkspaceRoot } : {}),
      }),
    [activeThread?.messages, activeThread?.activities, activeWorkspaceRoot],
  );
  const activeTerminalLaunchContext =
    terminalUiLaunchContext?.threadId === activeThreadId ? terminalUiLaunchContext : null;
  // Default true while loading to avoid toolbar flicker.
  const isGitRepo = gitStatusQuery.data?.isRepo ?? true;
  const showComposerContextStrip = isGitRepo && activeProject !== null;
  const initialDiffPanelGitScope =
    gitStatusQuery.data?.hasWorkingTreeChanges === true
      ? ("unstaged" as const)
      : ("branch" as const);
  const diffPanelGitStatusResolutionKey = gitStatusQuery.data ? "resolved" : "pending";
  const terminalShortcutLabelOptions = useMemo(
    () => ({
      context: {
        terminalFocus: true,
        terminalOpen: terminalMainSurfaceActive,
      },
    }),
    [terminalMainSurfaceActive],
  );
  const splitTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.split", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const splitTerminalVerticalShortcutLabel = useMemo(
    () =>
      shortcutLabelForCommand(keybindings, "terminal.splitVertical", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const newTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.new", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const closeTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.close", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const onToggleDiff = useCallback(() => {
    if (!isServerThread) {
      return;
    }
    if (!diffOpen) {
      onDiffPanelOpen?.();
    }
    if (activeThreadRef) {
      if (shouldUsePlanSidebarSheet && secondaryRightPanelSurface?.kind === "diff") {
        useRightPanelStore
          .getState()
          .activateSurface(activeThreadRef, secondaryRightPanelSurface.id);
      } else {
        useRightPanelStore.getState().toggle(activeThreadRef, "diff");
      }
    }
  }, [
    activeThreadRef,
    diffOpen,
    isServerThread,
    onDiffPanelOpen,
    secondaryRightPanelSurface,
    shouldUsePlanSidebarSheet,
  ]);

  const envLocked = Boolean(
    activeThread &&
    (activeThread.messages.length > 0 ||
      (activeThread.session !== null && activeThread.session.status !== "stopped")),
  );

  // Handle environment change for draft threads.  When the user picks a
  // different environment we update the draft context to point at the physical
  // project in that environment while keeping the same logical project.
  const onEnvironmentChange = useCallback(
    (nextEnvironmentId: EnvironmentId) => {
      if (envLocked || !draftId) return;
      const target = logicalProjectEnvironments.find(
        (env) => env.environmentId === nextEnvironmentId,
      );
      if (!target) return;
      setDraftThreadContext(draftId, {
        projectRef: scopeProjectRef(target.environmentId, target.projectId),
      });
    },
    [draftId, envLocked, logicalProjectEnvironments, setDraftThreadContext],
  );

  const activeTerminalGroup =
    terminalUiState.terminalGroups.find(
      (group) => group.id === terminalUiState.activeTerminalGroupId,
    ) ??
    terminalUiState.terminalGroups.find((group) =>
      group.terminalIds.includes(terminalUiState.activeTerminalId),
    ) ??
    null;

  return {
    sideChatStatusByThreadId,
    refreshProviderUsage,
    redeemProviderUsageReset,
    unlockedSelectedProvider,
    selectedProvider,
    askFewerQuestionsAvailable,
    selectedProviderInstanceId,
    activeProviderInstanceId,
    providerUsageModelSelection,
    requestedProviderInstanceId,
    deliveryProvider,
    gitCwd,
    gitStatusCwd,
    gitStatusQuery,
    keybindings,
    availableEditors,
    activeProviderStatus,
    providerAccountSwitch,
    providerAccountSwitchCancelling,
    providerAccountSwitchHidden,
    providerAccountSwitchSubmittingCode,
    pendingProviderAccountAction,
    providerAuthOpensHere,
    beginProviderAccountSwitch,
    requestProviderAccountSwitch,
    confirmProviderAccountSwitch,
    clearPendingProviderAccountSwitch,
    dismissProviderAccountSwitch,
    retryProviderAccountSwitch,
    showProviderAccountSwitch,
    cancelActiveProviderAccountSwitch,
    submitActiveProviderAuthenticationCode,
    openProviderAuthenticationLink,
    openProviderAuthenticationLinkHere,
    providerStatusBannerKey,
    providerStatusScopeKey,
    dismissedProviderBannerByScope,
    setDismissedProviderBannerByScope,
    dismissedProviderStatusBannerKey,
    visibleProviderStatus,
    hasOverlayTimelineTopBanner,
    activeProjectCwd,
    activeThreadWorktreePath,
    activeWorkspaceRoot,
    turnFileReferences,
    activeTerminalLaunchContext,
    isGitRepo,
    showComposerContextStrip,
    initialDiffPanelGitScope,
    diffPanelGitStatusResolutionKey,
    terminalShortcutLabelOptions,
    splitTerminalShortcutLabel,
    splitTerminalVerticalShortcutLabel,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
    onToggleDiff,
    envLocked,
    onEnvironmentChange,
    activeTerminalGroup,
  };
}
