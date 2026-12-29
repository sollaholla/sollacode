import type {
  VibeBoardSnapshot,
  VibeItem,
  VibeItemQuestion,
  VibeKnownItemStatus,
} from "@t3tools/contracts";
import {
  describeVibeComputerWait,
  describeVibeMergeGroup,
  describeVibeStuckWait,
  findVibeStuckWaits,
  formatVibeMergeWaitLabel,
  formatVibeWaitLabel,
  isVibeItemWaiting,
  formatVibeResourceWaitLabel,
  isVibeContained,
  isVibeWaitingForMergeGroup,
  vibeActivationBlocker,
  type VibeStuckWait,
} from "@t3tools/shared/vibe";
import {
  isVibeItemHeldBySchedule,
  isVibeItemSchedulePaused,
  isVibeSchedulePriority,
} from "@t3tools/shared/vibeSchedule";

import { describeMergeAfter } from "../../../vibe/mergeWaits.ts";
import { formatUtcMinute } from "../../../vibe/waits.ts";
import type { VibeBoardSettings, VibeBoardToolBoard, VibeBoardToolRow } from "./types.ts";

/**
 * Largest `get_board` reply, in UTF-8 bytes of JSON. Codex cuts a tool result at
 * 10,000 tokens (about 40 KB), so this stays under what every provider shows whole.
 */
export const VIBE_BOARD_REPLY_MAX_BYTES = 32 * 1024;
/** Finished items on the first page; `offset` and `query` reach the rest. */
export const VIBE_BOARD_RECENT_FINISHED = 20;
export const VIBE_BOARD_MAX_LEASES = 20;

/** Room kept for item rows when a board has very long settings. A row is at most about 3 KB. */
const ROWS_RESERVE_BYTES = 4 * 1024;
const WAITING_ON_MAX_BYTES = 200;
/** Leaves room in `WAITING_ON_MAX_BYTES` for two titles and what has to be done. */
const STUCK_TITLE_MAX_BYTES = 45;
const DEPLOY_PROMPT_MAX_BYTES = 300;
const WORKFLOW_FILE_MAX_BYTES = 256;
const PATH_MAX_BYTES = 1024;

/** Active work first, then what waits on someone, then the queue. */
const OPEN_STATUS_ORDER: ReadonlyArray<string> = [
  "working",
  "reviewing",
  "waiting-resource",
  "waiting-merge",
  "merging",
  "ready-to-release",
  "needs-you",
  "queued",
] satisfies ReadonlyArray<VibeKnownItemStatus>;

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The longest start of `text` within `maxBytes`, never splitting a character. */
function clipBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.toString("utf8", 0, end);
}

function shorten(text: string, maxBytes = WAITING_ON_MAX_BYTES): string {
  const line = text.replace(/\s+/gu, " ").trim();
  const kept = clipBytes(line, maxBytes);
  return kept === line ? line : `${kept.trimEnd()}…`;
}

/** Cuts a long setting and says so, so nobody saves the cut text back as the setting. */
function cutSetting(
  text: string,
  maxBytes: number,
  whole = "read it all with preview_release",
): string {
  const kept = clipBytes(text, maxBytes);
  return kept === text
    ? text
    : `${kept}… [cut, ${text.length - kept.length} more characters; ${whole}]`;
}

function takeWhileFits<T>(entries: ReadonlyArray<T>, maxBytes: number): ReadonlyArray<T> {
  let used = 0;
  const end = entries.findIndex((entry) => {
    used += jsonBytes(entry) + 1;
    return used > maxBytes;
  });
  return end === -1 ? entries : entries.slice(0, end);
}

function describeQuestion(question: VibeItemQuestion): string {
  return question.waitingOn === "owner"
    ? `The owner's answer to the ${question.role}'s question`
    : `An automatic answer to the ${question.role}'s question`;
}

