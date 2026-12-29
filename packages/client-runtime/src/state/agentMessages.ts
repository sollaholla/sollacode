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

export interface MessagesMacCandidate {
  readonly environmentId: EnvironmentId;
  readonly isMac: boolean;
  readonly connected: boolean;
  readonly primary?: boolean;
}

/**
 * Returns connected Mac environment IDs in canonical priority order (primary
 * host first, preserving input order among non-primary Macs).
 */
export function sortMessagesMacEnvironmentIds(
  candidates: ReadonlyArray<MessagesMacCandidate>,
): ReadonlyArray<EnvironmentId> {
  return candidates
    .filter((candidate) => candidate.isMac && candidate.connected)
    .toSorted((left, right) => Number(Boolean(right.primary)) - Number(Boolean(left.primary)))
    .map((candidate) => candidate.environmentId);
}

/**
 * Whether a connected agent's Messages switch works right now. Turning texting
 * on needs its computer, except to take back a turn-off that never reached it.
 */
export const canToggleRemoteAgent = (
  agent: Pick<MessagesRemoteAgent, "enabled" | "online" | "textingNote">,
): boolean => agent.online || agent.enabled || agent.textingNote === "waiting";

/** What the person reads while a connected agent doesn't know that its texting changed. */
export interface AgentTextingNote {
  readonly title: string;
  readonly detail: string;
}

/** Says that a connected agent wasn't told about its texting, and why. Never names its computer. */
export function describeTextingNote(
  agent: Pick<MessagesRemoteAgent, "enabled" | "name" | "textingNote">,
): AgentTextingNote | null {
  const texting = `Texting is ${agent.enabled ? "on" : "off"}`;
  switch (agent.textingNote) {
    case "outdated":
      return {
        title: `${texting}, but ${agent.name} wasn't told`,
        detail: "Solla Code on its computer needs an update.",
      };
    case "waiting":
      return {
        title: `${texting}, but ${agent.name} hasn't been told yet`,
        detail: "It will be told when its computer reconnects.",
      };
    case undefined:
      return null;
  }
}

/**
 * Resolves how an agent participates in Messages (Mac), supporting both local
 * agents running on a Mac host and remote agents bridged through one or more
 * connected Macs. Across multiple connected Macs, a Mac where the remote agent
 * is currently enabled takes precedence, then one it still has to hear from.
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

  let bestInactive: Extract<AgentMessagesToggleState, { kind: "remote" }> | null = null;
  for (const macEnvironmentId of macEnvironmentIds) {
    const overview = overviewByMac[macEnvironmentId];
    if (!overview || !overview.host.supported) continue;
    const remoteAgent = overview.remoteAgents?.find(
      (entry) => entry.environmentId === agentEnvironmentId && entry.vmAgentId === vmAgentId,
    );
    if (!remoteAgent) continue;
    const resolved: Extract<AgentMessagesToggleState, { kind: "remote" }> = {
      kind: "remote",
      macEnvironmentId,
      enabled: remoteAgent.enabled,
      bridgeConnected: overview.bridge.connected,
      canToggle: canToggleRemoteAgent(remoteAgent),
      online: remoteAgent.online,
      remoteAgent,
      overview,
    };
    if (remoteAgent.enabled) return resolved;
    if (
      bestInactive === null ||
      (remoteAgent.textingNote !== undefined && bestInactive.remoteAgent.textingNote === undefined)
    )
      bestInactive = resolved;
  }

  return bestInactive;
}

/**
 * Builds the `messages.agent.set` payload for toggling a Mac-local agent on or
 * off while preserving its contacts and enforcing single-owner `noteToSelf`:
 *
 * - Turning OFF keeps the agent's saved `noteToSelf` preference intact so
 *   re-enabling restores it when nobody else has claimed note-to-self.
 * - Turning ON never steals `noteToSelf` from another enabled agent, and
 *   automatically claims `noteToSelf` when nobody else holds it and the agent
 *   has no contacts yet (matching Settings › Messages › Add another agent).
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
  const contacts = settings?.contacts ? [...settings.contacts] : [];
  if (!nextEnabled) {
    return {
      vmAgentId,
      enabled: false,
      noteToSelf: settings?.noteToSelf ?? false,
      contacts,
    };
  }

  const noteToSelfTaken = overview.agents.some(
    (entry) => entry.vmAgentId !== vmAgentId && entry.enabled && entry.noteToSelf,
  );
  const wantsNoteToSelf = settings === null || settings.noteToSelf || contacts.length === 0;
  return {
    vmAgentId,
    enabled: true,
    noteToSelf: !noteToSelfTaken && wantsNoteToSelf,
    contacts,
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

/** Accessible label, tooltip copy, and status line for the Messages toggle. */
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

