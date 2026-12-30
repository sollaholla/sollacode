import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { isSingleLoginDriver } from "@t3tools/shared/providerDriver";
import { useCallback, useEffect } from "react";

import { type DraftThreadEnvMode, useComposerDraftStore } from "../../composerDraftStore";
import { isGitInitRequestReady, useGitInitRequestStore } from "../../gitInitRequest";
import { resolveNewDraftStartFromOrigin } from "../../lib/chatThreadActions";
import {
  resolveAppModelSelectionForInstance,
  selectAppModelWithHighEffort,
} from "../../modelSelection";
import { ProviderAccountHistoryPanel } from "../chat/ProviderAccountHistoryPanel";
import { ClaudeAccountsPanel } from "../chat/ProviderAccountSwitcher";
import { useClaudeAccountManagement } from "../chat/useClaudeAccountManagement";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatViewRightPanel } from "./useChatViewRightPanel";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";
import type { ChatViewTurnLifecycleActions } from "./useChatViewTurnLifecycleActions";

export interface UseChatViewProviderAccountActionsOptions {
  readonly sendAutomatedConversationTurn: ChatViewTurnLifecycleActions["sendAutomatedConversationTurn"];
}

/**
 * Coordinates provider/model selection, Claude account management & login
 * lifecycle, assisted git initialization, and draft/server environment mode
 * toggles.
 */
