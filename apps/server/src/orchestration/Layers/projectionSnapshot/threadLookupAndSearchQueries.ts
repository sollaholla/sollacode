import { NonNegativeInt, type OrchestrationThreadActivityContent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { isPersistenceError, toPersistenceSqlError } from "../../../persistence/Errors.ts";
import { readProjectWorktreeFolders } from "../../../persistence/ProjectWorktreeFolders.ts";
import { type ActivityFullOutputRepository } from "../../../persistence/Services/ActivityFullOutputs.ts";
import { extractUnprojectedActivityContent } from "../../activityFullOutput.ts";
import {
  type ProjectionThreadIngestionContext,
  type ProjectionThreadAssetSource,
  type ProjectionSnapshotQueryShape,
} from "../../Services/ProjectionSnapshotQuery.ts";
import {
  THREAD_INGESTION_MESSAGE_LIMIT,
  computeSnapshotSequence,
  mapProposedPlanRow,
  mapMessageRow,
  mapActivityRow,
  taskTitleFromRow,
  toPersistenceSqlOrDecodeError,
} from "./rowSchemas.ts";
import type { SnapshotPreparedQueries } from "./snapshotPreparedQueries.ts";
import type { ThreadPreparedQueries } from "./threadPreparedQueries.ts";

export function makeThreadLookupAndSearchQueries(deps: {
  readonly sql: SqlClient.SqlClient;
  readonly activityFullOutputRepository: ActivityFullOutputRepository["Service"];
  readonly snapshotQueries: SnapshotPreparedQueries;
  readonly threadQueries: ThreadPreparedQueries;
}) {
  const { sql, activityFullOutputRepository } = deps;
  const { listProjectionStateRows, getActiveThreadRowById } = deps.snapshotQueries;
  const {
    listRecentThreadMessageRowsByThread,
    listThreadProposedPlanRowsByThread,
    getLatestClientModelSelectionRow,
    getThreadActivityRowById,
    getThreadMessageRowById,
    buildFtsOrQueryForTerms,
    listThreadAssistantMessageRowsMentioning,
    listAnyAssistantMessageRowsMentioning,
    listAnyFileToolActivityRowsMentioning,
    getLatestTaskTitleRow,
  } = deps.threadQueries;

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

  const listProjectWorktreeFolders: NonNullable<
    ProjectionSnapshotQueryShape["listProjectWorktreeFolders"]
  > = () =>
    readProjectWorktreeFolders(sql).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listProjectWorktreeFolders:query",
          "ProjectionSnapshotQuery.listProjectWorktreeFolders:decodeRows",
        ),
      ),
    );

  return {
    getThreadIngestionContext,
    listThreadAssistantMessagesMentioning,
    listAnyAssistantMessagesMentioning,
    listAnyFileToolActivitiesMentioning,
    getThreadAssetSource,
    getLatestClientModelSelection,
    getThreadMessageById,
    getThreadActivityContent,
    listAuthorizedWorkspaceRoots,
    listProjectWorktreeFolders,
  };
}
