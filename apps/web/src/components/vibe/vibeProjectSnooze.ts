import { useEffect, useMemo, useReducer } from "react";

import { useNowMinuteValue } from "../../hooks/useNowMinute";

/** `setTimeout` delays are signed 32-bit; a longer one overflows and fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

interface SnoozableEntry {
  readonly environmentId: string;
  readonly project: { readonly id: string };
  readonly board: { readonly snoozedUntil?: string | null } | null;
}

/** Identifies a project across computers, which can share project ids. */
export function vibeProjectKey(environmentId: string, projectId: string): string {
  return JSON.stringify([environmentId, projectId]);
}

/** When the entry's snooze ends, or `null` when it is awake: never snoozed, expired or unreadable. */
export function vibeWakeAtMs(entry: SnoozableEntry, nowMs: number): number | null {
  const wakeAtMs = Date.parse(entry.board?.snoozedUntil ?? "");
  return wakeAtMs > nowMs ? wakeAtMs : null;
}

function snoozedKeysAt(entries: ReadonlyArray<SnoozableEntry>, nowMs: number): string {
  return entries
    .filter((entry) => vibeWakeAtMs(entry, nowMs) !== null)
    .map((entry) => vibeProjectKey(entry.environmentId, entry.project.id))
    .join("\n");
}

/**
 * Splits dashboard projects into the main grid and the Snoozed shelf (soonest
 * wake first), and moves each one back when its snooze ends. The timer is exact;
 * the shared minute clock covers a computer that slept through it.
 */
export function useSnoozedVibeProjects<Entry extends SnoozableEntry>(
  entries: ReadonlyArray<Entry>,
): { readonly active: ReadonlyArray<Entry>; readonly snoozed: ReadonlyArray<Entry> } {
  const [, recheck] = useReducer((tick: number) => tick + 1, 0);
  const snoozedKeys = useNowMinuteValue(() => snoozedKeysAt(entries, Date.now()));

  const partition = useMemo(() => {
    const keys = new Set(snoozedKeys.split("\n"));
    const active: Entry[] = [];
    const snoozed: Array<{ readonly entry: Entry; readonly wakeAtMs: number }> = [];
    for (const entry of entries) {
      if (keys.has(vibeProjectKey(entry.environmentId, entry.project.id))) {
        snoozed.push({ entry, wakeAtMs: vibeWakeAtMs(entry, 0) ?? 0 });
      } else {
        active.push(entry);
      }
    }
    snoozed.sort((left, right) => left.wakeAtMs - right.wakeAtMs);
    return {
      active,
      snoozed: snoozed.map(({ entry }) => entry),
      nextWakeAtMs: snoozed[0]?.wakeAtMs ?? null,
    };
  }, [entries, snoozedKeys]);

  const { nextWakeAtMs } = partition;
  useEffect(() => {
    if (nextWakeAtMs === null) return;
    let timer: number;
    const arm = () => {
      const delayMs = Math.min(Math.max(0, nextWakeAtMs - Date.now()) + 50, MAX_TIMEOUT_MS);
      timer = window.setTimeout(() => {
        recheck();
        if (Date.now() < nextWakeAtMs) arm();
      }, delayMs);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [nextWakeAtMs]);

  return partition;
}
