import { isActionApprovalQuestion } from "@t3tools/shared/actionApproval";
import { isCredentialRequestQuestion } from "@t3tools/shared/credentialRequest";
import {
  isResponseApprovalQuestion,
  RESPONSE_APPROVAL_DISMISS_CHOICE,
} from "@t3tools/shared/responseApprovalPrompt";
import { hasTransferableComposerContent } from "../../../composerTransferClipboard";
import type { PendingUserInputDraftAnswer } from "../../../pendingUserInput";
import type { PendingApproval, PendingUserInput } from "../../../session-logic";
import type { SessionPhase, Thread } from "../../../types";
import type { ComposerSendUnavailableReason } from "../ComposerPrimaryActions";
import { shouldSendComposerWhileProcessing } from "../mobileComposerPresentation";
import type { ChatComposerProps, PendingPrimaryActionState } from "./composerTypes";

export function deriveComposerFooterActionLayoutKey(input: {
  readonly activePendingProgress: ChatComposerProps["activePendingProgress"];
  readonly activePendingIsResponding: boolean;
  readonly isInterruptible: boolean;
  readonly hasQueuedSendNow: boolean;
  readonly hasSendableContent: boolean;
  readonly showPlanFollowUpPrompt: boolean;
  readonly isSendBusy: boolean;
  readonly isConnecting: boolean;
  readonly isPreparingWorktree: boolean;
}): string {
  if (input.activePendingProgress) {
    return `pending:${input.activePendingProgress.questionIndex}:${input.activePendingProgress.isLastQuestion}:${input.activePendingIsResponding}`;
  }
  if (input.isInterruptible) {
    return `running:${input.hasQueuedSendNow}:${input.hasSendableContent}`;
  }
  if (input.showPlanFollowUpPrompt) {
    return input.hasSendableContent ? "plan:send" : "plan:implement";
  }
  return `idle:${input.hasSendableContent}:${input.isSendBusy}:${input.isConnecting}:${input.isPreparingWorktree}`;
}

export function deriveComposerPendingPrimaryAction(input: {
  readonly activePendingProgress: ChatComposerProps["activePendingProgress"];
  readonly activePendingIsResponding: boolean;
  readonly activePendingResolvedAnswers: Record<string, unknown> | null;
  readonly activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer>;
}): PendingPrimaryActionState | null {
  const {
    activePendingProgress,
    activePendingIsResponding,
    activePendingResolvedAnswers,
    activePendingDraftAnswers,
  } = input;
  if (!activePendingProgress) {
    return null;
  }
  return {
    questionIndex: activePendingProgress.questionIndex,
    isLastQuestion: activePendingProgress.isLastQuestion,
    canAdvance: activePendingProgress.canAdvance,
    isResponding: activePendingIsResponding,
    isComplete: Boolean(activePendingResolvedAnswers),
    ...(isActionApprovalQuestion(activePendingProgress.activeQuestion)
      ? {
          submitLabel:
            activePendingProgress.customAnswer.trim().length > 0 ? "Request changes" : "Approve",
        }
      : isResponseApprovalQuestion(activePendingProgress.activeQuestion)
        ? {
            submitLabel:
              activePendingProgress.customAnswer.trim().length > 0
                ? "Send reply"
                : activePendingDraftAnswers[
                      activePendingProgress.activeQuestion?.id ?? ""
                    ]?.selectedOptionLabels?.includes(RESPONSE_APPROVAL_DISMISS_CHOICE)
                  ? "Dismiss"
                  : "Approve",
          }
        : isCredentialRequestQuestion(activePendingProgress.activeQuestion)
          ? { submitLabel: "Send reply" }
          : {}),
  };
}

