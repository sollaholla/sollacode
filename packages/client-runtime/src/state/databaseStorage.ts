import {
  CHAT_HISTORY_MAX_DAYS,
  type ChatHistoryCleanupPreview,
  type ChatHistoryCleanupResult,
  type DatabaseCompactionResult,
  type DatabaseReclaimResult,
  type DatabaseStorageStatus,
} from "@t3tools/contracts";

/**
 * Wording for Settings → Storage's database row, shared by web and mobile so
 * both say the same thing about one environment's `state.sqlite`.
 */

const UNITS = ["KB", "MB", "GB", "TB"] as const;

/** Decimal units, as Finder and Explorer's "on disk" figures use them. */
export function formatStorageBytes(bytes: number): string {
  if (bytes < 1000) return `${Math.max(0, Math.round(bytes))} B`;
  let value = bytes;
  let unit: (typeof UNITS)[number] = "KB";
  for (const next of UNITS) {
    value /= 1000;
    unit = next;
    if (value < 1000) break;
  }
  return `${value.toFixed(value < 100 ? 1 : 0)} ${unit}`;
}

export function parseChatHistoryDays(value: string): number | null {
  if (!/^\d+$/u.test(value.trim())) return null;
  const days = Number(value);
  return days >= 1 && days <= CHAT_HISTORY_MAX_DAYS ? days : null;
}

