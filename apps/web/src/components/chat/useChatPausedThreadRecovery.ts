import {
  MessageId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationThreadActivity,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  classifyThreadPause,
  describeThreadPause,
  findUsageLockedSwitchTargets,
  isUsageLockedPauseReason,
  otherThreadsPausedOn,
} from "@t3tools/client-runtime/state/thread-activity";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import type { DraftId } from "../../composerDraftStore";
import {
  resolveAppModelSelectionForInstance,
  selectAppModelWithHighEffort,
} from "../../modelSelection";
import { useProviderUsageStore } from "../../providerUsageStore";
import { readThreadShells, useThreadShellsWhen } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Thread } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { deriveProviderUsageSummaries, providerUsageName } from "./ProviderUsageBar";
import type { UsageLockedThreadChoice } from "./SwitchUsageLockedThreadsDialog";
import {
  formatThreadPauseReset,
  pauseAccountChoices,
  pauseModelChoices,
  pauseResetAt,
  type ThreadPauseAccountChoice,
  type ThreadPauseModelChoice,
} from "./threadPauseChoices";

export type PendingUsageLockedChoice = UsageLockedThreadChoice & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targetSelection: ModelSelection;
};

export interface PendingUsageLockedSwitchState {
  readonly targetModelName: string;
  readonly threads: ReadonlyArray<PendingUsageLockedChoice>;
  readonly mode: "before-switch" | "after-switch";
  readonly applyThisChat?: () => void;
}

export interface UseChatUsageLockedBulkResumeInput {
  readonly environmentId: EnvironmentId;
  readonly activeThreadKey: string | null;
  readonly activeServerThread: Thread | null;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly setComposerDraftModelSelection: (
    target: ScopedThreadRef | DraftId,
    selection: ModelSelection,
    options?: { readonly replaceOptions?: boolean },
  ) => void;
}

/**
 * Coordinates cross-thread usage-locked switch candidate discovery and queued
 * server-side bulk thread resumption.
 */