export function deriveComposerSubmitPresentationState(input: {
  readonly noProviderAvailable: boolean;
  readonly isComposerApprovalState: boolean;
  readonly activePendingProgress: ChatComposerProps["activePendingProgress"];
  readonly projectSelectionRequired: boolean;
  readonly isConnecting: boolean;
  readonly environmentUnavailable: ChatComposerProps["environmentUnavailable"];
  readonly pendingUserInputs: ReadonlyArray<PendingUserInput>;
  readonly showPlanFollowUpPrompt: boolean;
  readonly activeProposedPlan: Thread["proposedPlans"][number] | null;
  readonly isComposerCollapsedMobile: boolean;
  readonly settingsUpdateLabel: string | null;
  readonly activePlan: object | null;
  readonly sidebarProposedPlan: object | null;
  readonly planSidebarOpen: boolean;
  readonly isInterruptible: boolean;
  readonly phase: SessionPhase;
  readonly currentEditorHasText: boolean;
  readonly hasSendableContent: boolean;
  readonly isServerThread: boolean;
  readonly activeThread: Thread | undefined;
  readonly hasQueuedSendNow: boolean;
  readonly isPromotingQueued: boolean;
  readonly isSendBusy: boolean;
  readonly isSendDisabled: boolean;
  readonly isManualComposerLocked?: boolean;
  readonly isInterrupting: boolean;
  readonly isMobileViewport: boolean;
  readonly activePendingApproval: PendingApproval | null;
  readonly pendingPrimaryAction: PendingPrimaryActionState | null;
  readonly prompt: string;
  readonly composerImageCount: number;
}) {
  const showNoProviderInlineNotice =
    input.noProviderAvailable &&
    !input.isComposerApprovalState &&
    !input.activePendingProgress &&
    !input.projectSelectionRequired &&
    !input.isConnecting &&
    input.environmentUnavailable === null;
  const hasComposerHeader =
    input.isComposerApprovalState ||
    input.pendingUserInputs.length > 0 ||
    (input.showPlanFollowUpPrompt && input.activeProposedPlan !== null);
  const showCollapsedMobilePromptRow =
    input.isComposerCollapsedMobile &&
    !input.isComposerApprovalState &&
    input.pendingUserInputs.length === 0;
  const composerFooterHasWideActions =
    input.showPlanFollowUpPrompt ||
    input.activePendingProgress !== null ||
    input.settingsUpdateLabel !== null;
  const showPlanSidebarToggle = Boolean(
    input.activePlan || input.sidebarProposedPlan || input.planSidebarOpen,
  );
  const isManualComposerLocked = input.isManualComposerLocked === true;
  const sendWhileRunning = isManualComposerLocked
    ? false
    : shouldSendComposerWhileProcessing({
        isProcessing:
          input.isInterruptible || input.phase === "running" || input.phase === "connecting",
        hasCurrentEditorText: input.currentEditorHasText,
        hasPendingComposerContent: input.hasSendableContent,
      });
  const hasCurrentSendableContent = input.hasSendableContent || input.currentEditorHasText;
  const canSendEmptyResume =
    !isManualComposerLocked &&
    input.isServerThread &&
    ((input.activeThread?.messages.length ?? 0) > 0 ||
      (input.activeThread?.latestTurn ?? null) !== null) &&
    !input.isInterruptible &&
    !input.showPlanFollowUpPrompt &&
    !input.hasQueuedSendNow &&
    input.pendingUserInputs.length === 0;
  const queuedPromotionDisabled =
    isManualComposerLocked ||
    input.isPromotingQueued ||
    input.isSendBusy ||
    input.isSendDisabled ||
    input.isConnecting ||
    input.noProviderAvailable ||
    input.projectSelectionRequired ||
    input.environmentUnavailable !== null;
  const collapsedComposerShowsStop = input.isInterruptible && !sendWhileRunning;
  const collapsedComposerPrimaryActionDisabled = collapsedComposerShowsStop
    ? input.isInterrupting
    : input.isSendBusy ||
      input.isSendDisabled ||
      input.isConnecting ||
      input.noProviderAvailable ||
      input.projectSelectionRequired ||
      input.environmentUnavailable !== null ||
      (!hasCurrentSendableContent && !canSendEmptyResume);
  const collapsedComposerPrimaryActionLabel = collapsedComposerShowsStop
    ? input.isInterrupting
      ? "Stopping generation"
      : "Stop generation"
    : !hasCurrentSendableContent && canSendEmptyResume
      ? "Resume conversation"
      : "Send message";
  const showMobilePendingAnswerActions =
    input.isMobileViewport &&
    !input.isComposerCollapsedMobile &&
    !input.activePendingApproval &&
    input.pendingPrimaryAction !== null;
  const showComposerCutButton =
    !isManualComposerLocked &&
    !input.isComposerApprovalState &&
    input.pendingUserInputs.length === 0 &&
    hasTransferableComposerContent(input.prompt, input.composerImageCount);
  const isEnvironmentUnavailable =
    input.environmentUnavailable !== null ||
    input.noProviderAvailable ||
    input.projectSelectionRequired;
  const unavailableReason: ComposerSendUnavailableReason | null =
    input.environmentUnavailable !== null
      ? "environment-disconnected"
      : input.noProviderAvailable
        ? "no-provider"
        : input.projectSelectionRequired
          ? "project-required"
          : null;

  return {
    showNoProviderInlineNotice,
    hasComposerHeader,
    showCollapsedMobilePromptRow,
    composerFooterHasWideActions,
    showPlanSidebarToggle,
    sendWhileRunning,
    hasCurrentSendableContent,
    canSendEmptyResume,
    queuedPromotionDisabled,
    collapsedComposerShowsStop,
    collapsedComposerPrimaryActionDisabled,
    collapsedComposerPrimaryActionLabel,
    showMobilePendingAnswerActions,
    showComposerCutButton,
    isEnvironmentUnavailable,
    unavailableReason,
  };
}
