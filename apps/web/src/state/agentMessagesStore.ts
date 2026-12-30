import {
  createAgentMessagesController,
  executeAgentMessagesToggle,
  resolveAgentMessagesToggleState,
  sortMessagesMacEnvironmentIds,
  type AgentMessagesToggleState,
} from "@t3tools/client-runtime/state/agent-messages";
import type { EnvironmentId, MessagesOverview, VmAgent } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useMessagesMacs } from "../components/settings/messagesHost";
import { failureText } from "../components/settings/messages/messagesSettingsTypes";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useEnvironments } from "./environments";
import { useAtomCommand } from "./use-atom-command";
import { vmAgentEnvironment } from "./vmAgents";

/** Shared revision-guarded Messages overview cache synced across AgentWorkspace and Settings. */
export const webAgentMessagesController = createAgentMessagesController();

export function useAgentMessagesOverview(macEnvironmentId: EnvironmentId): MessagesOverview | null {
  const snapshot = useSyncExternalStore(
    webAgentMessagesController.subscribe,
    webAgentMessagesController.getSnapshot,
    webAgentMessagesController.getSnapshot,
  );
  return snapshot[macEnvironmentId] ?? null;
}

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
  const overviewByMac = useSyncExternalStore(
    webAgentMessagesController.subscribe,
    webAgentMessagesController.getSnapshot,
    webAgentMessagesController.getSnapshot,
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
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const connectedMacIds = useMemo(() => {
    const connectedIds = new Set(
      environments
        .filter((env) => env.connection.phase === "connected")
        .map((env) => env.environmentId),
    );
    return sortMessagesMacEnvironmentIds(
      macs.map((mac) => ({
        environmentId: mac.environmentId,
        isMac: true,
        connected: connectedIds.has(mac.environmentId),
        primary: mac.primary,
      })),
    );
  }, [environments, macs]);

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

  useEffect(() => {
    if (!targetMacKey) return;
    const macIds = targetMacKey.split("\u001f") as Array<EnvironmentId>;
    const refreshAll = () => {
      for (const macId of macIds) {
        void webAgentMessagesController.refreshMac(macId, () => fetchMacOverview(macId));
      }
    };
    refreshAll();
    const onFocus = () => refreshAll();
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [fetchMacOverview, targetMacKey]);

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
    if (busyAgentKeysRef.current.has(agentKey) || state === null || !state.canToggle) return;
    busyAgentKeysRef.current.add(agentKey);
    if (mountedRef.current) {
      setBusyAgentKeys(new Set(busyAgentKeysRef.current));
    }
    try {
      const outcome = await executeAgentMessagesToggle({
        agentEnvironmentId: environmentId,
        vmAgentId: agent.vmAgentId,
        state,
        controller: webAgentMessagesController,
        saveLocal: async (macId, payload) => {
          const res = await saveLocalAgent({ environmentId: macId, input: payload });
          return res._tag === "Success"
            ? { ok: true, overview: res.value }
            : {
                ok: false,
                errorMessage: failureText(res.cause, "Couldn't update Messages for this agent."),
              };
        },
        saveRemote: async (macId, payload) => {
          const res = await saveRemoteAgent({ environmentId: macId, input: payload });
          return res._tag === "Success"
            ? { ok: true, overview: res.value }
            : {
                ok: false,
                errorMessage: failureText(res.cause, "Couldn't update Messages for this agent."),
              };
        },
        connectBridge: async (macId) => {
          const res = await connectBridge({ environmentId: macId, input: { connected: true } });
          return res._tag === "Success"
            ? { ok: true, overview: res.value }
            : {
                ok: false,
                errorMessage: failureText(
                  res.cause,
                  "Check Messages permissions in Settings › Messages (Mac).",
                ),
              };
        },
        loadOverview: fetchMacOverview,
      });

      if (outcome.outcome === "save-failed") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not ${outcome.nextEnabled ? "enable" : "disable"} Messages for ${agent.name}`,
            description: redactSensitiveTextInline(outcome.message),
          }),
        );
      } else if (outcome.outcome === "connect-failed") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Messages bridge did not connect",
            description: redactSensitiveTextInline(outcome.message),
          }),
        );
      } else if (outcome.outcome === "saved" && outcome.note !== undefined) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: outcome.note.title,
            description: outcome.note.detail,
          }),
        );
      }
    } finally {
      busyAgentKeysRef.current.delete(agentKey);
      if (mountedRef.current) {
        setBusyAgentKeys(new Set(busyAgentKeysRef.current));
      }
    }
  }, [
    agent.name,
    agent.vmAgentId,
    agentKey,
    connectBridge,
    environmentId,
    fetchMacOverview,
    saveLocalAgent,
    saveRemoteAgent,
    state,
  ]);

  return { state, busy: busyAgentKeys.has(agentKey), toggle };
}
