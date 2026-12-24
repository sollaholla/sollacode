// @effect-diagnostics nodeBuiltinImport:off - The install scripts read this file without a server.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  isVibeAdvisorThreadId,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
  ProjectId,
  ThreadId,
  VIBE_MAX_RESTART_IMPACT_ENTRIES,
  VibeItemId,
  type VibeRestartImpactEntry,
} from "@t3tools/contracts";
import { BACKGROUND_TASK_STALE_AFTER_MS } from "@t3tools/shared/backgroundTasks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { listRunningBackgroundTasks } from "../persistence/BackgroundTaskProjection.ts";
import { decodeSnapshot, processLabel } from "./processRegistry.ts";

/** Active Vibe chats read per collection. A board runs at most a few dozen. */
const MAX_CHATS = 256;
const LABEL_MAX = 120;
const TITLE_MAX = 160;
/** How far back a quiet task the provider still runs is named from its start report. */
const LIVE_TASK_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Unix epoch in Windows FILETIME milliseconds (1601-01-01). */
const FILETIME_EPOCH_MS = 11_644_473_600_000;
const EARLIEST_MS = Date.UTC(2000, 0, 1);
const LATEST_MS = Date.UTC(2200, 0, 1);

const roleOf = (threadId: string): VibeRestartImpactEntry["role"] | null =>
  isVibeWorkerThreadId(threadId)
    ? "Builder"
    : isVibeReviewThreadId(threadId)
      ? "Reviewer"
      : isVibeAdvisorThreadId(threadId)
        ? "Advisor"
        : null;

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** One line of display text: control characters and runs of whitespace become one space. */
export const oneLine = (text: string, max: number) =>
  clip(text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim(), max);

/**
 * The start time of a tracked job member, from the birth the scanner
 * recorded: a Windows FILETIME or a Darwin `seconds.microseconds`. Linux
 * births are boot-relative clock ticks and have no wall time here.
 */
export function jobBirthIso(started: string): string | null {
  let ms: number | null = null;
  if (/^\d{15,20}$/u.test(started)) {
    ms = Number(BigInt(started) / 10_000n) - FILETIME_EPOCH_MS;
  } else {
    const darwin = /^(\d{1,12})\.(\d{1,6})$/u.exec(started);
    if (darwin) ms = Number(darwin[1]) * 1000 + Math.floor(Number(darwin[2]) / 1000);
  }
  return ms !== null && ms >= EARLIEST_MS && ms < LATEST_MS
    ? DateTime.formatIso(DateTime.makeUnsafe(ms))
    : null;
}

interface ChatRow {
  readonly threadId: string;
  readonly itemId: string;
  readonly projectId: string;
  readonly title: string;
}

/**
 * Running Vibe work on this host that a Solla restart would end, at most
 * `VIBE_MAX_RESTART_IMPACT_ENTRIES` entries: background tasks the Builder,
 * Advisor and Reviewer chats of active items reported within the stale
 * window, then job members whose parent has exited (an orphaned batch run,
 * or a job started detached from a shell that has since exited).
 *
 * A detached process whose session thread is no longer its item's current
 * Builder, Advisor or running Reviewer chat is marked `leftover`: a daemon a
 * tool left behind in a finished review round or a replaced chat. It is
 * listed for display and never holds a wait (see `holdsDrain`). Only the
 * thread decides this, never the item's status: the `vibe_process_pause`
 * trigger retires sessions when an item leaves active work, and keeps the
 * current worker's session through `waiting-resource`, `waiting-merge` and
 * owner questions on purpose. Current sessions are read first so leftovers
 * never push real work past the entry cap.
 *
 * SQL only and bounded. It reads the process snapshots the registry keeps,
 * so the deploy path never runs a process scan or matches a process name.
 * A chat's own CLI, its MCP servers and its foreground commands have a live
 * parent and are not listed. Deploy chats are never listed.
 */
