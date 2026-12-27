// @effect-diagnostics nodeBuiltinImport:off - Per-launch OS ownership capabilities.
import * as NodeCrypto from "node:crypto";
import { darwinBoot, verifyDarwinRoot } from "./posixJobs.ts";
import type { LaunchPhase } from "./launchGate.ts";
import { checkoutIdentity, partialEvidence } from "./processEvidence.ts";
import type { DeployWorkerEvidence } from "./deployReconciliation.ts";
import * as NodePath from "node:path";
import {
  isVibeWorkerThreadId,
  isVibeReviewThreadId,
  isVibeAdvisorThreadId,
  isVibeDeployThreadId,
  ThreadId,
  type ProjectId,
  type VibeReleaseId,
  VIBE_MAX_NOTES_PER_ITEM,
} from "@t3tools/contracts";
import {
  getSharedRequestContext,
  publishSharedThreadObservation,
} from "../provider/sharedConversationRegistry.ts";
import { formatVibeChatInactiveDetail, formatVibeItemStatusLabel } from "@t3tools/shared/vibe";
import { vibeSessionCleanupLead } from "@t3tools/shared/vibeAttention";
import { Clock, DateTime, Duration, Effect, Semaphore, Schema, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  prepareProcessSession,
  currentSession,
  forgetProcessSession,
  ownedCommand,
  processHost,
  validToken,
  type JobProcess,
} from "./processHost.ts";
import { restartCutMessage } from "./restartCut.ts";
import { markPollChanged } from "../observability/routinePollSpans.ts";

interface Session {
  launcher: string | null;
  roots: string;
  token: string;
  epoch: string;
  thread_id: string;
  item_id: string | null;
  release_id: string | null;
  stopping: number;
  retiring: number;
  notice: string | null;
  evidence_count: number | null;
  snapshot: string;
  interrupted: string;
  worktree: string;
  started: number;
  checkout: string | null;
}

// A pooled host can outlive a chat. Only an outstanding request for this
// particular Builder is evidence of work.
export function hasActiveSharedBuilder(threadId: ThreadId) {
  return isVibeWorkerThreadId(threadId) && getSharedRequestContext(threadId) !== undefined;
}

export function trackedThread(id: string) {
  return (
    isVibeWorkerThreadId(id) ||
    isVibeAdvisorThreadId(id) ||
    isVibeReviewThreadId(id) ||
    isVibeDeployThreadId(id)
  );
}

// Per-turn adapters can retry a spawn after dispatch. Hold the token until
// the OS has returned a handle, including when the board pauses mid-spawn.
const spawning = new Set<string>();
export function spawnTurnProcess<A, E, R>(
  command: Parameters<typeof ownedCommand>[0],
  env: NodeJS.ProcessEnv,
  spawn: (launch: typeof command) => Effect.Effect<A, E, R>,
) {
  const thread = env.SOLLA_THREAD_ID ?? "";
  if (!trackedThread(thread)) return spawn(ownedCommand(command, env));
  return Effect.acquireUseRelease(
    Effect.suspend(() => {
      const token = currentSession(thread);
      if (!token || spawning.has(token))
        return Effect.fail(
          new VibeProcessError({ detail: "Inactive or busy Vibe process binding" }),
        );
      const launch = ownedCommand(command, env);
      spawning.add(token);
      return Effect.succeed({ token, launch });
    }),
    ({ launch }) => spawn(launch),
    ({ token }) =>
      Effect.sync(() => {
        spawning.delete(token);
      }),
  );
}

/** Bound process-host inspection, signaling, and filesystem probes so `exclusive` cannot wedge. */
export const VIBE_PROCESS_INSPECT_TIMEOUT_MS = 20_000;
export const VIBE_PROCESS_STOP_TIMEOUT_MS = 20_000;
export const VIBE_PROCESS_IO_TIMEOUT_MS = 10_000;

/** Failure of a Vibe process binding, admission or recovery step. */
export class VibeProcessError extends Schema.TaggedErrorClass<VibeProcessError>()(
  "VibeProcessError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

const SQLITE_BUSY_RETRY_DELAYS_MS = [25, 50, 100, 200] as const;

export function isTransientSqliteLockError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const message =
      current instanceof Error
        ? current.message
        : typeof (current as { message?: unknown }).message === "string"
          ? (current as { message: string }).message
          : "";
    if (/database is locked|database table is locked|SQLITE_BUSY/i.test(message)) {
      return true;
    }
    const next = (current as { reason?: unknown }).reason ?? (current as { cause?: unknown }).cause;
    current = next;
  }
  return false;
}

const retryTransientSqliteLock = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    for (let attempt = 0; ; attempt += 1) {
      const outcome = yield* Effect.result(effect);
      if (outcome._tag === "Success") return outcome.success;
      const delayMs = SQLITE_BUSY_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || !isTransientSqliteLockError(outcome.failure)) {
        return yield* Effect.fail(outcome.failure);
      }
      yield* Effect.sleep(Duration.millis(delayMs));
    }
  });

/**
 * A Vibe chat asked for a turn while the board has no work for it. Retrying
 * cannot help: only a board change (Retry, the next round) makes it active.
 */