export interface AgentMessagesOverviewController {
  readonly getSnapshot: () => Readonly<Record<string, MessagesOverview | undefined>>;
  readonly getEpoch: () => number;
  readonly subscribe: (listener: () => void) => () => void;
  /** Commits an authoritative overview (e.g. from a mutation), invalidating older in-flight reads. */
  readonly commitOverview: (macEnvironmentId: EnvironmentId, overview: MessagesOverview) => void;
  /**
   * Fetches a fresh overview for `macEnvironmentId`. Concurrent reads at the same
   * revision are deduplicated unless `options.force` is true (used after a save
   * error). Any read that began before a newer `commitOverview` is discarded.
   */
  readonly refreshMac: (
    macEnvironmentId: EnvironmentId,
    load: () => Promise<MessagesOverview | null>,
    options?: { readonly force?: boolean },
  ) => Promise<MessagesOverview | null>;
  readonly reset: () => void;
}

/**
 * Shared revision-guarded `MessagesOverview` cache usable with React's
 * `useSyncExternalStore`. Prevents stale `messages.get`
 * responses from overwriting newer `messages.agent.set` mutations.
 */
export function createAgentMessagesController(): AgentMessagesOverviewController {
  let snapshot: Readonly<Record<string, MessagesOverview | undefined>> = {};
  let epoch = 0;
  const listeners = new Set<() => void>();
  const revisionByMac = new Map<string, number>();
  const inFlightByMac = new Map<
    string,
    {
      readonly epoch: number;
      readonly revision: number;
      readonly promise: Promise<MessagesOverview | null>;
    }
  >();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const nextRevision = (macEnvironmentId: EnvironmentId): number => {
    const next = (revisionByMac.get(macEnvironmentId) ?? 0) + 1;
    revisionByMac.set(macEnvironmentId, next);
    return next;
  };

  const commitOverview = (macEnvironmentId: EnvironmentId, overview: MessagesOverview): void => {
    nextRevision(macEnvironmentId);
    snapshot = {
      ...snapshot,
      [macEnvironmentId]: overview,
    };
    notify();
  };

  const refreshMac = (
    macEnvironmentId: EnvironmentId,
    load: () => Promise<MessagesOverview | null>,
    options?: { readonly force?: boolean },
  ): Promise<MessagesOverview | null> => {
    const force = options?.force === true;
    const currentEpoch = epoch;
    const currentRevision = force
      ? nextRevision(macEnvironmentId)
      : (revisionByMac.get(macEnvironmentId) ?? 0);
    const existing = inFlightByMac.get(macEnvironmentId);
    if (
      !force &&
      existing &&
      existing.epoch === currentEpoch &&
      existing.revision === currentRevision
    ) {
      return existing.promise;
    }

    const request = load()
      .then((overview) => {
        if (
          overview !== null &&
          epoch === currentEpoch &&
          (revisionByMac.get(macEnvironmentId) ?? 0) === currentRevision
        ) {
          snapshot = {
            ...snapshot,
            [macEnvironmentId]: overview,
          };
          notify();
        }
        return overview;
      })
      .finally(() => {
        if (epoch === currentEpoch && inFlightByMac.get(macEnvironmentId)?.promise === request) {
          inFlightByMac.delete(macEnvironmentId);
        }
      });

    inFlightByMac.set(macEnvironmentId, {
      epoch: currentEpoch,
      revision: currentRevision,
      promise: request,
    });
    return request;
  };

  return {
    getSnapshot: () => snapshot,
    getEpoch: () => epoch,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    commitOverview,
    refreshMac,
    reset: () => {
      epoch += 1;
      snapshot = {};
      revisionByMac.clear();
      inFlightByMac.clear();
      notify();
    },
  };
}

