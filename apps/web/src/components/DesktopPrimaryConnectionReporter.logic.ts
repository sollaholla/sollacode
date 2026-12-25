import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import type { DesktopPrimaryConnectionPhase } from "@t3tools/contracts";

export interface PrimaryConnectionReport {
  readonly phase: DesktopPrimaryConnectionPhase;
  readonly generation: number;
}

/** What the page tells the desktop app about its connection to the server on this computer. */
export function primaryConnectionReport(input: {
  readonly catalogReady: boolean;
  readonly hasPrimary: boolean;
  readonly connection: Pick<SupervisorConnectionState, "phase" | "generation"> | null;
}): PrimaryConnectionReport {
  // With nothing to connect to, staying disconnected isn't a fault to recover from.
  if (input.catalogReady && !input.hasPrimary) return { phase: "offline", generation: 0 };
  if (input.connection === null) return { phase: "waiting", generation: 0 };
  const { generation } = input.connection;
  switch (input.connection.phase) {
    case "connected":
      return { phase: "connected", generation };
    case "blocked":
      return { phase: "blocked", generation };
    case "available":
    case "offline":
      return { phase: "offline", generation };
    case "connecting":
    case "backoff":
      return { phase: "waiting", generation };
  }
}
