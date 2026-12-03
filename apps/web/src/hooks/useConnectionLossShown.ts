import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { useEffect, useState } from "react";

/**
 * A dropped connection usually comes back within a moment, and a phone drops
 * and resumes one often (a network change, coming back to the app). Status
 * that only describes the connection waits this long before saying it is
 * down; otherwise rows and chips flashed "unreachable" on every blip while the
 * chat kept streaming.
 */
export const CONNECTION_LOSS_SHOW_AFTER_MS = 3_000;

/** True once `active` has stayed true for `delayMs`; false again as soon as it clears. */
export function useSustained(active: boolean, delayMs: number): boolean {
  const [sustained, setSustained] = useState(false);
  useEffect(() => {
    if (!active) {
      setSustained(false);
      return;
    }
    const timer = setTimeout(() => setSustained(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return active && sustained;
}

type ConnectionLike = Pick<EnvironmentConnectionPresentation, "phase" | "lostConnectionAt">;

/**
 * When an environment should start reading as unreachable: `null` when it is
 * reachable, a time to wait for while a live connection is briefly
 * reconnecting, otherwise at once (`0`).
 */
export function connectionLossShownAt(
  connection: ConnectionLike | null | undefined,
): number | null {
  if (connection == null || connection.phase === "connected") return null;
  const lostAt = connection.lostConnectionAt;
  return lostAt === undefined ? 0 : lostAt + CONNECTION_LOSS_SHOW_AFTER_MS;
}

/**
 * Whether to show an environment as unreachable, for display only. A
 * connection that was live and is reconnecting reads as reachable until
 * {@link CONNECTION_LOSS_SHOW_AFTER_MS} after it was lost, timed from the
 * loss itself so a row mounted mid-outage agrees with the rest. Offline,
 * failed, idle, and never-connected environments read as unreachable at once.
 * Anything that decides whether an action may run keeps reading the live
 * `connection.phase`.
 */
export function useConnectionLossShown(connection: ConnectionLike | null | undefined): boolean {
  const showAt = connectionLossShownAt(connection);
  const [now, setNow] = useState(() => Date.now());
  const waiting = showAt !== null && showAt > now;
  useEffect(() => {
    if (showAt === null) return;
    const remaining = showAt - Date.now();
    if (remaining <= 0) {
      setNow(Date.now());
      return;
    }
    const timer = setTimeout(() => setNow(Date.now()), remaining);
    return () => clearTimeout(timer);
  }, [showAt]);
  return showAt !== null && !waiting;
}
