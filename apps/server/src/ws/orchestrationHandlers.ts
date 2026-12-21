import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { VibeBoards } from "../vibe/VibeBoards.ts";
import { makeOrchestrationCommandLifecycleDispatcher } from "../orchestration/dispatchCommandWithLifecycle.ts";
import {
  assembleProjectStatistics,
  attachmentBytesByThreadSegment,
} from "../orchestration/projectStatistics.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import {
  AuthTerminalOperateScope,
  OrchestrationDispatchCommandError,
  type OrchestrationEvent,
  type OrchestrationThreadStreamItem,
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetSnapshotError,
  OrchestrationSearchThreadsError,
  OrchestrationGetProjectStatisticsError,
  OrchestrationGetTurnDiffError,
  ORCHESTRATION_WS_METHODS,
} from "@t3tools/contracts";
import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfig from "../config.ts";
import {
  projectActivityEvent,
  projectThreadDetailSnapshot,
} from "../orchestration/ActivityPayloadProjection.ts";
import { orchestrationCommandRequiresTerminalScope } from "../auth/RpcAuthorization.ts";
import { normalizeDispatchCommand } from "../orchestration/Normalizer.ts";
import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadSubscriptionRegistry from "../orchestration/Services/ThreadSubscriptionRegistry.ts";
import * as ThreadPendingWorkSignal from "../persistence/Services/ThreadPendingWorkSignal.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { deleteArchivedThreads } from "../archivedThreadRetention.ts";
import { PausedThreadResumer } from "../orchestration/PausedThreadResumer.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProjectionLiveBuffer from "../stream/ProjectionLiveBuffer.ts";
import * as ProjectFolderUsage from "../project/ProjectFolderUsage.ts";
import {
  THREAD_RESUME_MAX_EVENTS,
  coalesceThreadStream,
  coalesceThreadStreamItems,
  isThreadDetailEvent,
} from "./helpers.ts";
import { makeBootstrapTurnStartDispatcher } from "./orchestrationBootstrapTurn.ts";
import {
  PROJECTION_LIVE_BUFFER_CAPACITY,
  makeOrchestrationShellSubscription,
} from "./orchestrationShellStream.ts";
import {
  isOrchestrationDispatchCommandError,
  type OrchestrationWsHandlers,
  type WsRpcSessionContext,
} from "./shared.ts";
import { makeWorkspaceAuthorizer } from "./workspaceAuthorization.ts";

