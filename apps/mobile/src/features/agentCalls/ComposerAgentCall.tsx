import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { useAgentCalls, useAgentName } from "./agentCallData";
import {
  agentCallKey,
  presentedIncomingCalls,
  selectIncomingCallToPresent,
} from "./agentCallModel";

export function ComposerAgentCall({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const navigation = useNavigation();
  const calls = useAgentCalls(environmentId);
  const decline = useAtomCommand(vmAgentEnvironment.declineCall);
  const call = selectIncomingCallToPresent({
    environmentId,
    composerThreadId: threadId,
    calls: calls ?? [],
    alreadyPresented: presentedIncomingCalls.has,
    nowMs: Date.now(),
  });
  const agentName = useAgentName(environmentId, call?.vmAgentId ?? null);
  if (call === null) return null;

  return (
    <View className="mx-4 mb-2 flex-row items-center gap-3 rounded-2xl border border-border bg-sheet px-3 py-2">
      <View className="min-w-0 flex-1" accessibilityLiveRegion="polite">
        <Text numberOfLines={1} className="font-t3-bold text-foreground">
          {agentName ?? "Your agent"} is calling
        </Text>
        {call.topic ? (
          <Text numberOfLines={1} className="text-xs text-foreground-secondary">
            {call.topic}
          </Text>
        ) : null}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Decline call"
        className="size-11 items-center justify-center rounded-full bg-red-700 active:opacity-70"
        onPress={() => void decline({ environmentId, input: { callId: call.callId } })}
      >
        <SymbolView name="xmark" size={16} tintColor="#ffffff" />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Answer call"
        className="size-11 items-center justify-center rounded-full bg-green-700 active:opacity-70"
        onPress={() => {
          presentedIncomingCalls.add(agentCallKey(environmentId, call.callId));
          navigation.navigate("AgentCall", {
            environmentId,
            callId: call.callId,
            answer: true,
          });
        }}
      >
        <SymbolView name="phone.fill" size={16} tintColor="#ffffff" />
      </Pressable>
    </View>
  );
}
