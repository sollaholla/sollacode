import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { ThreadId, TurnId } from "@t3tools/contracts";
import { BACKGROUND_TASK_STALE_AFTER_MS } from "@t3tools/shared/backgroundTasks";
import {
  ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
  isActionApprovalResponseMessageId,
} from "@t3tools/shared/actionApproval";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { toPersistenceSqlError } from "../../../persistence/Errors.ts";
import {
  listOpenBackgroundTasksBefore,
  listRunningBackgroundTasks,
} from "../../../persistence/BackgroundTaskProjection.ts";
import {
  type ProjectionSnapshotQueryShape,
  type ProjectionProviderTurnForMessage,
} from "../../Services/ProjectionSnapshotQuery.ts";
import { interruptIsPersonStop } from "../../turnInterrupts.ts";
import {
  type ProjectionTurnInputRowSchema,
  TURN_PROVENANCE_TURN_LIMIT,
  TURN_PROVENANCE_APPROVAL_HOPS,
  TURN_PROVENANCE_FAMILY_HOPS,
  continuesEarlierWork,
  toPersistenceSqlOrDecodeError,
  type ProjectionWorkSender,
} from "./rowSchemas.ts";
import type { SnapshotPreparedQueries } from "./snapshotPreparedQueries.ts";
import type { ThreadPreparedQueries } from "./threadPreparedQueries.ts";

