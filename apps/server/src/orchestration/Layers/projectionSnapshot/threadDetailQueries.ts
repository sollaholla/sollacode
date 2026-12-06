import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  MessageId,
  NonNegativeInt,
  type OrchestrationThreadActivityContent,
  OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadHistoryPage,
  ThreadId,
} from "@t3tools/contracts";
import {
  ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
  isActionApprovalResponseMessageId,
} from "@t3tools/shared/actionApproval";
import { ActivityFullOutputRepository } from "../../../persistence/Services/ActivityFullOutputs.ts";
import { extractUnprojectedActivityContent } from "../../activityFullOutput.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import {
  isPersistenceError,
  toPersistenceDecodeError,
  toPersistenceSqlError,
} from "../../../persistence/Errors.ts";
import { listOpenBackgroundTasksBefore } from "../../../persistence/BackgroundTaskProjection.ts";
import {
  type ProjectionThreadIngestionContext,
  type ProjectionThreadAssetSource,
  type ProjectionSnapshotQueryShape,
  type ProjectionProviderTurnForMessage,
} from "../../Services/ProjectionSnapshotQuery.ts";
import {
  decodeThread,
  THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT,
  THREAD_INGESTION_MESSAGE_LIMIT,
  THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
  THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT,
  ProjectionTurnInputRowSchema,
  computeSnapshotSequence,
  mapLatestTurn,
  mapPendingWork,
  mapSessionRow,
  mapProposedPlanRow,
  mapMessageRow,
  stampHeldMessageQueueState,
  heldMessageQueueStates,
  mapActivityRow,
  dropSupersededToolUpdates,
  ProjectionThreadMessageDbRowSchema,
  TURN_PROVENANCE_TURN_LIMIT,
  TURN_PROVENANCE_APPROVAL_HOPS,
  TURN_PROVENANCE_FAMILY_HOPS,
  continuesEarlierWork,
  trimSnapshotToolRawOutput,
  taskTitleFromRow,
  toPersistenceSqlOrDecodeError,
  type ProjectionWorkSender,
} from "./rowSchemas.ts";
import type { SnapshotPreparedQueries } from "./snapshotPreparedQueries.ts";
import type { ThreadPreparedQueries } from "./threadPreparedQueries.ts";

