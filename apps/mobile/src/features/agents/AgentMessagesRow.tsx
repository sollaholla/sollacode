import {
  buildLocalAgentMessagesSetInput,
  buildRemoteAgentMessagesSetInput,
  describeAgentMessagesToggle,
  resolveAgentMessagesToggleState,
} from "@t3tools/client-runtime/state/agent-messages";
import type { EnvironmentId, MessagesOverview, VmAgent } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Switch, useColorScheme, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useThemeColor } from "../../lib/useThemeColor";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";

/**
 * The agent screen's **Messages** row: lets the user quickly flip the Messages
 * (Mac) system on or off for this agent without leaving the agent view.
 */
export function AgentMessagesRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: VmAgent;
}) {
  const { agent, environmentId } = props;
  const colorScheme = useColorScheme();
  const iconSubtleColor = useThemeColor("--color-icon-subtle");
  const activeIconTint = colorScheme === "dark" ? "#34d399" : "#047857";
  const { environments } = useEnvironments();

  const loadOverview = useAtomCommand(vmAgentEnvironment.messagesOverview, {
    reportFailure: false,
  });
  const saveLocalAgent = useAtomCommand(vmAgentEnvironment.messagesSetAgent, {
    reportFailure: false,
  });
  const saveRemoteAgent = useAtomCommand(vmAgentEnvironment.messagesSetRemoteAgent, {
    reportFailure: false,
  });
  const connectBridge = useAtomCommand(vmAgentEnvironment.messagesConnect, {
    reportFailure: false,
  });

  const [overviewByMac, setOverviewByMac] = useState<
    Readonly<Record<string, MessagesOverview | undefined>>
  >({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const connectedMacIds = useMemo(
    () =>
      environments
        .filter(
          (env) =>
            env.connection.phase === "connected" &&
            env.serverConfig?.environment.platform.os === "darwin",
        )
        .map((env) => env.environmentId),
    [environments],
  );

  const targetMacIds = useMemo(
    () => (connectedMacIds.includes(environmentId) ? ([environmentId] as const) : connectedMacIds),
    [connectedMacIds, environmentId],
  );

  const targetMacKey = targetMacIds.join("\u001f");

  const refreshMac = useCallback(
    async (macEnvironmentId: EnvironmentId) => {
      const result = await loadOverview({ environmentId: macEnvironmentId, input: {} });
      if (result._tag === "Success") {
        setOverviewByMac((current) => ({ ...current, [macEnvironmentId]: result.value }));
      }
    },
    [loadOverview],
  );

  useEffect(() => {
    if (!targetMacKey) return;
    const macIds = targetMacKey.split("\u001f") as Array<EnvironmentId>;
    let cancelled = false;
    for (const macId of macIds) {
      void loadOverview({ environmentId: macId, input: {} }).then((result) => {
        if (!cancelled && result._tag === "Success") {
          setOverviewByMac((current) => ({ ...current, [macId]: result.value }));
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [loadOverview, targetMacKey]);

  const state = useMemo(
    () =>
      resolveAgentMessagesToggleState({
        agentEnvironmentId: environmentId,
        vmAgentId: agent.vmAgentId,
        macEnvironmentIds: targetMacIds,
        overviewByMac,
      }),
    [agent.vmAgentId, environmentId, overviewByMac, targetMacIds],
  );

  if (state === null) return null;

  const { enabled, bridgeConnected, canToggle } = state;
  const copy = describeAgentMessagesToggle({
    agentName: agent.name,
    enabled,
    bridgeConnected,
    canToggle,
  });

  const handleToggle = async (nextEnabled: boolean) => {
    if (busyRef.current || !canToggle) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result =
        state.kind === "local"
          ? await saveLocalAgent({
              environmentId: state.macEnvironmentId,
              input: buildLocalAgentMessagesSetInput({
                vmAgentId: agent.vmAgentId,
                nextEnabled,
                settings: state.settings,
                overview: state.overview,
              }),
            })
          : await saveRemoteAgent({
              environmentId: state.macEnvironmentId,
              input: buildRemoteAgentMessagesSetInput({
                agentEnvironmentId: environmentId,
                vmAgentId: agent.vmAgentId,
                nextEnabled,
              }),
            });

      if (result._tag !== "Success") {
        const failure = Cause.squash(result.cause);
        setError(
          failure instanceof Error && failure.message.trim().length > 0
            ? failure.message
            : "Messages could not be updated.",
        );
        void refreshMac(state.macEnvironmentId);
        return;
      }

      setOverviewByMac((current) => ({ ...current, [state.macEnvironmentId]: result.value }));

      if (nextEnabled && !result.value.bridge.connected) {
        const connectedResult = await connectBridge({
          environmentId: state.macEnvironmentId,
          input: { connected: true },
        });
        if (connectedResult._tag === "Success") {
          setOverviewByMac((current) => ({
            ...current,
            [state.macEnvironmentId]: connectedResult.value,
          }));
        } else {
          setError("Check Messages permissions on your Mac.");
        }
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <View className="min-w-0 gap-1">
      <View className="min-h-11 min-w-0 flex-row items-center gap-3 rounded-xl border border-border px-4 py-2">
        <SymbolView
          name="text.bubble"
          size={17}
          tintColor={enabled ? activeIconTint : iconSubtleColor}
        />
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-foreground">Messages</Text>
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {copy.statusText}
          </Text>
        </View>
        <Switch
          accessibilityLabel={copy.ariaLabel}
          disabled={busy || !canToggle}
          value={enabled}
          onValueChange={(nextEnabled) => void handleToggle(nextEnabled)}
        />
      </View>
      {error !== null ? <Text className="text-sm text-danger-foreground">{error}</Text> : null}
    </View>
  );
}
