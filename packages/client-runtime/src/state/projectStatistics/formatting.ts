import type {
  OrchestrationProjectDailyTokens,
  OrchestrationProjectProviderUsage,
  OrchestrationProjectStorage,
  OrchestrationTokenUsageTotals,
  ServerProvider,
} from "@t3tools/contracts";
import { providerDisplayLabel } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

import type {
  ProviderUsageRow,
  ShareSegment,
  StorageSegmentKey,
  TokenSegmentKey,
} from "./types.ts";

/** Every token the model processed: fresh and cached input, cache writes, and output. */
export function totalTokens(usage: OrchestrationTokenUsageTotals): number {
  return usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens + usage.outputTokens;
}

/** What a project's chats keep: history, attachments, and artifacts. */
export function totalStorageBytes(storage: OrchestrationProjectStorage): number {
  return storage.historyBytes + storage.attachmentBytes + storage.artifactBytes;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The last `days` UTC days ending on the day the statistics were taken, with
 * the days nothing ran filled in as zero so a chart keeps its time axis.
 */
export function dailyTokenSeries(
  daily: ReadonlyArray<OrchestrationProjectDailyTokens>,
  generatedAt: string,
  days = 30,
): ReadonlyArray<OrchestrationProjectDailyTokens> {
  const tokensByDay = new Map(daily.map((entry) => [entry.day, entry.tokens]));
  const lastDayMs = Date.parse(`${generatedAt.slice(0, 10)}T00:00:00.000Z`);
  return Array.from({ length: days }, (_, index) => {
    const day = DateTime.formatIso(
      DateTime.makeUnsafe(lastDayMs - (days - 1 - index) * DAY_MS),
    ).slice(0, 10);
    return { day, tokens: tokensByDay.get(day) ?? 0 };
  });
}

export function shares<K extends string>(
  parts: ReadonlyArray<{ readonly key: K; readonly label: string; readonly value: number }>,
): ReadonlyArray<ShareSegment<K>> {
  const whole = parts.reduce((sum, part) => sum + part.value, 0);
  return parts.map((part) => ({ ...part, fraction: whole > 0 ? part.value / whole : 0 }));
}

/** A project's storage in parts; the folder leads once it has been measured. */
export function storageSegments(
  storage: OrchestrationProjectStorage,
  folderBytes: number | null = null,
): ReadonlyArray<ShareSegment<StorageSegmentKey>> {
  return shares([
    ...(folderBytes === null
      ? []
      : [{ key: "folder" as const, label: "Folder on disk", value: folderBytes }]),
    { key: "history", label: "Chat history", value: storage.historyBytes },
    { key: "attachments", label: "Attachments", value: storage.attachmentBytes },
    { key: "artifacts", label: "Artifacts", value: storage.artifactBytes },
  ]);
}

export function tokenSegments(
  usage: OrchestrationTokenUsageTotals,
): ReadonlyArray<ShareSegment<TokenSegmentKey>> {
  return shares([
    { key: "input", label: "Input", value: usage.inputTokens },
    { key: "cached", label: "Cached input", value: usage.cachedInputTokens },
    { key: "cacheWrite", label: "Cache writes", value: usage.cacheWriteTokens },
    { key: "output", label: "Output", value: usage.outputTokens },
  ]);
}

/**
 * Providers as people named them. An instance since removed falls back to its
 * product name; models are deliberately not shown, since a provider can report
 * ids this client has never heard of.
 */
export function providerUsageRows(
  byProvider: ReadonlyArray<OrchestrationProjectProviderUsage>,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ProviderUsageRow> {
  const displayNames = new Map(
    providers.map((provider) => [provider.instanceId, provider.displayName]),
  );
  const whole = byProvider.reduce((sum, entry) => sum + totalTokens(entry.usage), 0);
  return byProvider.map((entry) => {
    const tokens = totalTokens(entry.usage);
    return {
      key: entry.providerInstanceId,
      label: providerDisplayLabel(displayNames.get(entry.providerInstanceId), entry.provider),
      tokens,
      costUsd: entry.usage.costUsd,
      turns: entry.usage.turns,
      fraction: whole > 0 ? tokens / whole : 0,
    };
  });
}

const TRACKING_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** What the token numbers cover: turns since usage was first recorded, for providers that report it. */
export function tokenTrackingNote(since: string | null): string {
  return since === null
    ? "Token usage is counted from each turn that finishes from now on for providers that report usage. Turns from before this update weren't measured."
    : `Token usage counted since ${TRACKING_DATE.format(Date.parse(since))} for providers that report usage. Costs are what the provider reports at API rates, even when a subscription covers them.`;
}

/** Three significant digits at most, stepping up a unit once rounding reaches the next. */
function scaled(amount: number, base: number, units: ReadonlyArray<string>) {
  const round = (value: number) => Number(value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0));
  let value = Math.max(0, amount);
  let index = 0;
  while (index < units.length - 1 && round(value) >= base) {
    value /= base;
    index += 1;
  }
  return { value: index === 0 ? Math.round(value) : round(value), unit: units[index]! };
}

/** "0 B", "980 B", "12.4 KB", "312 MB", "1.82 GB". */
export function formatByteSize(bytes: number): string {
  const { value, unit } = scaled(bytes, 1024, ["B", "KB", "MB", "GB", "TB"]);
  return `${value} ${unit}`;
}

/** "0", "950", "12.3K", "4.56M", "1.2B". */
export function formatTokenCount(tokens: number): string {
  const { value, unit } = scaled(tokens, 1000, ["", "K", "M", "B", "T"]);
  return `${value}${unit}`;
}

/** Fractions of a cent read as "<$0.01" rather than a misleading "$0.00". */
export function formatUsdAmount(usd: number): string {
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toLocaleString("en-US", {
    minimumFractionDigits: usd < 1000 ? 2 : 0,
    maximumFractionDigits: usd < 1000 ? 2 : 0,
  })}`;
}

/** Compact whole percentage; tiny non-zero shares read as "<1%" instead of "0%". */
export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction) || fraction <= 0) return "0%";
  if (fraction < 0.005) return "<1%";
  return `${Math.round(Math.min(1, fraction) * 100)}%`;
}