export function makeThreadDetailQueries(deps: {
  readonly sql: SqlClient.SqlClient;
  readonly activityFullOutputRepository: ActivityFullOutputRepository["Service"];
  readonly snapshotQueries: SnapshotPreparedQueries;
  readonly threadQueries: ThreadPreparedQueries;
  readonly getSnapshotSequence: ProjectionSnapshotQueryShape["getSnapshotSequence"];
}) {
  const { sql, activityFullOutputRepository, getSnapshotSequence } = deps;
  const {
    listProjectionStateRows,
    getActiveThreadRowById,
    getLatestTurnStartContextRow,
    getDeliveredMessageRows,
    resolveHeldMessageQueueStates,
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
    listThreadMessageRowsByThread,
    listRecentThreadMessageRowsByThread,
    listHeldMessageObligationRows,
    listOlderThreadMessageRows,
    listThreadProposedPlanRowsByThread,
    listThreadActivityRowsByThread,
    getLatestClientModelSelectionRow,
    listRecentThreadActivityRowsByThread,
    listOpenUserInputRows,
    listOlderThreadActivityRows,
    listThreadTaskLifecycleRows,
    listLatestThreadTaskListRows,
    getThreadHistoryCountsRow,
    getThreadActivityRowById,
    getThreadMessageRowById,
    listThreadMessageRowsByIds,
    buildFtsOrQueryForTerms,
    listThreadAssistantMessageRowsMentioning,
    listAnyAssistantMessageRowsMentioning,
    listAnyFileToolActivityRowsMentioning,
    getLatestTaskTitleRow,
    getThreadSessionRowByThread,
    getLatestTurnRowByThread,
    getThreadSourceProposedPlanRow,
    listCheckpointRowsByThread,
    listRecentCheckpointRowsByThread,
  } = deps.threadQueries;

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

  const getThreadIngestionContext: ProjectionSnapshotQueryShape["getThreadIngestionContext"] = (
    threadId,
    taskId,
  ) =>
    Effect.gen(function* () {
      const [threadRow, messageRows, proposedPlanRows, taskTitleRow] = yield* Effect.all([
        getActiveThreadRowById({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadIngestionContext:getThread:query",
              "ProjectionSnapshotQuery.getThreadIngestionContext:getThread:decodeRow",
            ),
          ),
        ),
        // Ingestion only looks at the turn in flight (its assistant rows,
        // a message by id, the newest few for a handoff digest). Reading the
        // whole thread cost ~570 ms per event on a 15k-message thread, all of
        // it on the main thread.
        listRecentThreadMessageRowsByThread({
          threadId,
          limit: THREAD_INGESTION_MESSAGE_LIMIT,
        }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadIngestionContext:listMessages:query",
              "ProjectionSnapshotQuery.getThreadIngestionContext:listMessages:decodeRows",
            ),
          ),
        ),
        listThreadProposedPlanRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadIngestionContext:listPlans:query",
              "ProjectionSnapshotQuery.getThreadIngestionContext:listPlans:decodeRows",
            ),
          ),
        ),
        taskId === undefined
          ? Effect.succeed(Option.none())
          : getLatestTaskTitleRow({ threadId, taskId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadIngestionContext:getTaskTitle:query",
                  "ProjectionSnapshotQuery.getThreadIngestionContext:getTaskTitle:decodeRow",
                ),
              ),
            ),
      ]);

      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadIngestionContext>();
      }

      return Option.some({
        messages: messageRows.map(mapMessageRow),
        proposedPlans: proposedPlanRows.map(mapProposedPlanRow),
        taskTitle: Option.match(taskTitleRow, {
          onNone: () => null,
          onSome: taskTitleFromRow,
        }),
      } satisfies ProjectionThreadIngestionContext);
    });

  const listThreadAssistantMessagesMentioning: NonNullable<
    ProjectionSnapshotQueryShape["listThreadAssistantMessagesMentioning"]
  > = (threadId, terms) =>
    terms.length === 0
      ? Effect.succeed([])
      : listThreadAssistantMessageRowsMentioning({
          threadId,
          terms,
          ftsQuery: buildFtsOrQueryForTerms(terms),
        }).pipe(
          Effect.map((rows) => rows.map(mapMessageRow)),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.listThreadAssistantMessagesMentioning:query",
              "ProjectionSnapshotQuery.listThreadAssistantMessagesMentioning:decodeRow",
            ),
          ),
        );

  const listAnyAssistantMessagesMentioning: NonNullable<
    ProjectionSnapshotQueryShape["listAnyAssistantMessagesMentioning"]
  > = (terms) =>
    terms.length === 0
      ? Effect.succeed([])
      : listAnyAssistantMessageRowsMentioning({
          terms,
          ftsQuery: buildFtsOrQueryForTerms(terms),
        }).pipe(
          Effect.map((rows) => rows.map(mapMessageRow)),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.listAnyAssistantMessagesMentioning:query",
              "ProjectionSnapshotQuery.listAnyAssistantMessagesMentioning:decodeRow",
            ),
          ),
        );

  const listAnyFileToolActivitiesMentioning: NonNullable<
    ProjectionSnapshotQueryShape["listAnyFileToolActivitiesMentioning"]
  > = (terms) =>
    terms.length === 0
      ? Effect.succeed([])
      : listAnyFileToolActivityRowsMentioning({
          terms,
          ftsQuery: buildFtsOrQueryForTerms(terms),
        }).pipe(
          Effect.map((rows) => rows.map(mapActivityRow)),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.listAnyFileToolActivitiesMentioning:query",
              "ProjectionSnapshotQuery.listAnyFileToolActivitiesMentioning:decodeRow",
            ),
          ),
        );

  const getThreadAssetSource: NonNullable<ProjectionSnapshotQueryShape["getThreadAssetSource"]> = (
    threadId,
    source,
  ) =>
    Effect.gen(function* () {
      const [activityRow, messageRow] = yield* Effect.all([
        source.activityId === undefined
          ? Effect.succeed(Option.none())
          : getThreadActivityRowById({ threadId, activityId: source.activityId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadAssetSource:getActivity:query",
                  "ProjectionSnapshotQuery.getThreadAssetSource:getActivity:decodeRow",
                ),
              ),
            ),
        source.messageId === undefined
          ? Effect.succeed(Option.none())
          : getThreadMessageRowById({ threadId, messageId: source.messageId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadAssetSource:getMessage:query",
                  "ProjectionSnapshotQuery.getThreadAssetSource:getMessage:decodeRow",
                ),
              ),
            ),
      ]);

      return {
        activity: Option.match(activityRow, {
          onNone: () => null,
          onSome: mapActivityRow,
        }),
        message: Option.match(messageRow, {
          onNone: () => null,
          onSome: mapMessageRow,
        }),
      } satisfies ProjectionThreadAssetSource;
    });

  const loadThreadDetailById = (
    threadId: ThreadId,
    options?: {
      readonly messageLimit?: number;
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
    },
  ) =>
    Effect.gen(function* () {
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
        getActiveThreadRowById({ threadId }).pipe(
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
          const threadRow = yield* getActiveThreadRowById({ threadId }).pipe(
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

  const getLatestClientModelSelection: NonNullable<
    ProjectionSnapshotQueryShape["getLatestClientModelSelection"]
  > = (threadId) =>
    getLatestClientModelSelectionRow({ threadId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getLatestClientModelSelection:query",
          "ProjectionSnapshotQuery.getLatestClientModelSelection:decodeRow",
        ),
      ),
    );

  const getThreadMessageById: NonNullable<ProjectionSnapshotQueryShape["getThreadMessageById"]> = (
    threadId,
    messageId,
  ) =>
    getThreadMessageRowById({ threadId, messageId }).pipe(
      Effect.map(Option.map((row) => mapMessageRow(row))),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadMessageById:query",
          "ProjectionSnapshotQuery.getThreadMessageById:decodeRow",
        ),
      ),
    );

  const getThreadActivityContent: NonNullable<
    ProjectionSnapshotQueryShape["getThreadActivityContent"]
  > = Effect.fn("ProjectionSnapshotQuery.getThreadActivityContent")(
    function* (threadId, activityId) {
      const stored = yield* activityFullOutputRepository.get({ threadId, activityId });
      if (Option.isSome(stored)) {
        return stored;
      }
      const row = yield* getThreadActivityRowById({ threadId, activityId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadActivityContent:query",
            "ProjectionSnapshotQuery.getThreadActivityContent:decodeRow",
          ),
        ),
      );
      if (Option.isNone(row)) {
        return Option.none<OrchestrationThreadActivityContent>();
      }
      const extracted = extractUnprojectedActivityContent(mapActivityRow(row.value));
      if (extracted === null) {
        return Option.none<OrchestrationThreadActivityContent>();
      }
      return Option.some<OrchestrationThreadActivityContent>({
        activityId,
        content: extracted.content,
        format: extracted.format,
        truncated: false,
        byteLength: NonNegativeInt.make(Buffer.byteLength(extracted.content, "utf8")),
        compressed: false,
      });
    },
  );

  const listAuthorizedRootRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ root: Schema.String }),
    execute: () =>
      sql`
        SELECT DISTINCT workspace_root AS "root"
        FROM projection_projects
        WHERE deleted_at IS NULL
          AND workspace_root IS NOT NULL
          AND workspace_root != ''
        UNION
        SELECT DISTINCT worktree_path AS "root"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND worktree_path IS NOT NULL
          AND worktree_path != ''
      `,
  });

  const listAuthorizedWorkspaceRoots: NonNullable<
    ProjectionSnapshotQueryShape["listAuthorizedWorkspaceRoots"]
  > = () =>
    sql
      .withTransaction(
        Effect.all([
          listAuthorizedRootRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:listRoots:query",
                "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:listRoots:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:listState:query",
                "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:listState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.map(([rootRows, stateRows]) => ({
          snapshotSequence: computeSnapshotSequence(stateRows),
          roots: rootRows.map((row) => row.root),
        })),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError(
            "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:query",
          )(error);
        }),
      );

  return {
    listOpenBackgroundTasksBefore: listOpenBackgroundTasksBeforeQuery,
    getThreadLatestTurnStartContext,
    getThreadDeliveredMessageIds,
    getThreadTurnStartContext,
    getThreadProviderTurnForMessage,
    getThreadProviderTurnById,
    getActiveTurnDelegation,
    getTurnTrigger,
    getThreadIngestionContext,
    listThreadAssistantMessagesMentioning,
    listAnyAssistantMessagesMentioning,
    listAnyFileToolActivitiesMentioning,
    getThreadAssetSource,
    getThreadDetailById,
    getThreadDetailSnapshot,
    getThreadHistoryPage,
    getLatestClientModelSelection,
    getThreadMessageById,
    getThreadActivityContent,
    listAuthorizedWorkspaceRoots,
  };
}
