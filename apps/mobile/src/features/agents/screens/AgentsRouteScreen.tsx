import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { agentPresence } from "@t3tools/client-runtime/state/agent-appearance";
import type { EnvironmentId, VmAgentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, useColorScheme, View } from "react-native";

import { AgentAvatar } from "../../../components/AgentAvatar";
import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { ControlPillMenu } from "../../../components/ControlPill";
import { EmptyState } from "../../../components/EmptyState";
import { useThemeColor } from "../../../lib/useThemeColor";
import { useThreadShells } from "../../../state/entities";
import { useEnvironments } from "../../../state/environments";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../../state/preferences";
import { vmAgentEnvironment } from "../../../state/vmAgents";
import { useAgentCallBlockedReason, usePlaceAgentCall } from "../../agentCalls/usePlaceAgentCall";
import { resolveThreadListV2Status } from "../../threads/threadListV2";
import { RenameAgentModal } from "../RenameAgentModal";
import {
  AgentAttentionIndicators,
  AgentPresenceChip,
  resolveMobileAgentMood,
  StatusChip,
} from "./agentScreenPrimitives";

function AgentEnvironmentSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const navigation = useNavigation();
  const callIconTint = useColorScheme() === "dark" ? "#34d399" : "#047857";
  const iconSubtleColor = useThemeColor("--color-icon-subtle");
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
    <View className="min-w-0 gap-1.5">
      <Pressable
        accessibilityLabel={`${props.label} agents`}
        accessibilityRole="button"
        accessibilityState={{ expanded: !folded }}
        className="min-h-8 min-w-0 flex-row items-center gap-1.5 px-1"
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
          tintColor={iconSubtleColor}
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
              className="min-h-12 min-w-0 flex-row items-center rounded-2xl border border-border bg-sheet"
            >
              <Pressable
                accessibilityLabel={`Open ${agent.name} chat on ${props.label}`}
                accessibilityRole="button"
                className="min-w-0 flex-1 flex-row items-center gap-2.5 rounded-l-2xl px-3.5 py-2 active:bg-subtle"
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
                  size={34}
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
                  className="min-h-12 w-10 shrink-0 items-center justify-center active:bg-subtle disabled:opacity-50"
                  disabled={agentCall.placing !== null}
                  onPress={() => void agentCall.place(props.environmentId, agent.vmAgentId)}
                >
                  <SymbolView name="phone.fill" size={19} tintColor={callIconTint} />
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
                  className="min-h-12 w-10 shrink-0 items-center justify-center rounded-r-2xl active:bg-subtle"
                >
                  <SymbolView name="ellipsis" size={20} tintColor={iconSubtleColor} />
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
        <Text className="px-1 text-sm text-danger-foreground">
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
      contentContainerClassName="min-w-0 gap-4 px-4 py-4"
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
