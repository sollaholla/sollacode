import type { PreviewSimulatorMeta } from "@t3tools/contracts";

/** What the chat's Simulator sessions looked like at the last render. */
export interface SimulatorSessionsSeen {
  readonly threadKey: string;
  readonly serverEpoch: string;
  readonly tabIds: ReadonlySet<string>;
}

/**
 * Simulator sessions that appeared while this chat was on screen, such as the
 * device an agent just booted (the server opens those for it). They are
 * brought forward so the person sees the device without looking for it.
 *
 * The first look at a chat, or at a new server process, only records what is
 * there: sessions that already existed when the chat was opened stay where the
 * person left them.
 */
export function resolveNewSimulatorSessions(
  seen: SimulatorSessionsSeen | null,
  current: {
    readonly threadKey: string;
    readonly serverEpoch: string;
    readonly sessions: ReadonlyArray<{
      readonly tabId: string;
      readonly simulator?: PreviewSimulatorMeta | undefined;
    }>;
  },
): {
  readonly seen: SimulatorSessionsSeen;
  readonly appeared: ReadonlyArray<{
    readonly tabId: string;
    readonly simulator: PreviewSimulatorMeta;
  }>;
} {
  const simulators = current.sessions.flatMap((session) =>
    session.simulator === undefined ? [] : [{ tabId: session.tabId, simulator: session.simulator }],
  );
  const next: SimulatorSessionsSeen = {
    threadKey: current.threadKey,
    serverEpoch: current.serverEpoch,
    tabIds: new Set(simulators.map((entry) => entry.tabId)),
  };
  const baseline =
    seen === null ||
    seen.threadKey !== current.threadKey ||
    seen.serverEpoch !== current.serverEpoch;
  return {
    seen: next,
    appeared: baseline ? [] : simulators.filter((entry) => !seen.tabIds.has(entry.tabId)),
  };
}