export function useChatUsageLockedBulkResume(input: UseChatUsageLockedBulkResumeInput) {
  const {
    environmentId,
    activeThreadKey,
    activeServerThread,
    providerStatuses,
    setComposerDraftModelSelection,
  } = input;

  const resumePausedThreadsOnServer = useAtomCommand(orchestrationEnvironment.resumePausedThreads, {
    reportFailure: false,
  });
  const stopResumingThreads = useAtomCommand(orchestrationEnvironment.stopResumingThreads, {
    reportFailure: false,
  });
  const allServerConfigs = useAtomValue(environmentServerConfigsAtom);

  const [pendingUsageLockedSwitch, setPendingUsageLockedSwitch] =
    useState<PendingUsageLockedSwitchState | null>(null);

  useEffect(() => {
    setPendingUsageLockedSwitch(null);
  }, [activeThreadKey]);

  const describeModelSelectionName = useCallback(
    (selection: ModelSelection) => {
      const provider = providerStatuses.find((entry) => entry.instanceId === selection.instanceId);
      return (
        provider?.models.find((entry) => entry.slug === selection.model)?.name ?? selection.model
      );
    },
    [providerStatuses],
  );

  const findUsageLockedSwitchCandidates = useCallback(
    (
      sourceThread:
        | {
            readonly id: ThreadId;
            readonly modelSelection: ModelSelection;
            readonly session?:
              | {
                  readonly providerInstanceId?: string | null | undefined;
                }
              | null
              | undefined;
          }
        | null
        | undefined,
      nextSelection: ModelSelection,
      excludeKeys?: ReadonlySet<string>,
    ): ReadonlyArray<PendingUsageLockedChoice> => {
      if (!sourceThread) return [];
      const sourceInstanceId =
        sourceThread.session?.providerInstanceId ?? sourceThread.modelSelection.instanceId;
      const targets = findUsageLockedSwitchTargets({
        sourceEnvironmentId: environmentId,
        excludeThreadId: sourceThread.id,
        preferredInstanceId: sourceInstanceId,
        targetSelection: nextSelection,
        threads: readThreadShells(),
        configsByEnvironment: allServerConfigs,
        ...(excludeKeys ? { excludeKeys } : {}),
      });
      return targets.map((target) => {
        const envProviders =
          allServerConfigs.get(target.environmentId)?.providers ?? providerStatuses;
        const instanceId =
          target.thread.session?.providerInstanceId ?? target.thread.modelSelection.instanceId;
        const provider = envProviders.find((entry) => entry.instanceId === instanceId);
        const providerLabel = provider ? providerUsageName(provider) : String(instanceId);
        const modelLabel =
          provider?.models.find((entry) => entry.slug === target.thread.modelSelection.model)
            ?.name ?? target.thread.modelSelection.model;
        const baseLabel = `${providerLabel} · ${modelLabel}`;
        return {
          id: `${target.environmentId}:${target.thread.id}`,
          environmentId: target.environmentId,
          threadId: target.thread.id,
          targetSelection: target.targetSelection,
          title: target.thread.title,
          currentModelLabel: target.environmentLabel
            ? `${target.environmentLabel} · ${baseLabel}`
            : baseLabel,
        };
      });
    },
    [allServerConfigs, environmentId, providerStatuses],
  );

  const resumeOthersBehindThisChat = useCallback(
    async (threadIds: ReadonlyArray<ThreadId>, modelSelection?: ModelSelection) => {
      if (threadIds.length === 0 || !activeServerThread) return;
      if (modelSelection !== undefined) {
        for (const threadId of threadIds) {
          setComposerDraftModelSelection({ environmentId, threadId }, modelSelection, {
            replaceOptions: true,
          });
        }
      }
      const result = await resumePausedThreadsOnServer({
        environmentId,
        input: {
          threadIds: [...threadIds],
          afterThreadId: activeServerThread.id,
          ...(modelSelection === undefined ? {} : { modelSelection }),
        },
      });
      if (result._tag === "Failure") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              modelSelection === undefined
                ? "The other chats did not resume"
                : "The other chats did not switch",
            description: "This chat is continuing. Open the others to update them.",
          }),
        );
        return;
      }
      const switching = modelSelection !== undefined;
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title:
            threadIds.length === 1
              ? switching
                ? "1 other chat switches next"
                : "1 other chat resumes next"
              : switching
                ? `${threadIds.length} other chats switch next`
                : `${threadIds.length} other chats resume next`,
          description: "One at a time, once this chat replies.",
          actionProps: {
            children: "Stop",
            onClick: () => void stopResumingThreads({ environmentId, input: {} }),
          },
        }),
      );
    },
    [
      activeServerThread,
      environmentId,
      resumePausedThreadsOnServer,
      setComposerDraftModelSelection,
      stopResumingThreads,
    ],
  );

  const resumeUsageLockedChoices = useCallback(
    async (choices: ReadonlyArray<PendingUsageLockedChoice>) => {
      if (choices.length === 0) return;
      const byEnvironment = new Map<
        EnvironmentId,
        { readonly targetSelection: ModelSelection; readonly threadIds: ThreadId[] }
      >();
      for (const choice of choices) {
        setComposerDraftModelSelection(
          { environmentId: choice.environmentId, threadId: choice.threadId },
          choice.targetSelection,
          { replaceOptions: true },
        );
        const existing = byEnvironment.get(choice.environmentId);
        if (existing) {
          existing.threadIds.push(choice.threadId);
        } else {
          byEnvironment.set(choice.environmentId, {
            targetSelection: choice.targetSelection,
            threadIds: [choice.threadId],
          });
        }
      }
      const envEntries = [...byEnvironment.entries()];
      const results = await Promise.all(
        envEntries.map(([targetEnvId, group]) =>
          resumePausedThreadsOnServer({
            environmentId: targetEnvId,
            input: {
              threadIds: group.threadIds,
              ...(targetEnvId === environmentId && activeServerThread
                ? { afterThreadId: activeServerThread.id }
                : {}),
              modelSelection: group.targetSelection,
            },
          }),
        ),
      );
      const anyFailed = results.some((result) => result._tag === "Failure");
      if (anyFailed) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Some other chats did not switch",
            description: "This chat is continuing. Open the others to update them.",
          }),
        );
        return;
      }
      const targetEnvs = envEntries.map(([targetEnvId]) => targetEnvId);
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title:
            choices.length === 1
              ? "1 other chat switches next"
              : `${choices.length} other chats switch next`,
          description: "One at a time, stopping if a provider refuses again.",
          actionProps: {
            children: "Stop",
            onClick: () => {
              for (const targetEnvId of targetEnvs) {
                void stopResumingThreads({ environmentId: targetEnvId, input: {} });
              }
            },
          },
        }),
      );
    },
    [
      activeServerThread,
      environmentId,
      resumePausedThreadsOnServer,
      setComposerDraftModelSelection,
      stopResumingThreads,
    ],
  );

  return {
    pendingUsageLockedSwitch,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
    resumeUsageLockedChoices,
  };
}

export interface UseChatPausedThreadCardInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly isServerThread: boolean;
  readonly activeThread: Thread | null | undefined;
  readonly activeServerThread: Thread | null;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly threadActivities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly canResumeTogether: boolean;
  readonly resumableSessionFailure: boolean;
  readonly activeProviderAuthenticationPaused: boolean;
  readonly dismissedServerError: string | null;
  readonly unsentMessageId: string | null;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly requestProviderAccountSwitch: (instanceId: ProviderInstanceId) => void;
  readonly onResumeIncompleteTurn: (modelSelection?: ModelSelection) => void;
  readonly sendUnsentMessageAgain: (messageId: MessageId) => void;
  readonly updateThreadMetadata: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly modelSelection: ModelSelection;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly setComposerDraftModelSelection: (
    target: ScopedThreadRef | DraftId,
    selection: ModelSelection,
    options?: { readonly replaceOptions?: boolean },
  ) => void;
  readonly setPendingUsageLockedSwitch: (state: PendingUsageLockedSwitchState | null) => void;
  readonly describeModelSelectionName: (selection: ModelSelection) => string;
  readonly findUsageLockedSwitchCandidates: (
    sourceThread: Thread | null | undefined,
    nextSelection: ModelSelection,
    excludeKeys?: ReadonlySet<string>,
  ) => ReadonlyArray<PendingUsageLockedChoice>;
  readonly resumeOthersBehindThisChat: (
    threadIds: ReadonlyArray<ThreadId>,
    modelSelection?: ModelSelection,
  ) => Promise<void>;
}

/**
 * Derives the paused-thread recovery card (model/account switches, reset ETA,
 * sibling paused chats) and handles resuming after manual choices or sign-in.
 */
