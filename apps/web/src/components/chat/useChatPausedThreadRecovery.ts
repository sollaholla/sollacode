import {
  MessageId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationThreadActivity,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { modelClassOf } from "@t3tools/client-runtime/state/model-class";
import {
  classifyThreadPause,
  describeThreadPause,
  findUsageLockedSwitchTargets,
  formatUsageLockedSwitchChoices,
  groupUsageLockedChoicesByEnvironment,
  isUsageLockedPauseReason,
  otherThreadsPausedOn,
  type SwitchCandidateMatch,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  applyThreadAssignments,
  describeThreadAssignmentOutcome,
} from "@t3tools/client-runtime/state/thread-provider-assignments";
import { useCallback, useEffect, useMemo, useState } from "react";

import { providerCanSwitchAccount } from "./providerAccountActions";
import { useComposerDraftModelState, type DraftId } from "../../composerDraftStore";
import { newMessageId } from "../../lib/utils";
import { useProviderUsageStore } from "../../providerUsageStore";
import { readThreadShell, readThreadShells, useThreadShellsWhen } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentServerConfigsAtom } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Thread } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { deriveProviderUsageSummaries, providerUsageName } from "./ProviderUsageBar";
import type { UsageLockedThreadChoice } from "./SwitchUsageLockedThreadsDialog";
import {
  describeThreadPauseDraft,
  formatThreadPauseReset,
  pauseResetAt,
  stageThreadPauseEffort,
  stageThreadPauseModel,
  stageThreadPauseProvider,
} from "./threadPauseChoices";

export type PendingUsageLockedChoice = UsageLockedThreadChoice & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targetSelection: ModelSelection;
};

