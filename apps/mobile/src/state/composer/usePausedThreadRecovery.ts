import { useAtomValue } from "@effect/atom-react";
import { hasThreadModelSelectionChanged } from "@t3tools/client-runtime/state/composer-drafts";
import { PendingModelSelections } from "@t3tools/client-runtime/state/model-selection-sync";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { modelClassOf } from "@t3tools/client-runtime/state/model-class";
import {
  canResumeFailedThreadSession,
  findUsageLockedSwitchTargets,
  formatUsageLockedSwitchChoices,
  groupUsageLockedChoicesByEnvironment,
  otherThreadsPausedOn,
  type SwitchCandidateMatch,
  runResumeIncompleteTurn,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationThread,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import {
  describeThreadPauseDraft,
  stageThreadPauseEffort,
  stageThreadPauseModel,
  stageThreadPauseProvider,
} from "@t3tools/client-runtime/state/thread-pause-choices";
import {
  applyThreadAssignments,
  describeThreadAssignmentOutcome,
} from "@t3tools/client-runtime/state/thread-provider-assignments";
import { isResumePrompt } from "@t3tools/shared/resumePrompt";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { MobileUsageLockedThreadChoice } from "../../features/threads/SwitchUsageLockedThreadsModal";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { readThreadShell, readThreadShells, useThreadShellsWhen } from "../entities";
import { orchestrationEnvironment } from "../orchestration";
import { environmentServerConfigsAtom } from "../server";
import { enqueueThreadOutboxMessage } from "../thread-outbox";
import type { QueuedThreadMessage } from "../thread-outbox-model";
import { threadEnvironment } from "../threads";
import { useAtomCommand } from "../use-atom-command";
import { updateComposerDraftSettings, useComposerDraft } from "../use-composer-drafts";
import { setPendingConnectionError } from "../use-remote-environment-registry";
import { defaultBulkResumeStore, type ActiveBulkResumeNotice } from "./bulkResumeState";

export type { ActiveBulkResumeNotice };

type MobilePendingUsageLockedChoice = MobileUsageLockedThreadChoice & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targetSelection: ModelSelection;
};

export interface PendingUsageLockedSwitchState {
  /** `similar-config` lists every chat on the same provider kind and model class. */
  readonly kind: "usage-locked" | "similar-config";
  readonly sourceLabel?: string;
  readonly targetModelName: string;
  readonly threads: ReadonlyArray<MobilePendingUsageLockedChoice>;
  readonly mode: "before-switch" | "after-switch";
  readonly afterThreadId?: ThreadId;
  readonly applyThisChat?: () => Promise<void>;
}

