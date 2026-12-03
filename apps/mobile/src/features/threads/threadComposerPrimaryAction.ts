export interface ThreadComposerPrimaryAction {
  readonly canSend: boolean;
  readonly canPromoteQueued: boolean;
  readonly queuedPromotionLabel: string;
  readonly sendLabel: string;
  readonly showQueuedPromotionAction: boolean;
  readonly showStopAction: boolean;
}

export function resolveThreadComposerSubmitAction(input: {
  readonly hasContent: boolean;
  readonly hasQueuedSendNow: boolean;
  readonly allowEmptyResume?: boolean;
}): "promote-queued" | "send-draft" | "send-resume" | null {
  if (input.hasContent) return "send-draft";
  if (input.hasQueuedSendNow) return "promote-queued";
  return input.allowEmptyResume === true ? "send-resume" : null;
}

export function resolveThreadComposerPrimaryAction(input: {
  readonly activeThreadBusy: boolean;
  readonly connectionConnected: boolean;
  readonly hasContent: boolean;
  readonly hasQueuedSendNow: boolean;
  readonly isPromotingQueued: boolean;
  readonly queueCount: number;
  readonly canResumeOnEmpty?: boolean;
}): ThreadComposerPrimaryAction {
  const isEmptyResume =
    !input.hasContent &&
    input.canResumeOnEmpty === true &&
    !input.activeThreadBusy &&
    !input.hasQueuedSendNow;
  return {
    canSend: input.hasContent || isEmptyResume,
    canPromoteQueued:
      input.hasQueuedSendNow && input.connectionConnected && !input.isPromotingQueued,
    queuedPromotionLabel: input.isPromotingQueued ? "Sending queued messages" : "Send queued now",
    sendLabel: isEmptyResume
      ? !input.connectionConnected || input.queueCount > 0
        ? "Queue resume"
        : "Resume"
      : !input.connectionConnected || input.activeThreadBusy || input.queueCount > 0
        ? "Queue"
        : "Send",
    showQueuedPromotionAction: false,
    showStopAction: input.activeThreadBusy,
  };
}