function chatCountLabel(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "chat" : "chats"}`;
}

export function describeChatHistoryPreview(preview: ChatHistoryCleanupPreview): string {
  return preview.chatCount === 0
    ? "No eligible chats. This cleanup would free 0 B."
    : `${chatCountLabel(preview.chatCount)} · ${chatHistorySavings(preview)}`;
}

function chatHistorySavings(preview: ChatHistoryCleanupPreview): string {
  const images =
    preview.estimatedAttachmentBytes === 0
      ? ""
      : ` About ${formatStorageBytes(preview.estimatedAttachmentBytes)} in saved images freed by deletion.`;
  return `About ${formatStorageBytes(preview.estimatedDatabaseBytes)} of database space recoverable after compaction.${images}`;
}

export function chatHistoryCleanupConfirmation(preview: ChatHistoryCleanupPreview): string {
  return `Permanently delete ${chatCountLabel(preview.chatCount)} and any saved images they own? ${chatHistorySavings(preview)}`;
}

export function describeChatHistoryResult(result: ChatHistoryCleanupResult): string {
  const deleted = `${chatCountLabel(result.deletedCount)} deleted.`;
  const kept =
    result.skippedCount === 0
      ? ""
      : ` ${chatCountLabel(result.skippedCount)} kept because they changed or could no longer be removed.`;
  return `${deleted}${kept}`;
}

/** "about 4 minutes", rounded up; a start that takes long should not surprise. */
export function formatCompactionEstimate(seconds: number): string {
  if (seconds < 60) return "under a minute";
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? "about a minute" : `about ${minutes} minutes`;
}

function formatRunLength(durationMs: number | null): string | null {
  if (durationMs === null) return null;
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${Math.max(1, seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

export interface DatabaseCompactionResultView {
  readonly tone: "success" | "warning" | "error";
  readonly title: string;
  /** Empty when the title says everything. */
  readonly detail: string;
  readonly finishedAt: string;
}

export function describeCompactionResult(
  result: DatabaseCompactionResult,
): DatabaseCompactionResultView {
  const length = formatRunLength(result.durationMs);
  switch (result.outcome) {
    case "compacted":
      return {
        tone: "success",
        title: `Compacted ${formatStorageBytes(result.beforeBytes)} to ${formatStorageBytes(
          result.afterBytes ?? result.beforeBytes,
        )}${length === null ? "" : ` in ${length}`}`,
        detail: result.reason ?? "",
        finishedAt: result.finishedAt,
      };
    case "skipped":
      return {
        tone: "warning",
        title: "Compaction was skipped",
        detail: result.reason ?? "",
        finishedAt: result.finishedAt,
      };
    case "interrupted":
      return {
        tone: "warning",
        title: "Compaction was interrupted",
        detail: result.reason ?? "The original database was kept.",
        finishedAt: result.finishedAt,
      };
    case "failed":
      return {
        tone: "error",
        title: "Compaction failed; the original database was kept",
        detail: result.reason ?? "",
        finishedAt: result.finishedAt,
      };
  }
}

export interface DatabaseStorageView {
  /** "20.2 GB on disk · 11.4 GB (56%) is free space" */
  readonly summary: string;
  /** Whether compacting would return anything to the disk. */
  readonly reclaimable: boolean;
  /**
   * Whether "Reclaim now" has something to do on this server: free pages on
   * an incremental database, or a write-ahead log worth truncating.
   */
  readonly reclaimNow: boolean;
  /** Whether "Compact database…" is still the way to return free pages. */
  readonly compactionNeeded: boolean;
  /** Time and disk the next start will need, and whether the disk has it now. */
  readonly requirement: string;
  /** Set when the disk is too full right now; the start would skip compaction. */
  readonly diskWarning: string | null;
  /** Set while a compaction waits for the next start. */
  readonly scheduledNote: string | null;
  readonly lastResult: DatabaseCompactionResultView | null;
}

/** Below this a write-ahead log is ordinary working space, not worth a button. */
export const DATABASE_WAL_RECLAIM_FLOOR_BYTES = 32 * 1024 * 1024;

export function describeDatabaseStorage(status: DatabaseStorageStatus): DatabaseStorageView {
  const onDisk = status.fileBytes + status.walBytes;
  const percent =
    status.pageCount > 0 ? Math.round((status.freePageCount / status.pageCount) * 100) : 0;
  const incremental = status.autoVacuum === "incremental";
  const wal =
    status.walBytes >= 1_000_000 ? ` (${formatStorageBytes(status.walBytes)} write-ahead log)` : "";
  const summary =
    status.reclaimableBytes > 0
      ? `${formatStorageBytes(onDisk)} on disk${wal} · ${formatStorageBytes(status.reclaimableBytes)} (${percent}%) is free space ${incremental ? "that can be returned now" : "compaction can return"}`
      : `${formatStorageBytes(onDisk)} on disk${wal} · no free space to return`;
  const available = status.availableDiskBytes;
  const requirement =
    status.reclaimableBytes === 0
      ? "No compaction needed right now. When compaction runs, SQLite reserves a temporary copy plus at least 512 MB of safety headroom."
      : incremental
        ? "Reclaim now returns it while Solla Code keeps running, a small batch at a time, for up to a minute per run. Solla Code also returns some on its own every 10 minutes."
        : `Takes ${formatCompactionEstimate(status.estimatedSeconds)} at the next start and needs ${formatStorageBytes(
            status.requiredFreeBytes,
          )} of free disk${available === null ? "" : ` (${formatStorageBytes(available)} free now)`}.${
            // Servers that report auto_vacuum make the compacted copy incremental.
            status.autoVacuum === undefined
              ? ""
              : " Afterwards, free space can be returned without a restart."
          }`;
  const diskWarning =
    !incremental && available !== null && available < status.requiredFreeBytes
      ? `Only ${formatStorageBytes(available)} is free. Free up ${formatStorageBytes(
          status.requiredFreeBytes - available,
        )} or the next start will skip compaction.`
      : null;
  const scheduledNote =
    status.scheduled === null
      ? null
      : status.scheduled.deferredReason === "update-launch"
        ? "Scheduled. Solla Code last started right after an update, so compaction waits for the next ordinary start."
        : "Scheduled for the next time Solla Code starts.";
  return {
    summary,
    reclaimable: status.reclaimableBytes > 0,
    reclaimNow:
      status.autoVacuum !== undefined &&
      ((incremental && status.reclaimableBytes > 0) ||
        status.walBytes >= DATABASE_WAL_RECLAIM_FLOOR_BYTES),
    compactionNeeded: !incremental && status.reclaimableBytes > 0,
    requirement,
    diskWarning,
    scheduledNote,
    lastResult: status.lastResult === null ? null : describeCompactionResult(status.lastResult),
  };
}

/** The in-app confirmation shown before scheduling. */
export function databaseCompactionConfirmMessage(status: DatabaseStorageStatus): string {
  const view = describeDatabaseStorage(status);
  return [
    `Compact the database the next time Solla Code starts? It should shrink from ${formatStorageBytes(
      status.fileBytes + status.walBytes,
    )} to about ${formatStorageBytes(status.liveBytes)}.`,
    view.requirement,
    "Solla Code stays unavailable until it finishes. Nothing is deleted, and the original is kept if anything goes wrong.",
    ...(view.diskWarning === null ? [] : [view.diskWarning]),
  ].join(" ");
}

/** The in-app confirmation shown before "Reclaim now". */
export function databaseReclaimConfirmMessage(status: DatabaseStorageStatus): string {
  const freePages =
    status.autoVacuum === "incremental" && status.reclaimableBytes > 0
      ? `return up to ${formatStorageBytes(status.reclaimableBytes)} of free space to the disk`
      : null;
  const wal =
    status.walBytes >= DATABASE_WAL_RECLAIM_FLOOR_BYTES
      ? `fold the ${formatStorageBytes(status.walBytes)} write-ahead log into the database`
      : null;
  const work = [freePages, wal].filter((part) => part !== null).join(" and ");
  return [
    `Reclaim database space now? This will ${work.length === 0 ? "check for space to return" : work}.`,
    "Solla Code keeps running; the work pauses between small batches and stops after a minute.",
    "Nothing is deleted: every chat, message, and setting is kept, and stopping part way is safe.",
  ].join(" ");
}

/** What a finished "Reclaim now" did, for a toast or alert. */
export function describeReclaimResult(result: DatabaseReclaimResult): {
  readonly title: string;
  readonly detail: string;
} {
  const returned = Math.max(0, result.beforeBytes - result.afterBytes);
  const title =
    returned > 0 ? `Returned ${formatStorageBytes(returned)} to the disk` : "No space was returned";
  const notes = [
    `${formatStorageBytes(result.beforeBytes)} → ${formatStorageBytes(result.afterBytes)}.`,
    ...(result.complete
      ? []
      : [
          `${formatStorageBytes(result.remainingFreeBytes)} of free space is left; run it again to continue.`,
        ]),
    ...(result.walTruncated
      ? []
      : ["The write-ahead log was in use and will shrink on its own once it is idle."]),
    ...(result.status.autoVacuum === "incremental" || result.remainingFreeBytes === 0
      ? []
      : ["Compact the database once to return free pages without a restart from then on."]),
  ];
  return { title, detail: notes.join(" ") };
}
