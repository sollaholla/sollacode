import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { agentPresence } from "@t3tools/client-runtime/state/agent-appearance";
import { EnvironmentId, type VmAgentBlocker, VmAgentId } from "@t3tools/contracts";
import { stripAgentStopToken } from "@t3tools/shared/agentMode";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, useColorScheme, View } from "react-native";

import { AgentAvatar } from "../../../components/AgentAvatar";
import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { EmptyState } from "../../../components/EmptyState";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useThemeColor } from "../../../lib/useThemeColor";
import { requestComposerFocus } from "../../../state/composer-focus-requests";
import { useThreadShell } from "../../../state/entities";
import { useAtomCommand } from "../../../state/use-atom-command";
import { transformComposerDraftText } from "../../../state/use-composer-drafts";
import { vmAgentEnvironment } from "../../../state/vmAgents";
import { useAgentCallBlockedReason, usePlaceAgentCall } from "../../agentCalls/usePlaceAgentCall";
import { resolveThreadListV2Status } from "../../threads/threadListV2";
import { AgentMessagesRow } from "../AgentMessagesRow";
import { AgentVoiceRow } from "../AgentVoiceRow";
import { AgentDashboardSection, AgentTasksSection } from "../AgentWorkspaceSections";
import { RenameAgentModal } from "../RenameAgentModal";
import { openMobileWaitingOnYouFollowUp } from "../mobileAgentAttentionFollowUp";
import { AgentPresenceChip, resolveMobileAgentMood, StatusChip } from "./agentScreenPrimitives";
import { CollaborationSection } from "./CollaborationSection";

type AgentRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly agentId: string;
  readonly blockerId?: string;
}>;

export function AgentRouteScreen({ route }: AgentRouteProps) {
  const navigation = useNavigation();
  const amberIconTint = useColorScheme() === "dark" ? "#fbbf24" : "#b45309";
  const iconSubtleColor = useThemeColor("--color-icon-subtle");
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
          className="min-h-11 flex-row items-center justify-center gap-2 rounded-xl bg-emerald-700 px-4 disabled:opacity-50"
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
          <Text className="text-sm text-danger-foreground">{agentCall.error.message}</Text>
        ) : null}
        <Pressable
          accessibilityLabel={`Rename ${agent.name}`}
          accessibilityRole="button"
          className="min-h-11 flex-row items-center gap-3 rounded-xl border border-border px-4"
          onPress={() => setRenaming(true)}
        >
          <SymbolView name="pencil" size={17} tintColor={iconSubtleColor} />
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
        <AgentMessagesRow environmentId={environmentId} agent={agent} />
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
            <SymbolView name="hand.raised.fill" size={18} tintColor={amberIconTint} />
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
            <Text className="px-1 text-sm text-danger-foreground">{attentionError}</Text>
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
        <SymbolView name="checklist" size={20} tintColor={iconSubtleColor} />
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
          tintColor={iconSubtleColor}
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
            <SymbolView name="square.grid.2x2" size={20} tintColor={iconSubtleColor} />
            <View className="min-w-0 flex-1">
              <Text className="font-t3-bold text-foreground">Dashboard</Text>
              <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                {workspace.artifact.title}
              </Text>
            </View>
            <SymbolView
              name={dashboardOpen ? "chevron.up" : "chevron.down"}
              size={16}
              tintColor={iconSubtleColor}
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
        <SymbolView name="arrow.triangle.branch" size={20} tintColor={iconSubtleColor} />
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-foreground">Delegated activity</Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            Questions, results, and handoff history
          </Text>
        </View>
        <SymbolView
          name={activityOpen ? "chevron.up" : "chevron.down"}
          size={16}
          tintColor={iconSubtleColor}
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
