import type {
  VmAgentDelegationDetail,
  VmAgentDelegationMessage,
  VmAgentDelegationSummary,
} from "@t3tools/contracts";
import {
  BotIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  CircleDashedIcon,
  CircleDotIcon,
  Clock3Icon,
  FileTextIcon,
  MessageSquareIcon,
  RotateCwIcon,
  SendIcon,
  SparklesIcon,
  StopCircleIcon,
} from "lucide-react";
import type { ReactNode, RefObject } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import {
  captureDelegationCancellation,
  delegationDirection,
  senderLabel,
  targetLabel,
  TERMINAL_DELEGATION_STATUSES,
  type DelegationCancellationTarget,
  type DelegationHistoryRequest,
} from "./agentCollaborationHelpers";
import { BoundedCollaborationText } from "./BoundedCollaborationText";

function ActivityTimelineRow(props: {
  readonly icon: typeof SparklesIcon;
  readonly title: string;
  readonly timestamp: string;
  readonly detail?: string;
  readonly children?: ReactNode;
  readonly emphasized?: boolean;
}) {
  const Icon = props.icon;
  return (
    <article className="relative grid min-w-0 grid-cols-[2rem_minmax(0,1fr)] gap-3 pb-5 last:pb-0">
      <span className="relative z-10 flex size-8 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-xs">
        <Icon className="size-3.5" aria-hidden />
      </span>
      <div
        className={cn(
          "min-w-0 pt-1",
          props.emphasized && "rounded-xl border bg-muted/15 px-3 py-2.5",
        )}
      >
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
          <span className="font-medium text-foreground">{props.title}</span>
          <span className="text-caption text-muted-foreground">{props.timestamp}</span>
        </p>
        {props.detail ? (
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{props.detail}</p>
        ) : null}
        {props.children}
      </div>
    </article>
  );
}

export interface AgentCollaborationDetailPaneProps {
  readonly mobileDetailOpen: boolean;
  readonly vmAgentId: string;
  readonly detailBackButtonRef: RefObject<HTMLButtonElement | null>;
  readonly selectedSummary: VmAgentDelegationSummary | null;
  readonly selectedDelegationKey: string | null;
  readonly selectedStatus: {
    readonly label: string;
    readonly variant: "secondary" | "success" | "warning" | "error" | "info";
  } | null;
  readonly statusActivity: {
    readonly title: string;
    readonly detail: string;
    readonly tone: "neutral" | "info" | "warning" | "success" | "error";
  } | null;
  readonly detail: VmAgentDelegationDetail | null;
  readonly detailError: string | null;
  readonly onRefreshDetail: () => void;
  readonly historyError: string | null;
  readonly historyLoadState: {
    readonly selectedRequest: boolean;
    readonly isLoading: boolean;
    readonly hasError: boolean;
  };
  readonly onRefreshHistory: () => void;
  readonly onRequestEarlierHistory: (request: DelegationHistoryRequest) => void;
  readonly messages: ReadonlyArray<VmAgentDelegationMessage>;
  readonly hasEarlierMessages: boolean;
  readonly briefText: string;
  readonly activityMessages: ReadonlyArray<VmAgentDelegationMessage>;
  readonly waitingQuestion: VmAgentDelegationMessage | null;
  readonly currentMessageDraft: string;
  readonly isOperationPending: boolean;
  readonly isSending: boolean;
  readonly isCancelling: boolean;
  readonly onBackToList: () => void;
  readonly onRequestCancel: (target: DelegationCancellationTarget) => void;
  readonly onOpenChat: () => void;
  readonly onDraftChange: (delegationId: string, nextValue: string) => void;
  readonly onSubmitMessage: () => void;
}