/** Names the item to act on, by title and ID. Titles are cut so the rest is always whole. */
function describeStuckWait(item: VibeItem, stuck: VibeStuckWait): string {
  const { mergeWait, mergeAfter } = item;
  const text = describeVibeStuckWait(
    {
      ...item,
      ...(mergeWait
        ? {
            mergeWait: {
              ...mergeWait,
              targetItemTitle: shorten(mergeWait.targetItemTitle, STUCK_TITLE_MAX_BYTES),
            },
          }
        : {}),
      ...(mergeAfter?.condition.kind === "items"
        ? {
            mergeAfter: {
              ...mergeAfter,
              condition: {
                ...mergeAfter.condition,
                targets: mergeAfter.condition.targets.map((target) => ({
                  ...target,
                  title: shorten(target.title, STUCK_TITLE_MAX_BYTES),
                })),
              },
            },
          }
        : mergeAfter?.condition.kind === "contained"
          ? {
              mergeAfter: {
                ...mergeAfter,
                condition: {
                  ...mergeAfter.condition,
                  target: {
                    ...mergeAfter.condition.target,
                    title: shorten(mergeAfter.condition.target.title, STUCK_TITLE_MAX_BYTES),
                  },
                },
              },
            }
          : {}),
    },
    { ...stuck, title: shorten(stuck.title, STUCK_TITLE_MAX_BYTES) },
  );
  return stuck.itemId === item.itemId ? text : `${text} (${stuck.itemId})`;
}

/** What an item put on hold waits for, with the id of the chat or item to look at. */
function describeItemWait(item: VibeItem): string {
  const { wait, mergeWait } = item;
  if (wait?.target.kind === "chat" || wait?.target.kind === "time") {
    const label = shorten(formatVibeWaitLabel(wait, formatUtcMinute));
    return wait.target.kind === "chat" ? `${label} (${wait.target.threadId})` : label;
  }
  const label = shorten(formatVibeMergeWaitLabel(mergeWait));
  return mergeWait ? `${label} (${mergeWait.targetItemId})` : label;
}

/**
 * What an open item is waiting on, in one short line; `undefined` when nothing holds it.
 * `stuck` is its entry from `findVibeStuckWaits`, if it has one.
 */
export function describeVibeItemWait(
  item: VibeItem,
  nowMs: number,
  stuck?: VibeStuckWait | undefined,
): string | undefined {
  if (item.status === "done") return undefined;
  // A question asked after grading no longer holds the item.
  const questions = (item.openQuestions ?? []).filter(
    (question) => question.askedAfterReviewRound === undefined,
  );
  const question = questions.find((entry) => entry.waitingOn === "owner") ?? questions[0];
  if (question) return describeQuestion(question);
  if (stuck) return describeStuckWait(item, stuck);
  if (item.mergeAfter && isVibeContained(item)) {
    return shorten(describeMergeAfter(item, item.mergeAfter));
  }
  switch (item.status) {
    case "needs-you":
      return item.attention
        ? shorten(`${item.attention.kind}: ${item.attention.message}`)
        : "The owner";
    case "waiting-resource":
      return shorten(formatVibeResourceWaitLabel(item.resourceWait));
    case "waiting-merge":
      return describeItemWait(item);
    case "ready-to-release":
      if (item.mergeAfter) return shorten(describeMergeAfter(item, item.mergeAfter));
      if (isVibeWaitingForMergeGroup(item)) return shorten(describeVibeMergeGroup(item));
      return item.releaseApprovedAt ? "Its merge to start" : "Merge approval";
  }
  if (isVibeItemWaiting(item)) return describeItemWait(item);
  if (item.computerWait) return describeVibeComputerWait(item.computerWait, nowMs);
  if (item.spaceWait) return shorten(item.spaceWait.message);
  if (isVibeItemHeldBySchedule(item, nowMs))
    return isVibeItemSchedulePaused(item)
      ? "Its schedule, which is paused"
      : `Its scheduled run at ${item.nextRunAt}`;
  return undefined;
}