export function useChatPausedThreadCard(input: UseChatPausedThreadCardInput) {
  const {
    environmentId,
    isServerThread,
    activeThread,
    activeServerThread,
    composerDraftTarget,
    threadActivities,
    providerStatuses,
    settings,
    canResumeTogether,
    resumableSessionFailure,
    activeProviderAuthenticationPaused,
    dismissedServerError,
    unsentMessageId,
    composerRef,
    requestProviderAccountSwitch,
    onResumeIncompleteTurn,
    sendUnsentMessageAgain,
    updateThreadMetadata,
    setComposerDraftModelSelection,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
  } = input;

  const pausedFailure =
    isServerThread &&
    resumableSessionFailure &&
    !activeProviderAuthenticationPaused &&
    activeThread?.session?.lastError !== dismissedServerError
      ? (activeThread?.session?.lastError ?? null)
      : null;

  const signInResumeRef = useRef<{ instanceId: string; account: string | null } | null>(null);
  const usageByAccountKey = useProviderUsageStore((store) => store.byAccountKey);
  const pausedInstanceId =
    activeThread?.session?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null;
  const pausedModel = activeThread?.modelSelection.model ?? null;

  const threadPause = useMemo(() => {
    if (pausedFailure === null) return null;
    const nowMs = Date.now();
    const summaries = deriveProviderUsageSummaries(
      providerStatuses,
      threadActivities,
      usageByAccountKey,
      nowMs,
      environmentId,
    );
    const current = providerStatuses.find((entry) => entry.instanceId === pausedInstanceId);
    const reason = classifyThreadPause(pausedFailure);
    const resetAt = isUsageLockedPauseReason(reason)
      ? pauseResetAt(
          summaries.find((summary) => summary.provider === current)?.windows ?? [],
          nowMs,
        )
      : null;
    const choices = {
      providers: providerStatuses,
      summaries,
      currentModel: pausedModel,
      labelOf: providerUsageName,
      nowMs,
    };
    return {
      title: describeThreadPause(reason, current ? providerUsageName(current) : "The provider"),
      note:
        resetAt === null
          ? null
          : `This chat is paused. Usage comes back ${formatThreadPauseReset(resetAt, nowMs)}.`,
      detail: pausedFailure,
      modelGroups: pauseModelChoices({ ...choices, currentInstanceId: pausedInstanceId }),
      accounts: pauseAccountChoices({ ...choices, current }),
      ...(current?.supportsAccountSwitch === true
        ? {
            onSignInAnother: () => {
              signInResumeRef.current = {
                instanceId: current.instanceId,
                account: current.auth.email ?? current.auth.label ?? null,
              };
              requestProviderAccountSwitch(current.instanceId);
            },
          }
        : {}),
    };
  }, [
    environmentId,
    pausedFailure,
    pausedInstanceId,
    pausedModel,
    providerStatuses,
    requestProviderAccountSwitch,
    threadActivities,
    usageByAccountKey,
  ]);

  const resumePausedThread = useCallback(
    (modelSelection?: ModelSelection) => {
      if (unsentMessageId === null) {
        onResumeIncompleteTurn(modelSelection);
        return;
      }
      void (async () => {
        if (modelSelection !== undefined && activeServerThread) {
          const moved = await updateThreadMetadata({
            environmentId,
            input: { threadId: activeServerThread.id, modelSelection },
          });
          if (moved._tag === "Failure") return;
        }
        sendUnsentMessageAgain(MessageId.make(unsentMessageId));
      })();
    },
    [
      activeServerThread,
      environmentId,
      onResumeIncompleteTurn,
      sendUnsentMessageAgain,
      unsentMessageId,
      updateThreadMetadata,
    ],
  );

  const pausedThreadShells = useThreadShellsWhen(
    canResumeTogether && activeServerThread !== null && pausedInstanceId !== null,
  );

  const otherPausedThreads = useMemo(() => {
    if (!canResumeTogether || !activeServerThread || !pausedInstanceId || !pausedModel) return [];
    return otherThreadsPausedOn(
      pausedThreadShells.filter((thread) => thread.environmentId === environmentId),
      { threadId: activeServerThread.id, instanceId: pausedInstanceId, model: pausedModel },
    );
  }, [
    activeServerThread,
    canResumeTogether,
    environmentId,
    pausedInstanceId,
    pausedModel,
    pausedThreadShells,
  ]);

  const otherAccountPausedThreads = useMemo(() => {
    if (!canResumeTogether || !activeServerThread || !pausedInstanceId) return [];
    return otherThreadsPausedOn(
      pausedThreadShells.filter((thread) => thread.environmentId === environmentId),
      { threadId: activeServerThread.id, instanceId: pausedInstanceId },
    );
  }, [activeServerThread, canResumeTogether, environmentId, pausedInstanceId, pausedThreadShells]);

  const resolvePausedSwitchSelection = useCallback(
    (choice: ThreadPauseModelChoice | ThreadPauseAccountChoice): ModelSelection | null => {
      if (!activeThread) return null;
      const model = resolveAppModelSelectionForInstance(
        choice.instanceId,
        settings,
        providerStatuses,
        choice.model,
      );
      if (!model) return null;
      return selectAppModelWithHighEffort(
        activeThread.modelSelection,
        { instanceId: choice.instanceId, model },
        providerStatuses,
      );
    },
    [activeThread, providerStatuses, settings],
  );

  const applyPausedModelSelection = useCallback(
    (selection: ModelSelection) => {
      setComposerDraftModelSelection(composerDraftTarget, selection, { replaceOptions: true });
      resumePausedThread(selection);
    },
    [composerDraftTarget, resumePausedThread, setComposerDraftModelSelection],
  );

  const onResumePausedClicked = useCallback(() => {
    const composerSelection = composerRef.current?.getSendContext().selectedModelSelection;
    if (
      activeServerThread &&
      composerSelection &&
      (composerSelection.instanceId !== activeServerThread.modelSelection.instanceId ||
        composerSelection.model !== activeServerThread.modelSelection.model ||
        (activeServerThread.session?.providerInstanceId != null &&
          composerSelection.instanceId !== activeServerThread.session.providerInstanceId))
    ) {
      const candidates = findUsageLockedSwitchCandidates(activeServerThread, composerSelection);
      if (candidates.length > 0) {
        setPendingUsageLockedSwitch({
          targetModelName: describeModelSelectionName(composerSelection),
          threads: candidates,
          mode: "before-switch",
          applyThisChat: () => resumePausedThread(composerSelection),
        });
        return;
      }
      resumePausedThread(composerSelection);
      return;
    }
    resumePausedThread();
    void resumeOthersBehindThisChat(otherPausedThreads.map((thread) => thread.id));
  }, [
    activeServerThread,
    composerRef,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    otherPausedThreads,
    resumeOthersBehindThisChat,
    resumePausedThread,
    setPendingUsageLockedSwitch,
  ]);

  const switchPausedThreadModel = useCallback(
    (choice: ThreadPauseModelChoice) => {
      const selection = resolvePausedSwitchSelection(choice);
      if (selection === null) return;
      const candidates = findUsageLockedSwitchCandidates(activeServerThread, selection);
      if (candidates.length > 0) {
        setPendingUsageLockedSwitch({
          targetModelName: choice.name || describeModelSelectionName(selection),
          threads: candidates,
          mode: "before-switch",
          applyThisChat: () => applyPausedModelSelection(selection),
        });
        return;
      }
      applyPausedModelSelection(selection);
    },
    [
      activeServerThread,
      applyPausedModelSelection,
      describeModelSelectionName,
      findUsageLockedSwitchCandidates,
      resolvePausedSwitchSelection,
      setPendingUsageLockedSwitch,
    ],
  );

  const switchPausedThreadAccount = useCallback(
    (choice: ThreadPauseAccountChoice) => {
      const selection = resolvePausedSwitchSelection(choice);
      if (selection === null) return;
      applyPausedModelSelection(selection);
      void resumeOthersBehindThisChat(
        otherAccountPausedThreads.map((thread) => thread.id),
        selection,
      );
      const excludeKeys = new Set(
        otherAccountPausedThreads.map((thread) => `${environmentId}:${thread.id}`),
      );
      const remaining = findUsageLockedSwitchCandidates(activeServerThread, selection, excludeKeys);
      if (remaining.length > 0) {
        setPendingUsageLockedSwitch({
          targetModelName: describeModelSelectionName(selection),
          threads: remaining,
          mode: "after-switch",
        });
      }
    },
    [
      activeServerThread,
      applyPausedModelSelection,
      describeModelSelectionName,
      environmentId,
      findUsageLockedSwitchCandidates,
      otherAccountPausedThreads,
      resolvePausedSwitchSelection,
      resumeOthersBehindThisChat,
      setPendingUsageLockedSwitch,
    ],
  );

  const pausedProvider = providerStatuses.find((entry) => entry.instanceId === pausedInstanceId);
  const pausedProviderIsClaude = pausedProvider?.driver === "claudeAgent";
  const pausedAccount = pausedProvider?.auth.email ?? pausedProvider?.auth.label ?? null;

  useEffect(() => {
    const waiting = signInResumeRef.current;
    if (waiting === null) return;
    if (threadPause === null || waiting.instanceId !== pausedInstanceId) {
      signInResumeRef.current = null;
      return;
    }
    if (pausedAccount === null || pausedAccount === waiting.account) return;
    signInResumeRef.current = null;
    resumePausedThread();
    void resumeOthersBehindThisChat(otherAccountPausedThreads.map((thread) => thread.id));
  }, [
    otherAccountPausedThreads,
    pausedAccount,
    pausedInstanceId,
    resumeOthersBehindThisChat,
    resumePausedThread,
    threadPause,
  ]);

  return {
    threadPause,
    pausedInstanceId,
    pausedModel,
    pausedProviderIsClaude,
    otherPausedThreads,
    otherAccountPausedThreads,
    onResumePausedClicked,
    switchPausedThreadModel,
    switchPausedThreadAccount,
  };
}
