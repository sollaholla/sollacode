import type { VibeItem, VibeNote, VibeWorkerActivityState } from "@t3tools/contracts";
import { VIBE_NOTE_RECENT_TIMESTAMPS_MAX } from "@t3tools/contracts";

import { formatTimestamp, parseTimestampDate } from "../../timestampFormat";

export type WorkerActivityTone = "active" | "retrying" | "queued" | "stalled";

export interface WorkerActivityPresentation {
  readonly state: VibeWorkerActivityState;
  readonly tone: WorkerActivityTone;
  readonly label: string;
  readonly shortLabel: string;
  readonly relativeAge: string | null;
  readonly tooltip: string;
  readonly interruptCount: number;
  readonly isStalled: boolean;
}

export interface ActivityNoteSingleItem {
  readonly kind: "single";
  readonly key: string;
  readonly note: VibeNote;
}

export interface ActivityNoteInterruptRollupItem {
  readonly kind: "interrupt-rollup";
  readonly key: string;
  readonly note: VibeNote;
  readonly text: string;
  readonly count: number;
  readonly firstOccurredAt: string;
  readonly lastOccurredAt: string;
  readonly recentTimestamps: ReadonlyArray<string>;
}

export type GroupedActivityNoteItem = ActivityNoteSingleItem | ActivityNoteInterruptRollupItem;

export interface LatestCardNotePreview {
  readonly isRollup: boolean;
  readonly count: number;
  readonly text: string;
  readonly detailText?: string | undefined;
}

const STALLED_INTERRUPT_THRESHOLD = 3;

const INTERRUPT_NOTICE_PATTERN =
  /\b(interrupted|stopped unexpectedly|restarted|disconnected|lost connection|session ended|turn interrupted|worker interrupted|killed|terminated unexpectedly)\b/i;