/** Named field by field, so a new item field never reaches the reply by accident. */
function boardRow(
  item: VibeItem,
  nowMs: number,
  stuck: VibeStuckWait | undefined,
): VibeBoardToolRow {
  const waitingOn = describeVibeItemWait(item, nowMs, stuck);
  return {
    itemId: item.itemId,
    title: item.title,
    status: item.status,
    ...(item.itemType ? { itemType: item.itemType } : {}),
    ...(item.priority ? { priority: item.priority } : {}),
    ...(item.tags?.length ? { tags: item.tags } : {}),
    position: item.position,
    ...(item.priorityResourceAllocation ? { priorityResourceAllocation: true } : {}),
    ...(item.skipReview ? { skipReview: true } : {}),
    ...(item.status !== "done" && isVibeSchedulePriority(item.schedule)
      ? { prioritySchedule: true }
      : {}),
    ...(waitingOn ? { waitingOn } : {}),
  };
}

const finishedAt = (item: VibeItem) => Date.parse(item.completedAt ?? item.updatedAt);
const statusRank = (item: VibeItem) => {
  const rank = OPEN_STATUS_ORDER.indexOf(item.status);
  // A status from a newer build is open work this one can't place.
  return rank === -1 ? OPEN_STATUS_ORDER.length : rank;
};

function boardSettings(board: VibeBoardSnapshot["board"]): VibeBoardSettings {
  const { tagStyles: _tagStyles, ...settings } = board;
  const { gitRepoPath, deployWorkspacePath, worktreesDir, deployPrompt, deployWorkflowFiles } =
    settings;
  return {
    ...settings,
    ...(gitRepoPath ? { gitRepoPath: cutSetting(gitRepoPath, PATH_MAX_BYTES) } : {}),
    ...(deployWorkspacePath
      ? { deployWorkspacePath: cutSetting(deployWorkspacePath, PATH_MAX_BYTES) }
      : {}),
    ...(worktreesDir
      ? {
          worktreesDir: cutSetting(
            worktreesDir,
            PATH_MAX_BYTES,
            "it is in the board's settings in Solla",
          ),
        }
      : {}),
    ...(deployPrompt ? { deployPrompt: cutSetting(deployPrompt, DEPLOY_PROMPT_MAX_BYTES) } : {}),
    ...(deployWorkflowFiles
      ? {
          deployWorkflowFiles: deployWorkflowFiles.map((file) =>
            cutSetting(file, WORKFLOW_FILE_MAX_BYTES),
          ),
        }
      : {}),
  };
}

/** The board's settings and counts, without its items: what the board-changing actions return. */
export function vibeBoardSettingsReply(snapshot: VibeBoardSnapshot): VibeBoardToolBoard {
  const finishedCount = snapshot.items.filter((item) => item.status === "done").length;
  const holder = vibeActivationBlocker(snapshot.items);
  const resources = snapshot.hostResources ?? [];
  const leases = [
    ...resources.flatMap((resource) => resource.holders),
    ...resources.flatMap((resource) => resource.queue),
  ].map(({ leaseId, resource, state, itemId }) => ({ leaseId, resource, state, itemId }));
  const reply = {
    board: boardSettings(snapshot.board),
    usesWorktrees: snapshot.usesWorktrees,
    baseBranch: snapshot.baseBranch,
    openCount: snapshot.items.length - finishedCount,
    finishedCount,
    ...(holder ? { heldBy: { itemId: holder.itemId, title: holder.title } } : {}),
    ...(snapshot.failedDeployCount ? { failedDeployCount: snapshot.failedDeployCount } : {}),
    ...(snapshot.activeDeployCount ? { activeDeployCount: snapshot.activeDeployCount } : {}),
    ...(snapshot.keptWorktreeCount ? { keptWorktreeCount: snapshot.keptWorktreeCount } : {}),
    ...(snapshot.finishedWorktrees ? { finishedWorktrees: snapshot.finishedWorktrees } : {}),
    ...(snapshot.schedulerStall ? { schedulerStall: snapshot.schedulerStall } : {}),
  };
  return leases.length === 0
    ? reply
    : {
        ...reply,
        resourceLeases: leases.slice(0, VIBE_BOARD_MAX_LEASES),
        resourceLeaseCount: leases.length,
      };
}

