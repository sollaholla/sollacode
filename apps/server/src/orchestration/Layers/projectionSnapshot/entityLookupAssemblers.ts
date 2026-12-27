import type {
  OrchestrationCheckpointSummary,
  OrchestrationProject,
  OrchestrationProjectShell,
  OrchestrationThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type {
  ProjectionFullThreadDiffContext,
  ProjectionSnapshotCounts,
  ProjectionSnapshotQueryShape,
  ProjectionThreadCheckpointContext,
} from "../../Services/ProjectionSnapshotQuery.ts";
import {
  buildLatestToolSummaryByThread,
  buildSearchSnippet,
  computeSnapshotSequence,
  escapeLikePattern,
  mapBackgroundTasks,
  mapLatestTurn,
  mapPendingWork,
  mapProjectShellRow,
  mapSessionRow,
  toPersistenceSqlOrDecodeError,
} from "./rowSchemas.ts";
import type { SnapshotAssemblerDeps } from "./snapshotAssemblerShared.ts";

export function makeEntityLookupAssemblers(
  deps: Pick<
    SnapshotAssemblerDeps,
    "sql" | "repositoryIdentityResolver" | "snapshotQueries" | "threadQueries"
  >,
) {
  const { sql, repositoryIdentityResolver } = deps;
  const {
    listProjectionStateRows,
    readProjectionCounts,
    searchActiveThreadTitleRows,
    searchActiveThreadRows,
    getActiveProjectRowByWorkspaceRoot,
    getActiveProjectRowById,
    getFirstActiveThreadIdByProject,
    getThreadCheckpointContextThreadRow,
    getActiveThreadRowById,
  } = deps.snapshotQueries;
  const {
    getThreadSessionRowByThread,
    getLatestTurnRowByThread,
    listLatestToolRowsByThread,
    listCheckpointRowsByThread,
    getFullThreadDiffContextRow,
  } = deps.threadQueries;

  const getSnapshotSequence: ProjectionSnapshotQueryShape["getSnapshotSequence"] = () =>
    listProjectionStateRows(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getSnapshotSequence:query",
          "ProjectionSnapshotQuery.getSnapshotSequence:decodeRows",
        ),
      ),
      Effect.map((stateRows) => ({
        snapshotSequence: computeSnapshotSequence(stateRows),
      })),
    );

  const getCounts: ProjectionSnapshotQueryShape["getCounts"] = () =>
    readProjectionCounts(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getCounts:query",
          "ProjectionSnapshotQuery.getCounts:decodeRow",
        ),
      ),
      Effect.map(
        (row): ProjectionSnapshotCounts => ({
          projectCount: row.projectCount,
          threadCount: row.threadCount,
        }),
      ),
    );

  const searchThreads: ProjectionSnapshotQueryShape["searchThreads"] = Effect.fn(
    "ProjectionSnapshotQuery.searchThreads",
  )(function* (input) {
    const escapedQuery = escapeLikePattern(input.query);
    const trimmedForFts = input.query.trim();
    const ftsQuery =
      [...trimmedForFts].length >= 3 ? `"${trimmedForFts.replaceAll('"', '""')}"` : null;
    const limit = input.limit ?? 50;
    const pattern = `%${escapedQuery}%`;
    // Short 1–2 character queries cannot use the trigram FTS index; restrict
    // them to thread titles rather than triggering a full-table LIKE scan over
    // every persisted message body.
    const rows = yield* (
      ftsQuery !== null
        ? searchActiveThreadRows({ pattern, ftsQuery, limit })
        : searchActiveThreadTitleRows({ pattern, limit })
    ).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.searchThreads:query",
          "ProjectionSnapshotQuery.searchThreads:decodeRows",
        ),
      ),
    );
    return {
      matches: rows.map((row) => ({
        threadId: row.threadId,
        projectId: row.projectId,
        source: row.source,
        snippet: buildSearchSnippet(row.matchText, input.query),
        messageCreatedAt: row.messageCreatedAt,
        threadTitle: row.threadTitle,
        archived: row.archived !== 0,
      })),
    };
  });

  const getActiveProjectByWorkspaceRoot: ProjectionSnapshotQueryShape["getActiveProjectByWorkspaceRoot"] =
    (workspaceRoot) =>
      getActiveProjectRowByWorkspaceRoot({ workspaceRoot }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:query",
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:decodeRow",
          ),
        ),
        Effect.flatMap((option) =>
          Option.isNone(option)
            ? Effect.succeed(Option.none<OrchestrationProject>())
            : repositoryIdentityResolver.resolve(option.value.workspaceRoot).pipe(
                Effect.map((repositoryIdentity) =>
                  Option.some({
                    id: option.value.projectId,
                    title: option.value.title,
                    workspaceRoot: option.value.workspaceRoot,
                    repositoryIdentity,
                    defaultModelSelection: option.value.defaultModelSelection,
                    scripts: option.value.scripts,
                    createdAt: option.value.createdAt,
                    updatedAt: option.value.updatedAt,
                    deletedAt: option.value.deletedAt,
                  } satisfies OrchestrationProject),
                ),
              ),
        ),
      );

  const getProjectShellById: ProjectionSnapshotQueryShape["getProjectShellById"] = (
    projectId,
    options,
  ) =>
    getActiveProjectRowById({ projectId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectShellById:query",
          "ProjectionSnapshotQuery.getProjectShellById:decodeRow",
        ),
      ),
      Effect.flatMap((option) => {
        if (Option.isNone(option)) return Effect.succeed(Option.none<OrchestrationProjectShell>());
        if (options?.repositoryIdentity === false) {
          const { repositoryIdentity: _, ...shell } = mapProjectShellRow(option.value, null);
          return Effect.succeed(Option.some<OrchestrationProjectShell>(shell));
        }
        return repositoryIdentityResolver
          .resolve(option.value.workspaceRoot)
          .pipe(
            Effect.map((repositoryIdentity) =>
              Option.some(mapProjectShellRow(option.value, repositoryIdentity)),
            ),
          );
      }),
    );

  const getFirstActiveThreadIdByProjectId: ProjectionSnapshotQueryShape["getFirstActiveThreadIdByProjectId"] =
    (projectId) =>
      getFirstActiveThreadIdByProject({ projectId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:query",
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:decodeRow",
          ),
        ),
        Effect.map(Option.map((row) => row.threadId)),
      );

  const getThreadCheckpointContext: ProjectionSnapshotQueryShape["getThreadCheckpointContext"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadCheckpointContextThreadRow({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:decodeRow",
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadCheckpointContext>();
      }

      const checkpointRows = yield* listCheckpointRowsByThread({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:decodeRows",
          ),
        ),
      );

      return Option.some({
        threadId: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        workspaceRoot: threadRow.value.workspaceRoot,
        worktreePath: threadRow.value.worktreePath,
        checkpoints: checkpointRows.map(
          (row): OrchestrationCheckpointSummary => ({
            turnId: row.turnId,
            checkpointTurnCount: row.checkpointTurnCount,
            checkpointRef: row.checkpointRef,
            status: row.status,
            files: row.files,
            assistantMessageId: row.assistantMessageId,
            completedAt: row.completedAt,
          }),
        ),
      });
    });

  const getFullThreadDiffContext: NonNullable<
    ProjectionSnapshotQueryShape["getFullThreadDiffContext"]
  > = (threadId, toTurnCount) =>
    Effect.gen(function* () {
      const row = yield* getFullThreadDiffContextRow({
        threadId,
        checkpointTurnCount: toTurnCount,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFullThreadDiffContext:query",
            "ProjectionSnapshotQuery.getFullThreadDiffContext:decodeRow",
          ),
        ),
      );
      if (Option.isNone(row)) {
        return Option.none<ProjectionFullThreadDiffContext>();
      }

      return Option.some({
        threadId: row.value.threadId,
        projectId: row.value.projectId,
        workspaceRoot: row.value.workspaceRoot,
        worktreePath: row.value.worktreePath,
        latestCheckpointTurnCount: row.value.latestCheckpointTurnCount ?? 0,
        toCheckpointRef: row.value.toCheckpointRef,
      });
    });

  const getThreadShellById: ProjectionSnapshotQueryShape["getThreadShellById"] = (threadId) =>
    Effect.gen(function* () {
      const [threadRow, latestTurnRow, sessionRow, latestToolRows] = yield* Effect.all([
        getActiveThreadRowById({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getThread:query",
              "ProjectionSnapshotQuery.getThreadShellById:getThread:decodeRow",
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getLatestTurn:query",
              "ProjectionSnapshotQuery.getThreadShellById:getLatestTurn:decodeRow",
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getSession:query",
              "ProjectionSnapshotQuery.getThreadShellById:getSession:decodeRow",
            ),
          ),
        ),
        listLatestToolRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:listLatestTools:query",
              "ProjectionSnapshotQuery.getThreadShellById:listLatestTools:decodeRows",
            ),
          ),
        ),
      ]);

      if (Option.isNone(threadRow)) {
        return Option.none<OrchestrationThreadShell>();
      }

      const latestToolSummary =
        buildLatestToolSummaryByThread(latestToolRows).get(threadRow.value.threadId) ?? null;

      return Option.some({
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
        backgroundTasks: mapBackgroundTasks(threadRow.value),
        session: Option.isSome(sessionRow) ? mapSessionRow(sessionRow.value) : null,
        latestUserMessageAt: threadRow.value.latestUserMessageAt,
        latestToolSummary,
        hasPendingApprovals: threadRow.value.pendingApprovalCount > 0,
        hasPendingUserInput: threadRow.value.pendingUserInputCount > 0,
        hasActionableProposedPlan: threadRow.value.hasActionableProposedPlan > 0,
      } satisfies OrchestrationThreadShell);
    });

  const getThreadLifecycleState: NonNullable<
    ProjectionSnapshotQueryShape["getThreadLifecycleState"]
  > = (threadId) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{
        readonly archivedAt: string | null;
        readonly deletedAt: string | null;
      }>`
        SELECT archived_at AS "archivedAt", deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE thread_id = ${threadId}
        LIMIT 1
      `;
      if (row) {
        if (row.deletedAt !== null) return "deleted" as const;
        if (row.archivedAt !== null) return "archived" as const;
        return "active" as const;
      }
      const [deletedTombstone] = yield* sql<{ readonly present: number }>`
        SELECT 1 AS "present"
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type = 'thread.deleted'
        LIMIT 1
      `;
      return deletedTombstone ? ("deleted" as const) : ("absent" as const);
    }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadLifecycleState:query",
          "ProjectionSnapshotQuery.getThreadLifecycleState:decodeRow",
        ),
      ),
    );

  return {
    getSnapshotSequence,
    getCounts,
    searchThreads,
    getActiveProjectByWorkspaceRoot,
    getProjectShellById,
    getFirstActiveThreadIdByProjectId,
    getThreadCheckpointContext,
    getFullThreadDiffContext,
    getThreadShellById,
    getThreadLifecycleState,
  };
}