export function useChatViewProviderAccountActions(
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
  rightPanel: ChatViewRightPanel,
  options: UseChatViewProviderAccountActionsOptions,
) {
  const { sendAutomatedConversationTurn } = options;

  const {
    environmentId,
    primaryEnvironment,
    newClaudeAccountLoginRef,
    composerDraftTarget,
    draftThread,
    settings,
    primaryServerSettings,
    setStickyComposerModelSelection,
    navigate,
    setComposerDraftModelSelection,
    setDraftThreadContext,
    composerRef,
    setPendingServerThreadEnvMode,
    setPendingServerThreadBranch,
    sendInFlightRef,
    isServerThread,
    activeThread,
    isLocalDraftThread,
    persistComposerModelDefaults,
    lockedProvider,
    providerStatuses,
    setPendingServerThreadStartFromOriginByThreadId,
  } = threadState;
  const {
    providerUsageModelSelection,
    providerTasks,
    dismissProviderTasks,
    isSendBusy,
    providerAccountSwitch,
    beginProviderAccountSwitch,
    requestProviderAccountSwitch,
    showProviderAccountSwitch,
  } = timelineState;
  const { scheduleComposerFocus, canOverrideServerThreadEnvMode } = rightPanel;

  useEffect(() => {
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [activeThread?.id, setPendingServerThreadBranch, setPendingServerThreadEnvMode]);

  useEffect(() => {
    if (canOverrideServerThreadEnvMode) {
      return;
    }
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [canOverrideServerThreadEnvMode, setPendingServerThreadBranch, setPendingServerThreadEnvMode]);

  const openProviderSettings = useCallback(() => {
    void navigate({ to: "/settings/providers" });
  }, [navigate]);
  const manageProviderAccounts =
    primaryEnvironment?.environmentId === environmentId ? openProviderSettings : undefined;

  const onProviderModelSelect = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      if (!activeThread) return;
      // Look up the configured instance so model normalization and custom
      // model lookup stay scoped to that exact instance. Unknown instance ids
      // are rejected by returning early; the server remains authoritative too.
      const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
      const resolvedDriverKind = entry?.driver ?? null;
      if (
        lockedProvider !== null &&
        resolvedDriverKind !== null &&
        resolvedDriverKind !== lockedProvider
      ) {
        scheduleComposerFocus();
        return;
      }
      if (lockedProvider !== null && activeThread.session?.providerInstanceId) {
        const currentEntry = providerStatuses.find(
          (snapshot) => snapshot.instanceId === activeThread.session?.providerInstanceId,
        );
        if (
          currentEntry?.continuation?.groupKey &&
          entry?.continuation?.groupKey &&
          currentEntry.continuation.groupKey !== entry.continuation.groupKey
        ) {
          scheduleComposerFocus();
          return;
        }
      }
      const resolvedModel = resolveAppModelSelectionForInstance(
        instanceId,
        settings,
        providerStatuses,
        model,
      );
      if (!resolvedModel) {
        scheduleComposerFocus();
        return;
      }
      const currentSelection =
        composerRef.current?.getSendContext().selectedModelSelection ?? activeThread.modelSelection;
      const savedSelection = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)
        ?.modelSelectionByProvider[instanceId];
      const nextModelSelection = selectAppModelWithHighEffort(
        currentSelection,
        {
          instanceId,
          model: resolvedModel,
          ...(savedSelection?.options
            ? { options: savedSelection.options }
            : currentSelection.instanceId === instanceId && currentSelection.options
              ? { options: currentSelection.options }
              : {}),
        },
        providerStatuses,
      );
      const modelChanged =
        activeThread.modelSelection.instanceId !== nextModelSelection.instanceId ||
        activeThread.modelSelection.model !== nextModelSelection.model;
      if (modelChanged && providerTasks.length > 0) {
        // These rows belong to the provider state we are leaving. The task
        // dismissal store revives any genuinely live task as soon as it emits
        // an event newer than this dismissal, while a dead runtime ghost stays
        // gone instead of repopulating every time the user switches models.
        dismissProviderTasks(providerTasks.map((task) => task.taskId));
      }
      setComposerDraftModelSelection(composerDraftTarget, nextModelSelection, {
        replaceOptions: true,
      });
      // Keep the pick in the composer until Apply, Send, or Resume persists
      // it. Saving metadata here hid Apply before the running agent switched.
      if (persistComposerModelDefaults) {
        setStickyComposerModelSelection(nextModelSelection);
      }
      scheduleComposerFocus();
    },
    [
      activeThread,
      composerDraftTarget,
      composerRef,
      dismissProviderTasks,
      persistComposerModelDefaults,
      providerTasks,
      lockedProvider,
      scheduleComposerFocus,
      setComposerDraftModelSelection,
      setStickyComposerModelSelection,
      providerStatuses,
      settings,
    ],
  );

  const {
    updateEnvironmentSettings,
    addingClaudeAccount,
    addedClaudeAccountId,
    addClaudeAccount,
    removeClaudeAccount,
  } = useClaudeAccountManagement({
    environmentId,
    scopeKey: activeThread?.id,
    providerStatuses,
    providerAccountSwitch,
    newClaudeAccountLoginRef,
    beginProviderAccountSwitch,
    onAccountAddedAndSignedIn: onProviderModelSelect,
    activeModel: providerUsageModelSelection?.model ?? null,
  });

  /**
   * Claude's account list for the paused card and the usage card: the same
   * panel the composer's account button opens, with that place's own way of
   * using the picked account.
   */
  const renderClaudeAccounts = useCallback(
    (renderOptions: {
      readonly activeInstanceId: ProviderInstanceId | null;
      readonly activeModel: string | null;
      readonly reauthInstanceId?: ProviderInstanceId;
      readonly onUseAccount: (instanceId: ProviderInstanceId, model: string) => void;
      readonly onSwitchUser: typeof requestProviderAccountSwitch;
      readonly close: () => void;
    }) => (
      <ClaudeAccountsPanel
        providers={providerStatuses}
        activeInstanceId={renderOptions.activeInstanceId}
        activeSwitch={providerAccountSwitch}
        environmentId={environmentId}
        {...(renderOptions.activeModel ? { activeModel: renderOptions.activeModel } : {})}
        {...(renderOptions.reauthInstanceId
          ? { reauthInstanceId: renderOptions.reauthInstanceId }
          : {})}
        onUseAccount={renderOptions.onUseAccount}
        onSwitchUser={renderOptions.onSwitchUser}
        onSignInAccount={(instanceId) => void beginProviderAccountSwitch(instanceId)}
        onAddAccount={addClaudeAccount}
        addingAccount={addingClaudeAccount}
        onRemoveAccount={removeClaudeAccount}
        onManageAccounts={
          primaryEnvironment?.environmentId === environmentId ? manageProviderAccounts : undefined
        }
        onShowAccountSwitch={showProviderAccountSwitch}
        close={renderOptions.close}
      />
    ),
    [
      addClaudeAccount,
      addingClaudeAccount,
      beginProviderAccountSwitch,
      environmentId,
      manageProviderAccounts,
      primaryEnvironment?.environmentId,
      providerAccountSwitch,
      providerStatuses,
      removeClaudeAccount,
      showProviderAccountSwitch,
    ],
  );
  /** The account list behind a usage chip, whichever provider the chip is for. */
  const renderUsageAccounts = useCallback(
    (provider: ServerProvider, close: () => void) =>
      isSingleLoginDriver(provider.driver) ? (
        <ProviderAccountHistoryPanel
          provider={provider}
          environmentId={environmentId}
          activeSwitch={providerAccountSwitch}
          onSwitchUser={requestProviderAccountSwitch}
          onShowAccountSwitch={showProviderAccountSwitch}
          close={close}
        />
      ) : (
        renderClaudeAccounts({
          activeInstanceId: providerUsageModelSelection?.instanceId ?? null,
          activeModel: providerUsageModelSelection?.model ?? null,
          reauthInstanceId: provider.instanceId,
          onUseAccount: onProviderModelSelect,
          onSwitchUser: requestProviderAccountSwitch,
          close,
        })
      ),
    [
      environmentId,
      onProviderModelSelect,
      providerAccountSwitch,
      providerUsageModelSelection,
      renderClaudeAccounts,
      requestProviderAccountSwitch,
      showProviderAccountSwitch,
    ],
  );

  // Assisted "Initialize Git" is raised from the chat header, which cannot send
  // a turn itself. It queues the prompt plus the provider the user picked; this
  // applies that provider, then sends once the composer reports it as active.
  // Two passes are required — the send reads the composer's live context, which
  // still holds the previous selection during the render that changes it.
  const gitInitRequest = useGitInitRequestStore((state) => state.request);
  const clearGitInitRequest = useGitInitRequestStore((state) => state.clearRequest);
  useEffect(() => {
    if (gitInitRequest === null) return;
    if (!activeThread || !isServerThread) return;

    const sendCtx = composerRef.current?.getSendContext();
    if (
      !isGitInitRequestReady({
        request: gitInitRequest,
        activeInstanceId: sendCtx?.selectedModelSelection?.instanceId ?? null,
        activeModel: sendCtx?.selectedModelSelection?.model ?? null,
      })
    ) {
      onProviderModelSelect(gitInitRequest.instanceId, gitInitRequest.model);
      return;
    }
    if (sendInFlightRef.current || isSendBusy) return;

    const prompt = gitInitRequest.prompt;
    clearGitInitRequest();
    void sendAutomatedConversationTurn(prompt, { preserveExactText: true }).catch(
      (error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not start repository setup",
            description: error instanceof Error ? error.message : "The turn could not be started.",
          }),
        );
      },
    );
  }, [
    activeThread,
    clearGitInitRequest,
    composerRef,
    gitInitRequest,
    isSendBusy,
    isServerThread,
    onProviderModelSelect,
    sendAutomatedConversationTurn,
    sendInFlightRef,
  ]);

  const onEnvModeChange = useCallback(
    (mode: DraftThreadEnvMode) => {
      if (canOverrideServerThreadEnvMode) {
        setPendingServerThreadEnvMode(mode);
        scheduleComposerFocus();
        return;
      }
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, {
          envMode: mode,
          startFromOrigin: resolveNewDraftStartFromOrigin({
            envMode: mode,
            newWorktreesStartFromOrigin: primaryServerSettings.newWorktreesStartFromOrigin,
          }),
          ...(mode === "worktree" && draftThread?.worktreePath ? { worktreePath: null } : {}),
        });
      }
      scheduleComposerFocus();
    },
    [
      canOverrideServerThreadEnvMode,
      composerDraftTarget,
      draftThread?.worktreePath,
      isLocalDraftThread,
      primaryServerSettings.newWorktreesStartFromOrigin,
      setPendingServerThreadEnvMode,
      scheduleComposerFocus,
      setDraftThreadContext,
    ],
  );

  const onStartFromOriginChange = (nextStartFromOrigin: boolean) => {
    if (canOverrideServerThreadEnvMode && activeThread) {
      setPendingServerThreadStartFromOriginByThreadId((current) =>
        current[activeThread.id] === nextStartFromOrigin
          ? current
          : { ...current, [activeThread.id]: nextStartFromOrigin },
      );
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        startFromOrigin: nextStartFromOrigin,
      });
    }
  };

  return {
    updateEnvironmentSettings,
    addingClaudeAccount,
    addedClaudeAccountId,
    addClaudeAccount,
    removeClaudeAccount,
    manageProviderAccounts,
    onProviderModelSelect,
    renderClaudeAccounts,
    renderUsageAccounts,
    gitInitRequest,
    clearGitInitRequest,
    onEnvModeChange,
    onStartFromOriginChange,
  };
}