function describePage(input: {
  readonly offset: number;
  readonly shown: number;
  readonly total: number;
  readonly searched: boolean;
}): string {
  const { offset, shown, total, searched } = input;
  if (total === 0)
    return searched ? "No title has all of those words; try fewer." : "The board has no items yet.";
  const kind = searched ? "matching items" : "items, open first and then finished, newest first";
  if (offset >= total) return `offset ${offset} is past the end of the ${total} ${kind}.`;
  if (shown === 0)
    return `Item ${offset + 1} of ${total} is too long to list; pass offset=${offset + 1} to skip it.`;
  const more =
    offset + shown < total
      ? ` For more, pass offset=${offset + shown}, or query to search every title.`
      : "";
  return `Showing ${offset + 1}-${offset + shown} of ${total} ${kind}.${more} Use get_item_detail for an item's brief, reviews and notes.`;
}

/**
 * The `get_board` reply: settings plus one short row per item, open items first
 * and then finished ones, newest first. The first page holds every open item and
 * the latest finished ones; with `query` or `offset` it holds as many rows as fit
 * in `VIBE_BOARD_REPLY_MAX_BYTES`. `nextOffset` is present while rows remain.
 */
export function vibeBoardOverviewReply(input: {
  readonly snapshot: VibeBoardSnapshot;
  /** Opening sentence of `detail`; the page is described after it. */
  readonly summary: string;
  readonly query?: string | null | undefined;
  readonly offset?: number | null | undefined;
  readonly nowMs: number;
}): { readonly detail: string; readonly board: VibeBoardToolBoard } {
  const { snapshot, summary, nowMs } = input;
  const words = (input.query ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
  const searched = words.length > 0;
  const offset = input.offset ?? 0;

  const matches = snapshot.items.filter((item) => {
    const title = item.title.toLowerCase();
    return words.every((word) => title.includes(word));
  });
  const open = matches
    .filter((item) => item.status !== "done")
    .toSorted(
      (left, right) => statusRank(left) - statusRank(right) || left.position - right.position,
    );
  const finished = matches
    .filter((item) => item.status === "done")
    .toSorted((left, right) => finishedAt(right) - finishedAt(left));
  const ordered = [...open, ...finished];
  const total = ordered.length;
  const firstPage = input.offset == null && !searched;
  const stuckWaits = findVibeStuckWaits({
    items: snapshot.items,
    boardStatus: snapshot.board.status,
    autoDequeue: snapshot.board.autoDequeue !== false,
    blockerWait: snapshot.blockerWait,
    nowMs,
  });
  const candidates = ordered
    .slice(offset, firstPage ? open.length + VIBE_BOARD_RECENT_FINISHED : undefined)
    .map((item) => boardRow(item, nowMs, stuckWaits.get(item.itemId)));

  const reply = (
    settings: VibeBoardToolBoard,
    items: ReadonlyArray<VibeBoardToolRow>,
    page: { readonly offset: number; readonly shown: number; readonly total: number },
  ) => {
    // A row too long for any page is skipped, so paging always moves on.
    const nextOffset = page.offset + Math.max(page.shown, 1);
    return {
      detail: `${summary} ${describePage({ ...page, searched })}`,
      board: {
        ...settings,
        items,
        ...(nextOffset < page.total ? { nextOffset } : {}),
      },
    };
  };
  // Everything but the rows, with page numbers at least as long as the real ones.
  const roomFor = (settings: VibeBoardToolBoard) =>
    VIBE_BOARD_REPLY_MAX_BYTES -
    jsonBytes({
      action: "get_board",
      ...reply(settings, [], { offset: total, shown: total, total: total * 10 + 10 }),
    });

  const settings = vibeBoardSettingsReply(snapshot);
  const leases = settings.resourceLeases;
  const fitted = leases
    ? {
        ...settings,
        resourceLeases: takeWhileFits(
          leases,
          roomFor({ ...settings, resourceLeases: [] }) - ROWS_RESERVE_BYTES,
        ),
      }
    : settings;
  const rows = takeWhileFits(candidates, roomFor(fitted));
  return reply(fitted, rows, { offset, shown: rows.length, total });
}
