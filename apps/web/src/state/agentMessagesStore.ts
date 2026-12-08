import {
  buildLocalAgentMessagesSetInput,
  buildRemoteAgentMessagesSetInput,
  resolveAgentMessagesToggleState,
  type AgentMessagesToggleState,
} from "@t3tools/client-runtime/state/agent-messages";
import type { EnvironmentId, MessagesOverview, VmAgent } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";

import { useMessagesMacs } from "../components/settings/messagesHost";
import { failureText } from "../components/settings/messages/messagesSettingsTypes";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useEnvironments } from "./environments";
import { useAtomCommand } from "./use-atom-command";
import { vmAgentEnvironment } from "./vmAgents";

interface AgentMessagesStoreState {
  readonly overviewByMac: Readonly<Record<string, MessagesOverview | undefined>>;
  readonly setOverview: (macEnvironmentId: EnvironmentId, overview: MessagesOverview) => void;
  readonly reset: () => void;
}

export const useAgentMessagesStore = create<AgentMessagesStoreState>((set) => ({
  overviewByMac: {},
  setOverview: (macEnvironmentId, overview) =>
    set((state) => ({
      overviewByMac: {
        ...state.overviewByMac,
        [macEnvironmentId]: overview,
      },
    })),
  reset: () => set({ overviewByMac: {} }),
}));

/** Deduplicates concurrent `messages.get` fetches per Mac host across components. */
const inFlightOverviewByMac = new Map<string, Promise<MessagesOverview | null>>();

export interface UseAgentMessagesToggleResult {
  readonly state: AgentMessagesToggleState | null;
  readonly busy: boolean;
  readonly toggle: () => Promise<void>;
}

/**
 * Loads and toggles Messages (Mac) authorization for one agent, handling both
 * agents hosted on a Mac and remote agents bridged through a connected Mac.
 */
export function useAgentMessagesToggle(
  environmentId: EnvironmentId,
  agent: Pick<VmAgent, "vmAgentId" | "name">,
): UseAgentMessagesToggleResult {
  const macs = useMessagesMacs();
  const { environments } = useEnvironments();
  const overviewByMac = useAgentMessagesStore((store) => store.overviewByMac);
  const setOverview = useAgentMessagesStore((store) => store.setOverview);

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

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const connectedMacIds = useMemo(() => {
    const connectedIds = new Set(
      environments
        .filter((env) => env.connection.phase === "connected")
        .map((env) => env.environmentId),
    );
    return macs
      .filter((mac) => connectedIds.has(mac.environmentId))
      .map((mac) => mac.environmentId);
  }, [environments, macs]);

  const targetMacIds = useMemo(() => {
    if (connectedMacIds.includes(environmentId)) {
      return [environmentId] as const;
    }
    return connectedMacIds;
  }, [connectedMacIds, environmentId]);

  const targetMacKey = targetMacIds.join("\u001f");

  const refreshMac = useCallback(
    async (macEnvironmentId: EnvironmentId): Promise<MessagesOverview | null> => {
      const existing = inFlightOverviewByMac.get(macEnvironmentId);
      if (existing) return existing;

      const request = (async () => {
        const result = await loadOverview({ environmentId: macEnvironmentId, input: {} });
        if (result._tag === "Success") {
          setOverview(macEnvironmentId, result.value);
          return result.value;
        }
        return null;
      })().finally(() => {
        inFlightOverviewByMac.delete(macEnvironmentId);
      });

      inFlightOverviewByMac.set(macEnvironmentId, request);
      return request;
    },
    [loadOverview, setOverview],
  );

  useEffect(() => {
    if (!targetMacKey) return;
    const macIds = targetMacKey.split("\u001f") as Array<EnvironmentId>;
    const refreshAll = () => {
      for (const macId of macIds) {
        void refreshMac(macId);
      }
    };
    refreshAll();
    const onFocus = () => refreshAll();
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshMac, targetMacKey]);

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

  const toggle = useCallback(async () => {
    if (busyRef.current || state === null || !state.canToggle) return;
    const nextEnabled = !state.enabled;
    busyRef.current = true;
    setBusy(true);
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
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not ${nextEnabled ? "enable" : "disable"} Messages for ${agent.name}`,
            description: failureText(result.cause, "Couldn't update Messages for this agent."),
          }),
        );
        void refreshMac(state.macEnvironmentId);
        return;
      }

      setOverview(state.macEnvironmentId, result.value);

      // Turning an agent on also connects the Mac bridge when paused, matching Settings › Messages.
      if (nextEnabled && !result.value.bridge.connected) {
        const connectedResult = await connectBridge({
          environmentId: state.macEnvironmentId,
          input: { connected: true },
        });
        if (connectedResult._tag === "Success") {
          setOverview(state.macEnvironmentId, connectedResult.value);
        } else {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Messages bridge did not connect",
              description: failureText(
                connectedResult.cause,
                "Check Messages permissions in Settings › Messages (Mac).",
              ),
            }),
          );
        }
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [
    agent.name,
    agent.vmAgentId,
    connectBridge,
    environmentId,
    refreshMac,
    saveLocalAgent,
    saveRemoteAgent,
    setOverview,
    state,
  ]);

  return { state, busy, toggle };
}
