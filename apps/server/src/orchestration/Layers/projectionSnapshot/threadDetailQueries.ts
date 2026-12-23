import {
  MessageId,
  OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadHistoryPage,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  isPersistenceError,
  toPersistenceDecodeError,
  toPersistenceSqlError,
} from "../../../persistence/Errors.ts";
import { type ActivityFullOutputRepository } from "../../../persistence/Services/ActivityFullOutputs.ts";
import { type ProjectionSnapshotQueryShape } from "../../Services/ProjectionSnapshotQuery.ts";
import {
  decodeThread,
  THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT,
  THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
  THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT,
  mapLatestTurn,
  mapPendingWork,
  mapSessionRow,
  mapProposedPlanRow,
  mapMessageRow,
  stampHeldMessageQueueState,
  heldMessageQueueStates,
  mapActivityRow,
  dropSupersededToolUpdates,
  type ProjectionThreadMessageDbRowSchema,
  trimSnapshotToolRawOutput,
  toPersistenceSqlOrDecodeError,
} from "./rowSchemas.ts";
import type { SnapshotPreparedQueries } from "./snapshotPreparedQueries.ts";
import type { ThreadPreparedQueries } from "./threadPreparedQueries.ts";
import { makeThreadLookupAndSearchQueries } from "./threadLookupAndSearchQueries.ts";
import { makeThreadTurnProvenanceQueries } from "./threadTurnProvenanceQueries.ts";