function safeTimestampMs(isoDate: string | null | undefined): number | null {
  if (!isoDate) return null;
  const parsed = parseTimestampDate(isoDate);
  if (!parsed) return null;
  const ms = parsed.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Formats an ISO instant as a compact relative label (`"just now"`, `"2m ago"`, `"3h ago"`, `"2d ago"`),
 * deterministic with respect to `nowMs`. Returns `null` when missing or invalid.
 */
export function formatCompactRelativeAgo(
  isoDate: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  const ms = safeTimestampMs(isoDate);
  if (ms === null) return null;
  const diffMs = nowMs - ms;
  if (diffMs < 60_000) return "just now";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** Formats an ISO instant cleanly for hover tooltips or expanded timestamp disclosures. */
export function formatActivityTimestampDetail(
  isoDate: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!isoDate) return null;
  const ms = safeTimestampMs(isoDate);
  if (ms === null) return null;
  const relative = formatCompactRelativeAgo(isoDate, nowMs);
  const formatted = formatTimestamp(isoDate, "locale");
  if (!formatted) return relative;
  return relative ? `${relative} (${formatted})` : formatted;
}

export function getConsecutiveInterruptCount(
  item: Pick<VibeItem, "consecutiveInterruptCount">,
): number {
  const count = item.consecutiveInterruptCount ?? 0;
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

/**
 * True when repeated zero-progress interrupts have escalated this card into a stalled state
 * requiring owner attention. Never flags completed or cancelled items.
 */
export function isStalledEscalation(
  item: Pick<
    VibeItem,
    "status" | "attention" | "workerActivityState" | "consecutiveInterruptCount"
  >,
): boolean {
  if (item.status === "done" || item.attention?.kind === "reviewer-edit-cancelled") {
    return false;
  }
  if (item.workerActivityState === "stalled") {
    return true;
  }
  return (
    item.status === "needs-you" && getConsecutiveInterruptCount(item) >= STALLED_INTERRUPT_THRESHOLD
  );
}

function buildWorkerActivityTooltip(input: {
  readonly stateLabel: string;
  readonly lastWorkerActivityAt: string | null | undefined;
  readonly updatedAt: string;
  readonly interruptCount: number;
  readonly nowMs: number;
}): string {
  const lines: string[] = [];
  const workerDetail = formatActivityTimestampDetail(input.lastWorkerActivityAt, input.nowMs);
  if (workerDetail) {
    lines.push(`${input.stateLabel} — last worker activity: ${workerDetail}`);
  } else {
    lines.push(input.stateLabel);
  }
  if (input.interruptCount > 0) {
    lines.push(`Consecutive interrupts without progress: ${input.interruptCount}`);
  }
  const laneDetail = formatActivityTimestampDetail(input.updatedAt, input.nowMs);
  if (laneDetail) {
    lines.push(`Last lane change: ${laneDetail}`);
  }
  return lines.join("\n");
}

/**
 * Derives the compact live worker activity freshness indicator for a Vibe card or detail header.
 * Keeps `lastWorkerActivityAt` distinct from lane-transition `updatedAt`, and returns `null`
 * cleanly when telemetry is absent, invalid, or irrelevant (e.g. completed or plain untouched queued cards).
 */
export function formatWorkerActivityPresentation(
  item: Pick<
    VibeItem,
    | "status"
    | "attention"
    | "workerActivityState"
    | "lastWorkerActivityAt"
    | "consecutiveInterruptCount"
    | "updatedAt"
  >,
  nowMs: number = Date.now(),
): WorkerActivityPresentation | null {
  if (item.status === "done" || item.attention?.kind === "reviewer-edit-cancelled") {
    return null;
  }

  const relativeAge = formatCompactRelativeAgo(item.lastWorkerActivityAt, nowMs);
  const interruptCount = getConsecutiveInterruptCount(item);
  const stalled = isStalledEscalation(item);

  if (stalled) {
    return {
      state: "stalled",
      tone: "stalled",
      label: relativeAge ? `Stalled · ${relativeAge}` : "Stalled",
      shortLabel: "Stalled",
      relativeAge,
      tooltip: buildWorkerActivityTooltip({
        stateLabel: "Worker stalled after repeated interrupts",
        lastWorkerActivityAt: item.lastWorkerActivityAt,
        updatedAt: item.updatedAt,
        interruptCount,
        nowMs,
      }),
      interruptCount,
      isStalled: true,
    };
  }

  const rawState = item.workerActivityState ?? null;

  if (rawState === "retrying" && item.status !== "needs-you") {
    return {
      state: "retrying",
      tone: "retrying",
      label: relativeAge ? `Retrying · ${relativeAge}` : "Retrying",
      shortLabel: "Retrying",
      relativeAge,
      tooltip: buildWorkerActivityTooltip({
        stateLabel: "Worker retrying after an interruption",
        lastWorkerActivityAt: item.lastWorkerActivityAt,
        updatedAt: item.updatedAt,
        interruptCount,
        nowMs,
      }),
      interruptCount,
      isStalled: false,
    };
  }

  if (
    rawState === "running" ||
    (rawState === null &&
      relativeAge !== null &&
      (item.status === "working" || item.status === "reviewing"))
  ) {
    return {
      state: "running",
      tone: "active",
      label: relativeAge ? `Active ${relativeAge}` : "Active",
      shortLabel: "Active",
      relativeAge,
      tooltip: buildWorkerActivityTooltip({
        stateLabel: "Worker active",
        lastWorkerActivityAt: item.lastWorkerActivityAt,
        updatedAt: item.updatedAt,
        interruptCount,
        nowMs,
      }),
      interruptCount,
      isStalled: false,
    };
  }

  if (rawState === "queued" && relativeAge !== null) {
    return {
      state: "queued",
      tone: "queued",
      label: `Queued · ${relativeAge}`,
      shortLabel: "Queued",
      relativeAge,
      tooltip: buildWorkerActivityTooltip({
        stateLabel: "Queued for worker pickup",
        lastWorkerActivityAt: item.lastWorkerActivityAt,
        updatedAt: item.updatedAt,
        interruptCount,
        nowMs,
      }),
      interruptCount,
      isStalled: false,
    };
  }

  return null;
}

export function isInterruptSystemNote(
  note: Pick<VibeNote, "kind" | "text" | "repeatCount">,
): boolean {
  if (note.kind !== "system") return false;
  if ((note.repeatCount ?? 1) > 1) return true;
  return INTERRUPT_NOTICE_PATTERN.test(note.text);
}

function collectOrderedTimestamps(notes: ReadonlyArray<VibeNote>): {
  readonly firstOccurredAt: string;
  readonly lastOccurredAt: string;
  readonly recentTimestamps: ReadonlyArray<string>;
} {
  const candidates: Array<{ readonly iso: string; readonly ms: number }> = [];
  const seen = new Set<string>();
  const add = (iso: string | null | undefined) => {
    if (!iso || seen.has(iso)) return;
    const ms = safeTimestampMs(iso);
    if (ms === null) return;
    seen.add(iso);
    candidates.push({ iso, ms });
  };

  for (const note of notes) {
    if (note.recentTimestamps) {
      for (const ts of note.recentTimestamps) add(ts);
    }
    add(note.firstCreatedAt);
    add(note.lastOccurredAt);
    add(note.createdAt);
  }

  candidates.sort((a, b) => a.ms - b.ms || a.iso.localeCompare(b.iso));

  const fallbackIso = notes[0]?.lastOccurredAt ?? notes[0]?.createdAt ?? "";
  if (candidates.length === 0) {
    return {
      firstOccurredAt: fallbackIso,
      lastOccurredAt: fallbackIso,
      recentTimestamps: fallbackIso ? [fallbackIso] : [],
    };
  }

  const ordered = candidates.map((entry) => entry.iso);
  return {
    firstOccurredAt: ordered[0]!,
    lastOccurredAt: ordered.at(-1)!,
    recentTimestamps: ordered.slice(-VIBE_NOTE_RECENT_TIMESTAMPS_MAX),
  };
}

/**
 * Groups consecutive identical system interrupt notices into compact roll-up entries while preserving
 * all `progress` notes and distinct system outcomes untouched. Supports both structured server
 * roll-up notes (`repeatCount > 1`) and legacy flat runs of identical interrupt notices.
 * Works regardless of whether `notes` is passed newest-first or oldest-first.
 */
export function groupActivityNotes(
  notes: ReadonlyArray<VibeNote>,
): ReadonlyArray<GroupedActivityNoteItem> {
  const result: GroupedActivityNoteItem[] = [];
  let index = 0;

  while (index < notes.length) {
    const current = notes[index]!;
    if (!isInterruptSystemNote(current)) {
      result.push({ kind: "single", key: current.noteId, note: current });
      index += 1;
      continue;
    }

    const normalizedText = current.text.trim();
    const run: VibeNote[] = [current];
    let nextIndex = index + 1;
    while (nextIndex < notes.length) {
      const candidate = notes[nextIndex]!;
      if (isInterruptSystemNote(candidate) && candidate.text.trim() === normalizedText) {
        run.push(candidate);
        nextIndex += 1;
      } else {
        break;
      }
    }

    const totalCount = run.reduce((sum, entry) => sum + Math.max(1, entry.repeatCount ?? 1), 0);
    if (totalCount > 1) {
      const { firstOccurredAt, lastOccurredAt, recentTimestamps } = collectOrderedTimestamps(run);
      // Prefer whichever note in the run holds the latest timestamp as the representative row.
      let representative = run[0]!;
      let bestMs =
        safeTimestampMs(representative.lastOccurredAt ?? representative.createdAt) ?? -Infinity;
      for (const entry of run) {
        const ms = safeTimestampMs(entry.lastOccurredAt ?? entry.createdAt) ?? -Infinity;
        if (ms > bestMs) {
          bestMs = ms;
          representative = entry;
        }
      }

      result.push({
        kind: "interrupt-rollup",
        key: representative.noteId,
        note: representative,
        text: representative.text,
        count: totalCount,
        firstOccurredAt,
        lastOccurredAt,
        recentTimestamps,
      });
    } else {
      result.push({ kind: "single", key: current.noteId, note: current });
    }

    index = nextIndex;
  }

  return result;
}

/** Whether a card shows a time that moves by itself, such as "Active 2m ago" or its next run. */
export function vibeCardShowsMovingTime(
  item: Pick<
    VibeItem,
    | "status"
    | "attention"
    | "schedule"
    | "nextRunAt"
    | "workerActivityState"
    | "lastWorkerActivityAt"
    | "consecutiveInterruptCount"
    | "updatedAt"
  >,
  latestNote: VibeNote | undefined,
): boolean {
  return (
    item.schedule != null ||
    item.nextRunAt != null ||
    (latestNote !== undefined && isInterruptSystemNote(latestNote)) ||
    formatWorkerActivityPresentation(item) !== null
  );
}

/** Compact one-line summary for a rolled-up interrupt notice (e.g. `"Interrupted 3x, last 4m ago"`). */
export function formatInterruptRollupSummary(
  entry: Pick<ActivityNoteInterruptRollupItem, "count" | "lastOccurredAt">,
  nowMs: number = Date.now(),
): string {
  const relative = formatCompactRelativeAgo(entry.lastOccurredAt, nowMs);
  if (!relative) return `Interrupted ${entry.count}x`;
  if (relative === "just now") return `Interrupted ${entry.count}x, just now`;
  return `Interrupted ${entry.count}x, last ${relative}`;
}

/**
 * Formats the latest note preview for a Kanban card. If the newest activity is a rolled-up
 * interrupt notice (server-grouped or legacy consecutive identical notices), returns a concise
 * counter summary instead of repeating boilerplate text.
 */
export function formatLatestCardNotePreview(
  notes: ReadonlyArray<VibeNote> | undefined,
  nowMs: number = Date.now(),
): LatestCardNotePreview | null {
  if (!notes || notes.length === 0) return null;
  const newestFirst = notes.toReversed();
  const grouped = groupActivityNotes(newestFirst);
  const head = grouped[0];
  if (!head) return null;
  if (head.kind === "interrupt-rollup") {
    return {
      isRollup: true,
      count: head.count,
      text: formatInterruptRollupSummary(head, nowMs),
      detailText: head.text,
    };
  }
  return {
    isRollup: false,
    count: 1,
    text: head.note.text,
  };
}