export const makeOrchestrationRpcHandlers = (ctx: WsRpcSessionContext) =>
  Effect.gen(function* () {
    const {
      observeRpcEffect,
      observeRpcStream,
      observeRpcStreamEffect,
      toDispatchCommandError,
      serverEventId,
      serverCommandId,
    } = ctx;
    const crypto = yield* Crypto.Crypto;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const vibeStore = yield* Effect.serviceOption(VibeStore);
    const vibeBoards = yield* Effect.serviceOption(VibeBoards);
    const threadSubscriptionRegistry = yield* ThreadSubscriptionRegistry.ThreadSubscriptionRegistry;
    const orchestrationEngine = yield* OrchestrationEngine.OrchestrationEngineService;
    const pausedThreadResumer = yield* PausedThreadResumer;
    const commandReceipts = yield* OrchestrationCommandReceiptRepository;
    const threadPendingWorkSignal = yield* ThreadPendingWorkSignal.ThreadPendingWorkSignal;
    const checkpointDiffQuery = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const config = yield* ServerConfig.ServerConfig;
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const projectFolderUsage = yield* ProjectFolderUsage.ProjectFolderUsage;
    const workspaceAuth = yield* makeWorkspaceAuthorizer;

    const subscribeShellStream = makeOrchestrationShellSubscription({
      projectionSnapshotQuery,
      threadSubscriptionRegistry,
      orchestrationEngine,
      threadPendingWorkSignal,
    });

    const dispatchBootstrapTurnStart = makeBootstrapTurnStartDispatcher({
      serverEventId,
      serverCommandId,
      projectionSnapshotQuery,
      orchestrationEngine,
      gitWorkflow,
      vcsStatusBroadcaster,
      projectSetupScriptRunner,
      workspaceAuth,
    });

    const { dispatchNormalizedCommand, dispatchNormalizedCommandWithLifecycle } =
      makeOrchestrationCommandLifecycleDispatcher({
        projectionSnapshotQuery,
        orchestrationEngine,
        startup,
        terminalManager,
        commandReceipts,
        ...(Option.isSome(vibeStore) ? { vibeStore: vibeStore.value } : {}),
        ...(Option.isSome(vibeBoards) ? { vibeBoards: vibeBoards.value } : {}),
        dispatchBootstrapTurnStart,
        toDispatchCommandError,
      });

    const handlers: OrchestrationWsHandlers = {
      [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command) => {
        const executeDispatch = Effect.gen(function* () {
          const normalizedCommand = yield* normalizeDispatchCommand(command);
          return yield* dispatchNormalizedCommandWithLifecycle(normalizedCommand);
        }).pipe(
          Effect.mapError((cause) =>
            isOrchestrationDispatchCommandError(cause)
              ? cause
              : new OrchestrationDispatchCommandError({
                  message: "Failed to dispatch orchestration command",
                  cause,
                }),
          ),
        );

        return observeRpcEffect(
          ORCHESTRATION_WS_METHODS.dispatchCommand,
          orchestrationCommandRequiresTerminalScope(command)
            ? ctx.authorizeEffect(AuthTerminalOperateScope, executeDispatch)
            : executeDispatch,
          { "rpc.aggregate": "orchestration" },
        );
      },
      [ORCHESTRATION_WS_METHODS.getTurnDiff]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.getTurnDiff,
          checkpointDiffQuery.getTurnDiff(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationGetTurnDiffError({
                  message: "Failed to load turn diff",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.getFullThreadDiff]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.getFullThreadDiff,
          checkpointDiffQuery.getFullThreadDiff(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationGetFullThreadDiffError({
                  message: "Failed to load full thread diff",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.searchThreads]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.searchThreads,
          projectionSnapshotQuery.searchThreads(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Failed to search threads",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.getProjectStatistics]: () =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.getProjectStatistics,
          Effect.gen(function* () {
            const readRows = projectionSnapshotQuery.getProjectStatisticsRows;
            if (readRows === undefined) {
              return yield* new OrchestrationGetProjectStatisticsError({
                message: "Project statistics are unavailable on this server.",
              });
            }
            // The folder may not exist yet: nothing attached is nothing stored.
            const names = yield* fileSystem
              .readDirectory(config.attachmentsDir)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
            const files = yield* Effect.forEach(
              names,
              (name) =>
                fileSystem.stat(path.join(config.attachmentsDir, name)).pipe(
                  Effect.map((info) => ({
                    name,
                    bytes: info.type === "File" ? Number(info.size) : 0,
                  })),
                  Effect.orElseSucceed(() => ({ name, bytes: 0 })),
                ),
              { concurrency: 16 },
            );
            const attachmentBytes = attachmentBytesByThreadSegment(files);
            const attachmentBytesById = new Map<string, number>();
            for (const file of files) {
              const id = path.parse(file.name).name;
              attachmentBytesById.set(id, (attachmentBytesById.get(id) ?? 0) + file.bytes);
            }
            const rows = yield* readRows().pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetProjectStatisticsError({
                    message: "Failed to load project statistics",
                    cause,
                  }),
              ),
            );
            const vibeProjectAttachments = Option.isSome(vibeStore)
              ? yield* vibeStore.value
                  .listAllProjectAttachmentIds()
                  .pipe(Effect.orElseSucceed(() => []))
              : [];
            const threadSegmentsByProject = new Map<string, Set<string>>();
            for (const thread of rows.threads) {
              const segment = toSafeThreadAttachmentSegment(thread.threadId);
              if (segment === null) continue;
              let set = threadSegmentsByProject.get(thread.projectId);
              if (!set) {
                set = new Set();
                threadSegmentsByProject.set(thread.projectId, set);
              }
              set.add(segment);
            }
            const vibeExtraBytesByProject = new Map<string, number>();
            for (const entry of vibeProjectAttachments) {
              const threadSegments = threadSegmentsByProject.get(entry.projectId);
              let extra = 0;
              for (const attachmentId of entry.attachmentIds) {
                // Only count files not already matched by a live thread segment.
                const matchedThread =
                  threadSegments !== undefined &&
                  [...threadSegments].some((seg) =>
                    attachmentId.toLowerCase().startsWith(`${seg}-`),
                  );
                if (!matchedThread) {
                  extra += attachmentBytesById.get(attachmentId) ?? 0;
                }
              }
              if (extra > 0) vibeExtraBytesByProject.set(entry.projectId, extra);
            }
            const nowEpochMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
            return assembleProjectStatistics({
              rows,
              attachmentBytes: (threadId) =>
                attachmentBytes.get(toSafeThreadAttachmentSegment(threadId) ?? "") ?? 0,
              projectExtraAttachmentBytes: (projectId) =>
                vibeExtraBytesByProject.get(projectId) ?? 0,
              nowEpochMs,
            });
          }),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.subscribeProjectFolders]: (_input) =>
        observeRpcStream(
          ORCHESTRATION_WS_METHODS.subscribeProjectFolders,
          projectFolderUsage.stream,
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.measureProjectFolders]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.measureProjectFolders,
          projectFolderUsage.refresh(input.projectIds).pipe(Effect.as({})),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.subscribeShell]: (input) =>
        observeRpcStreamEffect(
          ORCHESTRATION_WS_METHODS.subscribeShell,
          subscribeShellStream(input),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]: (_input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
          projectionSnapshotQuery.getArchivedShellSnapshot().pipe(
            Effect.tapError((cause) =>
              Effect.logError("orchestration archived shell snapshot load failed", { cause }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestrationGetSnapshotError({
                  message: "Failed to load archived orchestration shell snapshot",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.deleteArchivedThreads]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.deleteArchivedThreads,
          ("threadIds" in input
            ? deleteArchivedThreads(input.threadIds, {
                archiveSnapshotSequence: input.snapshotSequence,
              })
            : projectionSnapshotQuery.getArchivedShellSnapshot().pipe(
                Effect.flatMap((snapshot) =>
                  deleteArchivedThreads(
                    snapshot.threads.flatMap((thread) =>
                      thread.archivedAt !== null &&
                      Date.parse(thread.archivedAt) <= Date.parse(input.archivedBefore)
                        ? [thread.id]
                        : [],
                    ),
                    { archivedBefore: input.archivedBefore },
                  ),
                ),
              )
          ).pipe(
            Effect.provideService(
              OrchestrationEngine.OrchestrationEngineService,
              orchestrationEngine,
            ),
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.tapError((cause) =>
              Effect.logError("archived thread cleanup failed", { cause }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestrationDispatchCommandError({
                  message: "Failed to delete archived chats",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.resumePausedThreads]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.resumePausedThreads,
          pausedThreadResumer.resume(input).pipe(
            Effect.tap(() => {
              const selection = input.modelSelection;
              if (Option.isNone(vibeBoards) || selection === undefined) return Effect.void;
              return Effect.forEach(
                input.threadIds,
                (threadId) =>
                  vibeBoards.value
                    .syncRoleModelFromChat({
                      threadId,
                      modelSelection: selection,
                    })
                    .pipe(Effect.ignoreCause({ log: true })),
                { discard: true },
              );
            }),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.stopResumingThreads]: () =>
        observeRpcEffect(ORCHESTRATION_WS_METHODS.stopResumingThreads, pausedThreadResumer.stop, {
          "rpc.aggregate": "orchestration",
        }),
      [ORCHESTRATION_WS_METHODS.subscribeThread]: (input) =>
        observeRpcStreamEffect(
          ORCHESTRATION_WS_METHODS.subscribeThread,
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              threadSubscriptionRegistry.acquireDetail(input.threadId),
              threadSubscriptionRegistry.release,
            );
            const isThisThreadDetailEvent = (event: OrchestrationEvent) =>
              event.aggregateKind === "thread" &&
              event.aggregateId === input.threadId &&
              isThreadDetailEvent(event);

            const liveStream = orchestrationEngine.streamDomainEvents.pipe(
              Stream.filter(isThisThreadDetailEvent),
              Stream.map((event) => ({
                kind: "event" as const,
                event: projectActivityEvent(event),
              })),
            );

            // Attach live delivery before reading either replay or snapshot state.
            // Otherwise an event published while the snapshot is loading is lost.
            const liveBuffer = yield* ProjectionLiveBuffer.make<OrchestrationThreadStreamItem>({
              capacity: PROJECTION_LIVE_BUFFER_CAPACITY,
              resyncItem: { kind: "resync-required" },
            });
            yield* Effect.forkScoped(liveStream.pipe(Stream.runForEach(liveBuffer.offer)), {
              startImmediately: true,
            });
            const bufferedLiveStream = coalesceThreadStream(liveBuffer.stream);
            const synchronizedThenLive =
              input.requestCompletionMarker === true
                ? Stream.concat(
                    Stream.fromEffect(
                      liveBuffer
                        .offer({ kind: "synchronized" })
                        .pipe(
                          Effect.andThen(liveBuffer.takeAll),
                          Effect.map(coalesceThreadStreamItems),
                        ),
                    ).pipe(Stream.flatMap((items) => Stream.fromIterable(items))),
                    bufferedLiveStream,
                  )
                : bufferedLiveStream;

            // When the client already loaded the snapshot over HTTP it passes
            // that snapshot's sequence, and we resume the live subscription by
            // replaying persisted events after it instead of re-sending the
            // (potentially multi-KB) snapshot frame over the socket.
            //
            // The live PubSub subscription must be attached *before* draining
            // the catch-up replay, otherwise events published during the replay
            // window are dropped (they are past the persisted tail the replay
            // read, but the live stream is not yet subscribed). So fork the
            // live stream into a buffer bound to this stream's scope, then emit
            // catch-up followed by the buffered/ongoing live events. Overlapping
            // events are deduped by sequence on the client.
            //
            // The catch-up read is THREAD-scoped: it reads only this thread's
            // persisted events after the cursor (via the per-stream index),
            // rather than the global range. The old global scan meant any
            // thread not continuously viewed blew a global-sequence gap cap
            // within minutes of wall-clock drift and fell through to a full
            // uncompressed snapshot — even when the thread itself was idle.
            // Now an idle thread replays ~0 events regardless of global drift,
            // and only a thread that has itself produced more than
            // THREAD_RESUME_MAX_EVENTS new events falls back to a snapshot.
            // Reading one past the cap detects that overflow; the read is
            // bounded so a stale cursor can never decode an unbounded range.
            // A cursor ahead of the authoritative head is invalid, so it also
            // resets from a fresh snapshot (like subscribeShell above).
            if (input.afterSequence !== undefined) {
              const afterSequence = input.afterSequence;
              const headSequence = yield* orchestrationEngine.latestSequence;
              if (afterSequence <= headSequence) {
                const threadCatchUpEvents = yield* Stream.runCollect(
                  orchestrationEngine.readThreadEvents(
                    input.threadId,
                    afterSequence,
                    THREAD_RESUME_MAX_EVENTS + 1,
                    headSequence,
                  ),
                ).pipe(
                  Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationGetSnapshotError({
                        message: `Failed to replay thread ${input.threadId} events`,
                        cause,
                      }),
                  ),
                );
                if (threadCatchUpEvents.length <= THREAD_RESUME_MAX_EVENTS) {
                  const catchUpStream = Stream.fromIterable(
                    threadCatchUpEvents.filter(isThisThreadDetailEvent).map((event) => ({
                      kind: "event" as const,
                      event: projectActivityEvent(event),
                    })),
                  );
                  return Stream.concat(catchUpStream, synchronizedThenLive);
                }
                // This one thread has more than the cap of new events: a fresh
                // snapshot is cheaper than replaying them one at a time.
              }
              // Cursor ahead of authoritative state (or thread gap too large):
              // fall through to the snapshot path so the client converges from
              // a fresh thread detail instead of an unbounded replay.
            }

            const snapshot = yield* projectionSnapshotQuery
              .getThreadDetailSnapshot(input.threadId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationGetSnapshotError({
                      message: `Failed to load thread ${input.threadId}`,
                      cause,
                    }),
                ),
              );

            if (Option.isNone(snapshot)) {
              return yield* new OrchestrationGetSnapshotError({
                message: `Thread ${input.threadId} was not found`,
                cause: input.threadId,
              });
            }

            return Stream.concat(
              Stream.make({
                kind: "snapshot" as const,
                snapshot: projectThreadDetailSnapshot(snapshot.value),
              }),
              synchronizedThenLive,
            );
          }),
          { "rpc.aggregate": "orchestration" },
        ),
    };
    return { handlers, dispatchNormalizedCommand };
  });
