import type {
  EnvironmentId,
  VmAgent,
  VmAgentDelegationId,
  VmAgentDelegationSummary,
} from "@t3tools/contracts";
import { BotIcon, RotateCwIcon, UsersIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { vmAgentEnvironment } from "~/state/vmAgents";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";

import { AgentCollaborationDetailPane } from "./AgentCollaborationDetailPane";
import {
  agentDelegationsFor,
  commandError,
  DELEGATION_STATUS_DISPLAY,
  delegationActivityMessages,
  delegationDirection,
  delegationHistoryLoadState,
  delegationStatusActivity,
  emptyDelegationListCopy,
  hasEarlierAfterDelegationPage,
  mergeDelegationMessages,
  type DelegationCancellationTarget,
  type DelegationHistoryRequest,
  type LoadedDelegationHistory,
} from "./agentCollaborationHelpers";

export {
  agentDelegationsFor,
  capabilityChips,
  captureDelegationCancellation,
  delegationActivityMessages,
  delegationHistoryLoadState,
  delegationRole,
  delegationStatusActivity,
  emptyDelegationListCopy,
  hasEarlierAfterDelegationPage,
  mergeDelegationMessages,
  type DelegationCancellationTarget,
} from "./agentCollaborationHelpers";

const DelegationList = memo(function DelegationList(props: {
  readonly delegations: ReadonlyArray<VmAgentDelegationSummary>;
  readonly hasMoreDelegations: boolean;
  readonly selectedId: string | null;
  readonly vmAgentId: string;
  readonly onSelect: (delegationId: string) => void;
  readonly onButtonRef: (delegationId: string, element: HTMLButtonElement | null) => void;
  readonly onOpenChat: () => void;
}) {
  const emptyCopy = emptyDelegationListCopy(props.hasMoreDelegations);
  return (
    <section className="flex min-h-0 w-full min-w-0 flex-1 flex-col bg-muted/8 @3xl/collaboration:border-r">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-4">
        <span className="text-sm font-medium text-foreground">Handoffs</span>
        <span className="rounded-md border bg-background/60 px-1.5 py-0.5 text-caption tabular-nums text-muted-foreground">
          {props.delegations.length}
        </span>
      </div>
      {props.delegations.length > 0 ? (
        <>
          <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
            {props.delegations.map((summary) => {
              const delegation = summary.delegation;
              const status = DELEGATION_STATUS_DISPLAY[delegation.status];
              const selected = props.selectedId === delegation.delegationId;
              return (
                <button
                  key={delegation.delegationId}
                  ref={(element) => props.onButtonRef(delegation.delegationId, element)}
                  type="button"
                  aria-current={selected ? "true" : undefined}
                  className={cn(
                    "group flex w-full min-w-0 gap-3 border-b border-border/60 px-3 py-3 text-left outline-none transition-colors",
                    "focus-visible:relative focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    selected ? "bg-sky-500/8" : "hover:bg-muted/35",
                  )}
                  onClick={() => props.onSelect(delegation.delegationId)}
                >
                  <span
                    className={cn(
                      "mt-1 size-2 shrink-0 rounded-full",
                      delegation.status === "running"
                        ? "bg-sky-400"
                        : delegation.status === "waiting-input" ||
                            delegation.status === "pending-approval"
                          ? "bg-amber-400"
                          : delegation.status === "completed"
                            ? "bg-emerald-400"
                            : delegation.status === "failed" || delegation.status === "expired"
                              ? "bg-destructive"
                              : "bg-muted-foreground/45",
                    )}
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 break-words text-sm font-medium leading-snug">
                      {delegation.title}
                    </span>
                    <span className="mt-1.5 flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
                      <BotIcon className="size-3 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">
                        {delegationDirection(summary, props.vmAgentId)}
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {formatRelativeTimeLabel(delegation.updatedAt)}
                      </span>
                    </span>
                  </span>
                  <span className="sr-only">{status.label}</span>
                </button>
              );
            })}
          </div>
          {props.hasMoreDelegations ? (
            <p className="shrink-0 border-t px-3 py-2 text-caption text-muted-foreground">
              Showing the most recent handoffs. Older history is outside this bounded live view.
            </p>
          ) : null}
        </>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <UsersIcon className="size-5 text-muted-foreground" />
          <div>
            <p className="text-sm font-medium">{emptyCopy.title}</p>
            <p className="mt-1 max-w-64 text-xs text-muted-foreground">{emptyCopy.detail}</p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={props.onOpenChat}>
            Open chat
          </Button>
        </div>
      )}
    </section>
  );
});

export function AgentCollaborationPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: VmAgent;
  readonly onOpenChat: () => void;
}) {
  const [selectedDelegationId, setSelectedDelegationId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [messageDrafts, setMessageDrafts] = useState<Readonly<Record<string, string>>>({});
  const [messageHistory, setMessageHistory] = useState<
    Readonly<Record<string, LoadedDelegationHistory>>
  >({});
  const [historyRequest, setHistoryRequest] = useState<DelegationHistoryRequest | null>(null);
  const [pendingOperation, setPendingOperation] = useState<{
    readonly kind: "send" | "cancel";
    readonly delegationId: string;
  } | null>(null);
  const [cancelConfirmation, setCancelConfirmation] = useState<DelegationCancellationTarget | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const detailBackButtonRef = useRef<HTMLButtonElement | null>(null);
  const delegationButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingResponsiveFocus = useRef<"detail" | "list" | null>(null);
  const collaborationAtom = useMemo(
    () => vmAgentEnvironment.collaboration({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const collaborationQuery = useEnvironmentQuery(collaborationAtom);
  const snapshot = collaborationQuery.data?.type === "snapshot" ? collaborationQuery.data : null;
  const delegations = useMemo(
    () => agentDelegationsFor(snapshot, props.agent.vmAgentId),
    [props.agent.vmAgentId, snapshot],
  );
  const selectedSummary =
    delegations.find(({ delegation }) => delegation.delegationId === selectedDelegationId) ??
    delegations[0] ??
    null;
  const selectedDelegationKey = selectedSummary?.delegation.delegationId ?? null;
  const detailAtom = useMemo(
    () =>
      selectedDelegationKey
        ? vmAgentEnvironment.delegation({
            environmentId: props.environmentId,
            input: { delegationId: selectedDelegationKey },
          })
        : null,
    [props.environmentId, selectedDelegationKey],
  );
  const detailQuery = useEnvironmentQuery(detailAtom);
  const detail =
    detailQuery.data?.delegation.delegationId === selectedDelegationKey ? detailQuery.data : null;
  const historyAtom = useMemo(
    () =>
      historyRequest
        ? vmAgentEnvironment.delegation({
            environmentId: props.environmentId,
            input: {
              delegationId: historyRequest.delegationId,
              beforeSequence: historyRequest.beforeSequence,
            },
          })
        : null,
    [historyRequest, props.environmentId],
  );
  const historyQuery = useEnvironmentQuery(historyAtom);
  const observedRevisions = useRef(new Map<string, number>());
  const sendMessage = useAtomCommand(vmAgentEnvironment.sendDelegationMessage, {
    reportFailure: false,
  });
  const cancelDelegation = useAtomCommand(vmAgentEnvironment.cancelDelegation, {
    reportFailure: false,
  });
  const currentMessageDraft = selectedDelegationKey
    ? (messageDrafts[selectedDelegationKey] ?? "")
    : "";
  const setDelegationButtonRef = useCallback(
    (delegationId: string, element: HTMLButtonElement | null) => {
      if (element === null) {
        delegationButtonRefs.current.delete(delegationId);
        return;
      }
      delegationButtonRefs.current.set(delegationId, element);
    },
    [],
  );

  const chooseDelegation = useCallback((delegationId: string) => {
    pendingResponsiveFocus.current = "detail";
    setSelectedDelegationId(delegationId);
    setMobileDetailOpen(true);
    setHistoryRequest(null);
    setError(null);
  }, []);

  const submitMessage = async () => {
    if (!selectedSummary || !currentMessageDraft.trim() || pendingOperation) return;
    const delegationId = selectedSummary.delegation.delegationId;
    setPendingOperation({ kind: "send", delegationId });
    setError(null);
    const result = await sendMessage({
      environmentId: props.environmentId,
      input: {
        delegationId,
        message: currentMessageDraft.trim(),
        kind: selectedSummary.delegation.status === "waiting-input" ? "answer" : "note",
        waitForReply: false,
      },
    });
    setPendingOperation(null);
    if (result._tag === "Success") {
      setMessageDrafts((current) => ({ ...current, [delegationId]: "" }));
      detailQuery.refresh();
      return;
    }
    setError(commandError(result.cause, "Could not send the follow-up."));
  };

  const cancel = async (delegationId: VmAgentDelegationId) => {
    if (pendingOperation) return;
    setPendingOperation({ kind: "cancel", delegationId });
    setError(null);
    const result = await cancelDelegation({
      environmentId: props.environmentId,
      input: { delegationId },
    });
    setPendingOperation(null);
    if (result._tag === "Failure") {
      setError(commandError(result.cause, "Could not stop the delegated work."));
    }
  };

  useEffect(() => {
    if (selectedSummary === null || selectedDelegationKey === null) return;
    const revision = selectedSummary.delegation.revision;
    const previous = observedRevisions.current.get(selectedDelegationKey);
    observedRevisions.current.set(selectedDelegationKey, revision);
    if (previous !== undefined && previous !== revision) {
      detailQuery.refresh();
    }
  }, [detailQuery.refresh, selectedDelegationKey, selectedSummary]);

  useEffect(() => {
    const target = pendingResponsiveFocus.current;
    if (target === null) return;
    pendingResponsiveFocus.current = null;
    if (target === "detail") {
      const backButton = detailBackButtonRef.current;
      // The Back control is display:none in the wide two-pane layout. Keep
      // focus on the clicked row there, and move it only when the narrow view
      // replaces the list with the detail pane.
      if (backButton && backButton.getClientRects().length > 0) backButton.focus();
      return;
    }
    if (selectedDelegationKey !== null) {
      delegationButtonRefs.current.get(selectedDelegationKey)?.focus();
    }
  }, [mobileDetailOpen, selectedDelegationKey]);

  useEffect(() => {
    if (selectedDelegationKey === null || detail === null) return;
    setMessageHistory((current) => {
      const existing = current[selectedDelegationKey];
      const messages = mergeDelegationMessages(existing?.messages ?? [], detail.messages);
      const hasEarlierMessages =
        existing?.hasEarlierMessages ??
        detail.hasEarlierMessages ??
        detail.delegation.messageCount > messages.length;
      if (
        existing !== undefined &&
        existing.hasEarlierMessages === hasEarlierMessages &&
        existing.messages.length === messages.length &&
        existing.messages.every((message, index) => message === messages[index])
      ) {
        return current;
      }
      return { ...current, [selectedDelegationKey]: { messages, hasEarlierMessages } };
    });
  }, [detail, selectedDelegationKey]);

  useEffect(() => {
    const historyPage = historyQuery.data;
    if (historyRequest === null || historyPage === null) return;
    const delegationId = historyRequest.delegationId;
    if (historyPage.delegation.delegationId !== delegationId) return;
    setMessageHistory((current) => {
      const existing = current[delegationId];
      const messages = mergeDelegationMessages(existing?.messages ?? [], historyPage.messages);
      return {
        ...current,
        [delegationId]: {
          messages,
          hasEarlierMessages: hasEarlierAfterDelegationPage({
            beforeSequence: historyRequest.beforeSequence,
            page: historyPage.messages,
            mergedMessageCount: messages.length,
            totalMessageCount: historyPage.delegation.messageCount,
            serverValue: historyPage.hasEarlierMessages,
          }),
        },
      };
    });
    setHistoryRequest((current) =>
      current?.delegationId === delegationId &&
      current.beforeSequence === historyRequest.beforeSequence
        ? null
        : current,
    );
  }, [historyQuery.data, historyRequest]);

  const loadedHistory = selectedDelegationKey ? messageHistory[selectedDelegationKey] : undefined;
  const messages = loadedHistory?.messages ?? detail?.messages ?? [];
  const hasEarlierMessages =
    loadedHistory?.hasEarlierMessages ??
    detail?.hasEarlierMessages ??
    (detail === null ? false : detail.delegation.messageCount > messages.length);
  const briefText = selectedSummary
    ? (detail?.delegation.task ?? selectedSummary.delegation.taskPreview.text)
    : "";
  const activityMessages = delegationActivityMessages(messages, briefText);
  const waitingQuestion =
    selectedSummary?.delegation.status === "waiting-input"
      ? ([...messages].toReversed().find((message) => message.kind === "question") ??
        (selectedSummary.latestMessage?.kind === "question" ? selectedSummary.latestMessage : null))
      : null;
  const selectedStatus = selectedSummary
    ? DELEGATION_STATUS_DISPLAY[selectedSummary.delegation.status]
    : null;
  const statusActivity = selectedSummary
    ? delegationStatusActivity(selectedSummary.delegation.status)
    : null;
  const isSending =
    pendingOperation?.kind === "send" && pendingOperation.delegationId === selectedDelegationKey;
  const isCancelling =
    pendingOperation?.kind === "cancel" && pendingOperation.delegationId === selectedDelegationKey;
  const historyLoadState = delegationHistoryLoadState(historyRequest, selectedDelegationKey, {
    isPending: historyQuery.isPending,
    hasError: historyQuery.error !== null,
  });

  return (
    <div className="@container/collaboration flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">Activity</h2>
          <p className="hidden truncate text-xs text-muted-foreground sm:block">
            Delegated work, questions, and results. Start new work in chat.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={props.onOpenChat}
        >
          Open chat
        </Button>
      </header>

      {collaborationQuery.error ? (
        <div role="alert" className="flex min-w-0 items-center gap-3 border-b px-3 py-2 text-xs">
          <span className="min-w-0 flex-1 break-words text-destructive">
            {collaborationQuery.error}
          </span>
          <Button type="button" size="xs" variant="outline" onClick={collaborationQuery.refresh}>
            <RotateCwIcon /> Retry
          </Button>
        </div>
      ) : null}

      <div className="grid min-h-0 min-w-0 flex-1 overflow-hidden @3xl/collaboration:grid-cols-[minmax(15rem,22.5rem)_minmax(0,1fr)]">
        <div
          className={cn(
            "min-h-0 min-w-0 @3xl/collaboration:flex",
            mobileDetailOpen ? "hidden" : "flex",
          )}
        >
          {snapshot === null && !collaborationQuery.error ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
              Loading handoffs…
            </div>
          ) : (
            <DelegationList
              delegations={delegations}
              hasMoreDelegations={snapshot?.hasMoreDelegations === true}
              selectedId={selectedDelegationKey}
              vmAgentId={props.agent.vmAgentId}
              onSelect={chooseDelegation}
              onButtonRef={setDelegationButtonRef}
              onOpenChat={props.onOpenChat}
            />
          )}
        </div>

        <AgentCollaborationDetailPane
          mobileDetailOpen={mobileDetailOpen}
          vmAgentId={props.agent.vmAgentId}
          detailBackButtonRef={detailBackButtonRef}
          selectedSummary={selectedSummary}
          selectedDelegationKey={selectedDelegationKey}
          selectedStatus={selectedStatus}
          statusActivity={statusActivity}
          detail={detail}
          detailError={detailQuery.error}
          onRefreshDetail={detailQuery.refresh}
          historyError={historyQuery.error}
          historyLoadState={historyLoadState}
          onRefreshHistory={historyQuery.refresh}
          onRequestEarlierHistory={setHistoryRequest}
          messages={messages}
          hasEarlierMessages={hasEarlierMessages}
          briefText={briefText}
          activityMessages={activityMessages}
          waitingQuestion={waitingQuestion}
          currentMessageDraft={currentMessageDraft}
          isOperationPending={pendingOperation !== null}
          isSending={isSending}
          isCancelling={isCancelling}
          onBackToList={() => {
            pendingResponsiveFocus.current = "list";
            setMobileDetailOpen(false);
          }}
          onRequestCancel={setCancelConfirmation}
          onOpenChat={props.onOpenChat}
          onDraftChange={(delegationId, nextValue) =>
            setMessageDrafts((current) => ({
              ...current,
              [delegationId]: nextValue,
            }))
          }
          onSubmitMessage={() => void submitMessage()}
        />
      </div>

      <AlertDialog
        open={cancelConfirmation !== null}
        onOpenChange={(open) => {
          if (!open) setCancelConfirmation(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Stop “{cancelConfirmation?.title ?? "this handoff"}”?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The collaborator will be interrupted and this bounded work item will be cancelled.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Keep running</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (!cancelConfirmation) return;
                const { delegationId } = cancelConfirmation;
                setCancelConfirmation(null);
                void cancel(delegationId);
              }}
            >
              Stop handoff
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {error ? (
        <p role="alert" className="shrink-0 border-t px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