export type AgentMessagesCommandOutcome =
  | { readonly ok: true; readonly overview: MessagesOverview }
  | { readonly ok: false; readonly errorMessage: string };

export type AgentMessagesToggleResult =
  /** `note`: the setting is saved, but the connected agent wasn't told about it. */
  | { readonly outcome: "saved"; readonly note?: AgentTextingNote }
  | { readonly outcome: "stale" }
  | { readonly outcome: "save-failed"; readonly nextEnabled: boolean; readonly message: string }
  | { readonly outcome: "connect-failed"; readonly message: string };

/**
 * Mutation pipeline for the Messages toggle: persists the agent's local or
 * remote toggle, commits the returned overview, auto-connects a paused Mac
 * bridge when enabling, and triggers a forced refresh on save failure.
 */
export async function executeAgentMessagesToggle(input: {
  readonly agentEnvironmentId: EnvironmentId;
  readonly vmAgentId: VmAgentId;
  readonly state: AgentMessagesToggleState;
  readonly nextEnabled?: boolean;
  readonly controller: AgentMessagesOverviewController;
  readonly saveLocal: (
    macEnvironmentId: EnvironmentId,
    payload: ReturnType<typeof buildLocalAgentMessagesSetInput>,
  ) => Promise<AgentMessagesCommandOutcome>;
  readonly saveRemote: (
    macEnvironmentId: EnvironmentId,
    payload: ReturnType<typeof buildRemoteAgentMessagesSetInput>,
  ) => Promise<AgentMessagesCommandOutcome>;
  readonly connectBridge: (macEnvironmentId: EnvironmentId) => Promise<AgentMessagesCommandOutcome>;
  readonly loadOverview: (macEnvironmentId: EnvironmentId) => Promise<MessagesOverview | null>;
}): Promise<AgentMessagesToggleResult> {
  const {
    agentEnvironmentId,
    vmAgentId,
    state,
    controller,
    saveLocal,
    saveRemote,
    connectBridge,
    loadOverview,
  } = input;
  const nextEnabled = input.nextEnabled ?? !state.enabled;
  const startEpoch = controller.getEpoch();

  const saved =
    state.kind === "local"
      ? await saveLocal(
          state.macEnvironmentId,
          buildLocalAgentMessagesSetInput({
            vmAgentId,
            nextEnabled,
            settings: state.settings,
            overview: state.overview,
          }),
        )
      : await saveRemote(
          state.macEnvironmentId,
          buildRemoteAgentMessagesSetInput({
            agentEnvironmentId,
            vmAgentId,
            nextEnabled,
          }),
        );

  if (!saved.ok) {
    if (controller.getEpoch() !== startEpoch) {
      return { outcome: "stale" };
    }
    void controller.refreshMac(state.macEnvironmentId, () => loadOverview(state.macEnvironmentId), {
      force: true,
    });
    return { outcome: "save-failed", nextEnabled, message: saved.errorMessage };
  }

  if (controller.getEpoch() !== startEpoch) {
    return { outcome: "stale" };
  }

  controller.commitOverview(state.macEnvironmentId, saved.overview);
  let { overview } = saved;

  if (nextEnabled && !saved.overview.bridge.connected) {
    const connected = await connectBridge(state.macEnvironmentId);
    if (controller.getEpoch() !== startEpoch) {
      return { outcome: "stale" };
    }
    if (connected.ok) {
      controller.commitOverview(state.macEnvironmentId, connected.overview);
      overview = connected.overview;
    } else {
      return { outcome: "connect-failed", message: connected.errorMessage };
    }
  }

  const remoteAgent =
    state.kind === "remote"
      ? overview.remoteAgents?.find(
          (entry) => entry.environmentId === agentEnvironmentId && entry.vmAgentId === vmAgentId,
        )
      : undefined;
  const note = remoteAgent === undefined ? null : describeTextingNote(remoteAgent);
  return { outcome: "saved", ...(note === null ? {} : { note }) };
}
