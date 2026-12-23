import { useAtomValue } from "@effect/atom-react";
import { appendComposerDraftParagraphText } from "@t3tools/client-runtime/state/composer-drafts";
import {
  isThreadSessionWorking,
  liveBackgroundTasks,
} from "@t3tools/client-runtime/state/thread-activity";
import type { EnvironmentId, ModelSelection, ThreadId } from "@t3tools/contracts";
import { backgroundSendInterruption } from "@t3tools/shared/heldMessages";
import { deriveActiveWorkStartedAt } from "@t3tools/shared/orchestrationTiming";
import { isSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import * as Option from "effect/Option";
import { useCallback, useEffect, useMemo } from "react";

import type { DraftComposerImageAttachment } from "../lib/composerImages";
import { scopedThreadKey } from "../lib/scopedEntities";
import { buildThreadFeed } from "../lib/threadActivity";
import { appAtomRegistry } from "./atom-registry";
import { composerFocusRequestsAtom, consumeComposerFocusRequest } from "./composer-focus-requests";
import { useComposerDraftActions } from "./composer/useComposerDraftActions";
import { usePausedThreadRecovery } from "./composer/usePausedThreadRecovery";
import { useProposedPlanActions } from "./composer/useProposedPlanActions";
import { useQueuedTurnPromotion } from "./composer/useQueuedTurnPromotion";
import { useShipItActions } from "./composer/useShipItActions";
import { useThreadHistoryPagination } from "./composer/useThreadHistoryPagination";
import {
  appendComposerDraftAttachments,
  composerDraftsAtom,
  ensureComposerDraftsLoaded,
  setComposerDraftText,
  useComposerDraft,
} from "./use-composer-drafts";
import { useRemoteEnvironmentRuntime } from "./use-remote-environment-registry";
import { useSelectedThreadDetailState } from "./use-thread-detail";
import { useThreadOutboxMessages } from "./use-thread-outbox";
import { useThreadSelection } from "./use-thread-selection";

export function appendReviewCommentToDraft(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<DraftComposerImageAttachment>;
}): void {
  const threadKey = scopedThreadKey(input.environmentId, input.threadId);
  const existing = appAtomRegistry.get(composerDraftsAtom)[threadKey]?.text ?? "";
  setComposerDraftText(threadKey, appendComposerDraftParagraphText(existing, input.text));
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
  const { selectedThread: selectedThreadShell } = useThreadSelection();
  const selectedThreadDetailState = useSelectedThreadDetailState();
  const recentSelectedThreadDetail = Option.getOrNull(selectedThreadDetailState.data);
  const selectedThreadKey = selectedThreadShell
    ? scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id)
    : null;

  const {
    selectedThreadDetail,
    hasOlderHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    onLoadOlderHistory,
  } = useThreadHistoryPagination({
    selectedThreadShell,
    selectedThreadKey,
    recentSelectedThreadDetail,
    initialHistoryWindow: selectedThreadDetailState.history ?? null,
  });

  const composerDrafts = useAtomValue(composerDraftsAtom);
  const queuedMessagesByThreadKey = useThreadOutboxMessages();
  const composerFocusRequests = useAtomValue(composerFocusRequestsAtom);

  useEffect(() => {
    ensureComposerDraftsLoaded();
  }, []);

  const selectedThreadQueuedMessages = useMemo(
    () => (selectedThreadKey ? (queuedMessagesByThreadKey[selectedThreadKey] ?? []) : []),
    [queuedMessagesByThreadKey, selectedThreadKey],
  );
  const hasRunningBackgroundTask = liveBackgroundTasks(selectedThreadShell, Date.now()) !== null;
  const selectedThreadFeed = useMemo(
    () =>
      selectedThreadDetail
        ? buildThreadFeed(selectedThreadDetail, { hasRunningBackgroundTask })
        : [],
    [hasRunningBackgroundTask, selectedThreadDetail],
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

  const modelSelection = selectedDraft?.modelSelection ?? selectedThread?.modelSelection ?? null;
  const runtimeMode = selectedDraft?.runtimeMode ?? selectedThread?.runtimeMode ?? null;
  const interactionMode = selectedDraft?.interactionMode ?? selectedThread?.interactionMode ?? null;

  const selectedThreadSessionActivity = useMemo(() => {
    const thread = selectedThreadDetail ?? selectedThreadShell;
    if (!thread?.session) {
      return null;
    }

    return {
      orchestrationStatus: thread.session.status,
      activeTurnId: thread.session.activeTurnId ?? undefined,
    };
  }, [selectedThreadDetail, selectedThreadShell]);

  const activeWorkStartedAt = useMemo(() => {
    const thread = selectedThreadDetail ?? selectedThreadShell;
    if (!thread) {
      return null;
    }

    return deriveActiveWorkStartedAt(thread.latestTurn, selectedThreadSessionActivity, null);
  }, [selectedThreadDetail, selectedThreadSessionActivity, selectedThreadShell]);

  // The turn settled but the tasks it started are still running: the feed
  // keeps a working row naming them rather than reading as done.
  const backgroundWork = useMemo(
    () =>
      activeWorkStartedAt === null ? liveBackgroundTasks(selectedThreadShell, Date.now()) : null,
    [activeWorkStartedAt, selectedThreadShell],
  );

  const activeThreadBusy = isThreadSessionWorking(selectedThread);

  const {
    serverQueuedMessageCount,
    hasQueuedSendNow,
    isPromotingQueuedMessages,
    onPromoteQueuedMessages,
  } = useQueuedTurnPromotion({
    selectedThreadShell,
    selectedThreadDetail,
    selectedThreadKey,
    selectedThreadQueuedMessages,
    activeWorkStartedAt,
    activeThreadBusy,
  });

  const environmentRuntime = useRemoteEnvironmentRuntime(
    selectedThreadShell?.environmentId ?? null,
  );
  const environmentServerConfig = environmentRuntime?.serverConfig ?? null;

  const pausedRecovery = usePausedThreadRecovery({
    selectedThreadShell,
    selectedThreadDetail,
    selectedThreadKey,
    selectedThreadQueuedMessages,
    environmentServerConfig,
  });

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

  const draftActions = useComposerDraftActions({
    selectedThreadShell,
    selectedThreadDetail,
    selectedThreadKey,
    composerDrafts,
    hasQueuedSendNow,
    onPromoteQueuedMessages,
    backgroundInterruptionFor,
  });

  const shipItActions = useShipItActions({
    selectedThreadShell,
    selectedThreadDetail,
    selectedThreadQueuedMessages,
    backgroundInterruptionFor,
  });

  const selectedThreadActivities = useMemo(
    () => selectedThreadDetail?.activities ?? [],
    [selectedThreadDetail],
  );

  const proposedPlanActions = useProposedPlanActions({
    selectedThreadShell,
    selectedThreadDetail,
    selectedThreadKey,
  });

  return {
    selectedThreadFeed,
    hasOlderHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    onLoadOlderHistory,
    selectedThreadQueueCount: selectedThreadQueueCount + serverQueuedMessageCount,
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
    onChangeDraftMessage: draftActions.onChangeDraftMessage,
    onPickDraftImages: draftActions.onPickDraftImages,
    onPasteIntoDraft: draftActions.onPasteIntoDraft,
    onNativePasteImages: draftActions.onNativePasteImages,
    onRemoveDraftImage: draftActions.onRemoveDraftImage,
    onSendMessage: draftActions.onSendMessage,
    onEditMessage: draftActions.onEditMessage,
    activeShipItCta: shipItActions.activeShipItCta,
    selectedThreadActivities,
    onConfirmShipIt: shipItActions.onConfirmShipIt,
    onDismissShipItCta: shipItActions.onDismissShipItCta,
    onReplyToMessage: draftActions.onReplyToMessage,
    pendingProposedPlan: proposedPlanActions.pendingProposedPlan,
    onImplementProposedPlan: proposedPlanActions.onImplementProposedPlan,
    isImplementingProposedPlan: proposedPlanActions.isImplementingProposedPlan,
    onCloseProposedPlan: proposedPlanActions.onCloseProposedPlan,
    recentlyClosedProposedPlan: proposedPlanActions.recentlyClosedProposedPlan,
    onReopenProposedPlan: proposedPlanActions.onReopenProposedPlan,
    onResumeSession: pausedRecovery.onResumeSession,
    onResetSession: pausedRecovery.onResetSession,
    pauseDraft: pausedRecovery.pauseDraft,
    stagePausedProvider: pausedRecovery.stagePausedProvider,
    stagePausedModel: pausedRecovery.stagePausedModel,
    stagePausedEffort: pausedRecovery.stagePausedEffort,
    undoPausedStaged: pausedRecovery.undoPausedStaged,
    otherPausedThreadCount: pausedRecovery.otherPausedThreadCount,
    onResumeAllPaused: pausedRecovery.onResumeAllPaused,
    activeBulkResume: pausedRecovery.activeBulkResume,
    isStoppingBulkResume: pausedRecovery.isStoppingBulkResume,
    onStopResumingThreads: pausedRecovery.onStopResumingThreads,
    onDismissBulkResume: pausedRecovery.onDismissBulkResume,
    pendingUsageLockedSwitch: pausedRecovery.pendingUsageLockedSwitch,
    onConfirmUsageLockedSwitch: pausedRecovery.onConfirmUsageLockedSwitch,
    onCancelUsageLockedSwitch: pausedRecovery.onCancelUsageLockedSwitch,
    isResumingSession: pausedRecovery.isResumingSession,
    onPromoteQueuedMessages,
    onUpdateModelSelection: pausedRecovery.onUpdateModelSelection,
    onUpdateRuntimeMode: draftActions.onUpdateRuntimeMode,
    onUpdateInteractionMode: draftActions.onUpdateInteractionMode,
  };
}
