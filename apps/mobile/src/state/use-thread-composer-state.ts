import { PendingModelSelections } from "@t3tools/client-runtime/state/model-selection-sync";
import { isResumePrompt, RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import {
  parseSideChatSlashCommand,
  sideChatRequestMessage,
} from "@t3tools/shared/sollaFeatureMentions";
import { noSlopRequestMessage, parseNoSlopSlashCommand } from "@t3tools/shared/noSlop";
import { backgroundHeldMessageId, backgroundSendInterruption } from "@t3tools/shared/heldMessages";
import { isSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { buildQuotedPrompt, truncateReplyQuote } from "@t3tools/shared/composerQuote";
import { formatEditedMessagePrompt, makeEditedMessageId } from "@t3tools/shared/messageEdit";
import {
  deriveActiveShipItCta,
  makeShipItMessageId,
  type ShipItCtaItem,
} from "@t3tools/shared/shipIt";
import { buildPlanImplementationPrompt, waitingProposedPlan } from "@t3tools/shared/proposedPlans";
import { isLatestTurnSettled } from "../features/threads/threadPresentation";
import {
  isThreadSessionWorking,
  canResumeFailedThreadSession,
  findUsageLockedSwitchTargets,
  liveBackgroundTasks,
  otherThreadsPausedOn,
  runResumeIncompleteTurn,
} from "@t3tools/client-runtime/state/thread-activity";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert } from "react-native";

import {
  CommandId,
  MessageId,
  ThreadId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationThreadActivity,
  type OrchestrationThreadHistoryWindow,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { deriveActiveWorkStartedAt } from "@t3tools/shared/orchestrationTiming";

import { makeQueuedMessageMetadata } from "../lib/commandMetadata";
import { uuidv4 } from "../lib/uuid";
import {
  convertPastedImagesToAttachments,
  pasteComposerClipboard,
  pickComposerImages,
} from "../lib/composerImages";
import type { DraftComposerImageAttachment } from "../lib/composerImages";
import { scopedThreadKey } from "../lib/scopedEntities";
import { buildThreadFeed } from "../lib/threadActivity";
import { appAtomRegistry } from "../state/atom-registry";
import {
  appendComposerDraftAttachments,
  appendComposerDraftText,
  clearComposerDraftContent,
  composerDraftsAtom,
  ensureComposerDraftsLoaded,
  getComposerDraftSnapshot,
  removeComposerDraftAttachment,
  setComposerDraftText,
  updateComposerDraftSettings,
  useComposerDraft,
} from "./use-composer-drafts";
import {
  setPendingConnectionError,
  useRemoteEnvironmentRuntime,
} from "../state/use-remote-environment-registry";
import type { MobileUsageLockedThreadChoice } from "../features/threads/SwitchUsageLockedThreadsModal";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "./preferences";
import { useSelectedThreadDetailState } from "../state/use-thread-detail";
import { useAtomCommand } from "./use-atom-command";
import { readThreadShells, useThreadShellsWhen } from "./entities";
import { orchestrationEnvironment } from "./orchestration";
import { environmentServerConfigsAtom } from "./server";
import { loadThreadHistory, threadEnvironment } from "./threads";
import { useThreadSelection } from "../state/use-thread-selection";
import { enqueueThreadOutboxMessage } from "./thread-outbox";
import { useThreadOutboxMessages } from "./use-thread-outbox";
import {
  composerFocusRequestsAtom,
  consumeComposerFocusRequest,
  requestComposerFocus,
} from "./composer-focus-requests";
import {
  clearQueuedTurnPromotionRequest,
  collectDeliveredMessageIds,
  nextQueuedMessageToPromote,
  orderedQueuedTurnPromotionMessageIds,
  queuedMessageAutoPromoteDelayMs,
  queuedTurnMessageIds,
  queuedTurnPromotionRequestsAtom,
  queuedTurnPromotionOutcome,
  requestQueuedTurnPromotion,
} from "./thread-queued-turn-promotion";
import { useLatestRef } from "../hooks/useLatestRef";

export function appendReviewCommentToDraft(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<DraftComposerImageAttachment>;
}): void {
  const threadKey = scopedThreadKey(input.environmentId, input.threadId);
  const existing = appAtomRegistry.get(composerDraftsAtom)[threadKey]?.text ?? "";
  const separator = existing.trim().length > 0 && !existing.endsWith("\n") ? "\n\n" : "";
  setComposerDraftText(threadKey, `${existing}${separator}${input.text}`);
  if (input.attachments && input.attachments.length > 0) {
    appendComposerDraftAttachments(threadKey, input.attachments);
  }
}

export function useThreadDraftForThread(input: {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
}) {
  const threadKey =
    input.environmentId && input.threadId
      ? scopedThreadKey(input.environmentId, input.threadId)
      : null;
  const draft = useComposerDraft(threadKey);

  return {
    draftMessage: draft.text,
    draftAttachments: draft.attachments,
  };
}

export function useThreadComposerState() {
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const modelSelectionSyncRef = useRef(Promise.resolve());
  const observedModelSelections = useRef(new Map<string, string>());
  const pendingModelSelections = useRef(new PendingModelSelections());
  const { selectedThread: selectedThreadShell } = useThreadSelection();
  const selectedThreadDetailState = useSelectedThreadDetailState();
  const recentSelectedThreadDetail = Option.getOrNull(selectedThreadDetailState.data);
  const loadThreadHistoryCommand = useAtomCommand(loadThreadHistory, { reportFailure: false });
  const selectedHistoryKey = selectedThreadShell
    ? scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id)
    : null;
  const [loadedHistory, setLoadedHistory] = useState<{
    readonly key: string | null;
    readonly messages: ReadonlyArray<OrchestrationMessage>;
    readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
    readonly window: OrchestrationThreadHistoryWindow | null;
  }>(() => ({
    key: selectedHistoryKey,
    messages: [],
    activities: [],
    window: selectedThreadDetailState.history ?? null,
  }));
  const historyLoadInFlightRef = useRef(false);
  const selectedHistoryKeyRef = useLatestRef(selectedHistoryKey);
  useEffect(() => {
    historyLoadInFlightRef.current = false;
    setLoadedHistory((current) => {
      if (current.key !== selectedHistoryKey) {
        return {
          key: selectedHistoryKey,
          messages: [],
          activities: [],
          window: selectedThreadDetailState.history ?? null,
        };
      }
      if (current.messages.length === 0 && current.activities.length === 0) {
        return { ...current, window: selectedThreadDetailState.history ?? null };
      }
      return current;
    });
  }, [selectedHistoryKey, selectedThreadDetailState.history]);
  const selectedThreadDetail = useMemo(() => {
    if (
      recentSelectedThreadDetail === null ||
      loadedHistory.key !== selectedHistoryKey ||
      (loadedHistory.messages.length === 0 && loadedHistory.activities.length === 0)
    ) {
      return recentSelectedThreadDetail;
    }
    const recentMessageIds = new Set(
      recentSelectedThreadDetail.messages.map((message) => message.id),
    );
    const recentActivityIds = new Set(
      recentSelectedThreadDetail.activities.map((activity) => activity.id),
    );
    return {
      ...recentSelectedThreadDetail,
      messages: [
        ...loadedHistory.messages.filter((message) => !recentMessageIds.has(message.id)),
        ...recentSelectedThreadDetail.messages,
      ],
      activities: [
        ...loadedHistory.activities.filter((activity) => !recentActivityIds.has(activity.id)),
        ...recentSelectedThreadDetail.activities,
      ],
    };
  }, [loadedHistory, recentSelectedThreadDetail, selectedHistoryKey]);
  const olderHistoryWindow =
    loadedHistory.key === selectedHistoryKey
      ? loadedHistory.window
      : (selectedThreadDetailState.history ?? null);
  const hasOlderHistory =
    olderHistoryWindow !== null &&
    (olderHistoryWindow.messageCursor !== null || olderHistoryWindow.activityCursor !== null);
  const olderHistoryMessageCount = Math.max(
    0,
    (olderHistoryWindow?.totalMessages ?? 0) -
      (recentSelectedThreadDetail?.messages.length ?? 0) -
      loadedHistory.messages.length,
  );
  const [olderHistoryLoading, setOlderHistoryLoading] = useState(false);
  const onLoadOlderHistory = useCallback(async () => {
    if (
      selectedThreadShell === null ||
      olderHistoryWindow === null ||
      historyLoadInFlightRef.current ||
      (olderHistoryWindow.messageCursor === null && olderHistoryWindow.activityCursor === null)
    ) {
      return;
    }
    historyLoadInFlightRef.current = true;
    setOlderHistoryLoading(true);
    const requestedKey = selectedHistoryKey;
    try {
      const result = await loadThreadHistoryCommand({
        environmentId: selectedThreadShell.environmentId,
        input: {
          threadId: selectedThreadShell.id,
          page: {
            ...(olderHistoryWindow.messageCursor === null
              ? {}
              : {
                  beforeMessageCreatedAt: olderHistoryWindow.messageCursor.createdAt,
                  beforeMessageId: olderHistoryWindow.messageCursor.messageId,
                }),
            ...(olderHistoryWindow.activityCursor === null
              ? {}
              : {
                  beforeActivityCreatedAt: olderHistoryWindow.activityCursor.createdAt,
                  beforeActivityId: olderHistoryWindow.activityCursor.activityId,
                }),
            limit: 150,
          },
        },
      });
      const commandValue = AsyncResult.value(result);
      if (Option.isNone(commandValue) || Option.isNone(commandValue.value)) return;
      const page = commandValue.value.value;
      if (selectedHistoryKeyRef.current !== requestedKey) return;
      setLoadedHistory((current) => {
        if (current.key !== requestedKey) return current;
        const knownMessages = new Set(current.messages.map((message) => message.id));
        const knownActivities = new Set(current.activities.map((activity) => activity.id));
        return {
          ...current,
          messages: [
            ...page.messages.filter((message) => !knownMessages.has(message.id)),
            ...current.messages,
          ],
          activities: [
            ...page.activities.filter((activity) => !knownActivities.has(activity.id)),
            ...current.activities,
          ],
          window: page.history,
        };
      });
    } finally {
      historyLoadInFlightRef.current = false;
      if (selectedHistoryKeyRef.current === requestedKey) setOlderHistoryLoading(false);
    }
  }, [loadThreadHistoryCommand, olderHistoryWindow, selectedHistoryKey, selectedThreadShell]);
  const composerDrafts = useAtomValue(composerDraftsAtom);
  const queuedMessagesByThreadKey = useThreadOutboxMessages();
  const queuedTurnPromotionRequests = useAtomValue(queuedTurnPromotionRequestsAtom);
  const composerFocusRequests = useAtomValue(composerFocusRequestsAtom);

  useEffect(() => {
    ensureComposerDraftsLoaded();
  }, []);

  const selectedThreadKey = selectedThreadShell
    ? scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id)
    : null;
  const selectedThreadQueuedMessages = useMemo(
    () => (selectedThreadKey ? (queuedMessagesByThreadKey[selectedThreadKey] ?? []) : []),
    [queuedMessagesByThreadKey, selectedThreadKey],
  );
  const selectedThreadFeed = useMemo(
    () => (selectedThreadDetail ? buildThreadFeed(selectedThreadDetail) : []),
    [selectedThreadDetail],
  );

  const selectedDraft = selectedThreadKey ? composerDrafts[selectedThreadKey] : null;
  const draftMessage = selectedDraft?.text ?? "";
  const draftAttachments = selectedDraft?.attachments ?? [];
  const selectedThreadQueueCount = selectedThreadQueuedMessages.length;
  const selectedThread = selectedThreadDetail ?? selectedThreadShell;
  const composerFocusRequest = selectedThreadKey
    ? (composerFocusRequests[selectedThreadKey] ?? null)
    : null;
  const onConsumeComposerFocusRequest = useCallback(() => {
    if (selectedThreadKey && composerFocusRequest !== null) {
      consumeComposerFocusRequest(selectedThreadKey, composerFocusRequest);
    }
  }, [composerFocusRequest, selectedThreadKey]);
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
  const modelSelection = selectedDraft?.modelSelection ?? selectedThread?.modelSelection ?? null;
  const runtimeMode = selectedDraft?.runtimeMode ?? selectedThread?.runtimeMode ?? null;
  const interactionMode = selectedDraft?.interactionMode ?? selectedThread?.interactionMode ?? null;

  const selectedThreadSessionActivity = useMemo(() => {
    const selectedThread = selectedThreadDetail ?? selectedThreadShell;
    if (!selectedThread?.session) {
      return null;
    }

    return {
      orchestrationStatus: selectedThread.session.status,
      activeTurnId: selectedThread.session.activeTurnId ?? undefined,
    };
  }, [selectedThreadDetail, selectedThreadShell]);

  const activeWorkStartedAt = useMemo(() => {
    const selectedThread = selectedThreadDetail ?? selectedThreadShell;
    if (!selectedThread) {
      return null;
    }

    return deriveActiveWorkStartedAt(
      selectedThread.latestTurn,
      selectedThreadSessionActivity,
      null,
    );
  }, [selectedThreadDetail, selectedThreadSessionActivity, selectedThreadShell]);

  // The turn settled but the tasks it started are still running: the feed
  // keeps a working row naming them rather than reading as done.
  const backgroundWork = useMemo(
    () =>
      activeWorkStartedAt === null ? liveBackgroundTasks(selectedThreadShell, Date.now()) : null,
    [activeWorkStartedAt, selectedThreadShell],
  );

  const activeThreadBusy = isThreadSessionWorking(selectedThread);
  const serverQueuedMessageIds = useMemo(
    () =>
      selectedThreadDetail
        ? queuedTurnMessageIds({
            messages: selectedThreadDetail.messages,
            activities: selectedThreadDetail.activities,
            activeWorkStartedAt,
          })
        : [],
    [activeWorkStartedAt, selectedThreadDetail],
  );
  const localQueuedMessageIds = useMemo(
    () => selectedThreadQueuedMessages.map((message) => message.messageId),
    [selectedThreadQueuedMessages],
  );
  const serverProjectedMessageIds = useMemo(
    () => selectedThreadDetail?.messages.map((message) => message.id) ?? [],
    [selectedThreadDetail],
  );
  const hasQueuedSendNow =
    activeThreadBusy &&
    selectedThread?.session?.providerName?.toLowerCase() === "grok" &&
    (selectedThreadQueueCount > 0 || serverQueuedMessageIds.length > 0);
  const queuedSendNowMessageIds = useMemo(
    () =>
      orderedQueuedTurnPromotionMessageIds({
        localMessages: selectedThreadQueuedMessages,
        serverMessages: selectedThreadDetail?.messages ?? [],
        serverQueuedMessageIds,
      }),
    [selectedThreadDetail, selectedThreadQueuedMessages, serverQueuedMessageIds],
  );
  const queuedTurnPromotionState =
    selectedThreadKey !== null ? queuedTurnPromotionRequests[selectedThreadKey] : undefined;
  const queuedMessagePromotionInFlight = queuedTurnPromotionState !== undefined;
  const deliveredQueuedMessageIds = useMemo(
    () => collectDeliveredMessageIds(selectedThreadDetail?.activities ?? []),
    [selectedThreadDetail],
  );
  const awaitingQueuedDeliveryIdsRef = useRef<string[]>([]);
  const [queuedGrokDrainActive, setQueuedGrokDrainActive] = useState(false);
  const isPromotingQueuedMessages =
    queuedMessagePromotionInFlight || (queuedGrokDrainActive && hasQueuedSendNow);
  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = [];
    setQueuedGrokDrainActive(false);
  }, [selectedThreadKey]);

  useEffect(() => {
    if (!selectedThreadShell || !selectedThreadDetail || !queuedTurnPromotionState) {
      return;
    }
    const outcome = queuedTurnPromotionOutcome({
      state: queuedTurnPromotionState,
      projectedMessageIds: serverProjectedMessageIds,
      activities: selectedThreadDetail.activities,
    });
    if (outcome === null) return;
    clearQueuedTurnPromotionRequest(queuedTurnPromotionState);
    if (outcome.status === "failed") {
      setQueuedGrokDrainActive(false);
      awaitingQueuedDeliveryIdsRef.current = [];
      setPendingConnectionError(outcome.detail);
    }
  }, [
    queuedTurnPromotionState,
    selectedThreadDetail,
    selectedThreadShell,
    serverProjectedMessageIds,
  ]);

  const onPromoteQueuedMessages = useCallback(() => {
    if (!selectedThreadShell || !hasQueuedSendNow) return;
    const nextMessageId = nextQueuedMessageToPromote({
      queuedMessageIds: queuedSendNowMessageIds,
      deliveredMessageIds: deliveredQueuedMessageIds,
      promotionInFlight: queuedMessagePromotionInFlight,
      awaitingDeliveryMessageIds: awaitingQueuedDeliveryIdsRef.current,
    });
    if (nextMessageId === null) return;
    awaitingQueuedDeliveryIdsRef.current = [nextMessageId];
    setQueuedGrokDrainActive(true);
    requestQueuedTurnPromotion({
      commandId: CommandId.make(uuidv4()),
      environmentId: selectedThreadShell.environmentId,
      messageIds: [MessageId.make(nextMessageId)],
      serverProjectionRequiredMessageIds: localQueuedMessageIds.some(
        (messageId) => messageId === nextMessageId,
      )
        ? [MessageId.make(nextMessageId)]
        : [],
      threadId: selectedThreadShell.id,
    });
  }, [
    deliveredQueuedMessageIds,
    hasQueuedSendNow,
    localQueuedMessageIds,
    queuedMessagePromotionInFlight,
    queuedSendNowMessageIds,
    selectedThreadShell,
  ]);

  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = awaitingQueuedDeliveryIdsRef.current.filter(
      (messageId) => !deliveredQueuedMessageIds.has(messageId),
    );
    if (!hasQueuedSendNow && awaitingQueuedDeliveryIdsRef.current.length === 0) {
      if (queuedGrokDrainActive) setQueuedGrokDrainActive(false);
      return;
    }
    const nextMessageId = nextQueuedMessageToPromote({
      queuedMessageIds: queuedSendNowMessageIds,
      deliveredMessageIds: deliveredQueuedMessageIds,
      promotionInFlight: queuedMessagePromotionInFlight,
      awaitingDeliveryMessageIds: awaitingQueuedDeliveryIdsRef.current,
    });
    if (nextMessageId === null) return;
    const delayMs = queuedMessageAutoPromoteDelayMs(queuedGrokDrainActive);
    const timer = setTimeout(() => {
      onPromoteQueuedMessages();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    deliveredQueuedMessageIds,
    hasQueuedSendNow,
    onPromoteQueuedMessages,
    queuedGrokDrainActive,
    queuedMessagePromotionInFlight,
    queuedSendNowMessageIds,
  ]);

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
  const environmentRuntime = useRemoteEnvironmentRuntime(
    selectedThreadShell?.environmentId ?? null,
  );
  const environmentServerConfig = environmentRuntime?.serverConfig ?? null;
  type MobilePendingUsageLockedChoice = MobileUsageLockedThreadChoice & {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly targetSelection: ModelSelection;
  };
  const [pendingUsageLockedSwitch, setPendingUsageLockedSwitch] = useState<{
    readonly targetModelName: string;
    readonly threads: ReadonlyArray<MobilePendingUsageLockedChoice>;
    readonly mode: "before-switch" | "after-switch";
    readonly afterThreadId?: ThreadId;
    readonly applyThisChat?: () => Promise<void>;
  } | null>(null);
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
      return targets.map((target) => {
        const providers =
          allServerConfigs.get(target.environmentId)?.providers ??
          environmentServerConfig?.providers ??
          [];
        const instanceId =
          target.thread.session?.providerInstanceId ?? target.thread.modelSelection.instanceId;
        const provider = providers.find((entry) => entry.instanceId === instanceId);
        const providerLabel = provider?.displayName ?? provider?.driver ?? String(instanceId);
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
  const resumePausedThreadsOnServer = useAtomCommand(orchestrationEnvironment.resumePausedThreads, {
    reportFailure: false,
  });
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, {
    reportFailure: false,
  });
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
      const byEnvironment = new Map<
        EnvironmentId,
        { readonly targetSelection: ModelSelection; readonly threadIds: ThreadId[] }
      >();
      for (const choice of choices) {
        updateComposerDraftSettings(scopedThreadKey(choice.environmentId, choice.threadId), {
          modelSelection: choice.targetSelection,
        });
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
      const results = await Promise.all(
        [...byEnvironment.entries()].map(([targetEnvId, group]) =>
          resumePausedThreadsOnServer({
            environmentId: targetEnvId,
            input: {
              threadIds: group.threadIds,
              ...(afterThreadId !== undefined && targetEnvId === selectedThreadShell.environmentId
                ? { afterThreadId }
                : {}),
              modelSelection: group.targetSelection,
            },
          }),
        ),
      );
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
      (draftSelection.instanceId !== selectedThreadShell.modelSelection.instanceId ||
        draftSelection.model !== selectedThreadShell.modelSelection.model ||
        (selectedThreadShell.session?.providerInstanceId != null &&
          draftSelection.instanceId !== selectedThreadShell.session.providerInstanceId))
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
    }
  }, [
    onResumeSession,
    onResetSession,
    onSwitchPausedModel,
    otherPausedThreads,
    resumePausedThreadsOnServer,
    selectedThreadKey,
    selectedThreadShell,
  ]);

  const backgroundInterruptionFor = useCallback(
    (selection: ModelSelection, text: string) => {
      const session = selectedThreadShell?.session;
      const currentSelection = (selectedThreadDetail ?? selectedThreadShell)?.modelSelection;
      const provider = environmentServerConfig?.providers.find(
        (entry) => entry.instanceId === session?.providerInstanceId,
      );
      return backgroundSendInterruption({
        hasRunningBackgroundTask: liveBackgroundTasks(selectedThreadShell, Date.now()) !== null,
        turnRunning: session?.status === "running" && session.activeTurnId !== null,
        providerDriver: provider?.driver ?? session?.providerName ?? null,
        supportsLiveSteering: provider?.supportsLiveSteering,
        replacesSession:
          session != null &&
          session.status !== "stopped" &&
          (isSettingsUpdatePrompt(text) ||
            selection.instanceId !== (session.providerInstanceId ?? currentSelection?.instanceId) ||
            (provider?.requiresNewThreadForModelChange === true &&
              selection.model !== currentSelection?.model)),
      });
    },
    [environmentServerConfig, selectedThreadDetail, selectedThreadShell],
  );

  const onSendMessage = useCallback(
    async (options?: { readonly allowEmptyResume?: boolean; readonly promptOverride?: string }) => {
      if (!selectedThreadShell) {
        return null;
      }

      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      const draft = getComposerDraftSnapshot(threadKey);
      const thread = selectedThreadDetail ?? selectedThreadShell;
      const promptOverride = options?.promptOverride?.trim();
      const trimmedDraftText = draft.text.trim();
      const attachments = draft.attachments;
      const isEmptyDraft =
        !promptOverride && trimmedDraftText.length === 0 && attachments.length === 0;
      if (isEmptyDraft && hasQueuedSendNow) {
        onPromoteQueuedMessages();
        return null;
      }
      const hasThreadHistory =
        (selectedThreadDetail?.messages.length ?? 0) > 0 || selectedThreadShell.latestTurn !== null;
      if (isEmptyDraft && !(options?.allowEmptyResume === true && hasThreadHistory)) {
        return null;
      }
      const sideChatTask =
        promptOverride || isEmptyDraft ? null : parseSideChatSlashCommand(trimmedDraftText);
      if (sideChatTask === "") {
        Alert.alert("Give the side chat a task", "For example: /sidechat check the failing tests");
        return null;
      }
      const noSlopFields =
        promptOverride || isEmptyDraft ? null : parseNoSlopSlashCommand(trimmedDraftText);
      if (noSlopFields === "") {
        Alert.alert(
          "Say which field(s) to audit",
          "For example: /noslop UI/UX design, programming",
        );
        return null;
      }
      const text = promptOverride
        ? promptOverride
        : isEmptyDraft
          ? RESUME_PROMPT
          : sideChatTask !== null
            ? sideChatRequestMessage(sideChatTask)
            : noSlopFields !== null
              ? noSlopRequestMessage(noSlopFields)
              : trimmedDraftText;

      const metadata = makeQueuedMessageMetadata();
      const modelSelection = draft.modelSelection ?? thread.modelSelection;
      const interruption = backgroundInterruptionFor(modelSelection, text);
      const messageId = MessageId.make(
        interruption
          ? backgroundHeldMessageId(metadata.messageId, interruption)
          : metadata.messageId,
      );
      try {
        await enqueueThreadOutboxMessage({
          environmentId: selectedThreadShell.environmentId,
          threadId: selectedThreadShell.id,
          messageId,
          commandId: CommandId.make(metadata.commandId),
          text,
          attachments,
          modelSelection,
          runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
          interactionMode: draft.interactionMode ?? thread.interactionMode,
          createdAt: metadata.createdAt,
        });
        clearComposerDraftContent(threadKey);
        return messageId;
      } catch (error) {
        setPendingConnectionError(
          error instanceof Error ? error.message : "Failed to save the queued message.",
        );
        return null;
      }
    },
    [
      hasQueuedSendNow,
      onPromoteQueuedMessages,
      selectedThreadDetail,
      selectedThreadShell,
      backgroundInterruptionFor,
    ],
  );

  const onEditMessage = useCallback(
    async (input: {
      readonly messageId: MessageId;
      readonly originalText: string;
      readonly editedText: string;
    }): Promise<boolean> => {
      if (!selectedThreadShell) return false;
      const editedTrimmed = input.editedText.trim();
      if (editedTrimmed.length === 0 || editedTrimmed === input.originalText.trim()) {
        return false;
      }
      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      const draft = getComposerDraftSnapshot(threadKey);
      const thread = selectedThreadDetail ?? selectedThreadShell;
      const metadata = makeQueuedMessageMetadata();
      const baseEditId = makeEditedMessageId(input.messageId, metadata.messageId);
      const prompt = formatEditedMessagePrompt({
        originalText: input.originalText,
        editedText: editedTrimmed,
      });
      const modelSelection = draft.modelSelection ?? thread.modelSelection;
      const interruption = backgroundInterruptionFor(modelSelection, prompt);
      const editMessageId = MessageId.make(
        interruption ? backgroundHeldMessageId(baseEditId, interruption) : baseEditId,
      );
      try {
        await enqueueThreadOutboxMessage({
          environmentId: selectedThreadShell.environmentId,
          threadId: selectedThreadShell.id,
          messageId: editMessageId,
          commandId: CommandId.make(metadata.commandId),
          text: prompt,
          attachments: [],
          modelSelection,
          runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
          interactionMode: draft.interactionMode ?? thread.interactionMode,
          createdAt: metadata.createdAt,
        });
        return true;
      } catch (error) {
        setPendingConnectionError(
          error instanceof Error ? error.message : "Failed to send the edited message.",
        );
        return false;
      }
    },
    [selectedThreadDetail, selectedThreadShell, backgroundInterruptionFor],
  );

  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const persistedDismissedShipItIds = useMemo(
    () => Option.getOrUndefined(AsyncResult.value(preferencesResult))?.dismissedShipItCtaIds ?? [],
    [preferencesResult],
  );
  const [localDismissedShipItIds, setLocalDismissedShipItIds] = useState<readonly string[]>([]);
  const dismissedShipItCtaIds = useMemo(
    () => new Set<string>([...persistedDismissedShipItIds, ...localDismissedShipItIds]),
    [localDismissedShipItIds, persistedDismissedShipItIds],
  );

  const dismissShipItCta = useCallback(
    (ctaId: string) => {
      setLocalDismissedShipItIds((current) =>
        current.includes(ctaId) ? current : [...current, ctaId].slice(-100),
      );
      const merged = Array.from(
        new Set([...persistedDismissedShipItIds, ...localDismissedShipItIds, ctaId]),
      ).slice(-100);
      savePreferences({ dismissedShipItCtaIds: merged });
    },
    [localDismissedShipItIds, persistedDismissedShipItIds, savePreferences],
  );

  const activeShipItCta = useMemo(() => {
    if (!selectedThreadDetail) return null;
    const serverMessageIds = new Set<string>(selectedThreadDetail.messages.map((m) => m.id));
    const combinedMessages = [
      ...selectedThreadDetail.messages,
      ...selectedThreadQueuedMessages
        .filter((queued) => !serverMessageIds.has(queued.messageId))
        .map((queued) => ({
          id: queued.messageId,
          role: "user" as const,
          createdAt: queued.createdAt,
          text: queued.text,
        })),
    ];
    return deriveActiveShipItCta({
      activities: selectedThreadDetail.activities,
      messages: combinedMessages,
      dismissedCtaIds: dismissedShipItCtaIds,
    });
  }, [dismissedShipItCtaIds, selectedThreadDetail, selectedThreadQueuedMessages]);

  const selectedThreadActivities = useMemo(
    () => selectedThreadDetail?.activities ?? [],
    [selectedThreadDetail],
  );

  const onConfirmShipIt = useCallback(
    async (cta: ShipItCtaItem): Promise<boolean> => {
      if (!selectedThreadShell) return false;
      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      const draft = getComposerDraftSnapshot(threadKey);
      const thread = selectedThreadDetail ?? selectedThreadShell;
      const metadata = makeQueuedMessageMetadata();
      const baseShipId = makeShipItMessageId(cta.ctaId, metadata.messageId);
      const modelSelection = draft.modelSelection ?? thread.modelSelection;
      const interruption = backgroundInterruptionFor(modelSelection, cta.prompt);
      const shipMessageId = MessageId.make(
        interruption ? backgroundHeldMessageId(baseShipId, interruption) : baseShipId,
      );
      try {
        await enqueueThreadOutboxMessage({
          environmentId: selectedThreadShell.environmentId,
          threadId: selectedThreadShell.id,
          messageId: shipMessageId,
          commandId: CommandId.make(metadata.commandId),
          text: cta.prompt,
          attachments: [],
          modelSelection,
          runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
          interactionMode: draft.interactionMode ?? thread.interactionMode,
          createdAt: metadata.createdAt,
        });
        dismissShipItCta(cta.ctaId);
        return true;
      } catch (error) {
        setPendingConnectionError(
          error instanceof Error ? error.message : "Failed to send Ship it.",
        );
        return false;
      }
    },
    [dismissShipItCta, selectedThreadDetail, selectedThreadShell, backgroundInterruptionFor],
  );

  const onReplyToMessage = useCallback(
    (text: string) => {
      if (!selectedThreadKey) return;
      const quoted = truncateReplyQuote(text);
      if (quoted.length === 0) return;
      const current = getComposerDraftSnapshot(selectedThreadKey).text;
      const { prompt } = buildQuotedPrompt({ prompt: current, selection: quoted });
      if (prompt !== current) {
        setComposerDraftText(selectedThreadKey, prompt);
      }
      requestComposerFocus(selectedThreadKey);
    },
    [selectedThreadKey],
  );

  // The plan this thread is waiting on: its newest plan, still open, once the
  // turn that proposed it has settled. Rule: @t3tools/shared/proposedPlans.
  const pendingProposedPlan = useMemo(() => {
    if (
      !selectedThreadDetail ||
      !isLatestTurnSettled(selectedThreadDetail.latestTurn, selectedThreadDetail.session)
    ) {
      return null;
    }
    return waitingProposedPlan(selectedThreadDetail.proposedPlans);
  }, [selectedThreadDetail]);
  const implementInFlightRef = useRef(false);
  const [isImplementingProposedPlan, setIsImplementingProposedPlan] = useState(false);
  // Same message, mode, and plan reference as the web Implement button, so the
  // server marks exactly this plan implemented. Agent stays Agent.
  const onImplementProposedPlan = useCallback(async () => {
    const plan = pendingProposedPlan;
    if (!selectedThreadShell || !selectedThreadDetail || !plan || implementInFlightRef.current) {
      return;
    }
    const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    const draft = getComposerDraftSnapshot(threadKey);
    const implementationMode =
      (draft.interactionMode ?? selectedThreadDetail.interactionMode) === "agent"
        ? "agent"
        : "default";
    const metadata = makeQueuedMessageMetadata();
    implementInFlightRef.current = true;
    setIsImplementingProposedPlan(true);
    try {
      await enqueueThreadOutboxMessage({
        environmentId: selectedThreadShell.environmentId,
        threadId: selectedThreadShell.id,
        messageId: MessageId.make(metadata.messageId),
        commandId: CommandId.make(metadata.commandId),
        text: buildPlanImplementationPrompt(plan.planMarkdown),
        attachments: [],
        modelSelection: draft.modelSelection ?? selectedThreadDetail.modelSelection,
        runtimeMode: draft.runtimeMode ?? selectedThreadDetail.runtimeMode,
        interactionMode: implementationMode,
        sourceProposedPlanId: plan.id,
        createdAt: metadata.createdAt,
      });
      updateComposerDraftSettings(threadKey, { interactionMode: implementationMode });
    } catch (error) {
      setPendingConnectionError(
        error instanceof Error ? error.message : "Could not start implementing the plan.",
      );
    } finally {
      implementInFlightRef.current = false;
      setIsImplementingProposedPlan(false);
    }
  }, [pendingProposedPlan, selectedThreadDetail, selectedThreadShell]);

  const closeProposedPlanCommand = useAtomCommand(
    threadEnvironment.closeProposedPlan,
    "plan close",
  );
  const reopenProposedPlanCommand = useAtomCommand(
    threadEnvironment.reopenProposedPlan,
    "plan reopen",
  );
  // The plan just closed here, kept so the phone can offer Reopen: it shows no
  // plan history, and undoing a slip should not need another device.
  const [closedProposedPlan, setClosedProposedPlan] = useState<{
    readonly threadKey: string;
    readonly plan: OrchestrationProposedPlan;
  } | null>(null);
  const recentlyClosedProposedPlan =
    pendingProposedPlan === null && closedProposedPlan?.threadKey === selectedThreadKey
      ? closedProposedPlan.plan
      : null;
  // Sets the plan aside without sending the agent anything, for a plan the
  // person will not answer.
  const onCloseProposedPlan = useCallback(async () => {
    const plan = pendingProposedPlan;
    if (!selectedThreadShell || !plan) return;
    const result = await closeProposedPlanCommand({
      environmentId: selectedThreadShell.environmentId,
      input: { threadId: selectedThreadShell.id, planId: plan.id },
    });
    if (result._tag === "Success") {
      setClosedProposedPlan({
        threadKey: scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id),
        plan,
      });
    }
  }, [closeProposedPlanCommand, pendingProposedPlan, selectedThreadShell]);
  const onReopenProposedPlan = useCallback(async () => {
    const plan = recentlyClosedProposedPlan;
    if (!selectedThreadShell || !plan) return;
    const result = await reopenProposedPlanCommand({
      environmentId: selectedThreadShell.environmentId,
      input: { threadId: selectedThreadShell.id, planId: plan.id },
    });
    if (result._tag === "Success") setClosedProposedPlan(null);
  }, [recentlyClosedProposedPlan, reopenProposedPlanCommand, selectedThreadShell]);

  const onChangeDraftMessage = useCallback(
    (value: string) => {
      if (!selectedThreadShell) {
        return;
      }

      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      setComposerDraftText(threadKey, value);
    },
    [selectedThreadShell],
  );

  const onPickDraftImages = useCallback(async () => {
    if (!selectedThreadShell) {
      return;
    }

    const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    const result = await pickComposerImages({
      existingCount: composerDrafts[threadKey]?.attachments.length ?? 0,
    });
    if (result.images.length > 0) {
      appendComposerDraftAttachments(threadKey, result.images);
    }
    if (result.error) {
      setPendingConnectionError(result.error);
    }
  }, [composerDrafts, selectedThreadShell]);

  const onPasteIntoDraft = useCallback(async () => {
    if (!selectedThreadShell) {
      return;
    }

    const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    const result = await pasteComposerClipboard({
      existingCount: composerDrafts[threadKey]?.attachments.length ?? 0,
    });
    if (result.images.length > 0) {
      appendComposerDraftAttachments(threadKey, result.images);
    }
    if (result.text) {
      appendComposerDraftText(threadKey, result.text);
    }
    if (result.error) {
      setPendingConnectionError(result.error);
    }
  }, [composerDrafts, selectedThreadShell]);

  const onNativePasteImages = useCallback(
    async (uris: ReadonlyArray<string>) => {
      if (!selectedThreadShell || uris.length === 0) {
        return;
      }

      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      try {
        const images = await convertPastedImagesToAttachments({
          uris,
          existingCount: composerDrafts[threadKey]?.attachments.length ?? 0,
        });
        if (images.length > 0) {
          appendComposerDraftAttachments(threadKey, images);
        }
      } catch (error) {
        console.error("[native paste] error converting images", {
          environmentId: selectedThreadShell.environmentId,
          threadId: selectedThreadShell.id,
          uriCount: uris.length,
          ...safeErrorLogAttributes(error),
        });
      }
    },
    [composerDrafts, selectedThreadShell],
  );

  const onRemoveDraftImage = useCallback(
    (imageId: string) => {
      if (!selectedThreadShell) {
        return;
      }

      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      removeComposerDraftAttachment(threadKey, imageId);
    },
    [selectedThreadShell],
  );

  const onUpdateModelSelection = useCallback(
    (value: ModelSelection) => {
      if (!selectedThreadKey) {
        return;
      }
      updateComposerDraftSettings(selectedThreadKey, { modelSelection: value });
      if (!selectedThreadShell) return;
      const modelChanged =
        selectedThreadShell.modelSelection.instanceId !== value.instanceId ||
        selectedThreadShell.modelSelection.model !== value.model ||
        (selectedThreadShell.session?.providerInstanceId != null &&
          selectedThreadShell.session.providerInstanceId !== value.instanceId);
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

  const onUpdateRuntimeMode = useCallback(
    (value: RuntimeMode) => {
      if (!selectedThreadKey) {
        return;
      }
      updateComposerDraftSettings(selectedThreadKey, { runtimeMode: value });
    },
    [selectedThreadKey],
  );

  const onUpdateInteractionMode = useCallback(
    (value: ProviderInteractionMode) => {
      if (!selectedThreadKey) {
        return;
      }
      updateComposerDraftSettings(selectedThreadKey, { interactionMode: value });
    },
    [selectedThreadKey],
  );

  return {
    selectedThreadFeed,
    hasOlderHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    onLoadOlderHistory,
    selectedThreadQueueCount: selectedThreadQueueCount + serverQueuedMessageIds.length,
    hasQueuedSendNow,
    isPromotingQueuedMessages,
    composerFocusRequest,
    onConsumeComposerFocusRequest,
    activeWorkStartedAt,
    backgroundWork,
    draftMessage,
    draftAttachments,
    modelSelection,
    runtimeMode,
    interactionMode,
    activeThreadBusy,
    onChangeDraftMessage,
    onPickDraftImages,
    onPasteIntoDraft,
    onNativePasteImages,
    onRemoveDraftImage,
    onSendMessage,
    onEditMessage,
    activeShipItCta,
    selectedThreadActivities,
    onConfirmShipIt,
    onDismissShipItCta: dismissShipItCta,
    onReplyToMessage,
    pendingProposedPlan,
    onImplementProposedPlan,
    isImplementingProposedPlan,
    onCloseProposedPlan,
    recentlyClosedProposedPlan,
    onReopenProposedPlan,
    onResumeSession,
    onResetSession,
    onSwitchPausedModel,
    otherPausedThreadCount: otherPausedThreads.length,
    onResumeAllPaused,
    pendingUsageLockedSwitch,
    onConfirmUsageLockedSwitch,
    onCancelUsageLockedSwitch,
    isResumingSession: isResumingSession || queuedResume,
    onPromoteQueuedMessages,
    onUpdateModelSelection,
    onUpdateRuntimeMode,
    onUpdateInteractionMode,
  };
}