export interface PendingUsageLockedSwitchState {
  /**
   * `usage-locked`: other chats paused on a usage limit. `similar-config`: every
   * chat on the same provider kind and model class as this one, whatever its state.
   */
  readonly kind: "usage-locked" | "similar-config";
  readonly targetModelName: string;
  /** What the listed chats share, such as "Claude · Opus". Shown for similar-config. */
  readonly sourceLabel?: string;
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
  /**
   * The queue toast's Stop. It closes the toast and says what Stop did: it
   * used to stay up with no answer, so a person pressed it nine times running
   * (2026-12-08) and never learned the first press had worked.
   */
  const showResumeQueueToast = useCallback(
    (toast: {
      readonly title: string;
      readonly description: string;
      readonly environmentIds: ReadonlyArray<EnvironmentId>;
      readonly switched: boolean;
    }) => {
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "info",
          title: toast.title,
          description: toast.description,
          actionProps: {
            children: "Stop",
            onClick: () => {
              toastManager.close(toastId);
              void (async () => {
                const results = await Promise.all(
                  toast.environmentIds.map((targetEnvironmentId) =>
                    stopResumingThreads({ environmentId: targetEnvironmentId, input: {} }),
                  ),
                );
                const failed = results.some((result) => result._tag === "Failure");
                const stopped = results.some(
                  (result) => result._tag === "Success" && result.value.stopped,
                );
                toastManager.add(
                  stackedThreadToast(
                    failed
                      ? {
                          type: "error",
                          title: "Could not stop",
                          description: "The other chats may still restart.",
                        }
                      : stopped
                        ? {
                            type: "success",
                            title: "Stopped",
                            description: toast.switched
                              ? "The rest keep the new choice and stay paused until you open them."
                              : "The rest stay paused until you open them.",
                          }
                        : {
                            type: "info",
                            title: "Nothing left to stop",
                            description: "Every chat in the queue had already restarted.",
                          },
                  ),
                );
              })();
            },
          },
        }),
      );
    },
    [stopResumingThreads],
  );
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
      match?: SwitchCandidateMatch,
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
        ...(match ? { match } : {}),
      });
      return formatUsageLockedSwitchChoices({
        targets,
        configsByEnvironment: allServerConfigs,
        fallbackProviders: providerStatuses,
        formatProviderLabel: providerUsageName,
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
      const chats = threadIds.length === 1 ? "1 other chat" : `${threadIds.length} other chats`;
      showResumeQueueToast({
        title: switching
          ? `Switched ${chats}`
          : `${chats} resume${threadIds.length === 1 ? "s" : ""} next`,
        description: switching
          ? "They restart one at a time, once this chat replies."
          : "One at a time, once this chat replies.",
        environmentIds: [environmentId],
        switched: switching,
      });
    },
    [
      activeServerThread,
      environmentId,
      resumePausedThreadsOnServer,
      setComposerDraftModelSelection,
      showResumeQueueToast,
    ],
  );

  const resumeUsageLockedChoices = useCallback(
    async (choices: ReadonlyArray<PendingUsageLockedChoice>) => {
      if (choices.length === 0) return;
      for (const choice of choices) {
        setComposerDraftModelSelection(
          { environmentId: choice.environmentId, threadId: choice.threadId },
          choice.targetSelection,
          { replaceOptions: true },
        );
      }
      const batches = groupUsageLockedChoicesByEnvironment(choices);
      const results = await Promise.all(
        batches.map((group) =>
          resumePausedThreadsOnServer({
            environmentId: group.environmentId,
            input: {
              threadIds: [...group.threadIds],
              ...(group.environmentId === environmentId && activeServerThread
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
      showResumeQueueToast({
        title:
          choices.length === 1 ? "Switched 1 other chat" : `Switched ${choices.length} other chats`,
        description: "They restart one at a time, stopping if a provider refuses again.",
        environmentIds: batches.map((group) => group.environmentId),
        switched: true,
      });
    },
    [
      activeServerThread,
      environmentId,
      resumePausedThreadsOnServer,
      setComposerDraftModelSelection,
      showResumeQueueToast,
    ],
  );

  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const startThreadTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });

  /**
   * Moves the chosen similar chats to the new selection. Paused ones resume one at a
   * time behind this chat; working ones hand their running turn over at once; the
   * rest only save it, so their next message uses it. Nothing stopped is started.
   */
  const applySimilarConfigChoices = useCallback(
    async (choices: ReadonlyArray<PendingUsageLockedChoice>) => {
      if (choices.length === 0) return;
      const paused = choices.filter((choice) => choice.status === "paused");
      const others = choices.filter((choice) => choice.status !== "paused");
      if (paused.length > 0) await resumeUsageLockedChoices(paused);
      if (others.length === 0) return;
      const rows = others.flatMap((choice) => {
        const row = readThreadShell({
          environmentId: choice.environmentId,
          threadId: choice.threadId,
        });
        return row ? [{ row, selection: choice.targetSelection }] : [];
      });
      const outcome = await applyThreadAssignments(rows, {
        save: async (row, selection) =>
          (
            await updateThreadMetadata({
              environmentId: row.environmentId,
              input: { threadId: row.id, modelSelection: selection },
            })
          )._tag === "Success",
        switchRunningTurn: async (row, request) =>
          (
            await startThreadTurn({
              environmentId: row.environmentId,
              input: {
                threadId: row.id,
                message: {
                  messageId: request.messageId,
                  role: "user",
                  text: request.text,
                  attachments: [],
                },
                modelSelection: request.modelSelection,
                runtimeMode: request.runtimeMode,
                interactionMode: request.interactionMode,
                expectedActiveTurnId: request.expectedActiveTurnId,
              },
            })
          )._tag === "Success",
        latest: (row) =>
          readThreadShell({ environmentId: row.environmentId, threadId: row.id }) ?? undefined,
        newId: newMessageId,
        // Every row comes from one host or another; each must guard its own turns.
        serverGuardsRunningTurn: rows.every(
          ({ row }) =>
            allServerConfigs.get(row.environmentId)?.environment.capabilities
              .turnStartActiveTurnGuard === true,
        ),
      });
      toastManager.add(
        stackedThreadToast({
          type: outcome.failed > 0 ? "error" : "success",
          title: describeThreadAssignmentOutcome(outcome, 0),
        }),
      );
    },
    [allServerConfigs, resumeUsageLockedChoices, startThreadTurn, updateThreadMetadata],
  );

  return {
    pendingUsageLockedSwitch,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
    resumeUsageLockedChoices,
    applySimilarConfigChoices,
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
  readonly canResumeTogether: boolean;
  readonly resumableSessionFailure: boolean;
  readonly activeThreadSettled?: boolean | undefined;
  readonly activeProviderAuthenticationPaused: boolean;
  readonly dismissedServerError: string | null;
  readonly unsentMessageId: string | null;
  readonly requestProviderAccountSwitch: (instanceId: ProviderInstanceId) => void;
  readonly onResumeIncompleteTurn: (modelSelection?: ModelSelection) => void;
  readonly sendUnsentMessageAgain: (
    messageId: MessageId,
    target?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly threadKey: string;
    },
  ) => void;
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
    match?: SwitchCandidateMatch,
  ) => ReadonlyArray<PendingUsageLockedChoice>;
  readonly resumeOthersBehindThisChat: (
    threadIds: ReadonlyArray<ThreadId>,
    modelSelection?: ModelSelection,
  ) => Promise<void>;
}

/**
 * Derives the paused-thread card and resumes it.
 *
 * The card's provider, model and effort pickers only stage a choice: they write the
 * composer draft, so the composer and the card always show the same thing, and
 * nothing is sent. Resume (or the composer's Apply) is the one action that moves
 * the chat. Signing in to another account does not resume either. With a changed
 * choice, Resume first offers every chat on the same provider kind and model class.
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
    canResumeTogether,
    resumableSessionFailure,
    activeThreadSettled = false,
    activeProviderAuthenticationPaused,
    dismissedServerError,
    unsentMessageId,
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
    !activeThreadSettled &&
    !activeProviderAuthenticationPaused &&
    activeThread?.session?.lastError !== dismissedServerError
      ? (activeThread?.session?.lastError ?? null)
      : null;

  const usageByAccountKey = useProviderUsageStore((store) => store.byAccountKey);
  const pausedInstanceId =
    activeThread?.session?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null;
  const pausedModel = activeThread?.modelSelection.model ?? null;
  const pausedProvider = providerStatuses.find((entry) => entry.instanceId === pausedInstanceId);

  /** What the chat stopped on, on the instance it actually ran. */
  const pausedSelection = useMemo<ModelSelection | null>(() => {
    if (!activeThread || pausedInstanceId === null) return null;
    return activeThread.modelSelection.instanceId === pausedInstanceId
      ? activeThread.modelSelection
      : { ...activeThread.modelSelection, instanceId: pausedInstanceId as ProviderInstanceId };
  }, [activeThread, pausedInstanceId]);

  const composerModelState = useComposerDraftModelState(composerDraftTarget);
  const stagedSelection = useMemo<ModelSelection | null>(() => {
    const active = composerModelState.activeProvider;
    const fromComposer =
      active === null ? undefined : composerModelState.modelSelectionByProvider[active];
    return fromComposer ?? pausedSelection;
  }, [composerModelState, pausedSelection]);

  const threadPause = useMemo(() => {
    if (pausedFailure === null || pausedSelection === null || stagedSelection === null) {
      return null;
    }
    const nowMs = Date.now();
    const summaries = deriveProviderUsageSummaries(
      providerStatuses,
      threadActivities,
      usageByAccountKey,
      nowMs,
      environmentId,
    );
    const reason = classifyThreadPause(pausedFailure);
    const resetAt = isUsageLockedPauseReason(reason)
      ? pauseResetAt(
          summaries.find((summary) => summary.provider === pausedProvider)?.windows ?? [],
          nowMs,
        )
      : null;
    return {
      title: describeThreadPause(
        reason,
        pausedProvider ? providerUsageName(pausedProvider) : "The provider",
      ),
      note:
        resetAt === null
          ? null
          : `This chat is paused. Usage comes back ${formatThreadPauseReset(resetAt, nowMs)}.`,
      detail: pausedFailure,
      draft: describeThreadPauseDraft({
        providers: providerStatuses,
        summaries,
        labelOf: providerUsageName,
        nowMs,
        paused: pausedSelection,
        draft: stagedSelection,
      }),
      ...(providerCanSwitchAccount(pausedProvider)
        ? { onSignInAnother: () => requestProviderAccountSwitch(pausedProvider!.instanceId) }
        : {}),
    };
  }, [
    environmentId,
    pausedFailure,
    pausedProvider,
    pausedSelection,
    providerStatuses,
    requestProviderAccountSwitch,
    stagedSelection,
    threadActivities,
    usageByAccountKey,
  ]);

  const stage = useCallback(
    (selection: ModelSelection) =>
      setComposerDraftModelSelection(composerDraftTarget, selection, { replaceOptions: true }),
    [composerDraftTarget, setComposerDraftModelSelection],
  );
  const stageProvider = useCallback(
    (instanceId: string) => {
      const provider = providerStatuses.find((entry) => entry.instanceId === instanceId);
      if (provider && stagedSelection) stage(stageThreadPauseProvider(stagedSelection, provider));
    },
    [providerStatuses, stage, stagedSelection],
  );
  const stageModel = useCallback(
    (model: string) => {
      if (!stagedSelection) return;
      const provider = providerStatuses.find(
        (entry) => entry.instanceId === stagedSelection.instanceId,
      );
      if (provider) stage(stageThreadPauseModel(stagedSelection, provider, model));
    },
    [providerStatuses, stage, stagedSelection],
  );
  const stageEffort = useCallback(
    (effort: string) => {
      if (!stagedSelection) return;
      const provider = providerStatuses.find(
        (entry) => entry.instanceId === stagedSelection.instanceId,
      );
      stage(stageThreadPauseEffort(stagedSelection, provider, effort));
    },
    [providerStatuses, stage, stagedSelection],
  );
  const undoStaged = useCallback(() => {
    if (pausedSelection) stage(pausedSelection);
  }, [pausedSelection, stage]);

  const resumePausedThread = useCallback(
    (modelSelection?: ModelSelection) => {
      if (unsentMessageId === null) {
        onResumeIncompleteTurn(modelSelection);
        return;
      }
      // Capture the originating thread identity before awaiting metadata
      // persistence so navigating to another thread mid-flight cannot dispatch
      // this message against the newly focused thread.
      const targetEnvironmentId = environmentId;
      const targetThreadId = activeServerThread?.id ?? null;
      const target =
        targetThreadId !== null
          ? {
              environmentId: targetEnvironmentId,
              threadId: targetThreadId,
              threadKey: scopedThreadKey(scopeThreadRef(targetEnvironmentId, targetThreadId)),
            }
          : undefined;
      const targetMessageId = MessageId.make(unsentMessageId);
      void (async () => {
        if (modelSelection !== undefined && targetThreadId !== null) {
          const moved = await updateThreadMetadata({
            environmentId: targetEnvironmentId,
            input: { threadId: targetThreadId, modelSelection },
          });
          if (moved._tag === "Failure") return;
        }
        sendUnsentMessageAgain(targetMessageId, target);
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

  const onResumePausedClicked = useCallback(() => {
    if (!threadPause || !stagedSelection) return;
    if (!threadPause.draft.changed.any) {
      resumePausedThread();
      void resumeOthersBehindThisChat(otherPausedThreads.map((thread) => thread.id));
      return;
    }
    const selection = stagedSelection;
    const candidates =
      pausedProvider && pausedModel
        ? findUsageLockedSwitchCandidates(activeServerThread, selection, undefined, {
            kind: "similar-config",
            driver: pausedProvider.driver,
            modelClass: modelClassOf(pausedModel),
          })
        : [];
    if (candidates.length === 0) {
      resumePausedThread(selection);
      return;
    }
    setPendingUsageLockedSwitch({
      kind: "similar-config",
      targetModelName: describeModelSelectionName(selection),
      sourceLabel: `${providerUsageName(pausedProvider!)} · ${describeModelSelectionName(
        pausedSelection ?? selection,
      )}`,
      threads: candidates,
      mode: "before-switch",
      applyThisChat: () => resumePausedThread(selection),
    });
  }, [
    activeServerThread,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    otherPausedThreads,
    pausedModel,
    pausedProvider,
    pausedSelection,
    resumeOthersBehindThisChat,
    resumePausedThread,
    setPendingUsageLockedSwitch,
    stagedSelection,
    threadPause,
  ]);

  return {
    threadPause,
    pausedInstanceId,
    pausedModel,
    otherPausedThreads,
    onResumePausedClicked,
    stageProvider,
    stageModel,
    stageEffort,
    undoStaged,
  };
}