export function makeThreadDetailQueries(deps: {
  readonly sql: SqlClient.SqlClient;
  readonly activityFullOutputRepository: ActivityFullOutputRepository["Service"];
  readonly snapshotQueries: SnapshotPreparedQueries;
  readonly threadQueries: ThreadPreparedQueries;
  readonly getSnapshotSequence: ProjectionSnapshotQueryShape["getSnapshotSequence"];
}) {
  const { sql, activityFullOutputRepository, snapshotQueries, threadQueries, getSnapshotSequence } =
    deps;
  const { getActiveThreadRowById, getNonDeletedThreadRowById, resolveHeldMessageQueueStates } =
    snapshotQueries;
  const {
    listThreadMessageRowsByThread,
    listRecentThreadMessageRowsByThread,
    listHeldMessageObligationRows,
    listOlderThreadMessageRows,
    listThreadProposedPlanRowsByThread,
    listThreadActivityRowsByThread,
    listRecentThreadActivityRowsByThread,
    listOpenUserInputRows,
    listOlderThreadActivityRows,
    listThreadTaskLifecycleRows,
    listLatestThreadTaskListRows,
    getThreadHistoryCountsRow,
    listThreadMessageRowsByIds,
    getThreadSessionRowByThread,
    getLatestTurnRowByThread,
    getThreadSourceProposedPlanRow,
    listCheckpointRowsByThread,
    listRecentCheckpointRowsByThread,
  } = threadQueries;

  const provenanceQueries = makeThreadTurnProvenanceQueries({
    sql,
    snapshotQueries,
    threadQueries,
  });

  const lookupAndSearchQueries = makeThreadLookupAndSearchQueries({
    sql,
    activityFullOutputRepository,
    snapshotQueries,
    threadQueries,
  });

  /**
   * Adds every still-queued held message missing from a bounded message
   * window, in send order. A queued message can sit behind any number of
   * newer rows, and the reactor's release loop must still see it.
   */
  const withQueuedHeldMessageRows = (
    threadId: ThreadId,
    windowRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>>,
    obligationRows: Parameters<typeof heldMessageQueueStates>[0],
  ) =>
    Effect.gen(function* () {
      const present = new Set<string>(windowRows.map((row) => row.messageId));
      const missing = [...heldMessageQueueStates(obligationRows)]
        .filter(([messageId, state]) => state === "queued" && !present.has(messageId))
        .map(([messageId]) => MessageId.make(messageId));
      if (missing.length === 0) return windowRows;
      const extra: Array<Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>> = [];
      // Batch in chunks of 500 instead of issuing an N+1 per-message query loop.
      const batchSize = 500;
      for (let offset = 0; offset < missing.length; offset += batchSize) {
        const chunk = missing.slice(offset, offset + batchSize);
        const rows = yield* listThreadMessageRowsByIds({ threadId, messageIds: chunk }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getQueuedHeldMessage:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getQueuedHeldMessage:decodeRow",
            ),
          ),
        );
        extra.push(...rows);
      }
      return [...extra, ...windowRows].toSorted((left, right) =>
        left.createdAt === right.createdAt
          ? left.messageId.localeCompare(right.messageId)
          : left.createdAt.localeCompare(right.createdAt),
      );
    });

  const loadThreadDetailById = (
    threadId: ThreadId,
    options?: {
      readonly messageLimit?: number;
      /** See ProjectionSnapshotQueryShape.getThreadDetailById. */
      readonly excludeVoiceTranscripts?: boolean;
      readonly activityLimit?: number;
      readonly checkpointLimit?: number;
      /** Snapshot reads only — see {@link dropSupersededToolUpdates}. */
      readonly dropSupersededToolUpdates?: boolean;
      /**
       * Snapshot reads only — see {@link heldMessageReceiptStates}. Server
       * callers act only on "queued", which the obligation already answers.
       */
      readonly resolveHeldMessageReceipts?: boolean;
      /** See ProjectionSnapshotQueryShape.getThreadDetailById. */
      readonly includeQueuedHeldMessages?: boolean;
      /** Include archived (non-deleted) threads when reading archived history. */
      readonly includeArchived?: boolean;
    },
  ) =>
    Effect.gen(function* () {
      const lookupThreadRow =
        options?.includeArchived === true ? getNonDeletedThreadRowById : getActiveThreadRowById;
      const [
        threadRow,
        windowMessageRows,
        proposedPlanRows,
        activityRows,
        checkpointRows,
        latestTurnRow,
        sessionRow,
        activeHeldRows,
      ] = yield* Effect.all([
        lookupThreadRow({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getThread:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getThread:decodeRow",
            ),
          ),
        ),
        (options?.messageLimit === undefined
          ? listThreadMessageRowsByThread({ threadId })
          : listRecentThreadMessageRowsByThread({
              threadId,
              limit: options.messageLimit,
              excludeVoiceTranscripts: options.excludeVoiceTranscripts === true,
            })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:decodeRows",
            ),
          ),
        ),
        listThreadProposedPlanRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:decodeRows",
            ),
          ),
        ),
        (options?.activityLimit === undefined
          ? listThreadActivityRowsByThread({ threadId })
          : listRecentThreadActivityRowsByThread({
              threadId,
              limit: options.activityLimit,
            })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listActivities:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listActivities:decodeRows",
            ),
          ),
        ),
        (options?.checkpointLimit === undefined
          ? listCheckpointRowsByThread({ threadId })
          : listRecentCheckpointRowsByThread({
              threadId,
              limit: options.checkpointLimit,
            })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:decodeRows",
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:decodeRow",
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:decodeRow",
            ),
          ),
        ),
        listHeldMessageObligationRows({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listActiveHeld:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listActiveHeld:decodeRows",
            ),
          ),
        ),
      ]);

      if (Option.isNone(threadRow)) {
        return Option.none();
      }
      const activityWindow =
        options?.dropSupersededToolUpdates === true
          ? trimSnapshotToolRawOutput(dropSupersededToolUpdates(activityRows.map(mapActivityRow)))
          : activityRows.map(mapActivityRow);
      // Requests can outlive the turn that raised them. Keep open cards
      // available to the client and to the reactor that handles their answers.
      const openUserInputRows =
        options?.activityLimit !== undefined &&
        options.activityLimit > 0 &&
        threadRow.value.pendingUserInputCount > 0
          ? yield* listOpenUserInputRows({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadDetailById:listOpenUserInputs:query",
                  "ProjectionSnapshotQuery.getThreadDetailById:listOpenUserInputs:decodeRows",
                ),
              ),
            )
          : [];
      let activities = activityWindow;
      if (openUserInputRows.length > 0) {
        const activityIds = new Set(activityWindow.map((activity) => activity.id));
        activities = [
          ...openUserInputRows
            .map(mapActivityRow)
            .filter((activity) => !activityIds.has(activity.id)),
          ...activityWindow,
        ];
      }
      const messageRows =
        options?.includeQueuedHeldMessages === true && options.messageLimit !== undefined
          ? yield* withQueuedHeldMessageRows(threadId, windowMessageRows, activeHeldRows)
          : windowMessageRows;
      const heldQueueStates =
        options?.resolveHeldMessageReceipts === true
          ? yield* resolveHeldMessageQueueStates(
              threadId,
              messageRows,
              activeHeldRows,
              "getThreadDetailById",
            )
          : heldMessageQueueStates(activeHeldRows);

      const thread = {
        id: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        title: threadRow.value.title,
        ...(threadRow.value.previousTitles.length > 0
          ? { previousTitles: threadRow.value.previousTitles }
          : {}),
        ...(threadRow.value.createdByThreadId != null
          ? { createdByThreadId: threadRow.value.createdByThreadId }
          : {}),
        ...(threadRow.value.browserProfileThreadId != null
          ? { browserProfileThreadId: threadRow.value.browserProfileThreadId }
          : {}),
        isSideChat: threadRow.value.isSideChat === 1,
        sideChatParentThreadId: threadRow.value.sideChatParentThreadId ?? null,
        modelSelection: threadRow.value.modelSelection,
        runtimeMode: threadRow.value.runtimeMode,
        interactionMode: threadRow.value.interactionMode,
        branch: threadRow.value.branch,
        worktreePath: threadRow.value.worktreePath,
        latestTurn: Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
        createdAt: threadRow.value.createdAt,
        updatedAt: threadRow.value.updatedAt,
        archivedAt: threadRow.value.archivedAt,
        pinnedAt: threadRow.value.pinnedAt ?? null,
        settledOverride: threadRow.value.settledOverride,
        settledAt: threadRow.value.settledAt,
        snoozedUntil: threadRow.value.snoozedUntil,
        snoozedAt: threadRow.value.snoozedAt,
        pendingWork: mapPendingWork(threadRow.value),
        deletedAt: null,
        messages: stampHeldMessageQueueState(messageRows.map(mapMessageRow), heldQueueStates),
        proposedPlans: proposedPlanRows.map(mapProposedPlanRow),
        activities,
        checkpoints: checkpointRows.map((row) => ({
          turnId: row.turnId,
          checkpointTurnCount: row.checkpointTurnCount,
          checkpointRef: row.checkpointRef,
          status: row.status,
          files: row.files,
          assistantMessageId: row.assistantMessageId,
          completedAt: row.completedAt,
        })),
        session: Option.isSome(sessionRow) ? mapSessionRow(sessionRow.value) : null,
      };

      return Option.some({
        thread: yield* decodeThread(thread).pipe(
          Effect.mapError(
            toPersistenceDecodeError("ProjectionSnapshotQuery.getThreadDetailById:decodeThread"),
          ),
        ),
        activityWindow,
      });
    });

  const getThreadDetailById: ProjectionSnapshotQueryShape["getThreadDetailById"] = (
    threadId,
    options,
  ) =>
    loadThreadDetailById(threadId, options).pipe(Effect.map(Option.map((detail) => detail.thread)));

  const getThreadDetailSnapshot: ProjectionSnapshotQueryShape["getThreadDetailSnapshot"] = (
    threadId,
  ) =>
    // Read the thread detail and the snapshot sequence within a single
    // transaction so the sequence is consistent with the returned state; a
    // projector update landing between two separate reads could otherwise return
    // a sequence ahead of the thread detail, causing the client to resume from
    // too far and drop events.
    sql
      .withTransaction(
        Effect.gen(function* () {
          const detail = yield* loadThreadDetailById(threadId, {
            messageLimit: THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT,
            activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
            checkpointLimit: THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT,
            dropSupersededToolUpdates: true,
            resolveHeldMessageReceipts: true,
            includeArchived: true,
          });
          if (Option.isNone(detail)) {
            return Option.none<OrchestrationThreadDetailSnapshot>();
          }
          const { thread, activityWindow } = detail.value;
          const [{ snapshotSequence }, counts, taskRows, taskListRows, sourcePlanRow] =
            yield* Effect.all([
              getSnapshotSequence(),
              getThreadHistoryCountsRow({ threadId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:getHistoryCounts:query",
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:getHistoryCounts:decodeRow",
                  ),
                ),
              ),
              listThreadTaskLifecycleRows({
                threadId,
                since: DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 24 })),
              }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTasks:query",
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTasks:decodeRows",
                  ),
                ),
              ),
              listLatestThreadTaskListRows({ threadId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTaskList:query",
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTaskList:decodeRows",
                  ),
                ),
              ),
              getThreadSourceProposedPlanRow({ threadId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:getSourcePlan:query",
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:getSourcePlan:decodeRow",
                  ),
                ),
              ),
            ]);
          const activities = Array.from(
            new Map(
              [
                ...taskRows.map(mapActivityRow),
                ...taskListRows.map(mapActivityRow),
                ...thread.activities,
              ].map((activity) => [activity.id, activity]),
            ).values(),
          ).sort(
            (left, right) =>
              (left.sequence ?? 0) - (right.sequence ?? 0) ||
              left.createdAt.localeCompare(right.createdAt) ||
              left.id.localeCompare(right.id),
          );
          // History cursors describe the contiguous transcript window, not
          // older tasks or pending requests; otherwise paging skips gaps.
          const oldestMessage = thread.messages[0];
          const oldestActivity = activityWindow[0];
          return Option.some({
            snapshotSequence,
            thread: {
              ...thread,
              activities,
              ...(Option.isSome(sourcePlanRow)
                ? {
                    sourceProposedPlan: {
                      threadId: sourcePlanRow.value.sourceProposedPlanThreadId,
                      planId: sourcePlanRow.value.sourceProposedPlanId,
                    },
                  }
                : {}),
            },
            history: {
              totalMessages: counts.totalMessages,
              totalActivities: counts.totalActivities,
              messageCursor:
                counts.totalMessages > thread.messages.length && oldestMessage !== undefined
                  ? { createdAt: oldestMessage.createdAt, messageId: oldestMessage.id }
                  : null,
              activityCursor:
                counts.totalActivities > activityWindow.length && oldestActivity !== undefined
                  ? { createdAt: oldestActivity.createdAt, activityId: oldestActivity.id }
                  : null,
            },
          });
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlError("ProjectionSnapshotQuery.getThreadDetailSnapshot:transaction")(
                error,
              ),
        ),
      );

  const getThreadHistoryPage: NonNullable<ProjectionSnapshotQueryShape["getThreadHistoryPage"]> = (
    threadId,
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const threadRow = yield* getNonDeletedThreadRowById({ threadId }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadHistoryPage:getThread:query",
                "ProjectionSnapshotQuery.getThreadHistoryPage:getThread:decodeRow",
              ),
            ),
          );
          if (Option.isNone(threadRow)) {
            return Option.none<OrchestrationThreadHistoryPage>();
          }

          const limit = Math.max(1, Math.min(500, input.limit ?? 150));
          const messageCursor =
            input.beforeMessageCreatedAt !== undefined && input.beforeMessageId !== undefined
              ? { createdAt: input.beforeMessageCreatedAt, id: input.beforeMessageId }
              : null;
          const activityCursor =
            input.beforeActivityCreatedAt !== undefined && input.beforeActivityId !== undefined
              ? { createdAt: input.beforeActivityCreatedAt, id: input.beforeActivityId }
              : null;
          const [messageRows, activityRows, counts, activeHeldRows] = yield* Effect.all([
            messageCursor === null
              ? Effect.succeed([])
              : listOlderThreadMessageRows({
                  threadId,
                  beforeCreatedAt: messageCursor.createdAt,
                  beforeId: messageCursor.id,
                  limit: limit + 1,
                }).pipe(
                  Effect.mapError(
                    toPersistenceSqlOrDecodeError(
                      "ProjectionSnapshotQuery.getThreadHistoryPage:listMessages:query",
                      "ProjectionSnapshotQuery.getThreadHistoryPage:listMessages:decodeRows",
                    ),
                  ),
                ),
            activityCursor === null
              ? Effect.succeed([])
              : listOlderThreadActivityRows({
                  threadId,
                  beforeCreatedAt: activityCursor.createdAt,
                  beforeId: activityCursor.id,
                  limit: limit + 1,
                }).pipe(
                  Effect.mapError(
                    toPersistenceSqlOrDecodeError(
                      "ProjectionSnapshotQuery.getThreadHistoryPage:listActivities:query",
                      "ProjectionSnapshotQuery.getThreadHistoryPage:listActivities:decodeRows",
                    ),
                  ),
                ),
            getThreadHistoryCountsRow({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadHistoryPage:getCounts:query",
                  "ProjectionSnapshotQuery.getThreadHistoryPage:getCounts:decodeRow",
                ),
              ),
            ),
            listHeldMessageObligationRows({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadHistoryPage:listActiveHeld:query",
                  "ProjectionSnapshotQuery.getThreadHistoryPage:listActiveHeld:decodeRows",
                ),
              ),
            ),
          ]);

          const selectedMessageRows = messageRows.slice(0, limit);
          const selectedActivityRows = activityRows.slice(0, limit);
          const heldQueueStates = yield* resolveHeldMessageQueueStates(
            threadId,
            selectedMessageRows,
            activeHeldRows,
            "getThreadHistoryPage",
          );
          const oldestMessage = selectedMessageRows[selectedMessageRows.length - 1];
          const oldestActivity = selectedActivityRows[selectedActivityRows.length - 1];
          return Option.some({
            messages: stampHeldMessageQueueState(
              selectedMessageRows.toReversed().map(mapMessageRow),
              heldQueueStates,
            ),
            activities: trimSnapshotToolRawOutput(
              dropSupersededToolUpdates(selectedActivityRows.toReversed().map(mapActivityRow)),
            ),
            history: {
              totalMessages: counts.totalMessages,
              totalActivities: counts.totalActivities,
              messageCursor:
                messageRows.length > limit && oldestMessage !== undefined
                  ? { createdAt: oldestMessage.createdAt, messageId: oldestMessage.messageId }
                  : null,
              activityCursor:
                activityRows.length > limit && oldestActivity !== undefined
                  ? { createdAt: oldestActivity.createdAt, activityId: oldestActivity.activityId }
                  : null,
            },
          });
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlError("ProjectionSnapshotQuery.getThreadHistoryPage:transaction")(
                error,
              ),
        ),
      );

  return {
    ...provenanceQueries,
    ...lookupAndSearchQueries,
    getThreadDetailById,
    getThreadDetailSnapshot,
    getThreadHistoryPage,
  };
}