export function AgentCollaborationDetailPane(props: AgentCollaborationDetailPaneProps) {
  const {
    mobileDetailOpen,
    vmAgentId,
    detailBackButtonRef,
    selectedSummary,
    selectedDelegationKey,
    selectedStatus,
    statusActivity,
    detail,
    detailError,
    onRefreshDetail,
    historyError,
    historyLoadState,
    onRefreshHistory,
    onRequestEarlierHistory,
    messages,
    hasEarlierMessages,
    briefText,
    activityMessages,
    waitingQuestion,
    currentMessageDraft,
    isOperationPending,
    isSending,
    isCancelling,
    onBackToList,
    onRequestCancel,
    onOpenChat,
    onDraftChange,
    onSubmitMessage,
  } = props;

  return (
    <section
      className={cn(
        "min-h-0 min-w-0 flex-col bg-background @3xl/collaboration:flex",
        mobileDetailOpen ? "flex" : "hidden",
      )}
    >
      {selectedSummary && selectedStatus && statusActivity ? (
        <>
          <header className="flex min-w-0 shrink-0 items-start gap-3 border-b px-4 py-3.5">
            <Button
              ref={detailBackButtonRef}
              type="button"
              size="icon-sm"
              variant="ghost"
              className="shrink-0 @3xl/collaboration:hidden"
              aria-label="Back to handoffs"
              onClick={onBackToList}
            >
              <ChevronLeftIcon />
            </Button>
            <div className="min-w-0 flex-1">
              <h3 className="line-clamp-2 break-words text-base font-semibold leading-snug tracking-tight">
                {selectedSummary.delegation.title}
              </h3>
              <p className="mt-1.5 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge size="sm" variant={selectedStatus.variant}>
                  {selectedStatus.label}
                </Badge>
                <span className="truncate">{delegationDirection(selectedSummary, vmAgentId)}</span>
                <span aria-hidden>·</span>
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Clock3Icon className="size-3" aria-hidden />
                  {formatRelativeTimeLabel(selectedSummary.delegation.updatedAt)}
                </span>
              </p>
            </div>
            {!TERMINAL_DELEGATION_STATUSES.has(selectedSummary.delegation.status) ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="shrink-0 text-muted-foreground"
                disabled={isOperationPending}
                onClick={() => onRequestCancel(captureDelegationCancellation(selectedSummary))}
              >
                <StopCircleIcon /> {isCancelling ? "Stopping…" : "Stop"}
              </Button>
            ) : null}
          </header>

          <p className="sr-only" aria-live="polite">
            {selectedSummary.delegation.title}: {selectedStatus.label}
          </p>

          <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-4 py-3.5">
            <section className="min-w-0 rounded-xl border bg-muted/10 p-4 shadow-xs">
              <div className="flex items-center gap-2 text-xs font-medium">
                <FileTextIcon className="size-3.5 text-muted-foreground" aria-hidden />
                <span>Brief</span>
              </div>
              <BoundedCollaborationText
                key={`brief:${selectedDelegationKey}`}
                text={briefText}
                className="mt-2 text-xs leading-relaxed"
                maxCharacters={340}
                maxLines={2}
                collapsedLabel="View full brief"
                expandedMaxHeightClassName="max-h-64"
              />
              <div className="mt-3 flex min-w-0 flex-wrap gap-2 border-t pt-3 text-caption text-muted-foreground">
                <span className="inline-flex min-w-0 items-center gap-1.5 rounded-md border bg-background/55 px-2 py-1">
                  <BotIcon className="size-3 shrink-0" aria-hidden />
                  <span className="truncate">{targetLabel(selectedSummary)}</span>
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-md border bg-background/55 px-2 py-1 tabular-nums">
                  <MessageSquareIcon className="size-3" aria-hidden />
                  {selectedSummary.delegation.messageCount}{" "}
                  {selectedSummary.delegation.messageCount === 1 ? "update" : "updates"}
                </span>
              </div>
            </section>

            {detailError ? (
              <div
                role="alert"
                className="mt-3 flex min-w-0 items-center gap-3 rounded-lg border p-3"
              >
                <span className="min-w-0 flex-1 break-words text-xs text-destructive">
                  {detailError}
                </span>
                <Button type="button" size="xs" variant="outline" onClick={onRefreshDetail}>
                  <RotateCwIcon /> Retry
                </Button>
              </div>
            ) : null}

            {historyError && historyLoadState.selectedRequest ? (
              <div
                role="alert"
                className="mt-3 flex min-w-0 items-center gap-3 rounded-lg border p-3"
              >
                <span className="min-w-0 flex-1 break-words text-xs text-destructive">
                  Earlier messages could not be loaded. {historyError}
                </span>
                <Button type="button" size="xs" variant="outline" onClick={onRefreshHistory}>
                  <RotateCwIcon /> Retry
                </Button>
              </div>
            ) : null}

            <section className="mt-5 min-w-0" aria-label="Handoff activity">
              {hasEarlierMessages && messages.length > 0 && !historyLoadState.hasError ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="mb-3 ml-11 text-muted-foreground"
                  disabled={historyLoadState.isLoading}
                  onClick={() => {
                    const oldest = messages[0];
                    if (oldest === undefined) return;
                    onRequestEarlierHistory({
                      delegationId: oldest.delegationId,
                      beforeSequence: oldest.sequence,
                    });
                  }}
                >
                  {historyLoadState.isLoading
                    ? "Loading earlier activity…"
                    : "Show earlier activity"}
                </Button>
              ) : null}

              <div className="relative min-w-0 before:absolute before:bottom-4 before:left-[0.975rem] before:top-4 before:w-px before:bg-border">
                <ActivityTimelineRow
                  icon={SparklesIcon}
                  title="Task delegated"
                  timestamp={formatRelativeTimeLabel(selectedSummary.delegation.createdAt)}
                  detail={`This bounded task was delegated ${delegationDirection(selectedSummary, vmAgentId)}.`}
                />
                <ActivityTimelineRow
                  icon={FileTextIcon}
                  title="Brief received"
                  timestamp={formatRelativeTimeLabel(
                    selectedSummary.delegation.startedAt ?? selectedSummary.delegation.createdAt,
                  )}
                  detail={`${targetLabel(selectedSummary)} received the task details and constraints.`}
                />

                {activityMessages.map((message) => (
                  <ActivityTimelineRow
                    key={message.messageId}
                    icon={message.kind === "question" ? CircleDotIcon : MessageSquareIcon}
                    title={`${
                      message.kind === "question"
                        ? "Question from"
                        : message.kind === "answer"
                          ? "Answer from"
                          : "Update from"
                    } ${senderLabel(message, selectedSummary)}`}
                    timestamp={formatRelativeTimeLabel(message.createdAt)}
                  >
                    <div className="mt-2 min-w-0 rounded-lg border bg-muted/10 px-3 py-2.5">
                      <BoundedCollaborationText
                        text={message.text}
                        maxCharacters={700}
                        maxLines={6}
                        collapsedLabel="Show full update"
                        expandedMaxHeightClassName="max-h-64"
                      />
                      {message.delivery === "pending" ? (
                        <p className="mt-1 text-micro text-muted-foreground">Sending…</p>
                      ) : null}
                    </div>
                  </ActivityTimelineRow>
                ))}

                <ActivityTimelineRow
                  icon={
                    statusActivity.tone === "success"
                      ? CheckCircle2Icon
                      : statusActivity.tone === "error"
                        ? StopCircleIcon
                        : statusActivity.tone === "info"
                          ? CircleDotIcon
                          : CircleDashedIcon
                  }
                  title={statusActivity.title}
                  timestamp={formatRelativeTimeLabel(selectedSummary.delegation.updatedAt)}
                  detail={statusActivity.detail}
                  emphasized
                >
                  {waitingQuestion ? (
                    <div className="mt-2 rounded-lg border border-amber-500/35 bg-amber-500/8 p-3">
                      <BoundedCollaborationText
                        key={`question:${waitingQuestion.messageId}`}
                        text={waitingQuestion.text}
                        maxCharacters={600}
                        maxLines={5}
                        collapsedLabel="Show full question"
                      />
                    </div>
                  ) : null}

                  {selectedSummary.delegation.status === "pending-approval" ? (
                    <Button type="button" size="xs" className="mt-2" onClick={onOpenChat}>
                      Review in chat
                    </Button>
                  ) : null}

                  {(detail?.delegation.result ?? selectedSummary.delegation.resultPreview) ? (
                    <div className="mt-2 rounded-lg border border-emerald-500/30 bg-emerald-500/8 p-3">
                      <p className="text-caption font-medium text-emerald-700 dark:text-emerald-300">
                        Completed result
                      </p>
                      <BoundedCollaborationText
                        key={`result:${selectedDelegationKey}`}
                        text={
                          detail?.delegation.result?.summary ??
                          selectedSummary.delegation.resultPreview?.text ??
                          ""
                        }
                        className="mt-1"
                        maxCharacters={700}
                        maxLines={7}
                        collapsedLabel="Show full result"
                        expandedMaxHeightClassName="max-h-64"
                      />
                    </div>
                  ) : null}

                  {(detail?.delegation.error ?? selectedSummary.delegation.errorPreview) ? (
                    <div className="mt-2 rounded-lg border border-destructive/30 bg-destructive/7 p-3">
                      <BoundedCollaborationText
                        key={`error:${selectedDelegationKey}`}
                        text={
                          detail?.delegation.error ??
                          selectedSummary.delegation.errorPreview?.text ??
                          ""
                        }
                        className="text-destructive"
                        maxCharacters={500}
                        maxLines={6}
                        collapsedLabel="Show full error"
                      />
                    </div>
                  ) : null}
                </ActivityTimelineRow>
              </div>

              {detail === null && !detailError ? (
                <p className="ml-11 mt-3 text-xs text-muted-foreground">Loading recent activity…</p>
              ) : null}
            </section>
          </div>

          {!TERMINAL_DELEGATION_STATUSES.has(selectedSummary.delegation.status) ? (
            <div className="min-w-0 shrink-0 border-t bg-background p-3">
              <div className="flex min-w-0 items-end gap-2 rounded-xl border bg-muted/10 p-1.5 shadow-xs">
                <label htmlFor={`delegation-reply-${selectedDelegationKey}`} className="sr-only">
                  {selectedSummary.delegation.status === "waiting-input"
                    ? "Answer the collaborator’s question"
                    : "Send a follow-up to the collaborator"}
                </label>
                <Textarea
                  id={`delegation-reply-${selectedDelegationKey}`}
                  rows={1}
                  maxLength={20_000}
                  value={currentMessageDraft}
                  unstyled
                  className="min-w-0 flex-1 [&_[data-slot=textarea]]:!min-h-9 [&_[data-slot=textarea]]:max-h-24 [&_[data-slot=textarea]]:resize-none [&_[data-slot=textarea]]:overflow-y-auto [&_[data-slot=textarea]]:px-2 [&_[data-slot=textarea]]:py-2"
                  placeholder={
                    selectedSummary.delegation.status === "waiting-input"
                      ? "Answer their question…"
                      : "Send a follow-up…"
                  }
                  onChange={(event) =>
                    onDraftChange(selectedSummary.delegation.delegationId, event.target.value)
                  }
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
                      return;
                    }
                    event.preventDefault();
                    onSubmitMessage();
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  className="shrink-0"
                  disabled={!currentMessageDraft.trim() || isOperationPending}
                  onClick={onSubmitMessage}
                >
                  <SendIcon /> {isSending ? "Sending…" : "Send"}
                </Button>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
          Select a handoff to see its conversation.
        </div>
      )}
    </section>
  );
}
