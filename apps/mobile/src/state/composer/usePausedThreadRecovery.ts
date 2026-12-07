import { useAtomValue } from "@effect/atom-react";
import { hasThreadModelSelectionChanged } from "@t3tools/client-runtime/state/composer-drafts";
import { PendingModelSelections } from "@t3tools/client-runtime/state/model-selection-sync";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  canResumeFailedThreadSession,
  findUsageLockedSwitchTargets,
  formatUsageLockedSwitchChoices,
  groupUsageLockedChoicesByEnvironment,
  otherThreadsPausedOn,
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
import { isResumePrompt } from "@t3tools/shared/resumePrompt";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { MobileUsageLockedThreadChoice } from "../../features/threads/SwitchUsageLockedThreadsModal";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { readThreadShells, useThreadShellsWhen } from "../entities";
import { orchestrationEnvironment } from "../orchestration";
import { environmentServerConfigsAtom } from "../server";
import { enqueueThreadOutboxMessage } from "../thread-outbox";
import type { QueuedThreadMessage } from "../thread-outbox-model";
import { threadEnvironment } from "../threads";
import { useAtomCommand } from "../use-atom-command";
import { getComposerDraftSnapshot, updateComposerDraftSettings } from "../use-composer-drafts";
import { setPendingConnectionError } from "../use-remote-environment-registry";
import { defaultBulkResumeStore, type ActiveBulkResumeNotice } from "./bulkResumeState";

export type { ActiveBulkResumeNotice };

type MobilePendingUsageLockedChoice = MobileUsageLockedThreadChoice & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targetSelection: ModelSelection;
};

export interface PendingUsageLockedSwitchState {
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
    (nextSelection: ModelSelection): ReadonlyArray<MobilePendingUsageLockedChoice> => {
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

  const onSwitchPausedModel = useCallback(
    async (nextSelection: ModelSelection) => {
      if (!selectedThreadShell) return;
      const candidates = findUsageLockedSwitchCandidates(nextSelection);
      if (candidates.length > 0) {
        setPendingUsageLockedSwitch({
          targetModelName: describeModelSelectionName(nextSelection),
          threads: candidates,
          mode: "before-switch",
          afterThreadId: selectedThreadShell.id,
          applyThisChat: async () => {
            if (selectedThreadKey) {
              updateComposerDraftSettings(selectedThreadKey, { modelSelection: nextSelection });
            }
            await onResumeSession(nextSelection);
          },
        });
        return;
      }
      if (selectedThreadKey) {
        updateComposerDraftSettings(selectedThreadKey, { modelSelection: nextSelection });
      }
      await onResumeSession(nextSelection);
    },
    [
      describeModelSelectionName,
      findUsageLockedSwitchCandidates,
      onResumeSession,
      selectedThreadKey,
      selectedThreadShell,
    ],
  );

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
        await switchOtherUsageLockedThreads(chosen, pending.afterThreadId);
      }
    },
    [pendingUsageLockedSwitch, switchOtherUsageLockedThreads],
  );

  const onCancelUsageLockedSwitch = useCallback(() => {
    setPendingUsageLockedSwitch(null);
  }, []);

  /** Resumes this chat, then the others one at a time once it has actually replied. */
  const onResumeAllPaused = useCallback(async () => {
    if (!selectedThreadShell) return;
    const draftSelection = selectedThreadKey
      ? getComposerDraftSnapshot(selectedThreadKey).modelSelection
      : null;
    if (
      draftSelection &&
      hasThreadModelSelectionChanged({
        threadModelSelection: selectedThreadShell.modelSelection,
        sessionProviderInstanceId: selectedThreadShell.session?.providerInstanceId,
        nextModelSelection: draftSelection,
      })
    ) {
      await onSwitchPausedModel(draftSelection);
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
    onResumeSession,
    onSwitchPausedModel,
    otherPausedThreads,
    resumePausedThreadsOnServer,
    selectedThreadKey,
    selectedThreadShell,
  ]);

  const onUpdateModelSelection = useCallback(
    (value: ModelSelection) => {
      if (!selectedThreadKey) {
        return;
      }
      updateComposerDraftSettings(selectedThreadKey, { modelSelection: value });
      if (!selectedThreadShell) return;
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
    onSwitchPausedModel,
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