export const collectRestartImpact = Effect.fn("Vibe.collectRestartImpact")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
  /** Chats whose provider reports a live background task right now, however quiet. */
  liveTaskThreadIds: ReadonlyArray<string> = [],
) {
  const entries: VibeRestartImpactEntry[] = [];
  const room = () => VIBE_MAX_RESTART_IMPACT_ENTRIES - entries.length;
  const freshSince = DateTime.formatIso(
    DateTime.makeUnsafe(nowMs - BACKGROUND_TASK_STALE_AFTER_MS),
  );

  const live = [...new Set(liveTaskThreadIds)].slice(0, MAX_CHATS);
  const liveSet = new Set(live);
  const chats = yield* sql<ChatRow>`
    SELECT chat.thread_id AS "threadId", chat.item_id AS "itemId",
      chat.project_id AS "projectId", substr(chat.title, 1, 400) AS "title"
    FROM (
      -- A chat waiting on the person can still run a task it started.
      SELECT worker_thread_id AS thread_id, item_id, project_id, title, position
      FROM vibe_items WHERE status IN ('working', 'reviewing', 'needs-you')
        AND worker_thread_id IS NOT NULL
      UNION ALL
      SELECT advisor_thread_id, item_id, project_id, title, position
      FROM vibe_items WHERE status IN ('working', 'reviewing', 'needs-you')
        AND advisor_thread_id IS NOT NULL
      UNION ALL
      SELECT review.reviewer_thread_id, item.item_id, item.project_id, item.title, item.position
      FROM vibe_items AS item
      JOIN vibe_reviews AS review
        ON review.review_id = item.active_review_id AND review.item_id = item.item_id
      WHERE item.status = 'reviewing' AND review.status = 'running'
    ) AS chat
    JOIN projection_threads AS thread ON thread.thread_id = chat.thread_id
    WHERE thread.deleted_at IS NULL
      AND (
        chat.thread_id IN ${sql.in(live.length > 0 ? live : [""])}
        OR (
          thread.background_task_count > 0
          AND thread.background_tasks_activity_at >= ${freshSince}
          -- A stopped or failed chat's tasks are gone, as its Working label says.
          AND NOT EXISTS (
            SELECT 1 FROM projection_thread_sessions AS session
            WHERE session.thread_id = chat.thread_id
              AND session.status IN ('error', 'interrupted', 'stopped')
          )
        )
      )
    ORDER BY chat.project_id, chat.position, chat.thread_id
    LIMIT ${MAX_CHATS}
  `;
  for (const chat of chats) {
    const role = roleOf(chat.threadId);
    if (role === null || room() <= 0) continue;
    let tasks = yield* listRunningBackgroundTasks(sql, {
      threadId: chat.threadId,
      freshSince,
      limit: room(),
    });
    if (tasks.length === 0 && liveSet.has(chat.threadId)) {
      // The provider still runs a task that has gone quiet: name it from
      // its start report, or list the chat without a name.
      tasks = yield* listRunningBackgroundTasks(sql, {
        threadId: chat.threadId,
        freshSince: DateTime.formatIso(DateTime.makeUnsafe(nowMs - LIVE_TASK_LOOKBACK_MS)),
        limit: room(),
      });
      if (tasks.length === 0) tasks = [{ taskId: "", startedAt: "", detail: null }];
    }
    for (const task of tasks) {
      const startedMs = Date.parse(task.startedAt);
      const label = task.detail ? oneLine(task.detail, LABEL_MAX) : "";
      entries.push({
        threadId: ThreadId.make(chat.threadId),
        role,
        projectId: ProjectId.make(chat.projectId),
        itemId: VibeItemId.make(chat.itemId),
        itemTitle: oneLine(chat.title, TITLE_MAX),
        kind: "background-task",
        label: label || "Background task",
        startedAt: Number.isFinite(startedMs)
          ? DateTime.formatIso(DateTime.makeUnsafe(startedMs))
          : null,
      });
    }
  }

  if (room() <= 0) return entries;
  const sessions = yield* sql<ChatRow & { readonly snapshot: string; readonly leftover: number }>`
    SELECT session.thread_id AS "threadId", item.item_id AS "itemId",
      item.project_id AS "projectId", substr(item.title, 1, 400) AS "title",
      substr(session.snapshot, 1, 65536) AS snapshot,
      -- A null worker or advisor id never matches, so its session is leftover.
      CASE WHEN session.thread_id = item.worker_thread_id
        OR session.thread_id = item.advisor_thread_id
        OR EXISTS (
          SELECT 1 FROM vibe_reviews AS review
          WHERE review.review_id = item.active_review_id AND review.item_id = item.item_id
            AND review.reviewer_thread_id = session.thread_id AND review.status = 'running'
        )
      THEN 0 ELSE 1 END AS "leftover"
    FROM vibe_process_sessions AS session
    JOIN vibe_items AS item ON item.item_id = session.item_id
    WHERE session.settled = 0 AND session.stopping = 0
    ORDER BY "leftover", session.rowid
    LIMIT ${VIBE_MAX_RESTART_IMPACT_ENTRIES}
  `;
  for (const session of sessions) {
    const role = roleOf(session.threadId);
    if (role === null) continue;
    const members = Option.getOrElse(decodeSnapshot(session.snapshot), () => []);
    for (const member of members) {
      if (!member.detached) continue;
      if (room() <= 0) return entries;
      entries.push({
        threadId: ThreadId.make(session.threadId),
        role,
        projectId: ProjectId.make(session.projectId),
        itemId: VibeItemId.make(session.itemId),
        itemTitle: oneLine(session.title, TITLE_MAX),
        kind: "process",
        label: processLabel(member),
        pid: member.pid,
        startedAt: jobBirthIso(member.started),
        ...(session.leftover ? { leftover: true as const } : {}),
      });
    }
  }
  return entries;
});

