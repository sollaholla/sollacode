import type { OrchestrationThreadActivity } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import {
  EMPTY_PROVIDER_USAGE_LEDGER,
  MAX_LEDGER_TURNS,
  recordActivitiesIntoLedger,
  type LedgerTurn,
  type ProviderUsageLedger,
} from "./providerUsageLedger";

export const PROVIDER_USAGE_LEDGER_STORAGE_KEY = "solla:provider-usage-ledger:v1";

interface ProviderUsageLedgerStoreState {
  readonly ledger: ProviderUsageLedger;
  readonly recordActivities: (
    driver: string,
    activities: ReadonlyArray<OrchestrationThreadActivity>,
  ) => void;
  readonly clearDriver: (driver: string) => void;
}

type SavedState = Pick<ProviderUsageLedgerStoreState, "ledger">;

// Budget 512 KiB at two bytes per UTF-16 code unit. Older snapshots had only a turn cap.
const MAX_SNAPSHOT_CHARS = (512 * 1024) / 2;
const MAX_READ_CHARS = 5 * 1024 * 1024;
const RETRY_DELAY_MS = 30_000;

const savedTurn = Schema.Struct({
  driver: Schema.String,
  at: Schema.String,
  inputTokens: Schema.Finite,
  cachedInputTokens: Schema.Finite,
  outputTokens: Schema.Finite,
  reasoningTokens: Schema.Finite,
  costUsd: Schema.NullOr(Schema.Finite),
});
const savedLedger = Schema.Struct({
  version: Schema.Literal(1),
  turns: Schema.Record(Schema.String, savedTurn).check(Schema.isMaxProperties(MAX_LEDGER_TURNS)),
});
const decodeSnapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(0),
      state: Schema.Struct({ ledger: savedLedger }),
    }),
  ),
);

/** Trim only the saved copy, keeping a turn's counters and cost together. */
function recentSnapshot(value: StorageValue<SavedState>, targetChars: number): string | null {
  const { ledger } = value.state;
  const turns: Record<string, LedgerTurn> = Object.create(null);
  const snapshot = { ...value, state: { ledger: { ...ledger, turns } } };
  let length = JSON.stringify(snapshot).length;
  const newest = Object.entries(ledger.turns).sort(([, a], [, b]) => b.at.localeCompare(a.at));
  let count = 0;
  for (const [key, turn] of newest) {
    // Count the quoted key, colon, value and any preceding comma.
    const size = JSON.stringify(key).length + 1 + JSON.stringify(turn).length + (count ? 1 : 0);
    if (count && length + size > targetChars) break;
    if (length + size > MAX_SNAPSHOT_CHARS) continue;
    turns[key] = turn;
    length += size;
    count++;
  }
  return count ? JSON.stringify(snapshot) : null;
}

let retryAt = 0;
const ledgerStorage: PersistStorage<SavedState> = {
  getItem(name) {
    try {
      const raw = localStorage.getItem(name);
      return raw && raw.length <= MAX_READ_CHARS ? decodeSnapshot(raw) : null;
    } catch {
      return null;
    }
  },
  setItem(name, value) {
    const now = Date.now();
    if (now < retryAt) return;
    // A smaller save still leaves history pending. Only a normal save cancels the cooldown.
    retryAt = now + RETRY_DELAY_MS;
    try {
      const full = JSON.stringify(value);
      const snapshot =
        full.length <= MAX_SNAPSHOT_CHARS ? full : recentSnapshot(value, MAX_SNAPSHOT_CHARS);
      if (snapshot === null) return;
      try {
        localStorage.setItem(name, snapshot);
        retryAt = 0;
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "QuotaExceededError")) return;
        const smaller = recentSnapshot(value, Math.floor(snapshot.length / 2));
        if (smaller && smaller.length < snapshot.length) localStorage.setItem(name, smaller);
      }
    } catch {
      // Storage may be unavailable. Never remove the last good snapshot to make room.
    }
  },
  removeItem(name) {
    try {
      localStorage.removeItem(name);
    } catch {
      // Storage access can be denied by the browser.
    }
  },
};

/** Local usage for threads opened on this device, independent of account limits. */
export const useProviderUsageLedgerStore = create<ProviderUsageLedgerStoreState>()(
  persist(
    (set, get) => {
      function updateLedger(next: ProviderUsageLedger) {
        const current = get();
        if (next !== current.ledger) {
          set({ ledger: next });
        } else if (retryAt && Date.now() >= retryAt) {
          // A replay can retry persistence without notifying subscribers or counting the turn again.
          set(current);
        }
      }
      return {
        ledger: EMPTY_PROVIDER_USAGE_LEDGER,
        recordActivities: (driver, activities) => {
          updateLedger(recordActivitiesIntoLedger(get().ledger, driver, activities));
        },
        clearDriver: (driver) => {
          const { ledger } = get();
          const entries = Object.entries(ledger.turns);
          const keep = entries.filter(([, turn]) => turn.driver !== driver);
          updateLedger(
            keep.length === entries.length
              ? ledger
              : { version: 1, turns: Object.fromEntries(keep) },
          );
        },
      };
    },
    {
      name: PROVIDER_USAGE_LEDGER_STORAGE_KEY,
      storage: ledgerStorage,
      partialize: (state) => ({ ledger: state.ledger }),
    },
  ),
);
