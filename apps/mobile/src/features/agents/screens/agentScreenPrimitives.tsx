import {
  agentPresence,
  type AgentAvatarMood,
} from "@t3tools/client-runtime/state/agent-appearance";
import type { VmAgent, VmAgentAttentionSummary } from "@t3tools/contracts";
import { useColorScheme, View } from "react-native";

import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import type { ThreadListV2Status } from "../../threads/threadListV2";

export function resolveMobileAgentMood(input: {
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
  if (input.threadStatus === "waiting-for-slot") return "idle";
  if (input.threadStatus === "failed" || input.lastTurnFailed) return "blocked";
  return "idle";
}

function statusTone(status: string): { readonly container: string; readonly text: string } {
  if (status === "running" || status === "available" || status === "completed") {
    return {
      container: "bg-emerald-500/12",
      text: "text-emerald-800 dark:text-emerald-300",
    };
  }
  if (status === "failed" || status === "expired") {
    return {
      container: "bg-red-500/12",
      text: "text-red-700 dark:text-red-300",
    };
  }
  if (status === "waiting-input" || status === "pending-approval") {
    return {
      container: "bg-amber-500/12",
      text: "text-amber-800 dark:text-amber-300",
    };
  }
  return {
    container: "bg-subtle",
    text: "text-foreground-muted",
  };
}

export function StatusChip({ value }: { readonly value: string }) {
  const tone = statusTone(value);
  return (
    <View className={`max-w-full shrink-0 rounded-full px-2 py-1 ${tone.container}`}>
      <Text className={`text-2xs font-t3-bold ${tone.text}`} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

export function AgentPresenceChip(props: { readonly agent: VmAgent }) {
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

export function AgentAttentionIndicators(props: {
  readonly attention: VmAgentAttentionSummary | null;
}) {
  const amberIconTint = useColorScheme() === "dark" ? "#fbbf24" : "#b45309";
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
          <SymbolView name="hand.raised.fill" size={17} tintColor={amberIconTint} />
        </View>
      ) : null}
    </View>
  );
}