export class VibeInactiveOwnerError extends Schema.TaggedErrorClass<VibeInactiveOwnerError>()(
  "VibeInactiveOwnerError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

/** Board state that explains why a Vibe chat has no owner. */
export interface InactiveVibeChatState {
  readonly status: string;
  readonly workerThreadId: string | null;
  readonly advisorThreadId: string | null;
  readonly reviewStatus: string | null;
  /** The item goes back to review when it is picked up, without its Builder. */
  readonly reviewNext?: boolean;
}

/** Says why a Vibe chat cannot start a turn now and what the person can do. */
export function describeInactiveVibeChat(
  thread: string,
  item: InactiveVibeChatState | undefined,
): string {
  if (isVibeDeployThreadId(thread))
    return formatVibeChatInactiveDetail("ended", "The deploy it ran is no longer running.");
  if (!item) return formatVibeChatInactiveDetail("ended", "Its item is no longer on the board.");
  const builder = isVibeWorkerThreadId(thread);
  const reviewer = isVibeReviewThreadId(thread);
  if (builder && item.workerThreadId !== null && item.workerThreadId !== thread)
    return formatVibeChatInactiveDetail("ended", "The item continues in a newer Builder chat.");
  if (item.status === "done") return formatVibeChatInactiveDetail("ended", "The item is finished.");
  if (item.status === "needs-you")
    return formatVibeChatInactiveDetail(
      "retry",
      reviewer
        ? "Its review round is no longer running. Retry the item to continue."
        : "Retry the item to continue.",
    );
  if (reviewer) {
    if (item.status === "reviewing" && item.reviewStatus === "running")
      return formatVibeChatInactiveDetail("ended", "The current review runs in another chat.");
    if (item.status === "reviewing")
      return formatVibeChatInactiveDetail(
        "wait",
        "The current review round is not running. The board sends its next prompt here.",
      );
    if (item.reviewNext && (item.status === "working" || item.status === "queued"))
      return formatVibeChatInactiveDetail(
        "wait",
        "This item's review was cancelled. A new round starts when the board picks the item up, unless the work or instructions changed.",
      );
    if (item.status === "working" || item.status === "queued")
      return formatVibeChatInactiveDetail(
        "wait",
        "The item is back with its Builder. The next review round starts here after it hands in.",
      );
  }
  if (builder && item.status === "queued")
    return formatVibeChatInactiveDetail(
      "wait",
      "The item is queued behind other board work. It starts when the board picks it up.",
    );
  if (
    isVibeAdvisorThreadId(thread) &&
    (item.status === "working" || item.status === "reviewing") &&
    item.advisorThreadId !== thread
  )
    return formatVibeChatInactiveDetail(
      "wait",
      "The board has not asked this Advisor for anything yet.",
    );
  return formatVibeChatInactiveDetail(
    "wait",
    `The item is ${formatVibeItemStatusLabel(item.status).toLowerCase()}. The board sends this chat its next prompt when it needs it.`,
  );
}

const encodeEvidence = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ path: Schema.String, size: Schema.Number, tail: Schema.String })),
  ),
);
const decodeStringArrayJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

function role(id: string) {
  return isVibeReviewThreadId(id)
    ? "Reviewer"
    : isVibeAdvisorThreadId(id)
      ? "Advisor"
      : isVibeDeployThreadId(id)
        ? "Deploy"
        : "Builder";
}

export const decodeSnapshot = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        pid: Schema.Int,
        started: Schema.String,
        executable: Schema.String,
        group: Schema.Int,
        session: Schema.optionalKey(Schema.Int),
        darwinId: Schema.optionalKey(Schema.String),
        detached: Schema.optionalKey(Schema.Boolean),
      }),
    ).check(Schema.isMaxLength(128)),
  ),
);

function boundedSnapshot(processes: readonly JobProcess[]) {
  let count = Math.min(128, processes.length);
  let encoded = JSON.stringify(processes.slice(0, count));
  while (encoded.length > 65536) {
    count = Math.floor(count / 2);
    encoded = JSON.stringify(processes.slice(0, count));
  }
  return encoded;
}

// inspect returns only freshly verified job members. An exec or setsid
// changes the signal target but not the process birth. Never signal the old
// snapshot: host.stop validates the new full identity again before acting.
function observe(row: Session, members: readonly JobProcess[]) {
  const previous = Option.getOrElse(decodeSnapshot(row.snapshot), () => []);
  const history =
    row.interrupted === "[]" ? [] : Option.getOrElse(decodeSnapshot(row.interrupted), () => []);
  const births = new Map([...history, ...previous].map((p) => [p.pid, p.started]));
  const live = members.filter((p) => !births.has(p.pid) || births.get(p.pid) === p.started);
  const liveIds = new Set(live.map((p) => p.pid));
  const interrupted = new Map(history.filter((p) => !liveIds.has(p.pid)).map((p) => [p.pid, p]));
  for (const p of previous) {
    if (!liveIds.has(p.pid)) interrupted.set(p.pid, p);
  }
  return { live, snapshot: boundedSnapshot(live), interrupted: [...interrupted.values()] };
}

/**
 * A short label for a job member: its executable name when that is a plain
 * word, otherwise only the PID. Paths and arguments never leave the host log.
 */
export function processLabel(p: Pick<JobProcess, "pid" | "executable">) {
  const name = NodePath.win32.basename(NodePath.posix.basename(p.executable));
  return /^[A-Za-z][A-Za-z0-9_-]{0,19}(?:\.exe)?$/iu.test(name)
    ? name + " (" + p.pid + ")"
    : String(p.pid);
}

export const VIBE_CONSECUTIVE_INTERRUPT_STALL_THRESHOLD = 3;

/** Tells a Reviewer whose question outlived its round what the answer can still do. */
export const closedReviewReplyNote = (round: number) =>
  [
    `Review round ${round} is closed and its grades stand. The item moved on without waiting for your question, and another chat takes any later round.`,
    "Use the answer only to finish this conversation. Do not submit a review, and do not edit, commit or delete project files. Reply briefly, then end with AGENT_STOP on its own line.",
  ].join("\n");

function summary(live: readonly JobProcess[]) {
  return (
    live.slice(0, 16).map(processLabel).join(", ") +
    (live.length > 16 ? " and " + (live.length - 16) + " more" : "")
  );
}

