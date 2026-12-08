import type {
  EnvironmentId,
  MessagesOverview,
  MessagesRemoteAgent,
  VmAgentId,
  VmAgentMessagesContact,
  VmAgentMessagesSettings,
} from "@t3tools/contracts";

export type AgentMessagesToggleState =
  | {
      readonly kind: "local";
      readonly macEnvironmentId: EnvironmentId;
      readonly enabled: boolean;
      readonly bridgeConnected: boolean;
      readonly canToggle: boolean;
      readonly settings: VmAgentMessagesSettings | null;
      readonly overview: MessagesOverview;
    }
  | {
      readonly kind: "remote";
      readonly macEnvironmentId: EnvironmentId;
      readonly enabled: boolean;
      readonly bridgeConnected: boolean;
      readonly canToggle: boolean;
      readonly online: boolean;
      readonly remoteAgent: MessagesRemoteAgent;
      readonly overview: MessagesOverview;
    };

/**
 * Resolves how an agent participates in Messages (Mac), supporting both local
 * agents running on a Mac host and remote agents bridged through a connected Mac.
 * Returns `null` when no connected Mac has loaded a supported Messages overview
 * covering this agent.
 */
export function resolveAgentMessagesToggleState(input: {
  readonly agentEnvironmentId: EnvironmentId;
  readonly vmAgentId: VmAgentId;
  readonly macEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly overviewByMac: Readonly<Record<string, MessagesOverview | undefined>>;
}): AgentMessagesToggleState | null {
  const { agentEnvironmentId, vmAgentId, macEnvironmentIds, overviewByMac } = input;

  if (macEnvironmentIds.includes(agentEnvironmentId)) {
    const overview = overviewByMac[agentEnvironmentId];
    if (!overview || !overview.host.supported) return null;
    const settings = overview.agents.find((entry) => entry.vmAgentId === vmAgentId) ?? null;
    return {
      kind: "local",
      macEnvironmentId: agentEnvironmentId,
      enabled: settings?.enabled === true,
      bridgeConnected: overview.bridge.connected,
      canToggle: true,
      settings,
      overview,
    };
  }

  for (const macEnvironmentId of macEnvironmentIds) {
    const overview = overviewByMac[macEnvironmentId];
    if (!overview || !overview.host.supported) continue;
    const remoteAgent = overview.remoteAgents?.find(
      (entry) => entry.environmentId === agentEnvironmentId && entry.vmAgentId === vmAgentId,
    );
    if (!remoteAgent) continue;
    return {
      kind: "remote",
      macEnvironmentId,
      enabled: remoteAgent.enabled,
      bridgeConnected: overview.bridge.connected,
      canToggle: remoteAgent.online || remoteAgent.enabled,
      online: remoteAgent.online,
      remoteAgent,
      overview,
    };
  }

  return null;
}

/**
 * Builds the `messages.agent.set` payload for toggling a Mac-local agent on or
 * off while preserving its existing `noteToSelf` and `contacts` configuration.
 */
export function buildLocalAgentMessagesSetInput(input: {
  readonly vmAgentId: VmAgentId;
  readonly nextEnabled: boolean;
  readonly settings: VmAgentMessagesSettings | null;
  readonly overview: MessagesOverview;
}): {
  readonly vmAgentId: VmAgentId;
  readonly enabled: boolean;
  readonly noteToSelf: boolean;
  readonly contacts: ReadonlyArray<VmAgentMessagesContact>;
} {
  const { vmAgentId, nextEnabled, settings, overview } = input;
  const noteToSelfTaken = overview.agents.some(
    (entry) => entry.vmAgentId !== vmAgentId && entry.enabled && entry.noteToSelf,
  );
  return {
    vmAgentId,
    enabled: nextEnabled,
    noteToSelf: settings !== null ? settings.noteToSelf : nextEnabled && !noteToSelfTaken,
    contacts: settings?.contacts ? [...settings.contacts] : [],
  };
}

/**
 * Builds the `messages.remoteAgent.set` payload for toggling a remote agent.
 * Omitting `contacts` preserves the existing contact list on the Mac host.
 */
export function buildRemoteAgentMessagesSetInput(input: {
  readonly agentEnvironmentId: EnvironmentId;
  readonly vmAgentId: VmAgentId;
  readonly nextEnabled: boolean;
}): {
  readonly environmentId: EnvironmentId;
  readonly vmAgentId: VmAgentId;
  readonly enabled: boolean;
} {
  return {
    environmentId: input.agentEnvironmentId,
    vmAgentId: input.vmAgentId,
    enabled: input.nextEnabled,
  };
}

/** Accessible label, tooltip copy, and mobile status line for the Messages toggle. */
export function describeAgentMessagesToggle(input: {
  readonly agentName: string;
  readonly enabled: boolean;
  readonly bridgeConnected: boolean;
  readonly canToggle: boolean;
}): {
  readonly ariaLabel: string;
  readonly title: string;
  readonly statusText: string;
} {
  const { agentName, enabled, bridgeConnected, canToggle } = input;
  const ariaLabel = `Messages for ${agentName}`;
  if (enabled) {
    return bridgeConnected
      ? {
          ariaLabel,
          title: `Messages is on for ${agentName}. Click to turn off.`,
          statusText: "Hears texts as they arrive",
        }
      : {
          ariaLabel,
          title: `Messages is on for ${agentName} (paused on Mac). Click to turn off.`,
          statusText: "On for this agent · paused on Mac",
        };
  }
  if (!canToggle) {
    return {
      ariaLabel,
      title: `${agentName} is offline. Reconnect to enable Messages.`,
      statusText: "Offline · reconnect to enable",
    };
  }
  return {
    ariaLabel,
    title: `Messages is off for ${agentName}. Click to turn on.`,
    statusText: "Off for this agent",
  };
}
