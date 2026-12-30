import {
  type EnvironmentId,
  PROVIDER_ACCOUNT_HISTORY_IMPORT_LIMIT,
  PROVIDER_PAST_ACCOUNT_WINDOW_LIMIT,
  type ProviderAccountHistoryImportEntry,
} from "@t3tools/contracts";
import { isSingleLoginDriver } from "@t3tools/shared/providerDriver";
import { isRetiredCodexFiveHourWindow } from "@t3tools/shared/providerUsageWindows";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";
import type { PersistedProviderUsageEntry } from "./providerUsageStore";

export const PROVIDER_ACCOUNT_HISTORY_IMPORTED_STORAGE_KEY =
  "solla:provider-account-history-imported:v1";

const ImportedSchema = Schema.Struct({ environmentIds: Schema.Array(Schema.String) });

const MAX_TEXT_LENGTH = 200;
const MAX_EMAIL_LENGTH = 320;

const clip = (text: string) => text.trim().slice(0, MAX_TEXT_LENGTH).trim();

/**
 * The accounts this browser remembers usage for on one computer, as its host
 * takes them. Only entries saved under an account's email say whose they are;
 * the rest are left out, as are Claude and Deep Code, which list their own.
 */
export function collectProviderAccountHistory(
  entries: Readonly<Record<string, PersistedProviderUsageEntry>>,
  environmentId: EnvironmentId,
): ReadonlyArray<ProviderAccountHistoryImportEntry> {
  return Object.entries(entries)
    .flatMap(([accountKey, entry]) => {
      const prefix = `${environmentId}\0${entry.driver}:account:`;
      if (!accountKey.startsWith(prefix) || !isSingleLoginDriver(entry.driver)) return [];
      const email = accountKey.slice(prefix.length).trim();
      if (!email.includes("@") || email.length > MAX_EMAIL_LENGTH) return [];
      if (!Number.isFinite(Date.parse(entry.reportedAt))) return [];
      const windows = entry.windows
        .filter(
          (window) =>
            clip(window.key) !== "" &&
            clip(window.label) !== "" &&
            !(entry.driver === "codex" && isRetiredCodexFiveHourWindow(window)),
        )
        .slice(0, PROVIDER_PAST_ACCOUNT_WINDOW_LIMIT)
        .map((window) => ({
          key: clip(window.key),
          label: clip(window.label),
          usedPercent:
            window.usedPercent !== null && Number.isFinite(window.usedPercent)
              ? Math.min(100, Math.max(0, window.usedPercent))
              : null,
          resetAt:
            window.resetAt !== null && Number.isFinite(window.resetAt) && window.resetAt > 0
              ? window.resetAt
              : null,
          ...(window.detail && clip(window.detail) ? { detail: clip(window.detail) } : {}),
        }));
      return [{ driver: entry.driver, email, windows, reportedAt: entry.reportedAt }];
    })
    .toSorted((left, right) => right.reportedAt.localeCompare(left.reportedAt))
    .slice(0, PROVIDER_ACCOUNT_HISTORY_IMPORT_LIMIT);
}

/** Computers that already have what this browser remembered. */
export function readImportedAccountHistory(): ReadonlySet<string> {
  try {
    return new Set(
      getLocalStorageItem(PROVIDER_ACCOUNT_HISTORY_IMPORTED_STORAGE_KEY, ImportedSchema)
        ?.environmentIds ?? [],
    );
  } catch (error) {
    console.error("Could not read which computers have this browser's past accounts.", error);
    return new Set();
  }
}

export function markAccountHistoryImported(environmentId: EnvironmentId): void {
  const environmentIds = [...new Set([...readImportedAccountHistory(), environmentId])];
  try {
    setLocalStorageItem(
      PROVIDER_ACCOUNT_HISTORY_IMPORTED_STORAGE_KEY,
      { environmentIds },
      ImportedSchema,
    );
  } catch (error) {
    console.error("Could not save that this browser's past accounts were sent.", error);
  }
}