/**
 * Whether an entry holds a pre-install wait: everything but a leftover
 * process. Leftovers are listed, but a wait never starts for, extends for,
 * notifies or notes them.
 */
export const holdsDrain = (entry: VibeRestartImpactEntry) => entry.leftover !== true;

/**
 * Characters the entries of one drain record may take, chat ids to notify
 * included. The record's column holds 65,536; the rest is its other fields.
 */
const MAX_ENTRIES_LENGTH = 60_000;

/**
 * One bounded list from the lists of several computers: work that holds a wait
 * first, then leftovers, each in the order given. Entries past the count or
 * size a drain record can store are dropped, leftovers before real work.
 */
export const mergeRestartImpact = (
  ...lists: ReadonlyArray<ReadonlyArray<VibeRestartImpactEntry>>
): ReadonlyArray<VibeRestartImpactEntry> => {
  const all = lists.flat();
  const kept: VibeRestartImpactEntry[] = [];
  let length = 0;
  for (const entry of [
    ...all.filter(holdsDrain),
    ...all.filter((candidate) => !holdsDrain(candidate)),
  ]) {
    if (kept.length === VIBE_MAX_RESTART_IMPACT_ENTRIES) break;
    length += JSON.stringify(entry).length + JSON.stringify(entry.threadId).length + 2;
    if (length > MAX_ENTRIES_LENGTH) break;
    kept.push(entry);
  }
  return kept;
};

/** Whole minutes from `startedAt` to `nowMs`, or null when the start is unknown. */
export const runningMinutes = (startedAt: string | null, nowMs: number) => {
  const started = startedAt === null ? Number.NaN : Date.parse(startedAt);
  return Number.isFinite(started) ? Math.max(0, Math.floor((nowMs - started) / 60_000)) : null;
};

/** One readable line per entry, for prompts, notes and logs. `computer` names another computer. */
export const describeRestartImpactEntry = (
  entry: VibeRestartImpactEntry,
  nowMs: number,
  computer?: string,
) => {
  const minutes = runningMinutes(entry.startedAt, nowMs);
  return `${entry.role} chat of "${entry.itemTitle}"${computer ? ` on ${computer}` : ""}: ${
    entry.kind === "background-task"
      ? "background task"
      : entry.leftover
        ? "possibly orphaned detached process"
        : "detached process"
  } ${entry.label}${minutes === null ? "" : `, running ${minutes} min`}`;
};

/** File in the state directory that install scripts print before they restart Solla. */
export const RESTART_IMPACT_FILE = "vibe-restart-impact.json";

/**
 * Writes the restart-impact list for install scripts, atomically. The file
 * holds the same fields as the deploy summary and stays in the host's own
 * state directory. Scripts must treat it as display data and never act on it.
 * `leftover: true` marks a possibly orphaned process that install scripts list
 * but leave out of the running-job count; the key is absent otherwise.
 */
export async function writeRestartImpactFile(
  stateDir: string,
  checkedAt: string,
  entries: ReadonlyArray<VibeRestartImpactEntry>,
) {
  const path = NodePath.join(stateDir, RESTART_IMPACT_FILE);
  const temporary = `${path}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  const body = JSON.stringify({
    version: 1,
    checkedAt,
    entries: entries.map((entry) => ({
      role: entry.role,
      itemTitle: entry.itemTitle,
      kind: entry.kind,
      label: entry.label,
      ...(entry.pid === undefined ? {} : { pid: entry.pid }),
      startedAt: entry.startedAt,
      ...(entry.leftover ? { leftover: true } : {}),
    })),
  });
  await NodeFSP.writeFile(temporary, body, { encoding: "utf8", mode: 0o600 });
  try {
    await NodeFSP.rename(temporary, path);
  } catch (error) {
    await NodeFSP.rm(temporary, { force: true });
    throw error;
  }
}