// SQL owns the stop intent and restart receipt. OS enumeration and signaling
// always run outside the transaction, including when a provider is hung.
export function makeProcessRegistry(sql: SqlClient, epoch: string, host = processHost) {
  const lock = Semaphore.makeUnsafe(1);
  const exclusive = Semaphore.withPermits(lock, 1);
  let nextSample = 0;
  const launching = new Set<string>();
  let cursor = 0;
  // A role is the stable prefix before the first colon, independent of
  // item ID or review round. Keep a separate budget for each pending role
  // and a shared history budget for acknowledged and retired sessions.
  const roleKey = sql`substr(thread_id,1,instr(thread_id,':'))`;
  const receiptLimit = 8;
  const prune = (owner: Pick<Session, "item_id" | "release_id">) => sql`
    DELETE FROM vibe_process_sessions WHERE rowid IN (
      SELECT id FROM (
        SELECT rowid AS id, row_number() OVER (
          PARTITION BY CASE WHEN delivered=0 AND retiring=0 THEN ${roleKey} END
          ORDER BY rowid DESC
        ) AS position
        FROM vibe_process_sessions WHERE settled=1
          AND (item_id=${owner.item_id} OR release_id=${owner.release_id})
      ) WHERE position>${receiptLimit}
    )
  `;
  const reconcile = Effect.fn("VibeProcess.reconcile")(function* (target?: {
    item_id: string | null;
    release_id: string | null;
  }) {
    const changedProjects = new Set<ProjectId>();
    let stalledAny = false;
    const now = yield* Clock.currentTimeMillis;
    const sample = !target && now >= nextSample;
    const due = target
      ? sql`(item_id=${target.item_id} OR release_id=${target.release_id}) AND (stopping=1 OR epoch<>${epoch})`
      : sql`rowid>${cursor} AND (stopping=1 OR (epoch<>${epoch} AND notice IS NULL) OR ${sample ? 1 : 0}=1 OR EXISTS (SELECT 1 FROM vibe_resource_leases l WHERE l.process_token=vibe_process_sessions.token AND l.state='held'))`;
    const rows = yield* sql<Session & { rowid: number }>`
      SELECT rowid, token, thread_id, item_id, release_id, epoch, stopping, retiring, notice,
        substr(roots,1,1400) AS roots, substr(launcher,1,40) AS launcher,
        CASE WHEN length(evidence)<=65536 THEN
          CASE WHEN json_valid(evidence) THEN json_array_length(evidence) END
        END AS evidence_count,
        worktree, started, checkout, substr(snapshot,1,65536) AS snapshot,
        substr(interrupted,1,65536) AS interrupted
      FROM vibe_process_sessions WHERE settled=0 AND (${due})
      ORDER BY rowid LIMIT 256
    `;
    if (!target) cursor = rows.length === 256 ? (rows.at(-1)?.rowid ?? 0) : 0;
    if (!rows.length) return { changedProjects, stalledAny };
    const valid = rows.filter((r) => validToken(r.token));
    if (target && (valid.length !== rows.length || rows.length === 256))
      return yield* new VibeProcessError({ detail: "Cannot verify all Vibe jobs" });
    // Close admission before inspecting. A spawn already in flight needs
    // another sample even if it completes during this inspection.
    const starting = new Set<string>();
    for (const row of valid) {
      if (!row.stopping) continue;
      if (launching.has(row.token) || spawning.has(row.token)) starting.add(row.token);
      if (!launching.has(row.token)) forgetProcessSession(row.thread_id, row.token);
    }
    const results = yield* Effect.tryPromise(() => host.inspect(valid)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(VIBE_PROCESS_INSPECT_TIMEOUT_MS),
        orElse: () =>
          Effect.fail(new VibeProcessError({ detail: "Timed out inspecting Vibe jobs" })),
      }),
    );
    if (sample && !cursor) nextSample = now + 15000;
    for (const row of valid) {
      const token = row.token;
      const { live, snapshot, interrupted } = observe(row, results.get(token) ?? []);
      if (!live.length && (starting.has(token) || launching.has(token))) continue;
      if (!row.stopping && row.epoch === epoch) {
        // Advance ancestry through observed intermediaries before they exit.
        // Retain recent roots across short exec gaps without imposing a
        // lifetime cap on the number of turns in a retained CLI session.
        let roots = row.roots;
        if (roots) {
          const previous = roots.slice(37).split(",");
          const births = live.flatMap((p) => (p.darwinId ? [p.darwinId] : []));
          const anchors = new Set([...previous.slice(-16), ...births]);
          if (anchors.size <= 48) roots = roots.slice(0, 37) + [...anchors].join(",");
        }
        // A wrapper may exit before assignment (for example Add-Type
        // failed). Only a completed inspection can release its reservation.
        const launcher =
          row.launcher && live.some((p) => p.pid + ":" + p.started === row.launcher)
            ? row.launcher
            : null;
        if (snapshot !== row.snapshot || roots !== row.roots || launcher !== row.launcher)
          yield* sql`UPDATE vibe_process_sessions SET snapshot=${snapshot}, roots=${roots},launcher=${launcher} WHERE token=${token}`;
        if (live.length > 0) {
          // A supervised command may be silent for longer than the shared
          // monitor's idle deadline. Report only freshly inspected members.
          const child = live[0]!;
          if (!row.retiring && isVibeWorkerThreadId(row.thread_id)) {
            publishSharedThreadObservation(ThreadId.make(row.thread_id), {
              kind: "process.alive",
              processId: token,
              label: processLabel(child),
              pid: child.pid,
            });
          }
          yield* sql`UPDATE vibe_resource_leases SET process_observed=1 WHERE process_token=${token} AND state='held' AND process_observed=0`;
        }
        continue;
      }
      const evidence =
        row.notice === null && !row.retiring
          ? yield* Effect.promise(() =>
              partialEvidence(row.worktree, row.checkout, row.started),
            ).pipe(
              Effect.timeoutOption(Duration.millis(VIBE_PROCESS_IO_TIMEOUT_MS)),
              Effect.map(Option.getOrElse(() => [])),
            )
          : [];
      const evidenceCount = row.evidence_count ?? evidence.length;
      const note =
        vibeSessionCleanupLead(role(row.thread_id), Boolean(row.retiring)) +
        " " +
        (interrupted.length
          ? "Interrupted jobs last observed as " + summary(interrupted) + ". "
          : "") +
        (live.length
          ? (row.stopping ? "Stopping owned processes " : "Surviving processes ") +
            summary(live) +
            ". "
          : "No surviving processes. ") +
        "Partial logs and reports are evidence only. No pass or failure was inferred." +
        (evidenceCount ? " Saved " + evidenceCount + " partial file(s) in Vibe storage." : "");
      const settled = live.length === 0;
      if (!row.stopping && !settled && row.notice !== null && snapshot === row.snapshot) continue;
      yield* markPollChanged;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (!row.retiring && row.notice !== note) {
            const created = DateTime.formatIso(yield* DateTime.now);
            const outcomeKey = `${role(row.thread_id)}|interrupted|${live.length > 0 ? "surviving" : "none"}|${interrupted.length > 0 ? "jobs" : "no-jobs"}`;
            const isZeroProgressInterrupt =
              row.notice === null && !isVibeDeployThreadId(row.thread_id);
            const items = yield* sql<{ item_id: string; project_id: string }>`
              SELECT item_id, project_id FROM vibe_items WHERE item_id=${row.item_id}
              OR item_id IN (
                SELECT value FROM vibe_releases, json_each(
                  CASE WHEN length(item_ids_json)<=65536 THEN CASE WHEN json_valid(item_ids_json) THEN item_ids_json END END
                ) WHERE release_id=${row.release_id} AND type='text' LIMIT 512
              )
            `;
            for (const item of items) {
              changedProjects.add(item.project_id as ProjectId);
              const noteId = NodeCrypto.createHash("sha256")
                .update(token)
                .update(item.item_id)
                .digest("hex");
              if (row.notice !== null) {
                // Keep the original timestamp and never resurrect a note
                // that aged out of the item's bounded history. Match either
                // the token's own note_id or a rolled-up note whose latest
                // occurrence came from this token, preserving `(N times)` and
                // keeping `interrupt_key` aligned with the settled outcome.
                const [existingNote] = yield* sql<{
                  note_id: string;
                  repeat_count: number | null;
                  last_token: string | null;
                }>`
                  SELECT note_id, repeat_count, last_token
                  FROM vibe_item_notes
                  WHERE item_id=${item.item_id} AND kind='system'
                    AND (note_id=${noteId} OR last_token=${token})
                  ORDER BY CASE WHEN last_token=${token} THEN 0 ELSE 1 END, created_at DESC, rowid DESC
                  LIMIT 1
                `;
                if (existingNote) {
                  const repeatCount = existingNote.repeat_count ?? 1;
                  const isSupersededRollupMember =
                    repeatCount > 1 &&
                    existingNote.last_token !== null &&
                    existingNote.last_token !== token;
                  if (!isSupersededRollupMember) {
                    const updatedText = repeatCount > 1 ? `${note} (${repeatCount} times)` : note;
                    yield* sql`
                      UPDATE vibe_item_notes
                      SET text=${updatedText},
                          interrupt_key=${outcomeKey}
                      WHERE note_id=${existingNote.note_id} AND item_id=${item.item_id} AND kind='system'
                    `;
                  }
                }
                continue;
              }
              // The scheduler can insert a Needs you note between the original
              // interruption and cleanup of another token for the same attempt.
              // A new pickup, worker, or progress marker starts a new incident.
              if (isVibeWorkerThreadId(row.thread_id) && settled) {
                const [prior] = yield* sql<{ note_id: string }>`
                  SELECT n.note_id FROM vibe_items i
                  JOIN vibe_item_notes n ON n.item_id=i.item_id
                  JOIN vibe_process_sessions s ON s.token=n.last_token
                  WHERE i.item_id=${item.item_id} AND i.status='needs-you'
                    AND i.attention_kind IN ('turn-failed','stopped')
                    AND i.worker_thread_id=${row.thread_id} AND s.thread_id=i.worker_thread_id
                    AND n.kind='system' AND n.interrupt_key=${outcomeKey}
                    AND n.created_at>=coalesce(i.last_worker_activity_at,i.attention_at)
                    AND n.created_at>=coalesce(i.prompt_dispatched_at,'')
                    AND NOT EXISTS (SELECT 1 FROM vibe_item_notes p WHERE p.item_id=i.item_id
                      AND p.kind='progress' AND p.rowid>n.rowid)
                  LIMIT 1
                `;
                if (prior) continue;
              }
              const [latestNote] = yield* sql<{
                note_id: string;
                kind: string;
                created_at: string;
                interrupt_key: string | null;
                repeat_count: number | null;
                first_created_at: string | null;
                recent_timestamps_json: string | null;
              }>`
                SELECT note_id, kind, created_at, interrupt_key, repeat_count, first_created_at, recent_timestamps_json
                FROM vibe_item_notes
                WHERE item_id=${item.item_id}
                ORDER BY created_at DESC, rowid DESC
                LIMIT 1
              `;
              if (
                latestNote &&
                latestNote.kind === "system" &&
                latestNote.interrupt_key === outcomeKey
              ) {
                const nextCount = (latestNote.repeat_count ?? 1) + 1;
                const firstAt = latestNote.first_created_at ?? latestNote.created_at;
                const decodedRecent = latestNote.recent_timestamps_json
                  ? Option.getOrUndefined(decodeStringArrayJson(latestNote.recent_timestamps_json))
                  : undefined;
                const parsed: Array<string> = decodedRecent ? [...decodedRecent] : [];
                if (parsed.length === 0) parsed.push(firstAt);
                parsed.push(created);
                const recent = parsed.slice(-10);
                const rolledNote = `${note} (${nextCount} times)`;
                yield* sql`
                  UPDATE vibe_item_notes
                  SET text=${rolledNote},
                      created_at=${created},
                      repeat_count=${nextCount},
                      first_created_at=${firstAt},
                      last_occurred_at=${created},
                      recent_timestamps_json=${encodeStringArrayJson(recent)},
                      last_token=${token}
                  WHERE note_id=${latestNote.note_id} AND item_id=${item.item_id}
                `;
              } else {
                const recent = encodeStringArrayJson([created]);
                yield* sql`
                  INSERT OR IGNORE INTO vibe_item_notes(
                    note_id,item_id,kind,text,created_at,detail_only,
                    repeat_count,first_created_at,last_occurred_at,recent_timestamps_json,interrupt_key,last_token
                  )
                  VALUES (
                    ${noteId},${item.item_id},'system',${note},${created},0,
                    1,${created},${created},${recent},${outcomeKey},${token}
                  )
                `;
                yield* sql`
                  DELETE FROM vibe_item_notes WHERE item_id=${item.item_id} AND note_id NOT IN (
                    SELECT note_id FROM vibe_item_notes WHERE item_id=${item.item_id}
                    ORDER BY created_at DESC,rowid DESC LIMIT ${VIBE_MAX_NOTES_PER_ITEM}
                  )
                `;
              }
              if (isZeroProgressInterrupt) {
                const [stateRow] = yield* sql<{
                  status: string;
                  worker_thread_id: string | null;
                  advisor_thread_id: string | null;
                  active_review_id: string | null;
                  consecutive_interrupt_count: number;
                }>`
                  SELECT status, worker_thread_id, advisor_thread_id, active_review_id, consecutive_interrupt_count
                  FROM vibe_items WHERE item_id=${item.item_id}
                `;
                if (stateRow) {
                  let isActiveOwner = false;
                  if (stateRow.status === "working") {
                    isActiveOwner =
                      (isVibeWorkerThreadId(row.thread_id) &&
                        stateRow.worker_thread_id === row.thread_id) ||
                      (isVibeAdvisorThreadId(row.thread_id) &&
                        stateRow.advisor_thread_id === row.thread_id);
                  } else if (
                    stateRow.status === "reviewing" &&
                    isVibeReviewThreadId(row.thread_id) &&
                    stateRow.active_review_id !== null
                  ) {
                    const [activeReview] = yield* sql<{
                      reviewer_thread_id: string;
                      status: string;
                    }>`
                      SELECT reviewer_thread_id, status
                      FROM vibe_reviews
                      WHERE review_id=${stateRow.active_review_id}
                    `;
                    isActiveOwner =
                      activeReview?.status === "running" &&
                      activeReview.reviewer_thread_id === row.thread_id;
                  }
                  if (!isActiveOwner || hasActiveSharedBuilder(ThreadId.make(row.thread_id))) {
                    continue;
                  }
                  const nextInterrupts = (stateRow.consecutive_interrupt_count ?? 0) + 1;
                  const shouldStall =
                    live.length === 0 &&
                    nextInterrupts >= VIBE_CONSECUTIVE_INTERRUPT_STALL_THRESHOLD;
                  if (shouldStall) {
                    const roleLabel = role(row.thread_id);
                    const attempts = `${roleLabel} interrupted ${nextInterrupts} consecutive times with no progress.`;
                    const cutByRestart = row.epoch !== epoch;
                    const stallMessage = cutByRestart
                      ? `${restartCutMessage(stateRow.status === "reviewing" ? "reviewer" : isVibeAdvisorThreadId(row.thread_id) ? "advisor" : "builder")} ${attempts}`
                      : `${attempts} Inspect the latest logs or click Retry to continue.`;
                    if (stateRow.status === "reviewing" && stateRow.active_review_id !== null) {
                      yield* sql`
                        UPDATE vibe_reviews
                        SET status='invalid', completed_at=${created}
                        WHERE review_id=${stateRow.active_review_id} AND status='running'
                      `;
                    }
                    yield* sql`
                      UPDATE vibe_items
                      SET status='needs-you',
                          active_review_id=${stateRow.status === "reviewing" ? null : stateRow.active_review_id},
                          worker_activity_state='stalled',
                          last_worker_activity_at=${created},
                          consecutive_interrupt_count=${nextInterrupts},
                          attention_kind='turn-failed',
                          attention_message=${stallMessage},
                          attention_at=${created},
                          restart_cut_at=${cutByRestart ? created : null},
                          updated_at=${created}
                      WHERE item_id=${item.item_id}
                    `;
                    stalledAny = true;
                  } else {
                    yield* sql`
                      UPDATE vibe_items
                      SET worker_activity_state='retrying',
                          last_worker_activity_at=${created},
                          consecutive_interrupt_count=${nextInterrupts}
                      WHERE item_id=${item.item_id}
                    `;
                  }
                }
              }
            }
          }
          yield* sql`
            UPDATE vibe_process_sessions SET evidence=coalesce(evidence,${encodeEvidence(evidence)}),
              notice=${note}, snapshot=${snapshot}, interrupted=${boundedSnapshot(interrupted)},
              settled=${settled ? 1 : 0} WHERE token=${token}
          `;
          if (settled) yield* prune(row);
        }),
      );
      if (settled) {
        publishSharedThreadObservation(ThreadId.make(row.thread_id), {
          kind: "process.exited",
          processId: token,
          label: role(row.thread_id),
          exitCode: interrupted.length > 0 ? 1 : 0,
        });
      } else if (live.length > 0) {
        publishSharedThreadObservation(ThreadId.make(row.thread_id), {
          kind: "process.alive",
          processId: token,
          label: live[0] ? processLabel(live[0]) : role(row.thread_id),
          pid: live[0]?.pid,
        });
      }
      if (row.stopping && live.length) {
        yield* Effect.tryPromise(() => host.stop(row, live)).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(VIBE_PROCESS_STOP_TIMEOUT_MS),
            orElse: () =>
              Effect.fail(new VibeProcessError({ detail: "Timed out stopping Vibe jobs" })),
          }),
          Effect.catch(() => Effect.logWarning("Vibe job stop failed, retrying")),
        );
      }
      if (settled) forgetProcessSession(row.thread_id, token);
    }
    return { changedProjects, stalledAny };
  });
  const sweep = exclusive(reconcile()).pipe(
    Effect.catchCause(() =>
      Effect.logWarning("Could not reconcile Vibe process ownership. Will retry.").pipe(
        Effect.as({ changedProjects: new Set<ProjectId>(), stalledAny: false }),
      ),
    ),
  );

  // A Reviewer the item moved on from may still finish the conversation its open
  // question started. It owns no part of the item, so it gets no checkout.
  const owner = Effect.fn("VibeProcess.owner")(function* (thread: string) {
    const [entry] = yield* sql<{
      item_id: string | null;
      release_id: string | null;
      worktree: string | null;
      dedicated: number;
      closed_round: number | null;
    }>`
      SELECT i.item_id, NULL AS release_id, i.worktree_path AS worktree,
        i.workspace_kind='worktree' AS dedicated, NULL AS closed_round
      FROM vibe_items i
      WHERE i.item_id=${thread.split(":")[1] ?? ""}
        AND (i.status IN ('working','reviewing') OR (
          i.status='needs-you' AND i.worker_thread_id=${thread}
          AND i.attention_kind IN ('usage-limit','turn-failed','no-submit','dispatch-failed','stopped','owner-question','review-cap','scheduler-timeout','merge-blocked')
        ))
        AND (i.worker_thread_id=${thread} OR i.advisor_thread_id=${thread} OR EXISTS(
          SELECT 1 FROM vibe_reviews r WHERE r.review_id=i.active_review_id
            AND r.item_id=i.item_id AND r.reviewer_thread_id=${thread} AND r.status='running'
        ))
      UNION ALL
      SELECT NULL, release_id, workspace_root, 0, NULL FROM vibe_releases
      WHERE deploy_thread_id=${thread} AND deploy_status='running'
      UNION ALL
      SELECT r.item_id, NULL, NULL, 0, r.round FROM vibe_reviews r
      JOIN vibe_items i ON i.item_id=r.item_id
      WHERE r.reviewer_thread_id=${thread} AND r.question_left_open_at IS NOT NULL
        AND NOT (r.status='running' AND i.active_review_id IS r.review_id)
      LIMIT 1
    `;
    return entry;
  });
  // Refuses a chat the board has no work for, with the reason and remedy. A
  // failed read keeps the plain refusal rather than guessing at a reason.
  const refuseInactive = Effect.fn("VibeProcess.refuseInactive")(function* (thread: string) {
    const itemId = isVibeDeployThreadId(thread) ? "" : (thread.split(":")[1] ?? "");
    const rows = itemId
      ? yield* sql<{
          status: string;
          worker_thread_id: string | null;
          advisor_thread_id: string | null;
          review_status: string | null;
          review_next: number;
        }>`
          SELECT i.status, i.worker_thread_id, i.advisor_thread_id,
            r.status AS review_status,
            (i.submitted_at IS NOT NULL AND i.resume_review_id IS NOT NULL) AS review_next
          FROM vibe_items i
          LEFT JOIN vibe_reviews r ON r.review_id=i.active_review_id AND r.item_id=i.item_id
          WHERE i.item_id=${itemId} LIMIT 1
        `.pipe(Effect.orElseSucceed(() => null))
      : [];
    if (rows === null) return yield* new VibeProcessError({ detail: "Inactive Vibe owner" });
    const row = rows[0];
    return yield* new VibeInactiveOwnerError({
      detail: describeInactiveVibeChat(
        thread,
        row && {
          status: row.status,
          workerThreadId: row.worker_thread_id,
          advisorThreadId: row.advisor_thread_id,
          reviewStatus: row.review_status,
          reviewNext: row.review_next === 1,
        },
      ),
    });
  });
  const stop = Effect.fn("VibeProcess.stop")(function* (thread: string) {
    if (!trackedThread(thread)) return;
    // The startup reaper also calls stopSession to clear a stale binding.
    // Only the board can retire a previous server's surviving jobs.
    yield* sql`UPDATE vibe_process_sessions SET stopping=1 WHERE thread_id=${thread} AND epoch=${epoch} AND settled=0 AND stopping=0`;
  });
  // The launcher's registration and final admission serialize with scans.
  // The board can still commit a pause at any time. Check its stop bit in
  // the same statement that authorizes the next step.
  const admit = Effect.fn("VibeProcess.admit")(function* (
    thread: string,
    token: string,
    phase: LaunchPhase,
    pid: number,
    birth: string,
  ) {
    const identity = pid + ":" + birth;
    if (
      phase === "darwin" &&
      !(yield* Effect.tryPromise(() => verifyDarwinRoot(pid, birth)).pipe(
        Effect.timeoutOption(Duration.millis(VIBE_PROCESS_IO_TIMEOUT_MS)),
        Effect.map(Option.getOrElse(() => false)),
      ))
    )
      return false;
    const boot =
      phase === "darwin"
        ? yield* Effect.tryPromise(darwinBoot).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(VIBE_PROCESS_IO_TIMEOUT_MS),
              orElse: () =>
                Effect.fail(
                  new VibeProcessError({ detail: "Timed out reading Darwin boot identity" }),
                ),
            }),
          )
        : "";
    return yield* exclusive(
      Effect.gen(function* () {
        if (currentSession(thread) !== token) return false;
        const active = sql`token=${token} AND thread_id=${thread} AND epoch=${epoch} AND settled=0 AND stopping=0`;
        if (phase === "darwin") {
          const rows = yield* sql`
            UPDATE vibe_process_sessions SET roots=CASE WHEN roots='' THEN ${boot + ":" + birth}
              ELSE roots || ${"," + birth} END
            WHERE ${active} AND length(roots)-length(replace(roots,',',''))<63
            RETURNING token`;
          return rows.length === 1;
        }
        const rows =
          phase === "pending"
            ? yield* sql`UPDATE vibe_process_sessions SET launcher=${identity}
            WHERE ${active} AND launcher IS NULL RETURNING token`
            : yield* sql`UPDATE vibe_process_sessions SET launcher=NULL
            WHERE ${active} AND launcher=${identity} RETURNING token`;
        if (phase !== "pending" || rows.length) return rows.length === 1;
        // A wrapper can die during initialization. On contention alone,
        // recheck that exact reservation instead of waiting for a sweep.
        const [prior] = yield* sql<{ launcher: string }>`
          SELECT launcher FROM vibe_process_sessions WHERE ${active} AND launcher IS NOT NULL`;
        if (!prior || prior.launcher === identity) return false;
        const members = yield* Effect.tryPromise(() =>
          host.inspect([{ thread_id: thread, token, launcher: prior.launcher }]),
        ).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(VIBE_PROCESS_INSPECT_TIMEOUT_MS),
            orElse: () =>
              Effect.fail(new VibeProcessError({ detail: "Timed out checking Vibe launcher" })),
          }),
        );
        if (members.get(token)?.some((p) => p.pid + ":" + p.started === prior.launcher))
          return false;
        const claimed = yield* sql`
          UPDATE vibe_process_sessions SET launcher=${identity}
          WHERE ${active} AND launcher=${prior.launcher} RETURNING token`;
        return claimed.length === 1;
      }),
    );
  });
  const start = Effect.fn("VibeProcess.start")(function* (
    thread: string,
    cwd: string | undefined,
    reusesSession: Effect.Effect<boolean> = Effect.succeed(false),
  ) {
    if (!trackedThread(thread)) return;
    const reuse = yield* reusesSession;
    yield* exclusive(
      Effect.gen(function* () {
        // A per-turn adapter may keep its session across an access-mode
        // change. Keep its live CLI and future turns on the original token.
        const bound = currentSession(thread);
        if (reuse && bound) {
          const entry = yield* owner(thread);
          if (!entry) return yield* refuseInactive(thread);
          const [active] = yield* sql`
            SELECT 1 FROM vibe_process_sessions
            WHERE token=${bound} AND thread_id=${thread} AND epoch=${epoch}
              AND (item_id=${entry.item_id} OR release_id=${entry.release_id})
              AND stopping=0 AND settled=0
          `;
          if (active) return;
          return yield* new VibeProcessError({ detail: "Inactive Vibe process binding" });
        }
        const token = NodeCrypto.randomBytes(16).toString("hex");
        const started = yield* Clock.currentTimeMillis;
        const root =
          cwd && cwd.length <= 4096
            ? yield* Effect.promise(() => checkoutIdentity(cwd)).pipe(
                Effect.timeoutOption(Duration.millis(VIBE_PROCESS_IO_TIMEOUT_MS)),
                Effect.map(Option.getOrElse(() => null)),
              )
            : null;
        // Open the listener before mutating durable ownership. Publish the
        // binding only after commit, and close it if registration fails.
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const register = sql.withTransaction(
          Effect.gen(function* () {
            const entry = yield* owner(thread);
            if (!entry) return yield* refuseInactive(thread);
            const worktree = entry.worktree ?? cwd;
            if (!worktree || !NodePath.isAbsolute(worktree) || worktree.length > 4096)
              return yield* new VibeProcessError({ detail: "Invalid Vibe worktree" });
            const checkout = entry.dedicated && entry.worktree === cwd ? root : null;
            if (reuse) {
              // A board pause can retire the job without dropping the
              // adapter session. Never bypass an unfinished stop or orphan
              // a current-epoch binding if the in-memory token is missing.
              const [unresolved] = yield* sql`
                SELECT 1 FROM vibe_process_sessions WHERE thread_id=${thread}
                  AND settled=0 AND (epoch=${epoch} OR stopping=1) LIMIT 1
              `;
              if (unresolved)
                return yield* new VibeProcessError({ detail: "Unresolved Vibe process binding" });
            } else if (bound) {
              // A replacement retires this epoch's old jobs atomically.
              yield* stop(thread);
            }
            yield* sql`
              INSERT INTO vibe_process_sessions(token,epoch,thread_id,item_id,release_id,worktree,started,checkout)
              VALUES(${token},${epoch},${thread},${entry.item_id},${entry.release_id},${worktree},${started},${checkout})
            `;
          }),
        );
        yield* Effect.acquireUseRelease(
          Effect.tryPromise({
            try: async (signal) => {
              const prepared = await prepareProcessSession(thread, token, (phase, pid, birth) =>
                run(admit(thread, token, phase, pid, birth)),
              );
              if (signal.aborted) {
                prepared.close();
                throw new Error("Timed out opening Vibe launch gate");
              }
              return prepared;
            },
            catch: (cause) =>
              new VibeProcessError({
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(VIBE_PROCESS_IO_TIMEOUT_MS),
              orElse: () =>
                Effect.fail(new VibeProcessError({ detail: "Timed out opening Vibe launch gate" })),
            }),
          ),
          () => register,
          (prepared, exit) =>
            Effect.sync(() => {
              if (exit._tag === "Failure") return prepared.close();
              prepared.bind();
              if (!reuse) launching.add(token);
              publishSharedThreadObservation(ThreadId.make(thread), {
                kind: "process.started",
                processId: token,
                label: role(thread),
              });
            }),
        );
      }),
    );
  });
  const finishLaunch = (thread: string) =>
    Effect.sync(() => {
      const token = currentSession(thread);
      if (token) launching.delete(token);
    });
  const recovery = Effect.fn("VibeProcess.recovery")(function* (
    thread: string,
    turn?: { cwd: string | undefined },
  ) {
    if (!trackedThread(thread)) return;
    const entry = yield* owner(thread);
    if (!entry) return yield* refuseInactive(thread);
    const pending = yield* sql`
      SELECT 1 FROM vibe_process_sessions WHERE settled=0 AND (epoch<>${epoch} OR stopping=1)
        AND (item_id=${entry.item_id} OR release_id=${entry.release_id}) LIMIT 1
    `;
    if (pending.length) {
      yield* exclusive(reconcile(entry));
      if (!(yield* owner(thread))) return yield* refuseInactive(thread);
    }
    // A retained adapter can dispatch without going through startSession.
    if (turn) yield* start(thread, turn.cwd, Effect.succeed(true));
    // Interrupted checks belong to the item's current Reviewer, not this chat.
    if (entry.closed_round !== null)
      return { text: closedReviewReplyNote(entry.closed_round), acknowledge: Effect.void };
    // Filter before limiting: unrelated receipts must never crowd out
    // this role's reruns. Live warnings remain visible to every role.
    const prefix = thread.slice(0, thread.indexOf(":") + 1);
    const rows = yield* sql<{ token: string; notice: string; settled: number }>`
      SELECT token,notice,settled FROM vibe_process_sessions
      WHERE (item_id=${entry.item_id} OR release_id=${entry.release_id})
        AND retiring=0 AND notice IS NOT NULL
        AND (settled=0 OR (delivered=0 AND ${roleKey}=${prefix}))
        AND NOT EXISTS (SELECT 1 FROM vibe_reviews r WHERE r.question_left_open_at IS NOT NULL
          AND r.reviewer_thread_id=vibe_process_sessions.thread_id
          AND r.reviewer_thread_id<>${thread})
      ORDER BY settled,rowid DESC LIMIT ${receiptLimit}
    `;
    if (!rows.length) return;
    // A survivor warning is not a rerun receipt. Keep the interruption pending
    // until a dispatch after exit actually reaches the provider.
    const waiting = rows.some((row) => !row.settled);
    return {
      text: [
        ...rows.map((row) => row.notice),
        waiting
          ? "Reconcile with the live process and existing lock before retrying anything. Keep the original worktree, completed results and in-flight check. Do not duplicate live jobs. Wait for survivors to finish before rerunning any interrupted checks."
          : "Rerun interrupted checks that lack a complete result. Verify there is no live copy first.",
        "Preserve partial outputs and use fresh output paths. Verify external deploy state and existing approvals before any retry.",
      ].join("\n"),
      acknowledge: waiting
        ? Effect.void
        : sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE vibe_process_sessions SET delivered=1
                WHERE settled=1 AND token IN ${sql.in(rows.map((row) => row.token))}`;
              yield* prune(entry);
            }),
          ),
    };
  });
  const isActiveOwner = Effect.fn("VibeProcess.isActiveOwner")(function* (thread: string) {
    if (!trackedThread(thread)) return true;
    const entry = yield* owner(thread).pipe(Effect.orElseSucceed(() => undefined));
    return entry !== undefined;
  });

  const activateQueuedForUserResume = Effect.fn("VibeProcess.activateQueuedForUserResume")(
    function* (thread: string) {
      if (!isVibeWorkerThreadId(thread)) return false;
      const itemId = thread.split(":")[1] ?? "";
      if (!itemId) return false;
      const now = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* sql<{ item_id: string }>`
        UPDATE vibe_items
        SET status='working', attention_kind=NULL, attention_message=NULL, attention_at=NULL, updated_at=${now}
        WHERE item_id=${itemId}
          AND worker_thread_id=${thread}
          AND status='queued'
          -- A vetoed deploy-recovery hold stays parked until the owner escalates or reinstates it.
          AND (CASE WHEN json_valid(deploy_recovery_json) THEN json_extract(deploy_recovery_json, '$.holdVetoedAt') END) IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM vibe_pending_interrupts p WHERE p.project_id = vibe_items.project_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM vibe_items b
            WHERE b.project_id = vibe_items.project_id
              AND b.item_id <> vibe_items.item_id
              AND b.deploy_recovery_json IS NOT NULL
              AND b.merge_priority = 1
              AND b.status IN ('queued','working','reviewing','merging','needs-you')
          )
        RETURNING item_id
      `;
      return rows.length === 1;
    },
  );

  const isTokenPendingLaunch = (token: string) => launching.has(token) || spawning.has(token);

  /**
   * Inspect live OS processes for tracked deploy worker sessions matching
   * `(releaseId, deployThreadId)`. Always invokes `host.inspect` fresh rather
   * than trusting stored snapshots, and flags corrupt snapshots explicitly.
   */
  const inspectDeployWorkers = Effect.fn("VibeProcess.inspectDeployWorkers")(function* (input: {
    readonly projectId: ProjectId;
    readonly releaseId: VibeReleaseId;
    readonly deployThreadId: ThreadId;
    readonly deployedCommit: string | null;
  }) {
    const rows = yield* sql<Session>`
      SELECT token, thread_id, item_id, release_id, epoch, stopping, retiring, notice,
        substr(roots,1,1400) AS roots, substr(launcher,1,40) AS launcher,
        CASE WHEN length(evidence)<=65536 THEN
          CASE WHEN json_valid(evidence) THEN json_array_length(evidence) END
        END AS evidence_count,
        worktree, started, checkout, substr(snapshot,1,65536) AS snapshot,
        substr(interrupted,1,65536) AS interrupted, settled
      FROM vibe_process_sessions
      WHERE release_id = ${input.releaseId} AND thread_id = ${input.deployThreadId}
      ORDER BY rowid DESC
      LIMIT 32
    `;
    if (rows.length === 0) return [] as ReadonlyArray<DeployWorkerEvidence>;
    const valid = rows.filter((row) => validToken(row.token));
    const inspected =
      valid.length > 0
        ? yield* Effect.tryPromise(() => host.inspect(valid)).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(VIBE_PROCESS_INSPECT_TIMEOUT_MS),
              orElse: () =>
                Effect.fail(new VibeProcessError({ detail: "Timed out inspecting deploy jobs" })),
            }),
          )
        : new Map<string, readonly JobProcess[]>();

    return rows.map((row): DeployWorkerEvidence => {
      const snapshotDecoded = decodeSnapshot(row.snapshot);
      const interruptedDecoded =
        row.interrupted === "[]" ? Option.some([]) : decodeSnapshot(row.interrupted);
      const corrupt =
        !validToken(row.token) ||
        Option.isNone(snapshotDecoded) ||
        Option.isNone(interruptedDecoded);
      const members = inspected.get(row.token) ?? [];
      const observed = corrupt ? { live: [] as JobProcess[] } : observe(row, members);
      const rowSettled = (row as Session & { settled?: number }).settled;
      return {
        token: row.token,
        projectId: input.projectId,
        releaseId: (row.release_id ?? "") as VibeReleaseId,
        deployThreadId: row.thread_id as ThreadId,
        deployedCommit: input.deployedCommit ?? "",
        worktree: row.worktree,
        checkout: row.checkout,
        stopping: row.stopping !== 0 || row.retiring !== 0,
        settled: rowSettled !== undefined ? rowSettled !== 0 : false,
        corrupted: corrupt,
        livePids: observed.live.map((entry) => entry.pid),
      };
    });
  });

  /**
   * Checks whether any unsettled, non-stopping tracked job session for this
   * Vibe thread (or its item, for worker threads across brief reconnects)
   * currently has live OS processes still making progress.
   */
  const hasLiveProcesses = Effect.fn("VibeProcess.hasLiveProcesses")(function* (thread: string) {
    if (!trackedThread(thread)) return false;
    const itemId = isVibeDeployThreadId(thread) ? null : (thread.split(":")[1] ?? null);
    const rows = yield* sql<Session>`
      SELECT token, thread_id, item_id, release_id, epoch, stopping, retiring, notice,
        substr(roots,1,1400) AS roots, substr(launcher,1,40) AS launcher,
        CASE WHEN length(evidence)<=65536 THEN
          CASE WHEN json_valid(evidence) THEN json_array_length(evidence) END
        END AS evidence_count,
        worktree, started, checkout, substr(snapshot,1,65536) AS snapshot,
        substr(interrupted,1,65536) AS interrupted
      FROM vibe_process_sessions
      WHERE settled=0 AND stopping=0 AND retiring=0
        AND (
          thread_id=${thread}
          ${itemId && isVibeWorkerThreadId(thread) ? sql`OR (item_id=${itemId} AND thread_id LIKE 'vibe-item:%')` : sql``}
        )
      ORDER BY rowid DESC
      LIMIT 16
    `;
    const valid = rows.filter((row) => validToken(row.token));
    if (valid.length === 0) return false;
    const inspected = yield* Effect.tryPromise(() => host.inspect(valid)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(VIBE_PROCESS_INSPECT_TIMEOUT_MS),
        orElse: () =>
          Effect.fail(new VibeProcessError({ detail: "Timed out inspecting Vibe jobs" })),
      }),
    );
    for (const row of valid) {
      const { live } = observe(row, inspected.get(row.token) ?? []);
      if (live.length > 0) return true;
    }
    return false;
  });

  return {
    epoch,
    start: (thread: string, cwd: string | undefined, reusesSession?: Effect.Effect<boolean>) =>
      retryTransientSqliteLock(start(thread, cwd, reusesSession)),
    finishLaunch,
    stop,
    sweep,
    recovery: (thread: string, turn?: { cwd: string | undefined }) =>
      retryTransientSqliteLock(recovery(thread, turn)),
    admit,
    isActiveOwner,
    isTokenPendingLaunch,
    inspectDeployWorkers,
    hasLiveProcesses,
    activateQueuedForUserResume,
  };
}
