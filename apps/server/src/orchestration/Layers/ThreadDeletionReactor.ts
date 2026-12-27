import { CheckpointRef, type ThreadId } from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ThreadArtifactService } from "../../artifacts/ThreadArtifactService.ts";
import { CheckpointStore } from "../../checkpointing/CheckpointStore.ts";
import {
  checkpointRefForThreadTurn,
  checkpointRefPrefixForThread,
} from "../../checkpointing/Utils.ts";
import { ServerConfig } from "../../config.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { removeMcpShellBridgeForThread } from "../../mcp/McpShellBridge.ts";
import {
  listUnfinishedThreadDeletions,
  purgeDeletedThreadPersistence,
} from "../../persistence/DeletedThreadPersistence.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import { removeOversizedTurnInputsForThread } from "../oversizedTurnInputSpill.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ThreadDeletionReactor,
  type ThreadDeletionReactorShape,
} from "../Services/ThreadDeletionReactor.ts";

/** Shared constructor keeps deletion cleanup tests on the same drainable queue as production. */
export const makeThreadDeletionWorker = <R, E>(
  process: (threadId: ThreadId) => Effect.Effect<void, E, R>,
) => makeDrainableWorker(process);

export const logCleanupCauseUnlessInterrupted = <R, E>({
  effect,
  message,
  threadId,
}: {
  readonly effect: Effect.Effect<void, E, R>;
  readonly message: string;
  readonly threadId: ThreadId;
}): Effect.Effect<void, E, R> =>
  effect.pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.failCause(cause);
      }
      return Effect.logDebug(message, {
        threadId,
        cause: Cause.pretty(cause),
      });
    }),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projection = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const terminalManager = yield* TerminalManager.TerminalManager;
  const threadArtifacts = yield* ThreadArtifactService;
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig);
  const checkpointStoreOption = yield* Effect.serviceOption(CheckpointStore);
  const mcpRegistryOption = yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry);

  const revokeThreadMcpCredentials = (threadId: ThreadId) =>
    logCleanupCauseUnlessInterrupted({
      effect: (Option.isSome(mcpRegistryOption)
        ? mcpRegistryOption.value.revokeThread(threadId)
        : McpSessionRegistry.revokeActiveMcpThread(threadId)
      ).pipe(
        Effect.andThen(Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId))),
      ),
      message: "thread cleanup skipped MCP credential revocation",
      threadId,
    });

  const removeThreadMcpShellBridge = (threadId: ThreadId) => {
    if (Option.isNone(serverConfigOption)) {
      return Effect.void;
    }
    const stateDir = serverConfigOption.value.stateDir;
    return logCleanupCauseUnlessInterrupted({
      effect: Effect.promise(() => removeMcpShellBridgeForThread(threadId, stateDir)),
      message: "thread cleanup skipped MCP shell bridge removal",
      threadId,
    });
  };

  const stopProviderSession = (threadId: ThreadId) =>
    logCleanupCauseUnlessInterrupted({
      effect: providerService.stopSession({ threadId }),
      message: "thread deletion cleanup skipped provider session stop",
      threadId,
    });

  const closeThreadTerminals = (threadId: ThreadId) =>
    logCleanupCauseUnlessInterrupted({
      effect: terminalManager.close({ threadId, deleteHistory: true }),
      message: "thread deletion cleanup skipped terminal close",
      threadId,
    });

  const deleteThreadArtifacts = (threadId: ThreadId) =>
    logCleanupCauseUnlessInterrupted({
      effect: threadArtifacts.cleanupDeletedThread(threadId).pipe(Effect.asVoid),
      message: "thread deletion cleanup skipped artifact removal",
      threadId,
    });

  const deleteOversizedTurnInputs = (threadId: ThreadId) => {
    if (
      Option.isNone(fileSystemOption) ||
      Option.isNone(pathOption) ||
      Option.isNone(serverConfigOption)
    ) {
      return Effect.void;
    }
    return logCleanupCauseUnlessInterrupted({
      effect: removeOversizedTurnInputsForThread({
        stateDir: serverConfigOption.value.stateDir,
        threadId,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystemOption.value),
        Effect.provideService(Path.Path, pathOption.value),
      ),
      message: "thread deletion cleanup skipped oversized turn input removal",
      threadId,
    });
  };

  const deleteThreadCheckpointRefs = (threadId: ThreadId) => {
    if (Option.isNone(checkpointStoreOption)) {
      return Effect.void;
    }
    const checkpointStore = checkpointStoreOption.value;
    return logCleanupCauseUnlessInterrupted({
      effect: Effect.gen(function* () {
        const contextRows = yield* sql<{
          readonly worktreePath: string | null;
          readonly workspaceRoot: string | null;
        }>`
          SELECT
            t.worktree_path AS "worktreePath",
            p.workspace_root AS "workspaceRoot"
          FROM projection_threads AS t
          LEFT JOIN projection_projects AS p ON p.project_id = t.project_id
          WHERE t.thread_id = ${threadId}
          LIMIT 1
        `;
        const row = contextRows[0];
        if (!row) return;
        const candidateCwds = [row.worktreePath, row.workspaceRoot].filter(
          (cwd): cwd is string => typeof cwd === "string" && cwd.trim().length > 0,
        );
        let gitCwd: string | undefined;
        for (const cwd of candidateCwds) {
          const isRepo = yield* checkpointStore
            .isGitRepository(cwd)
            .pipe(Effect.orElseSucceed(() => false));
          if (isRepo) {
            gitCwd = cwd;
            break;
          }
        }
        if (!gitCwd) return;
        if (checkpointStore.deleteCheckpointRefsByPrefix) {
          yield* checkpointStore.deleteCheckpointRefsByPrefix({
            cwd: gitCwd,
            refPrefix: checkpointRefPrefixForThread(threadId),
          });
          return;
        }
        const turnRefs = yield* sql<{ readonly checkpointRef: string }>`
          SELECT DISTINCT checkpoint_ref AS "checkpointRef"
          FROM projection_turns
          WHERE thread_id = ${threadId} AND checkpoint_ref IS NOT NULL
        `;
        const refs = new Set<CheckpointRef>([checkpointRefForThreadTurn(threadId, 0)]);
        for (const entry of turnRefs) {
          refs.add(CheckpointRef.make(entry.checkpointRef));
        }
        yield* checkpointStore.deleteCheckpointRefs({
          cwd: gitCwd,
          checkpointRefs: [...refs],
        });
      }),
      message: "thread deletion cleanup skipped git checkpoint ref removal",
      threadId,
    });
  };

  const purgeThreadPersistence = (threadId: ThreadId) =>
    logCleanupCauseUnlessInterrupted({
      effect: purgeDeletedThreadPersistence(threadId),
      message: "thread deletion cleanup skipped persisted conversation purge",
      threadId,
    });

  const processThreadDeleted = Effect.fn("processThreadDeleted")(function* (threadId: ThreadId) {
    yield* revokeThreadMcpCredentials(threadId);
    yield* removeThreadMcpShellBridge(threadId);
    yield* stopProviderSession(threadId);
    yield* closeThreadTerminals(threadId);
    yield* deleteThreadArtifacts(threadId);
    yield* deleteOversizedTurnInputs(threadId);
    yield* deleteThreadCheckpointRefs(threadId);
    yield* purgeThreadPersistence(threadId);
  });

  const revokeArchivedThreadMcpImmediately = (threadId: ThreadId) =>
    logCleanupCauseUnlessInterrupted({
      effect: projection
        .getThreadShellById(threadId)
        .pipe(
          Effect.flatMap((active) =>
            Option.isNone(active) ? revokeThreadMcpCredentials(threadId) : Effect.void,
          ),
        ),
      message: "archive cleanup skipped immediate MCP credential revocation",
      threadId,
    });

  const cleanupArchivedThread = (threadId: ThreadId) =>
    logCleanupCauseUnlessInterrupted({
      effect: projection.getThreadShellById(threadId).pipe(
        Effect.flatMap((active) =>
          Option.isNone(active)
            ? Effect.gen(function* () {
                yield* revokeThreadMcpCredentials(threadId);
                yield* removeThreadMcpShellBridge(threadId);
                yield* logCleanupCauseUnlessInterrupted({
                  effect: terminalManager.close({ threadId }),
                  message: "archive cleanup skipped closing thread terminals",
                  threadId,
                });
              })
            : Effect.void,
        ),
      ),
      message: "archive cleanup skipped archived thread teardown",
      threadId,
    });

  const processThreadDeletedSafely = (threadId: ThreadId) =>
    processThreadDeleted(threadId).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("thread deletion reactor failed to clean up a deleted thread", {
          threadId,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const worker = yield* makeThreadDeletionWorker(processThreadDeletedSafely);
  const archiveWorker = yield* makeDrainableWorker(cleanupArchivedThread);

  const start: ThreadDeletionReactorShape["start"] = Effect.fn("start")(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
        if (event.type === "thread.deleted") {
          return revokeThreadMcpCredentials(event.payload.threadId).pipe(
            Effect.andThen(worker.enqueue(event.payload.threadId)),
          );
        }
        if (event.type === "thread.archived") {
          return revokeArchivedThreadMcpImmediately(event.payload.threadId).pipe(
            Effect.andThen(archiveWorker.enqueue(event.payload.threadId)),
          );
        }
        return Effect.void;
      }),
    );
    // The stream offers each deletion once. One whose cleanup a restart cut
    // short, or that failed, keeps its row marked deleted with its history
    // intact, so finish those on every start.
    const unfinished = yield* listUnfinishedThreadDeletions().pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.catch((cause) =>
        Effect.logWarning("thread deletion reactor could not list unfinished deletions", {
          cause,
        }).pipe(Effect.as<ReadonlyArray<ThreadId>>([])),
      ),
    );
    yield* Effect.forEach(unfinished, (threadId) => worker.enqueue(threadId), { discard: true });
  });

  return {
    start,
    drain: worker.drain.pipe(Effect.andThen(archiveWorker.drain)),
  } satisfies ThreadDeletionReactorShape;
});

export const ThreadDeletionReactorLive = Layer.effect(ThreadDeletionReactor, make);
