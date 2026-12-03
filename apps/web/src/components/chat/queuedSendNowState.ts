import { create } from "zustand";

/**
 * How long a Send now / Send again request stays in its loading state while
 * waiting for the server to stop the blocking turn and deliver the message.
 * Matches the server's stale force-send burst window so retrying right after a
 * timeout escalates to stopping the wedged provider session.
 */
export const QUEUED_SEND_NOW_TIMEOUT_MS = 20_000;

export type QueuedSendNowPhase = "dispatching" | "waiting-for-delivery";

export interface QueuedSendNowEntry {
  readonly threadKey: string;
  readonly messageId: string;
  readonly startedAtMs: number;
  readonly phase: QueuedSendNowPhase;
  readonly timeoutMessage: string;
}

export function createQueuedSendNowStore(timeoutMs = QUEUED_SEND_NOW_TIMEOUT_MS) {
  const store = create<{ readonly entries: Readonly<Record<string, QueuedSendNowEntry>> }>(() => ({
    entries: {},
  }));

  return {
    store,
    begin(input: {
      readonly threadKey: string;
      readonly messageId: string;
      readonly timeoutMessage: string;
      readonly nowMs?: number;
    }): boolean {
      const current = store.getState().entries[input.messageId];
      if (current !== undefined) return false;
      const startedAtMs = input.nowMs ?? Date.now();
      store.setState(({ entries }) => ({
        entries: {
          ...entries,
          [input.messageId]: {
            threadKey: input.threadKey,
            messageId: input.messageId,
            startedAtMs,
            phase: "dispatching",
            timeoutMessage: input.timeoutMessage,
          },
        },
      }));
      return true;
    },
    markAwaitingDelivery(messageId: string): void {
      const current = store.getState().entries[messageId];
      if (!current || current.phase === "waiting-for-delivery") return;
      store.setState(({ entries }) => {
        const latest = entries[messageId];
        if (!latest || latest.phase === "waiting-for-delivery") return { entries };
        return {
          entries: {
            ...entries,
            [messageId]: {
              ...latest,
              phase: "waiting-for-delivery",
            },
          },
        };
      });
    },
    clear(messageId: string): void {
      if (store.getState().entries[messageId] === undefined) return;
      store.setState(({ entries }) => {
        if (entries[messageId] === undefined) return { entries };
        const next = { ...entries };
        delete next[messageId];
        return { entries: next };
      });
    },
    reconcile(threadKey: string, stillPendingMessageIds: ReadonlySet<string>): void {
      const entries = store.getState().entries;
      let changed = false;
      const next: Record<string, QueuedSendNowEntry> = {};
      for (const [id, entry] of Object.entries(entries)) {
        if (
          entry.threadKey === threadKey &&
          entry.phase === "waiting-for-delivery" &&
          !stillPendingMessageIds.has(id)
        ) {
          changed = true;
          continue;
        }
        next[id] = entry;
      }
      if (changed) store.setState({ entries: next });
    },
    expireStale(threadKey: string, nowMs = Date.now()): ReadonlyArray<QueuedSendNowEntry> {
      const entries = store.getState().entries;
      const expired: QueuedSendNowEntry[] = [];
      const next: Record<string, QueuedSendNowEntry> = {};
      for (const [id, entry] of Object.entries(entries)) {
        if (entry.threadKey === threadKey && nowMs - entry.startedAtMs >= timeoutMs) {
          expired.push(entry);
          continue;
        }
        next[id] = entry;
      }
      if (expired.length > 0) store.setState({ entries: next });
      return expired;
    },
    nextExpiryDelayMs(threadKey: string, nowMs = Date.now()): number | null {
      let earliestRemainingMs: number | null = null;
      for (const entry of Object.values(store.getState().entries)) {
        if (entry.threadKey !== threadKey) continue;
        const remainingMs = Math.max(0, entry.startedAtMs + timeoutMs - nowMs);
        if (earliestRemainingMs === null || remainingMs < earliestRemainingMs) {
          earliestRemainingMs = remainingMs;
        }
      }
      return earliestRemainingMs;
    },
  };
}

export const queuedSendNowStore = createQueuedSendNowStore();