export function usePausedThreadRecovery(input: {
  readonly selectedThreadShell: EnvironmentThreadShell | null;
  readonly selectedThreadDetail: OrchestrationThread | null;
  readonly selectedThreadKey: string | null;
  readonly selectedThreadQueuedMessages: ReadonlyArray<QueuedThreadMessage>;
  readonly environmentServerConfig: ServerConfig | null;
}) {
  const {
    environmentServerConfig,
    selectedThreadDetail,
    selectedThreadKey,
    selectedThreadQueuedMessages,
    selectedThreadShell,
  } = input;
  const selectedThread = selectedThreadDetail ?? selectedThreadShell;

  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const resumePausedThreadsOnServer = useAtomCommand(orchestrationEnvironment.resumePausedThreads, {
    reportFailure: false,
  });
  const stopResumingThreadsOnServer = useAtomCommand(orchestrationEnvironment.stopResumingThreads, {
    reportFailure: false,
  });
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, {
    reportFailure: false,
  });
  const activeBulkResume = useSyncExternalStore(
    defaultBulkResumeStore.subscribe,
    defaultBulkResumeStore.getSnapshot,
    defaultBulkResumeStore.getSnapshot,
  );
  const [isStoppingBulkResume, setIsStoppingBulkResume] = useState(false);

  const modelSelectionSyncRef = useRef(Promise.resolve());
  const observedModelSelections = useRef(new Map<string, string>());
  const pendingModelSelections = useRef(new PendingModelSelections());

  useEffect(() => {
    if (!selectedThreadShell || !selectedThreadKey) return;
    if (
      !pendingModelSelections.current.accept(selectedThreadKey, selectedThreadShell.modelSelection)
    )
      return;
    const fingerprint = JSON.stringify(selectedThreadShell.modelSelection);
    if (observedModelSelections.current.get(selectedThreadKey) === fingerprint) return;
    observedModelSelections.current.set(selectedThreadKey, fingerprint);
    updateComposerDraftSettings(selectedThreadKey, {
      modelSelection: selectedThreadShell.modelSelection,
    });
  }, [selectedThreadKey, selectedThreadShell]);

  const queuedResume = selectedThreadQueuedMessages.some((message) => isResumePrompt(message.text));
  const resumeInFlightRef = useRef(false);
  const [isResumingSession, setIsResumingSession] = useState(false);

  const onResumeSession = useCallback(
    async (modelSelection?: ModelSelection) => {
      if (
        !selectedThreadShell ||
        !canResumeFailedThreadSession(selectedThread) ||
        queuedResume ||
        resumeInFlightRef.current
      )
        return;
      const metadata = makeQueuedMessageMetadata();
      setIsResumingSession(true);
      try {
        await runResumeIncompleteTurn({
          inFlightRef: resumeInFlightRef,
          send: async (text) => {
            await enqueueThreadOutboxMessage({
              environmentId: selectedThreadShell.environmentId,
              threadId: selectedThreadShell.id,
              messageId: MessageId.make(metadata.messageId),
              commandId: CommandId.make(metadata.commandId),
              text,
              attachments: [],
              modelSelection: modelSelection ?? selectedThreadShell.modelSelection,
              runtimeMode: selectedThreadShell.runtimeMode,
              interactionMode: selectedThreadShell.interactionMode,
              createdAt: metadata.createdAt,
            });
          },
        });
      } catch (error) {
        setPendingConnectionError(
          error instanceof Error ? error.message : "Could not resume this thread.",
        );
      } finally {
        setIsResumingSession(false);
      }
    },
    [queuedResume, selectedThread, selectedThreadShell],
  );

  const allServerConfigs = useAtomValue(environmentServerConfigsAtom);
  const [pendingUsageLockedSwitch, setPendingUsageLockedSwitch] =
    useState<PendingUsageLockedSwitchState | null>(null);
  useEffect(() => {
    setPendingUsageLockedSwitch(null);
  }, [selectedThreadKey]);

  const describeModelSelectionName = useCallback(
    (selection: ModelSelection) => {
      const provider = environmentServerConfig?.providers.find(
        (entry) => entry.instanceId === selection.instanceId,
      );
      return (
        provider?.models.find((entry) => entry.slug === selection.model)?.name ?? selection.model
      );
    },
    [environmentServerConfig],
  );

  const findUsageLockedSwitchCandidates = useCallback(
    (
      nextSelection: ModelSelection,
      match?: SwitchCandidateMatch,
    ): ReadonlyArray<MobilePendingUsageLockedChoice> => {
      if (!selectedThreadShell) return [];
      const sourceInstanceId =
        selectedThreadShell.session?.providerInstanceId ??
        selectedThreadShell.modelSelection.instanceId;
      const targets = findUsageLockedSwitchTargets({
        sourceEnvironmentId: selectedThreadShell.environmentId,
        excludeThreadId: selectedThreadShell.id,
        preferredInstanceId: sourceInstanceId,
        targetSelection: nextSelection,
        threads: readThreadShells(),
        configsByEnvironment: allServerConfigs,
        ...(match ? { match } : {}),
      });
      return formatUsageLockedSwitchChoices({
        targets,
        configsByEnvironment: allServerConfigs,
        fallbackProviders: environmentServerConfig?.providers,
      });
    },
    [allServerConfigs, environmentServerConfig, selectedThreadShell],
  );

  const canResumeTogether =
    environmentServerConfig?.environment.capabilities.pausedThreadBulkResume === true;
  const pausedThreadShells = useThreadShellsWhen(
    canResumeTogether &&
      selectedThreadShell !== null &&
      canResumeFailedThreadSession(selectedThreadShell),
  );
  const otherPausedThreads = useMemo(
    () =>
      canResumeTogether && selectedThreadShell && canResumeFailedThreadSession(selectedThreadShell)
        ? otherThreadsPausedOn(
            pausedThreadShells.filter(
              (thread) => thread.environmentId === selectedThreadShell.environmentId,
            ),
            {
              threadId: selectedThreadShell.id,
              instanceId:
                selectedThreadShell.session?.providerInstanceId ??
                selectedThreadShell.modelSelection.instanceId,
              model: selectedThreadShell.modelSelection.model,
            },
          )
        : [],
    [canResumeTogether, pausedThreadShells, selectedThreadShell],
  );

  const onResetSession = useCallback(async () => {
    if (!selectedThreadShell) return;
    const result = await stopThreadSession({
      environmentId: selectedThreadShell.environmentId,
      input: {
        threadId: selectedThreadShell.id,
      },
    });
    if (result._tag === "Failure") {
      setPendingConnectionError("Could not reset the provider session. Please try again.");
    }
  }, [selectedThreadShell, stopThreadSession]);

  const switchOtherUsageLockedThreads = useCallback(
    async (choices: ReadonlyArray<MobilePendingUsageLockedChoice>, afterThreadId?: ThreadId) => {
      if (!selectedThreadShell || choices.length === 0) return;
      for (const choice of choices) {
        updateComposerDraftSettings(scopedThreadKey(choice.environmentId, choice.threadId), {
          modelSelection: choice.targetSelection,
        });
      }
      const batches = groupUsageLockedChoicesByEnvironment(choices);
      const results = await Promise.all(
        batches.map((group) =>
          resumePausedThreadsOnServer({
            environmentId: group.environmentId,
            input: {
              threadIds: [...group.threadIds],
              ...(afterThreadId !== undefined &&
              group.environmentId === selectedThreadShell.environmentId
                ? { afterThreadId }
                : {}),
              modelSelection: group.targetSelection,
            },
          }),
        ),
      );
      const succeededBatches = batches.filter((_, index) => results[index]?._tag !== "Failure");
      if (succeededBatches.length > 0) {
        const queuedCount = succeededBatches.reduce(
          (sum, batch) => sum + batch.threadIds.length,
          0,
        );
        defaultBulkResumeStore.start({
          count: queuedCount,
          mode: "switch",
          environmentIds: succeededBatches.map((batch) => batch.environmentId),
        });
      }
      if (results.some((result) => result._tag === "Failure")) {
        setPendingConnectionError("Could not switch some other chats. Open them to switch them.");
      }
    },
    [resumePausedThreadsOnServer, selectedThreadShell],
  );

  const updateThreadMetadataForAssignment = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const startThreadTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });

  /**
   * Paused similar chats resume one at a time behind this one; working ones hand
   * their running turn over now; the rest only save it for their next message.
   */
  const applySimilarConfigChoices = useCallback(
    async (choices: ReadonlyArray<MobilePendingUsageLockedChoice>, afterThreadId?: ThreadId) => {
      const paused = choices.filter((choice) => choice.status === "paused");
      const others = choices.filter((choice) => choice.status !== "paused");
      if (paused.length > 0) await switchOtherUsageLockedThreads(paused, afterThreadId);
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
          !AsyncResult.isFailure(
            await updateThreadMetadataForAssignment({
              environmentId: row.environmentId,
              input: { threadId: row.id, modelSelection: selection },
            }),
          ),
        switchRunningTurn: async (row, request) =>
          !AsyncResult.isFailure(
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
            }),
          ),
        latest: (row) =>
          readThreadShell({ environmentId: row.environmentId, threadId: row.id }) ?? undefined,
        newId: uuidv4,
        serverGuardsRunningTurn: rows.every(
          ({ row }) =>
            allServerConfigs.get(row.environmentId)?.environment.capabilities
              .turnStartActiveTurnGuard === true,
        ),
      });
      if (outcome.failed > 0) {
        setPendingConnectionError(describeThreadAssignmentOutcome(outcome, 0));
      }
    },
    [
      allServerConfigs,
      startThreadTurn,
      switchOtherUsageLockedThreads,
      updateThreadMetadataForAssignment,
    ],
  );

  // ── Staged resume choice ──────────────────────────────────────────────────
  // The paused card's provider, model and effort pickers only write the composer
  // draft; nothing is sent until Resume.
  const selectedDraft = useComposerDraft(selectedThreadKey);
  const isPaused =
    selectedThreadShell !== null && canResumeFailedThreadSession(selectedThreadShell);
  const pausedSelection = useMemo<ModelSelection | null>(() => {
    if (!selectedThreadShell) return null;
    const instanceId = selectedThreadShell.session?.providerInstanceId;
    return instanceId == null || instanceId === selectedThreadShell.modelSelection.instanceId
      ? selectedThreadShell.modelSelection
      : { ...selectedThreadShell.modelSelection, instanceId };
  }, [selectedThreadShell]);
  const stagedSelection = selectedDraft.modelSelection ?? pausedSelection;
  const providers = environmentServerConfig?.providers;
  const pauseDraft = useMemo(
    () =>
      isPaused && pausedSelection && stagedSelection && providers
        ? describeThreadPauseDraft({
            providers,
            summaries: [],
            labelOf: (provider) => provider.displayName ?? provider.driver,
            nowMs: Date.now(),
            paused: pausedSelection,
            draft: stagedSelection,
          })
        : null,
    [isPaused, pausedSelection, providers, stagedSelection],
  );
  const stagePaused = useCallback(
    (selection: ModelSelection) => {
      if (selectedThreadKey)
        updateComposerDraftSettings(selectedThreadKey, { modelSelection: selection });
    },
    [selectedThreadKey],
  );
  const stagePausedProvider = useCallback(
    (instanceId: string) => {
      const provider = providers?.find((entry) => entry.instanceId === instanceId);
      if (provider && stagedSelection)
        stagePaused(stageThreadPauseProvider(stagedSelection, provider));
    },
    [providers, stagePaused, stagedSelection],
  );
  const stagePausedModel = useCallback(
    (model: string) => {
      if (!stagedSelection) return;
      const provider = providers?.find((entry) => entry.instanceId === stagedSelection.instanceId);
      if (provider) stagePaused(stageThreadPauseModel(stagedSelection, provider, model));
    },
    [providers, stagePaused, stagedSelection],
  );
  const stagePausedEffort = useCallback(
    (effort: string) => {
      if (!stagedSelection) return;
      const provider = providers?.find((entry) => entry.instanceId === stagedSelection.instanceId);
      stagePaused(stageThreadPauseEffort(stagedSelection, provider, effort));
    },
    [providers, stagePaused, stagedSelection],
  );
  const undoPausedStaged = useCallback(() => {
    if (pausedSelection) stagePaused(pausedSelection);
  }, [pausedSelection, stagePaused]);

  const onConfirmUsageLockedSwitch = useCallback(
    async (selectedIds: ReadonlyArray<string>) => {
      const pending = pendingUsageLockedSwitch;
      setPendingUsageLockedSwitch(null);
      if (!pending) return;
      if (pending.applyThisChat) {
        await pending.applyThisChat();
      }
      if (selectedIds.length > 0) {
        const selectedSet = new Set(selectedIds);
        const chosen = pending.threads.filter((thread) => selectedSet.has(thread.id));
        if (pending.kind === "similar-config") {
          await applySimilarConfigChoices(chosen, pending.afterThreadId);
        } else {
          await switchOtherUsageLockedThreads(chosen, pending.afterThreadId);
        }
      }
    },
    [applySimilarConfigChoices, pendingUsageLockedSwitch, switchOtherUsageLockedThreads],
  );

  const onCancelUsageLockedSwitch = useCallback(() => {
    setPendingUsageLockedSwitch(null);
  }, []);

  /** Resumes this chat, then the others one at a time once it has actually replied. */
  const onResumeAllPaused = useCallback(async () => {
    if (!selectedThreadShell) return;
    if (pauseDraft?.changed.any && stagedSelection && pausedSelection) {
      const selection = stagedSelection;
      const pausedProvider = providers?.find(
        (entry) => entry.instanceId === pausedSelection.instanceId,
      );
      const candidates = pausedProvider
        ? findUsageLockedSwitchCandidates(selection, {
            kind: "similar-config",
            driver: pausedProvider.driver,
            modelClass: modelClassOf(pausedSelection.model),
          })
        : [];
      if (candidates.length === 0) {
        await onResumeSession(selection);
        return;
      }
      setPendingUsageLockedSwitch({
        kind: "similar-config",
        sourceLabel: `${pausedProvider?.displayName ?? pausedProvider?.driver ?? ""} · ${describeModelSelectionName(pausedSelection)}`,
        targetModelName: describeModelSelectionName(selection),
        threads: candidates,
        mode: "before-switch",
        afterThreadId: selectedThreadShell.id,
        applyThisChat: () => onResumeSession(selection),
      });
      return;
    }
    await onResumeSession();
    if (otherPausedThreads.length === 0) return;
    const result = await resumePausedThreadsOnServer({
      environmentId: selectedThreadShell.environmentId,
      input: {
        threadIds: otherPausedThreads.map((thread) => thread.id),
        afterThreadId: selectedThreadShell.id,
      },
    });
    if (result._tag === "Failure") {
      setPendingConnectionError("Could not resume the other chats. This chat is resuming.");
      return;
    }
    defaultBulkResumeStore.start({
      count: otherPausedThreads.length,
      mode: "resume",
      environmentIds: [selectedThreadShell.environmentId],
    });
  }, [
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    onResumeSession,
    otherPausedThreads,
    pauseDraft,
    pausedSelection,
    providers,
    resumePausedThreadsOnServer,
    selectedThreadShell,
    stagedSelection,
  ]);

  const onUpdateModelSelection = useCallback(
    (value: ModelSelection) => {
      if (!selectedThreadKey) {
        return;
      }
      updateComposerDraftSettings(selectedThreadKey, { modelSelection: value });
      if (!selectedThreadShell) return;
      // A paused chat only stages the choice: the card's Resume applies it and asks
      // about similar chats then. Nothing is saved or switched by picking.
      if (canResumeFailedThreadSession(selectedThreadShell)) return;
      const modelChanged = hasThreadModelSelectionChanged({
        threadModelSelection: selectedThreadShell.modelSelection,
        sessionProviderInstanceId: selectedThreadShell.session?.providerInstanceId,
        nextModelSelection: value,
      });
      const candidates = modelChanged ? findUsageLockedSwitchCandidates(value) : [];
      pendingModelSelections.current.set(selectedThreadKey, value);
      const target = {
        environmentId: selectedThreadShell.environmentId,
        input: {
          threadId: selectedThreadShell.id,
          modelSelection: value,
        },
      };
      modelSelectionSyncRef.current = modelSelectionSyncRef.current
        .then(async () => {
          const result = await updateThreadMetadata(target);
          if (AsyncResult.isFailure(result)) {
            pendingModelSelections.current.failed(selectedThreadKey, value);
            setPendingConnectionError(
              "Model selection could not sync to the other devices. Check the connection and select the model again.",
            );
          }
        })
        .catch(() => {
          pendingModelSelections.current.failed(selectedThreadKey, value);
          setPendingConnectionError("Model selection could not sync to the other devices.");
        });
      if (candidates.length > 0) {
        setPendingUsageLockedSwitch({
          kind: "usage-locked",
          targetModelName: describeModelSelectionName(value),
          threads: candidates,
          mode: "after-switch",
        });
      }
    },
    [
      describeModelSelectionName,
      findUsageLockedSwitchCandidates,
      selectedThreadKey,
      selectedThreadShell,
      updateThreadMetadata,
    ],
  );

  const onStopResumingThreads = useCallback(async () => {
    setIsStoppingBulkResume(true);
    try {
      const outcome = await defaultBulkResumeStore.stop(async (targetEnvId) => {
        const result = await stopResumingThreadsOnServer({
          environmentId: targetEnvId,
          input: {},
        });
        return result._tag !== "Failure";
      });
      if (!outcome.allSucceeded) {
        setPendingConnectionError("Could not stop resuming some other chats. Try again.");
      }
    } finally {
      setIsStoppingBulkResume(false);
    }
  }, [stopResumingThreadsOnServer]);

  const onDismissBulkResume = useCallback(() => {
    defaultBulkResumeStore.dismiss();
  }, []);

  return {
    onResumeSession,
    onResetSession,
    pauseDraft,
    stagePausedProvider,
    stagePausedModel,
    stagePausedEffort,
    undoPausedStaged,
    otherPausedThreadCount: otherPausedThreads.length,
    onResumeAllPaused,
    activeBulkResume,
    isStoppingBulkResume,
    onStopResumingThreads,
    onDismissBulkResume,
    pendingUsageLockedSwitch,
    onConfirmUsageLockedSwitch,
    onCancelUsageLockedSwitch,
    isResumingSession: isResumingSession || queuedResume,
    onUpdateModelSelection,
  };
}
