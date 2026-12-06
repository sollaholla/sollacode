import type {
  EnvironmentId,
  VmAgent,
  VmAgentCollaborationSnapshot,
  VmAgentDelegationMessage,
  VmAgentDelegationStatus,
  VmAgentDelegationSummary,
} from "@t3tools/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/AppText";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vmAgentEnvironment } from "../../../state/vmAgents";
import {
  boundedCollaborationPreview,
  delegationDirectionLabel,
  delegationFollowupKind,
  emptyDelegationListMessage,
  hasEarlierAfterCollaborationPage,
  hasEarlierCollaborationMessages,
  isDelegationRelatedToAgent,
  mergeCollaborationMessages,
} from "../agentCollaboration";
import { StatusChip } from "./agentScreenPrimitives";

const TERMINAL_STATUSES = new Set<VmAgentDelegationStatus>([
  "completed",
  "failed",
  "cancelled",
  "expired",
]);

function relatedDelegations(
  snapshot: VmAgentCollaborationSnapshot | null,
  vmAgentId: string,
): ReadonlyArray<VmAgentDelegationSummary> {
  return (snapshot?.delegations ?? []).filter(({ delegation }) =>
    isDelegationRelatedToAgent(delegation, vmAgentId),
  );
}

function senderName(message: VmAgentDelegationMessage, summary: VmAgentDelegationSummary): string {
  if (message.sender === "user") return "You";
  if (message.sender === "system") return "System";
  if (message.sender === "source-agent") {
    return summary.sourceAgent?.name ?? summary.delegation.sourceAgentSnapshot.name;
  }
  return (
    summary.targetAgent?.name ?? summary.delegation.targetAgentSnapshot?.name ?? "Ephemeral worker"
  );
}

