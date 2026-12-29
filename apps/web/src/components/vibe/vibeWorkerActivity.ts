import type { VibeItem, VibeNote, VibeWorkerActivityState } from "@t3tools/contracts";
import { VIBE_NOTE_RECENT_TIMESTAMPS_MAX } from "@t3tools/contracts";
import { onlyWaitsForVibeComputer } from "@t3tools/shared/vibe";
import { isVibeSessionCleanupNote } from "@t3tools/shared/vibeAttention";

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

/** The line of a card that says what its ticket is doing. */
export interface VibeCardActivity {
  /** `interruption`: the role working now was cut off, so the line stands out. */
  readonly kind: "note" | "stage" | "interruption";
  readonly text: string;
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
    | "computerWait"
  >,
  nowMs: number = Date.now(),
): WorkerActivityPresentation | null {
  if (item.status === "done" || item.attention?.kind === "reviewer-edit-cancelled") {
    return null;
  }
  // The card says what it waits for. "Active 3h ago" beside that would read as a stall.
  if (onlyWaitsForVibeComputer(item)) return null;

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
    | "computerWait"
  >,
): boolean {
  return (
    item.computerWait !== undefined ||
    item.schedule != null ||
    item.nextRunAt != null ||
    formatWorkerActivityPresentation(item) !== null
  );
}

/** Compact one-line summary for a rolled-up interrupt notice (e.g. `"Interrupted 3x, last 4m ago"`). */
export function formatInterruptRollupSummary(
  entry: { readonly count: number; readonly lastOccurredAt: string | null | undefined },
  nowMs: number = Date.now(),
): string {
  const relative = formatCompactRelativeAgo(entry.lastOccurredAt, nowMs);
  if (!relative) return `Interrupted ${entry.count}x`;
  if (relative === "just now") return `Interrupted ${entry.count}x, just now`;
  return `Interrupted ${entry.count}x, last ${relative}`;
}

/** Repeats a pause the card no longer has, or shows in words of its own. */
const PAUSE_NOTE_PREFIX = "Needs you: ";

/**
 * The newest note worth a card's one line, as the same object the board holds. Notes about a
 * closed session's processes and about an earlier pause stay in the activity history.
 */
export function selectVibeCardNote(
  notes: ReadonlyArray<VibeNote> | undefined,
): VibeNote | undefined {
  return notes?.findLast(
    ({ kind, text }) =>
      kind !== "system" || !(isVibeSessionCleanupNote(text) || text.startsWith(PAUSE_NOTE_PREFIX)),
  );
}

type VibeRunningItem = Pick<
  VibeItem,
  | "status"
  | "advisorThreadId"
  | "reviewRound"
  | "mergeResolution"
  | "workerActivityState"
  | "lastWorkerActivityAt"
  | "consecutiveInterruptCount"
>;

/** Whether an agent has the ticket now, so its card always holds an activity line. */
export const isVibeItemRunning = (item: Pick<VibeItem, "status">) =>
  item.status === "working" || item.status === "reviewing" || item.status === "merging";

/** Says that the role working now was cut off. Read from the ticket itself, never from its notes. */
function describeInterruption(item: VibeRunningItem, nowMs: number): string | null {
  const retrying = item.workerActivityState === "retrying";
  const count = getConsecutiveInterruptCount(item);
  if (count < 2) {
    return retrying ? "Interrupted, starting again." : null;
  }
  return retrying
    ? formatInterruptRollupSummary({ count, lastOccurredAt: item.lastWorkerActivityAt }, nowMs)
    : `Interrupted ${count}x, working again.`;
}

/** Short enough for the two lines of a narrow desktop column. */
function describeStage(item: VibeRunningItem): string {
  if (item.status === "merging") return "Merging into the target branch.";
  if (item.status === "reviewing") return `The Reviewer is checking round ${item.reviewRound}.`;
  if (item.advisorThreadId) return "The Advisor is looking at this ticket.";
  if (item.mergeResolution) return "The Builder is preparing the merge.";
  return item.reviewRound > 0
    ? `The Builder is fixing round ${item.reviewRound} findings.`
    : "The Builder is working on this ticket.";
}

/**
 * What a card says about its ticket below the title: an interruption that still matters, the
 * newest note, or the stage a running ticket is in. `null` when there is nothing to tell.
 */
export function describeVibeCardActivity(
  item: VibeRunningItem,
  note: VibeNote | undefined,
  nowMs: number = Date.now(),
): VibeCardActivity | null {
  const running = isVibeItemRunning(item);
  const interruption = running ? describeInterruption(item, nowMs) : null;
  if (interruption !== null) return { kind: "interruption", text: interruption };
  if (note !== undefined) return { kind: "note", text: note.text };
  return running ? { kind: "stage", text: describeStage(item) } : null;
}
