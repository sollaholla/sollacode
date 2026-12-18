import { useFocusEffect } from "@react-navigation/native";
import {
  describeAgentMessagesToggle,
  executeAgentMessagesToggle,
  resolveAgentMessagesToggleState,
} from "@t3tools/client-runtime/state/agent-messages";
import type { EnvironmentId, MessagesOverview, VmAgent } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import * as Cause from "effect/Cause";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Switch, useColorScheme, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useThemeColor } from "../../lib/useThemeColor";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { mobileAgentMessagesController, resolveMobileMessagesMacIds } from "./mobileAgentMessages";

function formatFailure(cause: Cause.Cause<unknown>, fallback: string): string {
  const failure = Cause.squash(cause);
  return failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback;
}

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
  const switchActiveTrack = String(useThemeColor("--color-switch-active"));
  const switchTrack = String(useThemeColor("--color-switch-track"));
  const activeIconTint = colorScheme === "dark" ? "#34d399" : "#047857";
  const { environments } = useEnvironments();
  const overviewByMac = useSyncExternalStore(
    mobileAgentMessagesController.subscribe,
    mobileAgentMessagesController.getSnapshot,
    mobileAgentMessagesController.getSnapshot,
  );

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

  const agentKey = `${environmentId}:${agent.vmAgentId}`;
  const [busyAgentKeys, setBusyAgentKeys] = useState<ReadonlySet<string>>(() => new Set());
  const busyAgentKeysRef = useRef<Set<string>>(new Set());
  const [errorByAgent, setErrorByAgent] = useState<Readonly<Record<string, string | null>>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const connectedMacIds = useMemo(() => resolveMobileMessagesMacIds(environments), [environments]);

  const targetMacIds = useMemo(
    () => (connectedMacIds.includes(environmentId) ? ([environmentId] as const) : connectedMacIds),
    [connectedMacIds, environmentId],
  );

  const targetMacKey = targetMacIds.join("\u001f");

  const fetchMacOverview = useCallback(
    async (macEnvironmentId: EnvironmentId): Promise<MessagesOverview | null> => {
      const result = await loadOverview({ environmentId: macEnvironmentId, input: {} });
      return result._tag === "Success" ? result.value : null;
    },
    [loadOverview],
  );

  const refreshTargets = useCallback(() => {
    if (!targetMacKey) return;
    const macIds = targetMacKey.split("\u001f") as Array<EnvironmentId>;
    for (const macId of macIds) {
      void mobileAgentMessagesController.refreshMac(macId, () => fetchMacOverview(macId));
    }
  }, [fetchMacOverview, targetMacKey]);

  useFocusEffect(
    useCallback(() => {
      refreshTargets();
      const subscription = AppState.addEventListener("change", (nextState) => {
        if (nextState === "active") {
          refreshTargets();
        }
      });
      return () => {
        subscription.remove();
      };
    }, [refreshTargets]),
  );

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
  const busy = busyAgentKeys.has(agentKey);
  const error = errorByAgent[agentKey] ?? null;
  const copy = describeAgentMessagesToggle({
    agentName: agent.name,
    enabled,
    bridgeConnected,
    canToggle,
  });

  const handleToggle = async (nextEnabled: boolean) => {
    if (busyAgentKeysRef.current.has(agentKey) || !canToggle) return;
    busyAgentKeysRef.current.add(agentKey);
    if (mountedRef.current) {
      setBusyAgentKeys(new Set(busyAgentKeysRef.current));
      setErrorByAgent((current) => ({ ...current, [agentKey]: null }));
    }
    try {
      const outcome = await executeAgentMessagesToggle({
        agentEnvironmentId: environmentId,
        vmAgentId: agent.vmAgentId,
        state,
        nextEnabled,
        controller: mobileAgentMessagesController,
        saveLocal: async (macId, payload) => {
          const res = await saveLocalAgent({ environmentId: macId, input: payload });
          return res._tag === "Success"
            ? { ok: true, overview: res.value }
            : {
                ok: false,
                errorMessage: formatFailure(res.cause, "Messages could not be updated."),
              };
        },
        saveRemote: async (macId, payload) => {
          const res = await saveRemoteAgent({ environmentId: macId, input: payload });
          return res._tag === "Success"
            ? { ok: true, overview: res.value }
            : {
                ok: false,
                errorMessage: formatFailure(res.cause, "Messages could not be updated."),
              };
        },
        connectBridge: async (macId) => {
          const res = await connectBridge({ environmentId: macId, input: { connected: true } });
          return res._tag === "Success"
            ? { ok: true, overview: res.value }
            : {
                ok: false,
                errorMessage: formatFailure(res.cause, "Check Messages permissions on your Mac."),
              };
        },
        loadOverview: fetchMacOverview,
      });

      if (!mountedRef.current) return;
      if (outcome.outcome === "save-failed" || outcome.outcome === "connect-failed") {
        setErrorByAgent((current) => ({
          ...current,
          [agentKey]: redactSensitiveTextInline(outcome.message),
        }));
      }
    } finally {
      busyAgentKeysRef.current.delete(agentKey);
      if (mountedRef.current) {
        setBusyAgentKeys(new Set(busyAgentKeysRef.current));
      }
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
          ios_backgroundColor={switchTrack}
          trackColor={{ false: switchTrack, true: switchActiveTrack }}
          value={enabled}
          onValueChange={(nextEnabled) => void handleToggle(nextEnabled)}
        />
      </View>
      {error !== null ? (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          className="text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
    </View>
  );
}