function MobileBoundedCollaborationText(props: {
  readonly text: string;
  readonly maxCharacters?: number;
  readonly maxLines?: number;
  readonly collapsedLabel: string;
  readonly textClassName?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const preview = useMemo(
    () =>
      boundedCollaborationPreview(props.text, {
        maxCharacters: props.maxCharacters,
        maxLines: props.maxLines,
      }),
    [props.maxCharacters, props.maxLines, props.text],
  );

  if (!preview.truncated) {
    return <Text className={props.textClassName ?? "text-sm text-foreground"}>{preview.text}</Text>;
  }

  return (
    <View className="min-w-0 gap-1.5">
      {expanded ? (
        <ScrollView
          className="max-h-64 min-w-0"
          nestedScrollEnabled
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator
        >
          <Text className={props.textClassName ?? "text-sm text-foreground"}>{props.text}</Text>
        </ScrollView>
      ) : (
        <Text className={props.textClassName ?? "text-sm text-foreground"}>{preview.text}</Text>
      )}
      <Pressable
        accessibilityLabel={expanded ? "Collapse collaboration text" : props.collapsedLabel}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        className="min-h-11 self-start justify-center rounded-lg px-1 active:opacity-70"
        onPress={() => setExpanded((current) => !current)}
      >
        <Text className="text-xs font-t3-bold text-primary">
          {expanded ? "Show less" : props.collapsedLabel}
        </Text>
      </Pressable>
    </View>
  );
}

interface LoadedDelegationHistory {
  readonly messages: ReadonlyArray<VmAgentDelegationMessage>;
  readonly hasEarlierMessages: boolean;
}

function sameMessageReferences(
  left: ReadonlyArray<VmAgentDelegationMessage>,
  right: ReadonlyArray<VmAgentDelegationMessage>,
): boolean {
  return left.length === right.length && left.every((message, index) => message === right[index]);
}

export function CollaborationSection(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: VmAgent;
  readonly onOpenChat: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messageDrafts, setMessageDrafts] = useState<Record<string, string>>({});
  const [messageHistory, setMessageHistory] = useState<
    Readonly<Record<string, LoadedDelegationHistory>>
  >({});
  const [historyBeforeSequences, setHistoryBeforeSequences] = useState<
    Readonly<Record<string, number>>
  >({});
  const [pendingOperation, setPendingOperation] = useState<{
    readonly delegationId: string;
    readonly kind: "send" | "cancel";
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const collaborationAtom = useMemo(
    () => vmAgentEnvironment.collaboration({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const collaborationQuery = useEnvironmentQuery(collaborationAtom);
  const item = collaborationQuery.data;
  const snapshot = item?.type === "snapshot" ? item : null;
  const delegations = relatedDelegations(snapshot, props.agent.vmAgentId);
  const hasMoreDelegations = snapshot?.hasMoreDelegations === true;
  const selected =
    delegations.find((entry) => entry.delegation.delegationId === selectedId) ??
    delegations[0] ??
    null;
  const delegationId = selected?.delegation.delegationId ?? null;
  const detailAtom = useMemo(
    () =>
      delegationId
        ? vmAgentEnvironment.delegation({
            environmentId: props.environmentId,
            input: { delegationId },
          })
        : null,
    [delegationId, props.environmentId],
  );
  const detailQuery = useEnvironmentQuery(detailAtom);
  const detail = detailQuery.data;
  const historyBeforeSequence = delegationId
    ? (historyBeforeSequences[delegationId] ?? null)
    : null;
  const historyAtom = useMemo(
    () =>
      delegationId && historyBeforeSequence !== null
        ? vmAgentEnvironment.delegation({
            environmentId: props.environmentId,
            input: { delegationId, beforeSequence: historyBeforeSequence },
          })
        : null,
    [delegationId, historyBeforeSequence, props.environmentId],
  );
  const historyQuery = useEnvironmentQuery(historyAtom);
  const loadedHistory = delegationId ? messageHistory[delegationId] : undefined;
  const messages = useMemo(
    () => mergeCollaborationMessages(loadedHistory?.messages ?? [], detail?.messages ?? []),
    [detail?.messages, loadedHistory?.messages],
  );
  const hasEarlierMessages =
    loadedHistory?.hasEarlierMessages ??
    (detail
      ? hasEarlierCollaborationMessages(
          detail.hasEarlierMessages,
          detail.delegation.messageCount,
          messages.length,
        )
      : false);
  const oldestLoadedSequence = messages[0]?.sequence ?? null;
  const currentMessageDraft = delegationId ? (messageDrafts[delegationId] ?? "") : "";
  const waitingQuestion =
    [...messages].toReversed().find((message) => message.kind === "question") ??
    (selected?.latestMessage?.kind === "question" ? selected.latestMessage : null);
  const briefText = detail?.delegation.task ?? selected?.delegation.taskPreview.text ?? "";
  const resultText =
    detail?.delegation.result?.summary ?? selected?.delegation.resultPreview?.text ?? null;
  const delegationError =
    detail?.delegation.error ?? selected?.delegation.errorPreview?.text ?? null;
  const isSending =
    pendingOperation?.kind === "send" && pendingOperation.delegationId === delegationId;
  const isCancelling =
    pendingOperation?.kind === "cancel" && pendingOperation.delegationId === delegationId;
  const isLoadingEarlier = historyBeforeSequence !== null && historyQuery.isPending;
  const observedRevisions = useRef<Readonly<Record<string, number>>>({});
  const sendMessage = useAtomCommand(vmAgentEnvironment.sendDelegationMessage, {
    reportFailure: false,
  });
  const cancelDelegation = useAtomCommand(vmAgentEnvironment.cancelDelegation, {
    reportFailure: false,
  });

  useEffect(() => {
    if (!delegationId || !selected) return;
    const revision = selected.delegation.revision;
    const previousRevision = observedRevisions.current[delegationId];
    observedRevisions.current = { ...observedRevisions.current, [delegationId]: revision };
    if (previousRevision !== undefined && previousRevision !== revision) detailQuery.refresh();
  }, [delegationId, detailQuery.refresh, selected]);

  useEffect(() => {
    if (!delegationId || !detail || detail.delegation.delegationId !== delegationId) return;
    setMessageHistory((current) => {
      const existing = current[delegationId];
      const merged = mergeCollaborationMessages(existing?.messages ?? [], detail.messages);
      const hasEarlier = hasEarlierCollaborationMessages(
        detail.hasEarlierMessages,
        detail.delegation.messageCount,
        merged.length,
      );
      if (
        existing &&
        existing.hasEarlierMessages === hasEarlier &&
        sameMessageReferences(existing.messages, merged)
      ) {
        return current;
      }
      return { ...current, [delegationId]: { messages: merged, hasEarlierMessages: hasEarlier } };
    });
  }, [delegationId, detail]);

  useEffect(() => {
    const olderDetail = historyQuery.data;
    if (
      !delegationId ||
      historyBeforeSequence === null ||
      !olderDetail ||
      olderDetail.delegation.delegationId !== delegationId
    ) {
      return;
    }
    setMessageHistory((current) => {
      const existing = current[delegationId];
      const merged = mergeCollaborationMessages(
        existing?.messages ?? [],
        olderDetail.messages,
        detail?.delegation.delegationId === delegationId ? detail.messages : [],
      );
      const hasEarlier = hasEarlierAfterCollaborationPage({
        beforeSequence: historyBeforeSequence,
        page: olderDetail.messages,
        mergedMessageCount: merged.length,
        totalMessageCount: olderDetail.delegation.messageCount,
        serverValue: olderDetail.hasEarlierMessages,
      });
      if (
        existing &&
        existing.hasEarlierMessages === hasEarlier &&
        sameMessageReferences(existing.messages, merged)
      ) {
        return current;
      }
      return { ...current, [delegationId]: { messages: merged, hasEarlierMessages: hasEarlier } };
    });
    setHistoryBeforeSequences((current) => {
      if (current[delegationId] !== historyBeforeSequence) return current;
      const next = { ...current };
      delete next[delegationId];
      return next;
    });
  }, [delegationId, detail, historyBeforeSequence, historyQuery.data]);

  const send = async () => {
    const message = currentMessageDraft.trim();
    if (!selected || !message || pendingOperation !== null) return;
    const selectedDelegationId = selected.delegation.delegationId;
    setPendingOperation({ delegationId: selectedDelegationId, kind: "send" });
    setError(null);
    const sent = await sendMessage({
      environmentId: props.environmentId,
      input: {
        delegationId: selectedDelegationId,
        message,
        kind: delegationFollowupKind(selected.delegation.status),
        waitForReply: false,
      },
    });
    setPendingOperation((current) =>
      current?.delegationId === selectedDelegationId && current.kind === "send" ? null : current,
    );
    if (sent._tag === "Success") {
      setMessageDrafts((current) => ({ ...current, [selectedDelegationId]: "" }));
      detailQuery.refresh();
    } else {
      setError("The follow-up could not be sent.");
    }
  };

  const cancel = () => {
    if (!selected || pendingOperation !== null) return;
    const selectedDelegationId = selected.delegation.delegationId;
    Alert.alert("Cancel delegated work?", "The worker will be asked to stop this bounded task.", [
      { text: "Keep running", style: "cancel" },
      {
        text: "Cancel work",
        style: "destructive",
        onPress: () => {
          setPendingOperation({ delegationId: selectedDelegationId, kind: "cancel" });
          setError(null);
          void cancelDelegation({
            environmentId: props.environmentId,
            input: { delegationId: selectedDelegationId },
          }).then((cancelled) => {
            setPendingOperation((current) =>
              current?.delegationId === selectedDelegationId && current.kind === "cancel"
                ? null
                : current,
            );
            if (cancelled._tag === "Failure") setError("The delegation could not be cancelled.");
          });
        },
      },
    ]);
  };

  return (
    <View className="min-w-0 gap-3">
      <View className="min-w-0 flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 flex-1">
          <Text className="text-lg font-t3-bold text-foreground">Activity</Text>
          <Text className="text-sm text-foreground-muted">
            Delegated work, questions, and results. Start new work in chat.
          </Text>
        </View>
        <Pressable
          accessibilityLabel="Open root chat to delegate work"
          accessibilityRole="button"
          className="min-h-11 justify-center rounded-xl bg-primary px-4 active:opacity-80"
          disabled={props.agent.threadId === null}
          onPress={props.onOpenChat}
        >
          <Text className="text-sm font-t3-bold text-primary-foreground">Delegate in chat</Text>
        </Pressable>
      </View>
      {collaborationQuery.error ? (
        <View className="min-w-0 gap-2 rounded-2xl border border-red-500/25 bg-sheet p-3">
          <Text className="text-sm text-red-700 dark:text-red-300">
            Collaboration updates are unavailable. {collaborationQuery.error}
          </Text>
          <Pressable
            accessibilityLabel="Retry collaboration updates"
            accessibilityRole="button"
            className="min-h-11 self-start justify-center rounded-xl border border-border px-4"
            onPress={collaborationQuery.refresh}
          >
            <Text className="font-t3-bold text-foreground">Retry</Text>
          </Pressable>
        </View>
      ) : null}
      {snapshot === null && collaborationQuery.error === null ? (
        <View className="rounded-2xl border border-border bg-sheet p-4">
          <Text className="text-sm text-foreground-muted">Loading delegated work…</Text>
        </View>
      ) : snapshot !== null && delegations.length === 0 ? (
        <View className="rounded-2xl border border-border bg-sheet p-4">
          <Text className="text-sm text-foreground-muted">
            {emptyDelegationListMessage(hasMoreDelegations)}
          </Text>
        </View>
      ) : delegations.length > 0 ? (
        <View className="min-w-0 gap-2">
          {delegations.map((entry) => (
            <Pressable
              key={entry.delegation.delegationId}
              accessibilityRole="button"
              accessibilityState={{
                selected: selected?.delegation.delegationId === entry.delegation.delegationId,
              }}
              className={`min-h-11 min-w-0 rounded-xl border px-3 py-2 ${
                selected?.delegation.delegationId === entry.delegation.delegationId
                  ? "border-primary bg-primary/5"
                  : "border-border bg-sheet"
              }`}
              onPress={() => {
                setSelectedId(entry.delegation.delegationId);
                setError(null);
              }}
            >
              <View className="min-w-0 flex-row flex-wrap items-center gap-2">
                <Text className="min-w-0 flex-1 font-t3-bold text-foreground" numberOfLines={1}>
                  {entry.delegation.title}
                </Text>
                <StatusChip value={entry.delegation.status} />
              </View>
              <Text className="mt-1 text-xs text-foreground-muted" numberOfLines={2}>
                {delegationDirectionLabel(entry, props.agent.vmAgentId)}
              </Text>
            </Pressable>
          ))}
          {hasMoreDelegations ? (
            <View className="rounded-xl border border-border bg-screen/50 px-3 py-2">
              <Text className="text-xs text-foreground-muted">
                Showing the most recent handoffs. Older history is outside this bounded live view.
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
      {selected ? (
        <View className="min-w-0 gap-3 rounded-2xl border border-border bg-sheet p-3">
          <View className="min-w-0 gap-1 rounded-xl border border-border bg-screen/50 p-3">
            <Text className="text-xs font-t3-bold uppercase text-foreground-muted">Brief</Text>
            <MobileBoundedCollaborationText
              key={`brief:${delegationId}`}
              text={briefText}
              maxCharacters={420}
              maxLines={5}
              collapsedLabel="Show full brief"
            />
          </View>
          {selected.delegation.status === "pending-approval" ? (
            <View className="min-w-0 gap-2 rounded-xl bg-amber-500/10 p-3">
              <Text className="text-xs font-t3-bold text-amber-700 dark:text-amber-300">
                Human approval required
              </Text>
              <Text className="text-sm text-foreground">
                Review and approve this request in the root agent chat. It will never be approved
                automatically.
              </Text>
              <Pressable
                accessibilityLabel="Open pending collaboration approval"
                accessibilityRole="button"
                className="min-h-11 items-center justify-center rounded-xl bg-primary px-4"
                onPress={props.onOpenChat}
              >
                <Text className="font-t3-bold text-primary-foreground">Open approval</Text>
              </Pressable>
            </View>
          ) : null}
          {selected.delegation.status === "waiting-input" ? (
            <View className="rounded-xl bg-amber-500/10 p-3">
              <Text className="text-xs font-t3-bold text-amber-700 dark:text-amber-300">
                Waiting for your answer
              </Text>
              <View className="mt-1">
                <MobileBoundedCollaborationText
                  key={`question:${waitingQuestion?.messageId ?? delegationId}`}
                  text={waitingQuestion?.text ?? "The worker needs input before it can continue."}
                  maxCharacters={600}
                  maxLines={6}
                  collapsedLabel="Show full question"
                />
              </View>
            </View>
          ) : null}
          {resultText !== null ? (
            <View className="rounded-xl bg-emerald-500/10 p-3">
              <Text className="text-xs font-t3-bold text-emerald-700 dark:text-emerald-300">
                Completed result
              </Text>
              <View className="mt-1">
                <MobileBoundedCollaborationText
                  key={`result:${delegationId}`}
                  text={resultText}
                  maxCharacters={700}
                  maxLines={7}
                  collapsedLabel="Show full result"
                />
              </View>
            </View>
          ) : null}
          {delegationError !== null ? (
            <View className="rounded-xl bg-red-500/10 p-3">
              <Text className="text-xs font-t3-bold text-red-700 dark:text-red-300">Error</Text>
              <View className="mt-1">
                <MobileBoundedCollaborationText
                  key={`error:${delegationId}`}
                  text={delegationError}
                  maxCharacters={500}
                  maxLines={6}
                  collapsedLabel="Show full error"
                  textClassName="text-sm text-red-700 dark:text-red-300"
                />
              </View>
            </View>
          ) : null}
          {detailQuery.error ? (
            <View className="min-w-0 gap-2 rounded-xl border border-red-500/25 p-3">
              <Text className="text-sm text-red-700 dark:text-red-300">
                The handoff details could not be loaded. {detailQuery.error}
              </Text>
              <Pressable
                accessibilityLabel="Retry handoff details"
                accessibilityRole="button"
                className="min-h-11 self-start justify-center rounded-xl border border-border px-4"
                onPress={detailQuery.refresh}
              >
                <Text className="font-t3-bold text-foreground">Retry</Text>
              </Pressable>
            </View>
          ) : null}
          {historyQuery.error ? (
            <View className="min-w-0 gap-2 rounded-xl border border-red-500/25 p-3">
              <Text className="text-sm text-red-700 dark:text-red-300">
                Earlier messages could not be loaded. {historyQuery.error}
              </Text>
              <Pressable
                accessibilityLabel="Retry earlier collaboration messages"
                accessibilityRole="button"
                className="min-h-11 self-start justify-center rounded-xl border border-border px-4"
                onPress={historyQuery.refresh}
              >
                <Text className="font-t3-bold text-foreground">Retry</Text>
              </Pressable>
            </View>
          ) : null}
          {hasEarlierMessages && oldestLoadedSequence !== null && historyQuery.error === null ? (
            <Pressable
              accessibilityLabel="Load earlier collaboration messages"
              accessibilityRole="button"
              accessibilityState={{ busy: isLoadingEarlier }}
              className="min-h-10 self-center justify-center rounded-xl px-3 active:bg-subtle"
              disabled={isLoadingEarlier}
              onPress={() => {
                if (!delegationId) return;
                setHistoryBeforeSequences((current) => ({
                  ...current,
                  [delegationId]: oldestLoadedSequence,
                }));
              }}
            >
              <Text className="text-xs font-t3-bold text-primary">
                {isLoadingEarlier ? "Loading earlier messages…" : "Show earlier messages"}
              </Text>
            </Pressable>
          ) : null}
          <View className="min-w-0 gap-2">
            {messages.map((item) => (
              <View
                key={item.messageId}
                className={`max-w-[92%] rounded-xl px-3 py-2 ${
                  item.sender === "target-agent"
                    ? "self-start bg-subtle"
                    : item.sender === "system"
                      ? "self-center border border-border"
                      : "self-end bg-primary/10"
                }`}
              >
                <MobileBoundedCollaborationText
                  text={item.text}
                  maxCharacters={800}
                  maxLines={8}
                  collapsedLabel="Show full message"
                />
                <Text className="mt-1 text-2xs text-foreground-muted">
                  {senderName(item, selected)} · {item.kind}
                  {item.delivery === "pending" ? " · sending" : ""}
                </Text>
              </View>
            ))}
            {detail === null && detailQuery.error === null ? (
              <Text className="text-sm text-foreground-muted">Loading conversation…</Text>
            ) : messages.length === 0 ? (
              <Text className="text-sm text-foreground-muted">No messages yet.</Text>
            ) : null}
          </View>
          {!TERMINAL_STATUSES.has(selected.delegation.status) ? (
            <>
              <TextInput
                accessibilityLabel="Delegation follow-up"
                className="max-h-32 min-h-20 rounded-xl border border-input-border bg-input px-3 py-2 text-base text-foreground"
                multiline
                maxLength={20_000}
                scrollEnabled
                textAlignVertical="top"
                placeholder={
                  selected.delegation.status === "waiting-input"
                    ? "Answer the worker’s question"
                    : "Send a bounded follow-up"
                }
                value={currentMessageDraft}
                onChangeText={(value) => {
                  if (!delegationId) return;
                  setMessageDrafts((current) => ({ ...current, [delegationId]: value }));
                }}
              />
              <View className="min-w-0 flex-row flex-wrap justify-end gap-2">
                <Pressable
                  accessibilityRole="button"
                  className="min-h-11 justify-center rounded-xl border border-border px-4"
                  disabled={pendingOperation !== null}
                  onPress={cancel}
                >
                  <Text className="font-t3-bold text-foreground">
                    {isCancelling ? "Cancelling…" : "Cancel work"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  className="min-h-11 justify-center rounded-xl bg-primary px-4 disabled:opacity-50"
                  disabled={pendingOperation !== null || currentMessageDraft.trim().length === 0}
                  onPress={() => void send()}
                >
                  <Text className="font-t3-bold text-primary-foreground">
                    {isSending ? "Sending…" : "Send"}
                  </Text>
                </Pressable>
              </View>
            </>
          ) : null}
        </View>
      ) : null}
      {error ? <Text className="text-sm text-red-600 dark:text-red-300">{error}</Text> : null}
    </View>
  );
}
