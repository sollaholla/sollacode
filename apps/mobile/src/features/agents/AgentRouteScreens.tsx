import {
  agentPresence,
  type AgentAvatarMood,
} from "@t3tools/client-runtime/state/agent-appearance";
import { AgentAvatar } from "../../components/AgentAvatar";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EnvironmentId,
  type VmAgent,
  type VmAgentBlocker,
  type VmAgentAttentionSummary,
  type VmAgentCollaborationSnapshot,
  type VmAgentDelegationMessage,
  type VmAgentDelegationStatus,
  type VmAgentDelegationSummary,
  VmAgentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { EmptyState } from "../../components/EmptyState";
import { ControlPillMenu } from "../../components/ControlPill";
import { useEnvironments } from "../../state/environments";
import { useThreadShell, useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { transformComposerDraftText } from "../../state/use-composer-drafts";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { requestComposerFocus } from "../../state/composer-focus-requests";
import { stripAgentStopToken } from "@t3tools/shared/agentMode";
import { openMobileWaitingOnYouFollowUp } from "./mobileAgentAttentionFollowUp";
import { useAgentCallBlockedReason, usePlaceAgentCall } from "../agentCalls/usePlaceAgentCall";
import { resolveThreadListV2Status, type ThreadListV2Status } from "../threads/threadListV2";
import { AgentVoiceRow } from "./AgentVoiceRow";
import { AgentDashboardSection, AgentTasksSection } from "./AgentWorkspaceSections";
import { RenameAgentModal } from "./RenameAgentModal";
import {
  boundedCollaborationPreview,
  delegationDirectionLabel,
  delegationFollowupKind,
  emptyDelegationListMessage,
  hasEarlierAfterCollaborationPage,
  hasEarlierCollaborationMessages,
  isDelegationRelatedToAgent,
  mergeCollaborationMessages,
} from "./agentCollaboration";

const TERMINAL_STATUSES = new Set<VmAgentDelegationStatus>([
  "completed",
  "failed",
  "cancelled",
  "expired",
]);

function resolveMobileAgentMood(input: {
  readonly threadStatus: ThreadListV2Status | null;
  readonly hasOpenBlockers: boolean;
  readonly activeWork: number;
  readonly onCall: boolean;
  readonly lastTurnFailed: boolean;
}): AgentAvatarMood {
  if (input.threadStatus === "approval" || input.threadStatus === "input") return "waiting";
  if (input.onCall) return "speaking";
  if (input.threadStatus === "working" || input.activeWork > 0) return "working";
  if (input.threadStatus === "paused" || input.hasOpenBlockers) return "waiting";
  if (input.threadStatus === "failed" || input.lastTurnFailed) return "blocked";
  return "idle";
}

function statusTone(status: string): string {
  if (status === "running" || status === "available" || status === "completed") {
    return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
  }
  if (status === "failed" || status === "expired") {
    return "bg-red-500/12 text-red-700 dark:text-red-300";
  }
  if (status === "waiting-input" || status === "pending-approval") {
    return "bg-amber-500/12 text-amber-700 dark:text-amber-300";
  }
  return "bg-subtle text-foreground-muted";
}

function StatusChip({ value }: { readonly value: string }) {
  return (
    <View className={`max-w-full shrink-0 rounded-full px-2 py-1 ${statusTone(value)}`}>
      <Text className="text-2xs font-t3-bold" numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

function AgentPresenceChip(props: { readonly agent: VmAgent }) {
  const presence = agentPresence(props.agent.status);
  return (
    <View
      accessibilityLabel={presence.description}
      className="shrink-0 flex-row items-center gap-1.5 rounded-full bg-subtle px-2 py-1"
    >
      <View
        className={`size-1.5 rounded-full ${presence.online ? "bg-emerald-500" : "bg-neutral-400"}`}
      />
      <Text className="text-2xs font-t3-bold text-foreground-muted">
        {presence.online ? "Online" : props.agent.status}
      </Text>
    </View>
  );
}

function AgentAttentionIndicators(props: { readonly attention: VmAgentAttentionSummary | null }) {
  if (!props.attention) return null;
  return (
    <View className="shrink-0 flex-row items-center gap-1.5">
      {props.attention.unreadNotificationCount > 0 ? (
        <View
          accessibilityLabel={`${props.attention.unreadNotificationCount} unread agent alerts`}
          className="min-h-6 min-w-6 items-center justify-center rounded-full bg-primary px-2"
        >
          <Text className="text-xs font-t3-bold text-primary-foreground">
            {props.attention.unreadNotificationCount}
          </Text>
        </View>
      ) : null}
      {props.attention.openBlockerCount > 0 ? (
        <View
          accessibilityLabel={`${props.attention.openBlockerCount} waiting on you`}
          className="size-8 items-center justify-center rounded-full bg-amber-500/12"
        >
          <SymbolView name="hand.raised.fill" size={17} tintColor="#d97706" />
        </View>
      ) : null}
    </View>
  );
}

function AgentEnvironmentSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const navigation = useNavigation();
  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const result = useAtomValue(agentsAtom);
  const collaborationAtom = useMemo(
    () => vmAgentEnvironment.collaboration({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const collaborationResult = useAtomValue(collaborationAtom);
  const attentionAtom = useMemo(
    () => vmAgentEnvironment.attention({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const attentionResult = useAtomValue(attentionAtom);
  const callsAtom = useMemo(
    () => vmAgentEnvironment.calls({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const callsResult = useAtomValue(callsAtom);
  const threadShells = useThreadShells();
  const threadShellById = useMemo(() => {
    const map = new Map<string, (typeof threadShells)[number]>();
    for (const shell of threadShells) {
      if (shell.environmentId === props.environmentId) {
        map.set(String(shell.id), shell);
      }
    }
    return map;
  }, [props.environmentId, threadShells]);
  const openCallAgentIds = useMemo(() => {
    const calls = Option.getOrNull(AsyncResult.value(callsResult))?.calls ?? [];
    const active = new Set<string>();
    for (const call of calls) {
      if (call.status === "ringing" || call.status === "active") {
        active.add(String(call.vmAgentId));
      }
    }
    return active;
  }, [callsResult]);
  const [renameAgentId, setRenameAgentId] = useState<VmAgentId | null>(null);
  const callBlockedReason = useAgentCallBlockedReason(props.environmentId);
  const agentCall = usePlaceAgentCall();
  const latest = Option.getOrNull(AsyncResult.value(result));
  const agents = latest?.type === "snapshot" ? latest.agents : [];
  const renameAgent = agents.find((agent) => agent.vmAgentId === renameAgentId) ?? null;
  const callErrorAgentName =
    agentCall.error === null
      ? null
      : (agents.find((agent) => agent.vmAgentId === agentCall.error?.vmAgentId)?.name ?? "agent");
  const collaborationItem = Option.getOrNull(AsyncResult.value(collaborationResult));
  const collaboration = collaborationItem?.type === "snapshot" ? collaborationItem : null;
  const attentionItem = Option.getOrNull(AsyncResult.value(attentionResult));
  const attention = attentionItem?.type === "snapshot" ? attentionItem.agents : [];
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const collapsedEnvironments = AsyncResult.isSuccess(preferences)
    ? (preferences.value.collapsedAgentEnvironments ?? [])
    : [];
  const folded = collapsedEnvironments.includes(String(props.environmentId));
  const needsAttention = attention.some(
    (entry) => entry.openBlockerCount > 0 || entry.unreadNotificationCount > 0,
  );
  const toggleFolded = () =>
    savePreferences({
      collapsedAgentEnvironments: folded
        ? collapsedEnvironments.filter((id) => id !== String(props.environmentId))
        : [...collapsedEnvironments, String(props.environmentId)],
    });

  return (
    <View className="min-w-0 gap-2">
      <Pressable
        accessibilityLabel={`${props.label} agents`}
        accessibilityRole="button"
        accessibilityState={{ expanded: !folded }}
        className="min-h-11 min-w-0 flex-row items-center gap-1.5 px-1"
        onPress={toggleFolded}
      >
        <Text
          className="shrink text-xs font-t3-bold uppercase text-foreground-muted"
          numberOfLines={1}
        >
          {props.label}
        </Text>
        <SymbolView
          name={folded ? "chevron.right" : "chevron.down"}
          size={11}
          tintColor="#737373"
        />
        {folded && agents.length > 0 ? (
          <Text className="text-xs text-foreground-muted">{agents.length}</Text>
        ) : null}
        {folded && needsAttention ? (
          <View
            accessibilityLabel="An agent here needs you"
            className="size-1.5 rounded-full bg-amber-500"
          />
        ) : null}
      </Pressable>
      {folded ? null : result._tag === "Failure" && latest === null ? (
        <View className="rounded-2xl border border-red-500/25 bg-sheet p-4">
          <Text className="text-sm text-red-700 dark:text-red-300">
            Agents are unavailable while this host reconnects.
          </Text>
        </View>
      ) : latest?.type !== "snapshot" ? (
        <View className="rounded-2xl border border-border bg-sheet p-4">
          <Text className="text-sm text-foreground-muted">Loading agents…</Text>
        </View>
      ) : agents.length === 0 ? (
        <View className="rounded-2xl border border-border bg-sheet p-4">
          <Text className="text-sm text-foreground-muted">
            No agents on this host yet. Create your first one in Solla Code on your computer: open
            Meet your agents under Agents in the sidebar.
          </Text>
        </View>
      ) : (
        agents.map((agent) => {
          const activeWork =
            collaboration?.agents.find((entry) => entry.vmAgentId === agent.vmAgentId)
              ?.activeDelegations ?? 0;
          const agentAttention =
            attention.find((entry) => entry.vmAgentId === agent.vmAgentId) ?? null;
          const agentThreadShell =
            agent.threadId !== null ? (threadShellById.get(String(agent.threadId)) ?? null) : null;
          const agentThreadStatus =
            agentThreadShell !== null ? resolveThreadListV2Status(agentThreadShell) : null;
          const agentMood = resolveMobileAgentMood({
            threadStatus: agentThreadStatus,
            hasOpenBlockers: (agentAttention?.openBlockerCount ?? 0) > 0,
            activeWork,
            onCall: openCallAgentIds.has(String(agent.vmAgentId)),
            lastTurnFailed: agentThreadShell?.latestTurn?.state === "error",
          });
          const openDetails = () =>
            navigation.navigate("Agent", {
              environmentId: String(props.environmentId),
              agentId: String(agent.vmAgentId),
            });
          return (
            <View
              key={agent.vmAgentId}
              className="min-h-14 min-w-0 flex-row items-center rounded-2xl border border-border bg-sheet"
            >
              <Pressable
                accessibilityLabel={`Open ${agent.name} chat on ${props.label}`}
                accessibilityRole="button"
                className="min-w-0 flex-1 flex-row items-center gap-3 rounded-l-2xl px-4 py-3 active:bg-subtle"
                onPress={() => {
                  if (!agent.threadId) {
                    openDetails();
                    return;
                  }
                  navigation.navigate("Thread", {
                    environmentId: String(props.environmentId),
                    threadId: String(agent.threadId),
                  });
                }}
              >
                <AgentAvatar
                  agentId={agent.vmAgentId}
                  avatarColor={agent.avatarColor}
                  online={agentPresence(agent.status).online}
                  mood={agentMood}
                  size={40}
                />
                <View className="min-w-0 flex-1">
                  <Text className="text-base font-t3-bold text-foreground" numberOfLines={1}>
                    {agent.name}
                  </Text>
                  <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                    {agent.purpose}
                  </Text>
                </View>
                <AgentAttentionIndicators attention={agentAttention} />
                {activeWork > 0 ? <StatusChip value={`${activeWork} active`} /> : null}
                <AgentPresenceChip agent={agent} />
              </Pressable>
              {callBlockedReason(agent) === null ? (
                <Pressable
                  accessibilityLabel={`Call ${agent.name}`}
                  accessibilityRole="button"
                  accessibilityState={{ busy: agentCall.placing === agent.vmAgentId }}
                  className="min-h-14 w-12 shrink-0 items-center justify-center active:bg-subtle disabled:opacity-50"
                  disabled={agentCall.placing !== null}
                  onPress={() => void agentCall.place(props.environmentId, agent.vmAgentId)}
                >
                  <SymbolView name="phone.fill" size={19} tintColor="#16a34a" />
                </Pressable>
              ) : null}
              <ControlPillMenu
                title={agent.name}
                actions={[
                  { id: "details", title: "Agent details" },
                  { id: "rename", title: "Rename agent" },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "rename") setRenameAgentId(agent.vmAgentId);
                  else if (nativeEvent.event === "details") openDetails();
                }}
              >
                <Pressable
                  accessibilityLabel={`Options for ${agent.name}`}
                  accessibilityRole="button"
                  className="min-h-14 w-12 shrink-0 items-center justify-center rounded-r-2xl active:bg-subtle"
                >
                  <SymbolView name="ellipsis" size={20} tintColor="#737373" />
                </Pressable>
              </ControlPillMenu>
            </View>
          );
        })
      )}
      {renameAgent !== null ? (
        <RenameAgentModal
          key={`${props.environmentId}:${renameAgent.vmAgentId}`}
          environmentId={props.environmentId}
          agent={renameAgent}
          onClose={() => setRenameAgentId(null)}
        />
      ) : null}
      {agentCall.error !== null ? (
        <Text className="px-1 text-sm text-red-600 dark:text-red-300">
          Couldn't call {callErrorAgentName}: {agentCall.error.message}
        </Text>
      ) : null}
    </View>
  );
}

export function AgentsRouteScreen() {
  const { environments, isReady } = useEnvironments();
  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="min-w-0 gap-6 px-4 py-5"
    >
      <View className="min-w-0 gap-1">
        <Text className="text-2xl font-t3-bold text-foreground">Agents</Text>
        <Text className="text-sm text-foreground-muted">
          Named agents are grouped by the Mac or remote host that owns them.
        </Text>
      </View>
      {!isReady ? (
        <Text className="text-sm text-foreground-muted">Loading connected hosts…</Text>
      ) : environments.length === 0 ? (
        <EmptyState
          title="No connected hosts"
          detail="Connect an environment before opening its agents."
        />
      ) : (
        environments.map((environment) => (
          <AgentEnvironmentSection
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environment.label}
          />
        ))
      )}
    </ScrollView>
  );
}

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

function CollaborationSection(props: {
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

type AgentRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly agentId: string;
  readonly blockerId?: string;
}>;

type AgentRulesRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly agentId: string;
}>;

export function AgentRulesRouteScreen({ route }: AgentRulesRouteProps) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const vmAgentId = VmAgentId.make(route.params.agentId);
  const rulesAtom = useMemo(
    () => vmAgentEnvironment.rules({ environmentId, input: { vmAgentId } }),
    [environmentId, vmAgentId],
  );
  const result = useAtomValue(rulesAtom);
  const rules = Option.getOrNull(AsyncResult.value(result));
  const updateRules = useAtomCommand(vmAgentEnvironment.updateRules, { reportFailure: false });
  const [baseline, setBaseline] = useState("");
  const [draft, setDraft] = useState("");
  const [initializedFor, setInitializedFor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (rules === null || initializedFor === rules.vmAgentId) return;
    setBaseline(rules.content);
    setDraft(rules.content);
    setInitializedFor(rules.vmAgentId);
  }, [initializedFor, rules]);

  const loadError =
    result._tag === "Failure"
      ? (() => {
          const error = Cause.squash(result.cause);
          return error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "Could not load this agent's rules.";
        })()
      : null;
  const dirty = draft !== baseline;

  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    const saved = await updateRules({
      environmentId,
      input: { vmAgentId, content: draft },
    });
    if (saved._tag === "Success") {
      setBaseline(saved.value.content);
      setDraft(saved.value.content);
    } else {
      const error = Cause.squash(saved.cause);
      setSaveError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Could not save this agent's rules.",
      );
    }
    setSaving(false);
  };

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="min-w-0 gap-4 px-4 py-5"
    >
      <View className="min-w-0 gap-1">
        <Text className="text-xl font-t3-bold text-foreground">Rules</Text>
        <Text className="text-sm leading-5 text-foreground-muted">
          Edit AGENTS.md for this agent's isolated working directory. CLAUDE.md points to it, so new
          turns read one source of truth automatically.
        </Text>
      </View>
      <View className="min-w-0 overflow-hidden rounded-2xl border border-border bg-sheet">
        <View className="min-w-0 flex-row items-center justify-between gap-3 border-b border-border px-4 py-3">
          <Text className="font-t3-bold text-foreground">AGENTS.md</Text>
          <Text className="text-xs text-foreground-muted">
            {draft.length.toLocaleString()} / 100,000
          </Text>
        </View>
        <TextInput
          accessibilityLabel="Agent rules"
          className="min-h-96 rounded-none border-0 bg-transparent font-mono text-sm leading-5"
          editable={loadError === null && rules !== null && !saving}
          multiline
          placeholder={
            rules === null && loadError === null
              ? "Loading rules…"
              : "Add durable agent instructions…"
          }
          textAlignVertical="top"
          value={draft}
          onChangeText={setDraft}
        />
      </View>
      {loadError ? (
        <Text className="text-sm text-red-600 dark:text-red-300">{loadError}</Text>
      ) : null}
      {saveError ? (
        <Text className="text-sm text-red-600 dark:text-red-300">{saveError}</Text>
      ) : null}
      <View className="min-w-0 flex-row gap-2">
        <Pressable
          accessibilityRole="button"
          className="min-h-12 flex-1 items-center justify-center rounded-xl border border-border px-4 disabled:opacity-50"
          disabled={!dirty || saving}
          onPress={() => setDraft(baseline)}
        >
          <Text className="font-t3-bold text-foreground">Reset</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          className="min-h-12 flex-1 items-center justify-center rounded-xl bg-primary px-4 disabled:opacity-50"
          disabled={!dirty || saving}
          onPress={() => void save()}
        >
          <Text className="font-t3-bold text-primary-foreground">
            {saving ? "Saving…" : "Save"}
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

export function AgentRouteScreen({ route }: AgentRouteProps) {
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const vmAgentId = VmAgentId.make(route.params.agentId);
  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId, input: {} }),
    [environmentId],
  );
  const result = useAtomValue(agentsAtom);
  const workspaceAtom = useMemo(
    () => vmAgentEnvironment.workspace({ environmentId, input: { vmAgentId } }),
    [environmentId, vmAgentId],
  );
  const workspaceResult = useAtomValue(workspaceAtom);
  const collaborationAtom = useMemo(
    () => vmAgentEnvironment.collaboration({ environmentId, input: {} }),
    [environmentId],
  );
  const collaborationResult = useAtomValue(collaborationAtom);
  const callsAtom = useMemo(
    () => vmAgentEnvironment.calls({ environmentId, input: {} }),
    [environmentId],
  );
  const callsResult = useAtomValue(callsAtom);
  const resolveBlocker = useAtomCommand(vmAgentEnvironment.resolveBlocker, {
    reportFailure: false,
  });
  const callBlockedReason = useAgentCallBlockedReason(environmentId);
  const agentCall = usePlaceAgentCall();
  const [activityOpen, setActivityOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [dashboardOpen, setDashboardOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [busyBlockerId, setBusyBlockerId] = useState<string | null>(null);
  const [attentionError, setAttentionError] = useState<string | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  const scrolledToBlocker = useRef<string | null>(null);
  const requestedBlockerId = route.params.blockerId;
  const latest = Option.getOrNull(AsyncResult.value(result));
  const workspaceItem = Option.getOrNull(AsyncResult.value(workspaceResult));
  const workspace = workspaceItem?.type === "snapshot" ? workspaceItem : null;
  const collaborationItem = Option.getOrNull(AsyncResult.value(collaborationResult));
  const collaboration = collaborationItem?.type === "snapshot" ? collaborationItem : null;
  const activeWork =
    collaboration?.agents.find((entry) => entry.vmAgentId === route.params.agentId)
      ?.activeDelegations ?? 0;
  const agent =
    latest?.type === "snapshot"
      ? (latest.agents.find((candidate) => candidate.vmAgentId === route.params.agentId) ?? null)
      : null;
  const agentThreadRef = useMemo(
    () => (agent?.threadId ? { environmentId, threadId: agent.threadId } : null),
    [agent?.threadId, environmentId],
  );
  const agentThreadShell = useThreadShell(agentThreadRef);
  const onCall = useMemo(() => {
    const calls = Option.getOrNull(AsyncResult.value(callsResult))?.calls ?? [];
    return calls.some(
      (call) =>
        String(call.vmAgentId) === route.params.agentId &&
        (call.status === "ringing" || call.status === "active"),
    );
  }, [callsResult, route.params.agentId]);
  const openBlockers = useMemo(
    () =>
      (workspace?.blockers ?? [])
        .filter((blocker) => blocker.resolvedAt === null)
        .sort(
          (left, right) =>
            Number(right.blockerId === requestedBlockerId) -
              Number(left.blockerId === requestedBlockerId) ||
            right.updatedAt.localeCompare(left.updatedAt),
        ),
    [requestedBlockerId, workspace?.blockers],
  );
  const focusedBlockerId =
    openBlockers[0]?.blockerId === requestedBlockerId ? requestedBlockerId : undefined;
  const agentMood = resolveMobileAgentMood({
    threadStatus: agentThreadShell !== null ? resolveThreadListV2Status(agentThreadShell) : null,
    hasOpenBlockers: openBlockers.length > 0,
    activeWork,
    onCall,
    lastTurnFailed: agentThreadShell?.latestTurn?.state === "error",
  });

  const followUpOnBlocker = async (blocker: VmAgentBlocker) => {
    if (!agent?.threadId || busyBlockerId !== null) return;
    setBusyBlockerId(blocker.blockerId);
    setAttentionError(null);
    try {
      const draftKey = scopedThreadKey(environmentId, agent.threadId);
      await openMobileWaitingOnYouFollowUp({
        blockerTitle: blocker.title,
        draftKey,
        environmentId: String(environmentId),
        threadId: String(agent.threadId),
        transformDraftText: transformComposerDraftText,
        requestFocus: requestComposerFocus,
        navigate: (params) => navigation.navigate("Thread", params),
      });
    } catch (error) {
      setAttentionError(error instanceof Error ? error.message : "The follow-up could not open.");
    } finally {
      setBusyBlockerId(null);
    }
  };

  const settleBlocker = async (blocker: VmAgentBlocker, dismissed: boolean) => {
    if (busyBlockerId !== null) return;
    setBusyBlockerId(blocker.blockerId);
    setAttentionError(null);
    const outcome = await resolveBlocker({
      environmentId,
      input: {
        vmAgentId,
        blockerId: blocker.blockerId,
        ...(dismissed ? { dismissed: true } : {}),
      },
    });
    if (outcome._tag === "Failure") {
      setAttentionError(
        dismissed
          ? "This request could not be dismissed."
          : "This request could not be marked resolved.",
      );
    }
    setBusyBlockerId(null);
  };

  if (result._tag === "Failure" && !agent) {
    return (
      <View className="flex-1 items-center justify-center bg-screen px-6">
        <EmptyState title="Agent unavailable" detail="Reconnect to this host and try again." />
      </View>
    );
  }
  if (!agent) {
    return (
      <View className="flex-1 items-center justify-center bg-screen px-6">
        <Text className="text-sm text-foreground-muted">Loading agent…</Text>
      </View>
    );
  }

  return (
    <ScrollView
      ref={scrollRef}
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="min-w-0 gap-5 px-4 py-5"
    >
      <View className="min-w-0 gap-3 rounded-2xl border border-border bg-sheet p-4">
        <View className="min-w-0 flex-row flex-wrap items-start gap-3">
          <AgentAvatar
            agentId={agent.vmAgentId}
            avatarColor={agent.avatarColor}
            online={agentPresence(agent.status).online}
            mood={agentMood}
            size={48}
          />
          <View className="min-w-0 flex-1">
            <Text className="text-xl font-t3-bold text-foreground" numberOfLines={1}>
              {agent.name}
            </Text>
            <Text className="text-sm text-foreground-muted">@{agent.handle}</Text>
          </View>
          <AgentPresenceChip agent={agent} />
        </View>
        <Text className="text-base leading-6 text-foreground">{agent.purpose}</Text>
        <View className="min-w-0 flex-row flex-wrap gap-2">
          <StatusChip value={`control: ${agent.controlMode}`} />
        </View>
        <View className="min-w-0 flex-row flex-wrap gap-2">
          <Pressable
            accessibilityRole="button"
            className="min-h-11 flex-1 items-center justify-center rounded-xl bg-primary px-4 disabled:opacity-50"
            disabled={agent.threadId === null}
            onPress={() => {
              if (!agent.threadId) return;
              navigation.navigate("Thread", {
                environmentId: String(environmentId),
                threadId: String(agent.threadId),
              });
            }}
          >
            <Text className="font-t3-bold text-primary-foreground">Open chat</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            className="min-h-11 flex-1 items-center justify-center rounded-xl border border-border px-4 disabled:opacity-50"
            disabled={agent.threadId === null}
            onPress={() => {
              if (!agent.threadId) return;
              navigation.navigate("ThreadBrowser", {
                environmentId: String(environmentId),
                threadId: String(agent.threadId),
              });
            }}
          >
            <Text className="font-t3-bold text-foreground">Browser</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            className="min-h-11 flex-1 items-center justify-center rounded-xl border border-border px-4"
            onPress={() =>
              navigation.navigate("AgentRules", {
                environmentId: String(environmentId),
                agentId: String(vmAgentId),
              })
            }
          >
            <Text className="font-t3-bold text-foreground">Rules</Text>
          </Pressable>
        </View>
        <Pressable
          accessibilityLabel={`Call ${agent.name}`}
          accessibilityRole="button"
          accessibilityState={{ busy: agentCall.placing !== null }}
          className="min-h-11 flex-row items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 disabled:opacity-50"
          disabled={callBlockedReason(agent) !== null || agentCall.placing !== null}
          onPress={() => void agentCall.place(environmentId, vmAgentId)}
        >
          <SymbolView name="phone.fill" size={17} tintColor="#ffffff" />
          <Text className="font-t3-bold text-white">
            {agentCall.placing !== null ? "Calling…" : "Call"}
          </Text>
        </Pressable>
        {callBlockedReason(agent) !== null ? (
          <Text className="text-sm text-foreground-muted">{callBlockedReason(agent)}</Text>
        ) : agentCall.error !== null ? (
          <Text className="text-sm text-red-600 dark:text-red-300">{agentCall.error.message}</Text>
        ) : null}
        <Pressable
          accessibilityLabel={`Rename ${agent.name}`}
          accessibilityRole="button"
          className="min-h-11 flex-row items-center gap-3 rounded-xl border border-border px-4"
          onPress={() => setRenaming(true)}
        >
          <SymbolView name="pencil" size={17} tintColor="#737373" />
          <Text className="font-t3-bold text-foreground">Rename agent</Text>
        </Pressable>
        {renaming ? (
          <RenameAgentModal
            key={`${environmentId}:${agent.vmAgentId}`}
            environmentId={environmentId}
            agent={agent}
            onClose={() => setRenaming(false)}
          />
        ) : null}
        <AgentVoiceRow environmentId={environmentId} agent={agent} />
      </View>
      {openBlockers.length > 0 ? (
        <View
          className="min-w-0 gap-3"
          onLayout={(event) => {
            if (!focusedBlockerId || scrolledToBlocker.current === focusedBlockerId) return;
            scrolledToBlocker.current = focusedBlockerId;
            scrollRef.current?.scrollTo({
              y: Math.max(0, event.nativeEvent.layout.y - 12),
              animated: false,
            });
          }}
        >
          <View className="min-w-0 flex-row items-center gap-2 px-1">
            <SymbolView name="hand.raised.fill" size={18} tintColor="#d97706" />
            <Text className="text-base font-t3-bold text-foreground">Waiting on you</Text>
          </View>
          {openBlockers.map((blocker) => {
            const isBusy = busyBlockerId === blocker.blockerId;
            const blockerTitle = stripAgentStopToken(blocker.title) || "Waiting on you";
            const blockerDetail = stripAgentStopToken(blocker.detail);
            return (
              <View
                key={blocker.blockerId}
                className={`min-w-0 gap-3 rounded-2xl border bg-amber-500/8 p-4 ${
                  blocker.blockerId === focusedBlockerId
                    ? "border-amber-500"
                    : "border-amber-500/30"
                }`}
              >
                <View className="min-w-0 gap-1">
                  <Text className="text-base font-t3-bold text-foreground">{blockerTitle}</Text>
                  <Text className="text-sm leading-5 text-foreground-muted">{blockerDetail}</Text>
                </View>
                <View className="min-w-0 flex-row flex-wrap gap-2">
                  <Pressable
                    accessibilityLabel={`Follow up on ${blockerTitle}`}
                    accessibilityRole="button"
                    className="min-h-11 items-center justify-center rounded-xl bg-primary px-4 disabled:opacity-50"
                    disabled={busyBlockerId !== null || agent.threadId === null}
                    onPress={() => void followUpOnBlocker(blocker)}
                  >
                    <Text className="font-t3-bold text-primary-foreground">
                      {isBusy ? "Opening…" : "Follow up"}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityLabel={`Mark ${blockerTitle} resolved`}
                    accessibilityRole="button"
                    className="min-h-11 items-center justify-center rounded-xl border border-border bg-sheet px-4 disabled:opacity-50"
                    disabled={busyBlockerId !== null}
                    onPress={() => void settleBlocker(blocker, false)}
                  >
                    <Text className="font-t3-bold text-foreground">Mark resolved</Text>
                  </Pressable>
                  <Pressable
                    accessibilityLabel={`Dismiss ${blockerTitle}`}
                    accessibilityRole="button"
                    className="min-h-11 items-center justify-center px-2 disabled:opacity-50"
                    disabled={busyBlockerId !== null}
                    onPress={() => void settleBlocker(blocker, true)}
                  >
                    <Text className="font-t3-bold text-foreground-muted">Dismiss</Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
          {attentionError ? (
            <Text className="px-1 text-sm text-red-600 dark:text-red-300">{attentionError}</Text>
          ) : null}
        </View>
      ) : null}
      <Pressable
        accessibilityLabel="Show scheduled tasks"
        accessibilityRole="button"
        accessibilityState={{ expanded: tasksOpen }}
        className="min-h-14 min-w-0 flex-row items-center gap-3 rounded-2xl border border-border bg-sheet px-4 active:bg-subtle"
        onPress={() => setTasksOpen((open) => !open)}
      >
        <SymbolView name="checklist" size={20} tintColor="#737373" />
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-foreground">
            Tasks{workspace ? ` (${workspace.tasks.length})` : ""}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            Scheduled runs, drafts, and manual triggers
          </Text>
        </View>
        <SymbolView
          name={tasksOpen ? "chevron.up" : "chevron.down"}
          size={16}
          tintColor="#737373"
        />
      </Pressable>
      {tasksOpen ? (
        <AgentTasksSection
          environmentId={environmentId}
          vmAgentId={vmAgentId}
          tasks={workspace?.tasks ?? []}
          agentStopped={agent.status === "stopped" || agent.status === "stopping"}
        />
      ) : null}
      {workspace?.artifact ? (
        <>
          <Pressable
            accessibilityLabel="Show agent dashboard"
            accessibilityRole="button"
            accessibilityState={{ expanded: dashboardOpen }}
            className="min-h-14 min-w-0 flex-row items-center gap-3 rounded-2xl border border-border bg-sheet px-4 active:bg-subtle"
            onPress={() => setDashboardOpen((open) => !open)}
          >
            <SymbolView name="square.grid.2x2" size={20} tintColor="#737373" />
            <View className="min-w-0 flex-1">
              <Text className="font-t3-bold text-foreground">Dashboard</Text>
              <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                {workspace.artifact.title}
              </Text>
            </View>
            <SymbolView
              name={dashboardOpen ? "chevron.up" : "chevron.down"}
              size={16}
              tintColor="#737373"
            />
          </Pressable>
          {dashboardOpen ? <AgentDashboardSection artifact={workspace.artifact} /> : null}
        </>
      ) : null}
      <Pressable
        accessibilityLabel="Show delegated activity"
        accessibilityRole="button"
        accessibilityState={{ expanded: activityOpen }}
        className="min-h-14 min-w-0 flex-row items-center gap-3 rounded-2xl border border-border bg-sheet px-4 active:bg-subtle"
        onPress={() => setActivityOpen((open) => !open)}
      >
        <SymbolView name="arrow.triangle.branch" size={20} tintColor="#737373" />
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-foreground">Delegated activity</Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            Questions, results, and handoff history
          </Text>
        </View>
        <SymbolView
          name={activityOpen ? "chevron.up" : "chevron.down"}
          size={16}
          tintColor="#737373"
        />
      </Pressable>
      {activityOpen ? (
        <CollaborationSection
          environmentId={environmentId}
          agent={agent}
          onOpenChat={() => {
            if (!agent.threadId) return;
            navigation.navigate("Thread", {
              environmentId: String(environmentId),
              threadId: String(agent.threadId),
            });
          }}
        />
      ) : null}
    </ScrollView>
  );
}
