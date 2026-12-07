import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";

import { type DraftThreadEnvMode, useComposerDraftStore } from "../../composerDraftStore";
import { isGitInitRequestReady, useGitInitRequestStore } from "../../gitInitRequest";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { resolveNewDraftStartFromOrigin } from "../../lib/chatThreadActions";
import {
  resolveAppModelSelectionForInstance,
  selectAppModelWithHighEffort,
} from "../../modelSelection";
import { nextClaudeAccountInstance } from "../../providerInstances";
import { ClaudeAccountsPanel } from "../chat/ProviderAccountSwitcher";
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
    clearProviderAccountSwitchState,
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

  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const persistAddClaudeAccount = useAtomCommand(
    serverEnvironment.updateSettings,
    "add Claude account",
  );
  const [addedClaudeAccountId, setAddedClaudeAccountId] = useState<ProviderInstanceId | null>(null);
  useEffect(() => {
    setAddedClaudeAccountId(null);
    newClaudeAccountLoginRef.current = null;
  }, [environmentId, newClaudeAccountLoginRef]);

  const addClaudeAccount = useCallback(() => {
    if (addedClaudeAccountId !== null) return;
    const { instanceId, config } = nextClaudeAccountInstance([
      ...Object.keys(settings.providerInstances ?? {}),
      ...providerStatuses.map((provider) => provider.instanceId),
    ]);
    setAddedClaudeAccountId(instanceId);
    void persistAddClaudeAccount({
      environmentId,
      input: {
        patch: {
          providerInstances: { ...settings.providerInstances, [instanceId]: config },
        },
      },
    }).then((result) => {
      if (result._tag !== "Success") {
        setAddedClaudeAccountId((current) => (current === instanceId ? null : current));
      }
    });
  }, [
    addedClaudeAccountId,
    environmentId,
    persistAddClaudeAccount,
    providerStatuses,
    settings.providerInstances,
  ]);
  // Login needs the server to have built the new instance first.
  useEffect(() => {
    if (addedClaudeAccountId === null) {
      return;
    }
    if (providerStatuses.some((provider) => provider.instanceId === addedClaudeAccountId)) {
      setAddedClaudeAccountId(null);
      newClaudeAccountLoginRef.current = {
        environmentId,
        instanceId: addedClaudeAccountId,
      };
      void beginProviderAccountSwitch(addedClaudeAccountId);
      return;
    }
    const timeoutId = window.setTimeout(() => {
      setAddedClaudeAccountId((current) => (current === addedClaudeAccountId ? null : current));
    }, 15_000);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    addedClaudeAccountId,
    beginProviderAccountSwitch,
    environmentId,
    newClaudeAccountLoginRef,
    providerStatuses,
  ]);

  const removeClaudeAccount = useCallback(
    (instanceId: ProviderInstanceId) => {
      if (instanceId === "claudeAgent" || !settings.providerInstances?.[instanceId]) return;
      const { [instanceId]: _removed, ...rest } = settings.providerInstances;
      updateEnvironmentSettings({ providerInstances: rest });
    },
    [settings.providerInstances, updateEnvironmentSettings],
  );
  const manageProviderAccounts = useCallback(() => {
    void navigate({ to: "/settings/providers" });
  }, [navigate]);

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

  /**
   * Claude's account list for the paused card and the usage card: the same
   * panel the composer's account button opens, with that place's own way of
   * using the picked account.
   */
  const renderClaudeAccounts = useCallback(
    (renderOptions: {
      readonly activeInstanceId: ProviderInstanceId | null;
      readonly activeModel: string | null;
      readonly onUseAccount: (instanceId: ProviderInstanceId, model: string) => void;
      readonly onSwitchUser: (instanceId: ProviderInstanceId) => void;
      readonly close: () => void;
    }) => (
      <ClaudeAccountsPanel
        providers={providerStatuses}
        activeInstanceId={renderOptions.activeInstanceId}
        activeSwitch={providerAccountSwitch}
        environmentId={environmentId}
        {...(renderOptions.activeModel ? { activeModel: renderOptions.activeModel } : {})}
        onUseAccount={renderOptions.onUseAccount}
        onSwitchUser={renderOptions.onSwitchUser}
        onSignInAccount={(instanceId) => void beginProviderAccountSwitch(instanceId)}
        onAddAccount={addClaudeAccount}
        onRemoveAccount={removeClaudeAccount}
        onManageAccounts={manageProviderAccounts}
        onShowAccountSwitch={showProviderAccountSwitch}
        close={renderOptions.close}
      />
    ),
    [
      addClaudeAccount,
      beginProviderAccountSwitch,
      environmentId,
      manageProviderAccounts,
      providerAccountSwitch,
      providerStatuses,
      removeClaudeAccount,
      showProviderAccountSwitch,
    ],
  );
  const renderUsageClaudeAccounts = useCallback(
    (_provider: ServerProvider, close: () => void) =>
      renderClaudeAccounts({
        activeInstanceId: providerUsageModelSelection?.instanceId ?? null,
        activeModel: providerUsageModelSelection?.model ?? null,
        onUseAccount: onProviderModelSelect,
        onSwitchUser: requestProviderAccountSwitch,
        close,
      }),
    [
      onProviderModelSelect,
      providerUsageModelSelection,
      renderClaudeAccounts,
      requestProviderAccountSwitch,
    ],
  );
  // The first sign-in of an account added from the composer decides what
  // happens to it: signed in, this chat uses it; cancelled, it was never
  // wanted and leaves the list. A failure keeps it so "Try again" still works.
  useEffect(() => {
    const pendingLogin = newClaudeAccountLoginRef.current;
    if (
      pendingLogin === null ||
      pendingLogin.environmentId !== environmentId ||
      providerAccountSwitch?.instanceId !== pendingLogin.instanceId
    ) {
      return;
    }
    const { instanceId } = pendingLogin;
    if (providerAccountSwitch.status === "cancelled") {
      newClaudeAccountLoginRef.current = null;
      removeClaudeAccount(instanceId);
      // Its panel would only describe a login that no longer exists.
      clearProviderAccountSwitchState(providerAccountSwitch.id);
      return;
    }
    if (providerAccountSwitch.status !== "succeeded") return;
    const account = providerStatuses.find((provider) => provider.instanceId === instanceId);
    if (account === undefined || account.models.length === 0) return;
    newClaudeAccountLoginRef.current = null;
    const wanted = providerUsageModelSelection?.model;
    const model =
      account.models.find((candidate) => candidate.slug === wanted)?.slug ??
      account.models.find((candidate) => candidate.isDefault === true)?.slug ??
      account.models[0]?.slug;
    if (model !== undefined) onProviderModelSelect(instanceId, model);
  }, [
    clearProviderAccountSwitchState,
    environmentId,
    newClaudeAccountLoginRef,
    onProviderModelSelect,
    providerAccountSwitch,
    providerStatuses,
    providerUsageModelSelection?.model,
    removeClaudeAccount,
  ]);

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
    addedClaudeAccountId,
    setAddedClaudeAccountId,
    addClaudeAccount,
    removeClaudeAccount,
    manageProviderAccounts,
    onProviderModelSelect,
    renderClaudeAccounts,
    renderUsageClaudeAccounts,
    gitInitRequest,
    clearGitInitRequest,
    onEnvModeChange,
    onStartFromOriginChange,
  };
}