export function makeThreadTurnProvenanceQueries(deps: {
  readonly sql: SqlClient.SqlClient;
  readonly snapshotQueries: SnapshotPreparedQueries;
  readonly threadQueries: ThreadPreparedQueries;
}) {
  const { sql } = deps;
  const {
    getLatestTurnStartContextRow,
    getDeliveredMessageRows,
    getThreadTurnStartContextRow,
    getThreadProviderTurnForMessageRow,
    getThreadProviderTurnByIdRow,
  } = deps.snapshotQueries;
  const {
    getTurnTriggerRow,
    listTurnSpansUpTo,
    listTurnInputsUpTo,
    listWorkOriginCandidatesUpTo,
    getOldestScannedTurn,
    getRequestRaisedAt,
    listWorkSendersSince,
    getSideChatParentRow,
  } = deps.threadQueries;

  const listOpenBackgroundTasksBeforeQuery: NonNullable<
    ProjectionSnapshotQueryShape["listOpenBackgroundTasksBefore"]
  > = (input) =>
    listOpenBackgroundTasksBefore(sql, input).pipe(
      Effect.map((tasks) =>
        tasks.map((task) => ({ threadId: ThreadId.make(task.threadId), taskId: task.taskId })),
      ),
      Effect.mapError(
        toPersistenceSqlError("ProjectionSnapshotQuery.listOpenBackgroundTasksBefore:query"),
      ),
    );

  const listRunningBackgroundTasksQuery: NonNullable<
    ProjectionSnapshotQueryShape["listRunningBackgroundTasks"]
  > = (threadId, limit) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        listRunningBackgroundTasks(sql, {
          threadId,
          freshSince: DateTime.formatIso(
            DateTime.subtract(now, { milliseconds: BACKGROUND_TASK_STALE_AFTER_MS }),
          ),
          limit,
        }),
      ),
      Effect.mapError(
        toPersistenceSqlError("ProjectionSnapshotQuery.listRunningBackgroundTasks:query"),
      ),
    );

  const getThreadLatestTurnStartContext: NonNullable<
    ProjectionSnapshotQueryShape["getThreadLatestTurnStartContext"]
  > = (threadId) =>
    getLatestTurnStartContextRow({ threadId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadLatestTurnStartContext:query",
          "ProjectionSnapshotQuery.getThreadLatestTurnStartContext:decodeRow",
        ),
      ),
    );

  const getMessageDeliveryReceipt: NonNullable<
    ProjectionSnapshotQueryShape["getMessageDeliveryReceipt"]
  > = (threadId, messageId, since) =>
    sql<{ kind: string; turnId: string | null }>`
      SELECT kind, turn_id AS "turnId"
      FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND created_at >= ${since}
        AND kind IN ('message.delivered', 'provider.turn.start.failed', 'provider.queue.promoted')
        AND CASE WHEN kind = 'provider.queue.promoted' THEN
          EXISTS (SELECT 1 FROM json_each(payload_json, '$.messageIds') WHERE value = ${messageId})
        ELSE json_extract(payload_json, '$.messageId') = ${messageId} END
      ORDER BY sequence DESC, created_at DESC, rowid DESC LIMIT 1
    `.pipe(
      Effect.map(([row]) =>
        row
          ? {
              failed: row.kind === "provider.turn.start.failed",
              turnId: row.turnId ? TurnId.make(row.turnId) : null,
            }
          : null,
      ),
      Effect.mapError(
        toPersistenceSqlError("ProjectionSnapshotQuery.getMessageDeliveryReceipt:query"),
      ),
    );

  const getThreadDeliveredMessageIds: NonNullable<
    ProjectionSnapshotQueryShape["getThreadDeliveredMessageIds"]
  > = (threadId, since, sequenceWindow) =>
    getDeliveredMessageRows({
      threadId,
      since,
      ...(sequenceWindow ? { sequenceWindow } : {}),
    }).pipe(
      Effect.map((rows) => {
        const delivered = new Set<string>();
        for (const row of rows) {
          if (typeof row.payload !== "object" || row.payload === null) continue;
          const payload = row.payload as Record<string, unknown>;
          if (row.kind === "message.delivered") {
            if (typeof payload.messageId === "string") delivered.add(payload.messageId);
            continue;
          }
          if (!Array.isArray(payload.messageIds)) continue;
          for (const messageId of payload.messageIds) {
            if (typeof messageId === "string") delivered.add(messageId);
          }
        }
        return delivered as ReadonlySet<string>;
      }),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadDeliveredMessageIds:query",
          "ProjectionSnapshotQuery.getThreadDeliveredMessageIds:decodeRow",
        ),
      ),
    );

  const getThreadTurnStartContext: NonNullable<
    ProjectionSnapshotQueryShape["getThreadTurnStartContext"]
  > = (threadId, messageId, targetTurnId) =>
    getThreadTurnStartContextRow({
      threadId,
      messageId,
      ...(targetTurnId === undefined ? {} : { targetTurnId }),
    }).pipe(
      Effect.map(
        Option.map((row) => ({
          payload: row.payload,
          sequence: row.sequence,
          hasLaterRealUserTurn: row.hasLaterRealUserTurn === 1,
          providerTurnId: row.providerTurnId,
          providerTurnState: row.providerTurnState,
        })),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadTurnStartContext:query",
          "ProjectionSnapshotQuery.getThreadTurnStartContext:decodeRow",
        ),
      ),
    );

  const getThreadProviderTurnForMessage: NonNullable<
    ProjectionSnapshotQueryShape["getThreadProviderTurnForMessage"]
  > = (threadId, messageId) =>
    getThreadProviderTurnForMessageRow({ threadId, messageId }).pipe(
      Effect.map(Option.map((row) => row satisfies ProjectionProviderTurnForMessage)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadProviderTurnForMessage:query",
          "ProjectionSnapshotQuery.getThreadProviderTurnForMessage:decodeRow",
        ),
      ),
    );

  const getThreadProviderTurnById: NonNullable<
    ProjectionSnapshotQueryShape["getThreadProviderTurnById"]
  > = (threadId, turnId) =>
    getThreadProviderTurnByIdRow({ threadId, turnId }).pipe(
      Effect.map(
        Option.map((row) => {
          const base: ProjectionProviderTurnForMessage = {
            turnId: row.turnId,
            state: row.state,
            ...(row.sourceMessageId === undefined ? {} : { sourceMessageId: row.sourceMessageId }),
            ...(row.sourceMessageId === null &&
            row.inheritedSourceMessageId !== null &&
            row.inheritedSourceMessageId !== undefined
              ? { inheritedSourceMessageId: row.inheritedSourceMessageId }
              : {}),
          };
          return base;
        }),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadProviderTurnById:query",
          "ProjectionSnapshotQuery.getThreadProviderTurnById:decodeRow",
        ),
      ),
    );

  const getActiveTurnDelegation: NonNullable<
    ProjectionSnapshotQueryShape["getActiveTurnDelegation"]
  > = (threadId) =>
    getTurnTriggerRow({ threadId }).pipe(
      Effect.map(
        Option.flatMap((row) =>
          row.turnState === "running" && row.delegationId !== null
            ? Option.some({ delegationId: row.delegationId })
            : Option.none(),
        ),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getActiveTurnDelegation:query",
          "ProjectionSnapshotQuery.getActiveTurnDelegation:decodeRow",
        ),
      ),
    );

  /** The top of a thread's side-chat chain: the chat its family hangs from. */
  const sideChatFamilyRoot = Effect.fn("ProjectionSnapshotQuery.sideChatFamilyRoot")(function* (
    threadId: ThreadId,
  ) {
    const seen = new Set<ThreadId>();
    let current = threadId;
    while (!seen.has(current) && seen.size < TURN_PROVENANCE_FAMILY_HOPS * 2) {
      seen.add(current);
      const row = yield* getSideChatParentRow({ threadId: current });
      const parent = Option.isSome(row) ? row.value.sideChatParentThreadId : null;
      if (parent === null) break;
      current = parent;
    }
    return current;
  });

  /**
   * Where work whose whole turn look-back was continuations began: the input
   * of the newest work-starting turn further back, else the oldest turn that
   * search reached, so a sender anywhere in reach still counts.
   */
  const readLongWorkStart = Effect.fn("ProjectionSnapshotQuery.readLongWorkStart")(function* (
    threadId: ThreadId,
    inputs: ReadonlyArray<typeof ProjectionTurnInputRowSchema.Type>,
    anchorRequestedAt: string,
  ) {
    const oldest = inputs.at(-1);
    if (oldest === undefined) return anchorRequestedAt;
    if (inputs.length < TURN_PROVENANCE_TURN_LIMIT) return oldest.requestedAt;
    const candidates = yield* listWorkOriginCandidatesUpTo({
      threadId,
      createdAt: oldest.requestedAt,
    });
    const origin = candidates.find((candidate) => !continuesEarlierWork(candidate));
    if (origin !== undefined) return origin.createdAt;
    const scanned = yield* getOldestScannedTurn({ threadId, createdAt: oldest.requestedAt });
    return Option.getOrNull(scanned)?.requestedAt ?? oldest.requestedAt;
  });

  /**
   * When the turn a thread was on at a past moment was requested. A turn
   * queued before that moment keeps its queue time once it starts, so the
   * latest requested by then can be one that only started later: the turn
   * running then is the oldest of them not yet over by then. With none
   * running, the latest one.
   */
  const readTurnRunningAsOf = Effect.fn("ProjectionSnapshotQuery.readTurnRunningAsOf")(function* (
    threadId: ThreadId,
    asOf: string,
  ) {
    const turns = yield* listTurnSpansUpTo({ threadId, asOf });
    const running = turns.findLast((turn) =>
      turn.completedAt === null ? turn.turnState === "running" : turn.completedAt > asOf,
    );
    return Option.map(Option.fromUndefinedOr(running ?? turns[0]), (turn) => turn.requestedAt);
  });

  /**
   * When the work the turn requested at `anchorRequestedAt` belongs to began
   * (`startedAt`), and from when messages reached it (`since`): the message
   * that started it, past app-authored continuations. The person's answer to
   * an action approval carries on the work that raised the request, read as
   * of when it was raised, even when other work started in between: that
   * work's start is reported, and `since` reaches back far enough to count
   * the senders of both. When the whole turn look-back is continuations, the
   * input of the newest work-starting turn further back stands in, else the
   * oldest turn that search reached.
   */
  const readWorkStart = (
    threadId: ThreadId,
    anchorRequestedAt: string,
    approvalHops: number = TURN_PROVENANCE_APPROVAL_HOPS,
  ): Effect.Effect<
    { readonly startedAt: string; readonly since: string },
    SqlError | Schema.SchemaError
  > =>
    Effect.gen(function* () {
      const inputs = yield* listTurnInputsUpTo({ threadId, requestedAt: anchorRequestedAt });
      const originIndex = inputs.findIndex((input) => !continuesEarlierWork(input));
      const origin = inputs[originIndex];
      const newestStart =
        origin !== undefined
          ? (origin.createdAt ?? origin.requestedAt)
          : yield* readLongWorkStart(threadId, inputs, anchorRequestedAt);
      const answer = inputs.find(
        (input, index) =>
          (originIndex === -1 || index < originIndex) &&
          input.messageId !== null &&
          isActionApprovalResponseMessageId(input.messageId),
      );
      if (answer === undefined || answer.messageId === null || approvalHops <= 0)
        return { startedAt: newestStart, since: newestStart };
      const raised = yield* getRequestRaisedAt({
        threadId,
        requestId: answer.messageId.slice(ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX.length),
        until: answer.createdAt ?? answer.requestedAt,
      });
      if (Option.isNone(raised)) return { startedAt: newestStart, since: newestStart };
      const asking = yield* readTurnRunningAsOf(threadId, raised.value.createdAt);
      if (Option.isNone(asking)) return { startedAt: newestStart, since: newestStart };
      const asked = yield* readWorkStart(threadId, asking.value, approvalHops - 1);
      return {
        startedAt: asked.startedAt,
        since: asked.since < newestStart ? asked.since : newestStart,
      };
    });

  /**
   * Senders of every message that reached a thread's current work (see
   * ProjectionTurnTrigger), oldest first, with when that work began. With
   * `asOf` it reads the work the thread was on at that moment instead, up to
   * that moment. A sender in the thread's own side-chat family is replaced by
   * that chat's senders as of its first message here; one that cannot be
   * resolved (too deep, a cycle, no work of its own) stays as itself, which
   * reads as another chat.
   */
  const readWorkSenders = (
    threadId: ThreadId,
    visited: Set<ThreadId>,
    familyHops: number,
    asOf: string | null,
  ): Effect.Effect<
    Option.Option<{
      readonly startedAt: string;
      readonly senders: ReadonlyArray<ProjectionWorkSender>;
    }>,
    SqlError | Schema.SchemaError
  > =>
    Effect.gen(function* () {
      const anchor =
        asOf === null
          ? Option.map(yield* getTurnTriggerRow({ threadId }), (row) => row.requestedAt)
          : yield* readTurnRunningAsOf(threadId, asOf);
      if (Option.isNone(anchor)) return Option.none();
      const { startedAt, since } = yield* readWorkStart(threadId, anchor.value);
      const rows = yield* listWorkSendersSince({ threadId, since, until: asOf });
      const senders: Array<ProjectionWorkSender> = [];
      let root: ThreadId | null = null;
      for (const row of rows) {
        const sender = row.senderThreadId;
        if (sender !== null && familyHops > 0 && !visited.has(sender)) {
          root ??= yield* sideChatFamilyRoot(threadId);
          if ((yield* sideChatFamilyRoot(sender)) === root) {
            visited.add(sender);
            const upstream = yield* readWorkSenders(sender, visited, familyHops - 1, row.firstAt);
            if (Option.isSome(upstream)) {
              senders.push(...upstream.value.senders);
              if (row.delegationId !== null) {
                senders.push({ senderThreadId: null, delegationId: row.delegationId });
              }
              continue;
            }
          }
        }
        senders.push({ senderThreadId: row.senderThreadId, delegationId: row.delegationId });
      }
      return Option.some({ startedAt, senders });
    });

  const getTurnTrigger: NonNullable<ProjectionSnapshotQueryShape["getTurnTrigger"]> = (threadId) =>
    readWorkSenders(threadId, new Set([threadId]), TURN_PROVENANCE_FAMILY_HOPS, null).pipe(
      Effect.map(
        Option.map(({ startedAt, senders }) => {
          const senderThreadIds = [
            ...new Set(
              senders.flatMap((row) => (row.senderThreadId === null ? [] : [row.senderThreadId])),
            ),
          ];
          return {
            senderThreadId:
              senderThreadIds.find((id) => !isOrchestratorThreadId(id)) ??
              senderThreadIds[0] ??
              null,
            delegationId: senders.find((row) => row.delegationId !== null)?.delegationId ?? null,
            senderThreadIds,
            workStartedAt: startedAt,
          };
        }),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getTurnTrigger:query",
          "ProjectionSnapshotQuery.getTurnTrigger:decodeRow",
        ),
      ),
    );

  const isThreadStoppedByPerson: NonNullable<
    ProjectionSnapshotQueryShape["isThreadStoppedByPerson"]
  > = (threadId) =>
    sql<{ stopped: number }>`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_events AS stop
        WHERE stop.aggregate_kind = 'thread' AND stop.stream_id = ${threadId}
          AND stop.event_type = 'thread.turn-interrupt-requested'
          AND stop.actor_kind = 'client'
          AND ${interruptIsPersonStop(sql, "stop")}
          AND stop.sequence > COALESCE((
            SELECT MAX(start.sequence) FROM orchestration_events AS start
            WHERE start.aggregate_kind = 'thread' AND start.stream_id = ${threadId}
              AND start.event_type = 'thread.turn-start-requested'
          ), 0)
      ) AS "stopped"
    `.pipe(
      Effect.map(([row]) => row?.stopped === 1),
      Effect.mapError(
        toPersistenceSqlError("ProjectionSnapshotQuery.isThreadStoppedByPerson:query"),
      ),
    );

  return {
    listOpenBackgroundTasksBefore: listOpenBackgroundTasksBeforeQuery,
    listRunningBackgroundTasks: listRunningBackgroundTasksQuery,
    isThreadStoppedByPerson,
    getThreadLatestTurnStartContext,
    getMessageDeliveryReceipt,
    getThreadQuestionHistory: (threadId: ThreadId) =>
      sql<{ kind: string; payload: string }>`
        SELECT kind, payload_json AS payload
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND kind IN ('user-input.requested','user-input.resolved','user-input.auto-answered')
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.requestId') LIKE 'user-question:%'
        ORDER BY sequence DESC, created_at DESC, rowid DESC LIMIT 64
      `.pipe(
        Effect.map((rows) =>
          rows.toReversed().map((row) => ({
            kind: row.kind,
            payload: row.payload.length <= 65536 ? (JSON.parse(row.payload) as unknown) : null,
          })),
        ),
        Effect.mapError(
          toPersistenceSqlError("ProjectionSnapshotQuery.getThreadQuestionHistory:query"),
        ),
      ),
    getThreadDeliveredMessageIds,
    getThreadTurnStartContext,
    getThreadProviderTurnForMessage,
    getThreadProviderTurnById,
    getActiveTurnDelegation,
    getTurnTrigger,
  };
}
