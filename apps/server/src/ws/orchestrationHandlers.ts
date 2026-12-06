import { replayOrBootstrapTurn } from "../orchestration/bootstrapReplay.ts";
import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import {
  assembleProjectStatistics,
  attachmentBytesByThreadSegment,
} from "../orchestration/projectStatistics.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import {
  AuthTerminalOperateScope,
  CommandId,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  type OrchestrationEvent,
  type OrchestrationShellStreamEvent,
  type OrchestrationShellStreamItem,
  type OrchestrationThreadStreamItem,
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetSnapshotError,
  OrchestrationSearchThreadsError,
  OrchestrationGetProjectStatisticsError,
  OrchestrationGetTurnDiffError,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  ThreadId,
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
  SHELL_RESUME_MAX_GAP,
  THREAD_RESUME_MAX_EVENTS,
  coalesceThreadStream,
  coalesceThreadStreamItems,
  isThreadDetailEvent,
  nowIso,
  projectSetupScriptCompatibilityDetail,
} from "./helpers.ts";
import {
  isOrchestrationDispatchCommandError,
  type OrchestrationWsHandlers,
  type WsRpcSessionContext,
} from "./shared.ts";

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
    const refreshGitStatus = (cwd: string) =>
      vcsStatusBroadcaster
        .refreshStatus(cwd)
        .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

    const appendSetupScriptActivity = (input: {
      readonly threadId: ThreadId;
      readonly kind: "setup-script.requested" | "setup-script.started" | "setup-script.failed";
      readonly summary: string;
      readonly createdAt: string;
      readonly payload: Record<string, unknown>;
      readonly tone: "info" | "error";
    }) =>
      Effect.all({
        commandId: serverCommandId("setup-script-activity"),
        activityId: serverEventId,
      }).pipe(
        Effect.flatMap(({ commandId, activityId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: activityId,
              tone: input.tone,
              kind: input.kind,
              summary: input.summary,
              payload: input.payload,
              turnId: null,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
      );

    const toBootstrapDispatchCommandCauseError = (cause: Cause.Cause<unknown>) => {
      const error = Cause.squash(cause);
      return isOrchestrationDispatchCommandError(error)
        ? error
        : new OrchestrationDispatchCommandError({
            message:
              error instanceof Error ? error.message : "Failed to bootstrap thread turn start.",
            cause,
          });
    };

    const toShellStreamEvent = (
      event: OrchestrationEvent,
    ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> => {
      switch (event.type) {
        case "project.created":
        case "project.meta-updated":
          return projectUpsertOrRemove(event.payload.projectId, event.sequence);
        case "project.deleted":
          return Effect.succeed(
            Option.some({
              kind: "project-removed" as const,
              sequence: event.sequence,
              projectId: event.payload.projectId,
            }),
          );
        case "thread.deleted":
        case "thread.archived":
          return Effect.succeed(
            Option.some({
              kind: "thread-removed" as const,
              sequence: event.sequence,
              threadId: event.payload.threadId,
            }),
          );
        case "thread.unarchived":
          return threadUpsertOrRemove(event.payload.threadId, event.sequence);
        default:
          if (event.aggregateKind !== "thread") {
            return Effect.succeed(Option.none());
          }
          return threadUpsertOrRemove(ThreadId.make(event.aggregateId), event.sequence);
      }
    };

    // Coalescing makes each projection read represent every event for that
    // aggregate in the current window. Retry a typed persistence failure once
    // so a brief read failure cannot strand the shell at its previous state.
    // If both attempts fail, log and drop the stream item; treating an error as
    // a missing row would incorrectly remove a still-active aggregate.
    const retryShellProjectionRead = <A, E>(
      aggregateKind: "project" | "thread",
      aggregateId: string,
      read: Effect.Effect<A, E>,
    ): Effect.Effect<Option.Option<A>, never, never> =>
      read.pipe(
        Effect.retry({ times: 1 }),
        Effect.map(Option.some),
        Effect.tapError((error) =>
          Effect.logWarning("orchestration shell projection refetch failed", {
            aggregateKind,
            aggregateId,
            error,
          }),
        ),
        Effect.orElseSucceed(() => Option.none()),
      );

    const projectUpsertOrRemove = (
      projectId: ProjectId,
      sequence: number,
    ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> =>
      retryShellProjectionRead(
        "project",
        projectId,
        projectionSnapshotQuery.getProjectShellById(projectId),
      ).pipe(
        Effect.map(
          Option.flatMap((project) =>
            Option.match(project, {
              onNone: () =>
                Option.some<OrchestrationShellStreamEvent>({
                  kind: "project-removed" as const,
                  sequence,
                  projectId,
                }),
              onSome: (nextProject) =>
                Option.some<OrchestrationShellStreamEvent>({
                  kind: "project-upserted" as const,
                  sequence,
                  project: nextProject,
                }),
            }),
          ),
        ),
      );

    // Refetch a thread's shell and emit an upsert if it is still active, or a
    // `thread-removed` if the projection has no active row for it. Emitting a
    // removal on a `none` (rather than dropping the event) is what keeps
    // coalescing correct: when a burst collapses a `thread.deleted`/`archived`
    // into a later refetchable event for the same thread, the refetch returns
    // `none` for the now-inactive row and this still tells the sidebar to drop
    // it. A `thread-removed` the client does not have is a harmless no-op. The
    // projection commits in the same transaction before the event publishes,
    // so a `none` reliably means the thread is deleted or archived, not
    // not-yet-persisted.
    const threadUpsertOrRemove = (
      threadId: ThreadId,
      sequence: number,
    ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> =>
      retryShellProjectionRead(
        "thread",
        threadId,
        projectionSnapshotQuery.getThreadShellById(threadId),
      ).pipe(
        Effect.map(
          Option.flatMap((thread) =>
            Option.match(thread, {
              onNone: () =>
                Option.some<OrchestrationShellStreamEvent>({
                  kind: "thread-removed" as const,
                  sequence,
                  threadId,
                }),
              onSome: (nextThread) =>
                Option.some<OrchestrationShellStreamEvent>({
                  kind: "thread-upserted" as const,
                  sequence,
                  thread: nextThread,
                }),
            }),
          ),
        ),
      );

    // Turn a batch of domain events into shell stream items, coalescing by
    // aggregate first. `toShellStreamEvent` re-reads the *current* projected
    // shell for an aggregate, so within a batch only the latest event per
    // aggregate matters: a burst of streaming `thread.message-sent` deltas for
    // one thread collapses into a single shell refetch, and an unrelated
    // `thread.created` in the same batch is never stuck behind those DB reads.
    //
    // Input events arrive in ascending sequence; we keep the last (highest
    // sequence) event per aggregate, then re-sort ascending before emitting so
    // the client — which applies shell items strictly by increasing sequence
    // and drops any `sequence <= snapshotSequence` — never skips a coalesced
    // item. The refetch runs with bounded concurrency (order-preserving).
    const SHELL_REFETCH_CONCURRENCY = 8;
    const coalesceShellEvents = (
      events: ReadonlyArray<OrchestrationEvent>,
    ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamEvent>, never, never> =>
      Effect.gen(function* () {
        if (events.length === 0) {
          return [];
        }
        const latestByAggregate = new Map<string, OrchestrationEvent>();
        for (const event of events) {
          latestByAggregate.set(`${event.aggregateKind}:${event.aggregateId}`, event);
        }
        const survivors = Array.from(latestByAggregate.values()).sort(
          (left, right) => left.sequence - right.sequence,
        );
        const shellEvents = yield* Effect.forEach(survivors, toShellStreamEvent, {
          concurrency: SHELL_REFETCH_CONCURRENCY,
        });
        return shellEvents.flatMap((option) => (Option.isSome(option) ? [option.value] : []));
      });

    // Small time/size window over which to coalesce shell events. The window
    // bounds the worst-case added latency for a brand-new thread to appear in
    // the sidebar (imperceptible), while collapsing high-frequency streaming
    // traffic so it can't serialize the shell stream behind per-event DB reads.
    const SHELL_COALESCE_WINDOW = Duration.millis(50);
    const SHELL_COALESCE_MAX_CHUNK = 512;
    // A busy streaming turn emits one item per assistant delta plus one per
    // tool activity, and the buffer must also absorb everything published
    // while a multi-MB snapshot is loading or crossing a slow link. At 256
    // a single live turn overflowed the buffer, forcing a resync — whose
    // snapshot load overflowed again, looping "Catching up" forever on
    // remote clients and dropping live deltas until a remount.
    const PROJECTION_LIVE_BUFFER_CAPACITY = 4096;
    const coalesceShellStream = <E, R>(
      stream: Stream.Stream<OrchestrationEvent, E, R>,
    ): Stream.Stream<OrchestrationShellStreamEvent, E, R> =>
      stream.pipe(
        Stream.groupedWithin(SHELL_COALESCE_MAX_CHUNK, SHELL_COALESCE_WINDOW),
        Stream.mapEffect(coalesceShellEvents),
        Stream.flatMap((items) => Stream.fromIterable(items)),
      );

    type ShellLiveInput =
      | { readonly kind: "event"; readonly event: OrchestrationEvent }
      | { readonly kind: "pending-work"; readonly threadId: ThreadId }
      | { readonly kind: "synchronized" }
      | { readonly kind: "resync-required" };

    // Read a thread's current pending work for a scheduler transition that
    // produced no event. Reuses the shell read so the value can never
    // disagree with the one a `thread-upserted` would have carried; a thread
    // the projection no longer holds is simply dropped, since `thread-removed`
    // is the event path's job.
    const threadPendingWorkItem = (
      threadId: ThreadId,
    ): Effect.Effect<Option.Option<OrchestrationShellStreamItem>, never, never> =>
      retryShellProjectionRead(
        "thread",
        threadId,
        projectionSnapshotQuery.getThreadShellById(threadId),
      ).pipe(
        Effect.map(
          Option.flatMap(
            Option.map((thread) => ({
              kind: "thread-pending-work" as const,
              threadId,
              pendingWork: thread.pendingWork ?? null,
            })),
          ),
        ),
      );

    // One marker-free stretch of the live stream: the events coalesce as
    // usual, then any pending-work signal the events did not already cover.
    const coalesceShellSegment = (
      events: ReadonlyArray<OrchestrationEvent>,
      pendingWorkThreadIds: ReadonlySet<ThreadId>,
    ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamItem>, never, never> =>
      Effect.gen(function* () {
        const items: Array<OrchestrationShellStreamItem> = [
          ...(yield* coalesceShellEvents(events)),
        ];
        // A thread with an event in this window just refetched its entire
        // shell, pendingWork included, so its signal would only repeat that
        // read — and a scheduler transition is usually *caused* by the event
        // next to it, which is where most signals land.
        const refetched = new Set(
          events
            .filter((event) => event.aggregateKind === "thread")
            .map((event) => event.aggregateId),
        );
        const uncovered = Array.from(pendingWorkThreadIds).filter(
          (threadId) => !refetched.has(threadId),
        );
        const pendingWorkItems = yield* Effect.forEach(uncovered, threadPendingWorkItem, {
          concurrency: SHELL_REFETCH_CONCURRENCY,
        });
        for (const item of pendingWorkItems) {
          if (Option.isSome(item)) {
            items.push(item.value);
          }
        }
        return items;
      });

    // A completion marker is queued alongside raw live events so it cannot
    // overtake an event still waiting in the coalescing window. Split each
    // batch at markers and coalesce only the segments on either side.
    const coalesceShellLiveInputs = (
      inputs: ReadonlyArray<ShellLiveInput>,
    ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamItem>, never, never> =>
      Effect.gen(function* () {
        const output: Array<OrchestrationShellStreamItem> = [];
        let pendingEvents: Array<OrchestrationEvent> = [];
        let pendingWorkThreadIds = new Set<ThreadId>();

        for (const input of inputs) {
          if (input.kind === "event") {
            pendingEvents.push(input.event);
            continue;
          }
          if (input.kind === "pending-work") {
            pendingWorkThreadIds.add(input.threadId);
            continue;
          }

          output.push(...(yield* coalesceShellSegment(pendingEvents, pendingWorkThreadIds)));
          pendingEvents = [];
          pendingWorkThreadIds = new Set();
          output.push({ kind: input.kind });
        }

        output.push(...(yield* coalesceShellSegment(pendingEvents, pendingWorkThreadIds)));
        return output;
      });

    const coalesceShellLiveStream = <E, R>(
      stream: Stream.Stream<ShellLiveInput, E, R>,
    ): Stream.Stream<OrchestrationShellStreamItem, E, R> =>
      stream.pipe(
        Stream.groupedWithin(SHELL_COALESCE_MAX_CHUNK, SHELL_COALESCE_WINDOW),
        Stream.mapEffect(coalesceShellLiveInputs),
        Stream.flatMap((items) => Stream.fromIterable(items)),
      );

    const dispatchBootstrapTurnStart = (
      command: Extract<OrchestrationCommand, { type: "thread.turn.start" }>,
    ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> =>
      Effect.gen(function* () {
        const bootstrap = command.bootstrap;
        const { bootstrap: _bootstrap, ...finalTurnStartCommand } = command;
        let createdThread = false;
        let targetProjectId = bootstrap?.createThread?.projectId;
        let targetProjectCwd = bootstrap?.prepareWorktree?.projectCwd;
        let targetWorktreePath = bootstrap?.createThread?.worktreePath ?? null;

        const cleanupCreatedThread = () =>
          createdThread
            ? serverCommandId("bootstrap-thread-delete").pipe(
                Effect.flatMap((commandId) =>
                  orchestrationEngine.dispatch({
                    type: "thread.delete",
                    commandId,
                    threadId: command.threadId,
                  }),
                ),
                Effect.ignoreCause({ log: true }),
              )
            : Effect.void;

        const recordSetupScriptLaunchFailure = (input: {
          readonly error: ProjectSetupScriptRunner.ProjectSetupScriptRunnerError;
          readonly requestedAt: string;
          readonly worktreePath: string;
        }) => {
          const detail = projectSetupScriptCompatibilityDetail(input.error);
          return appendSetupScriptActivity({
            threadId: command.threadId,
            kind: "setup-script.failed",
            summary: "Setup script failed to start",
            createdAt: input.requestedAt,
            payload: {
              detail,
              worktreePath: input.worktreePath,
            },
            tone: "error",
          }).pipe(
            Effect.ignoreCause({ log: false }),
            Effect.flatMap(() =>
              Effect.logWarning("bootstrap turn start failed to launch setup script", {
                threadId: command.threadId,
                worktreePath: input.worktreePath,
                detail,
              }),
            ),
          );
        };

        const recordSetupScriptStarted = (input: {
          readonly requestedAt: string;
          readonly worktreePath: string;
          readonly scriptId: string;
          readonly scriptName: string;
          readonly terminalId: string;
        }) =>
          Effect.gen(function* () {
            const startedAt = yield* nowIso;
            const payload = {
              scriptId: input.scriptId,
              scriptName: input.scriptName,
              terminalId: input.terminalId,
              worktreePath: input.worktreePath,
            };
            yield* Effect.all([
              appendSetupScriptActivity({
                threadId: command.threadId,
                kind: "setup-script.requested",
                summary: "Starting setup script",
                createdAt: input.requestedAt,
                payload,
                tone: "info",
              }),
              appendSetupScriptActivity({
                threadId: command.threadId,
                kind: "setup-script.started",
                summary: "Setup script started",
                createdAt: startedAt,
                payload,
                tone: "info",
              }),
            ]).pipe(
              Effect.asVoid,
              Effect.catch((error) =>
                Effect.logWarning(
                  "bootstrap turn start launched setup script but failed to record setup activity",
                  {
                    threadId: command.threadId,
                    worktreePath: input.worktreePath,
                    scriptId: input.scriptId,
                    terminalId: input.terminalId,
                    detail: error.message,
                  },
                ),
              ),
            );
          });

        const runSetupProgram = () =>
          Effect.gen(function* () {
            if (!bootstrap?.runSetupScript || !targetWorktreePath) {
              return;
            }
            const worktreePath = targetWorktreePath;
            const requestedAt = yield* nowIso;
            yield* projectSetupScriptRunner
              .runForThread({
                threadId: command.threadId,
                ...(targetProjectId ? { projectId: targetProjectId } : {}),
                ...(targetProjectCwd ? { projectCwd: targetProjectCwd } : {}),
                worktreePath,
              })
              .pipe(
                Effect.matchEffect({
                  onFailure: (error) =>
                    recordSetupScriptLaunchFailure({
                      error,
                      requestedAt,
                      worktreePath,
                    }),
                  onSuccess: (setupResult) => {
                    if (setupResult.status !== "started") {
                      return Effect.void;
                    }
                    return recordSetupScriptStarted({
                      requestedAt,
                      worktreePath,
                      scriptId: setupResult.scriptId,
                      scriptName: setupResult.scriptName,
                      terminalId: setupResult.terminalId,
                    });
                  },
                }),
              );
          });

        const bootstrapProgram = Effect.gen(function* () {
          const existingThread = bootstrap?.createThread
            ? yield* projectionSnapshotQuery
                .getThreadShellById(command.threadId)
                .pipe(Effect.map(Option.getOrUndefined))
            : undefined;
          if (
            existingThread &&
            bootstrap?.createThread &&
            existingThread.projectId !== bootstrap.createThread.projectId
          ) {
            return yield* new OrchestrationDispatchCommandError({
              message: "The saved message's thread belongs to a different project.",
            });
          }
          // A terminal launch or an interrupted bootstrap may already have
          // created this exact preallocated thread. Its saved send still owns
          // the same thread ID and must be allowed to finish.
          if (bootstrap?.createThread && !existingThread) {
            yield* orchestrationEngine.dispatch({
              type: "thread.create",
              commandId: yield* serverCommandId("bootstrap-thread-create"),
              threadId: command.threadId,
              projectId: bootstrap.createThread.projectId,
              title: bootstrap.createThread.title,
              modelSelection: bootstrap.createThread.modelSelection,
              runtimeMode: bootstrap.createThread.runtimeMode,
              interactionMode: bootstrap.createThread.interactionMode,
              branch: bootstrap.createThread.branch,
              worktreePath: bootstrap.createThread.worktreePath,
              createdAt: bootstrap.createThread.createdAt,
            });
            createdThread = true;
          }

          if (bootstrap?.prepareWorktree) {
            let worktreeBaseRef = bootstrap.prepareWorktree.baseBranch;
            if (bootstrap.prepareWorktree.startFromOrigin) {
              yield* gitWorkflow.fetchRemote({
                cwd: bootstrap.prepareWorktree.projectCwd,
                remoteName: "origin",
              });
              const resolvedRemoteBase = yield* gitWorkflow.resolveRemoteTrackingCommit({
                cwd: bootstrap.prepareWorktree.projectCwd,
                refName: bootstrap.prepareWorktree.baseBranch,
                fallbackRemoteName: "origin",
              });
              worktreeBaseRef = resolvedRemoteBase.commitSha;
            }
            const worktree = yield* gitWorkflow.createWorktree({
              cwd: bootstrap.prepareWorktree.projectCwd,
              refName: worktreeBaseRef,
              newRefName: bootstrap.prepareWorktree.branch,
              baseRefName: bootstrap.prepareWorktree.baseBranch,
              path: null,
            });
            targetWorktreePath = worktree.worktree.path;
            yield* orchestrationEngine.dispatch({
              type: "thread.meta.update",
              commandId: yield* serverCommandId("bootstrap-thread-meta-update"),
              threadId: command.threadId,
              branch: worktree.worktree.refName,
              worktreePath: targetWorktreePath,
            });
            yield* refreshGitStatus(targetWorktreePath);
          }

          yield* runSetupProgram();

          return yield* orchestrationEngine.dispatch(finalTurnStartCommand);
        });

        return yield* bootstrapProgram.pipe(
          Effect.catchCause((cause) => {
            const dispatchError = toBootstrapDispatchCommandCauseError(cause);
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.fail(dispatchError);
            }
            return cleanupCreatedThread().pipe(Effect.flatMap(() => Effect.fail(dispatchError)));
          }),
        );
      });

    /** A project, and whether its folder may go to the Trash along with it. */

    const dispatchNormalizedCommand = (
      normalizedCommand: OrchestrationCommand,
    ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> => {
      const dispatchEffect =
        normalizedCommand.type === "thread.turn.start" && normalizedCommand.bootstrap
          ? replayOrBootstrapTurn(
              normalizedCommand.commandId,
              dispatchBootstrapTurnStart(normalizedCommand),
            ).pipe(Effect.provideService(OrchestrationCommandReceiptRepository, commandReceipts))
          : orchestrationEngine
              .dispatch(normalizedCommand)
              .pipe(
                Effect.mapError((cause) =>
                  toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
                ),
              );

      return startup
        .enqueueCommand(dispatchEffect)
        .pipe(
          Effect.mapError((cause) =>
            toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
          ),
        );
    };

    const handlers: OrchestrationWsHandlers = {
      [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command) => {
        const executeDispatch = Effect.gen(function* () {
          const normalizedCommand = yield* normalizeDispatchCommand(command);
          const shouldStopSessionAfterArchive =
            normalizedCommand.type === "thread.archive"
              ? yield* projectionSnapshotQuery.getThreadShellById(normalizedCommand.threadId).pipe(
                  Effect.map(
                    Option.match({
                      onNone: () => false,
                      onSome: (thread) =>
                        thread.session !== null && thread.session.status !== "stopped",
                    }),
                  ),
                  Effect.orElseSucceed(() => false),
                )
              : false;
          const result = yield* dispatchNormalizedCommand(normalizedCommand);
          if (normalizedCommand.type === "thread.archive") {
            if (shouldStopSessionAfterArchive) {
              yield* Effect.gen(function* () {
                const stopCommand = yield* normalizeDispatchCommand({
                  type: "thread.session.stop",
                  commandId: CommandId.make(
                    `session-stop-for-archive:${normalizedCommand.commandId}`,
                  ),
                  threadId: normalizedCommand.threadId,
                  createdAt: yield* nowIso,
                });

                yield* dispatchNormalizedCommand(stopCommand);
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed to stop provider session during archive", {
                    threadId: normalizedCommand.threadId,
                    cause,
                  }),
                ),
              );
            }

            yield* terminalManager.close({ threadId: normalizedCommand.threadId }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to close thread terminals after archive", {
                  threadId: normalizedCommand.threadId,
                  error: error.message,
                }),
              ),
            );
          }
          return result;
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
            const rows = yield* readRows().pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetProjectStatisticsError({
                    message: "Failed to load project statistics",
                    cause,
                  }),
              ),
            );
            const nowEpochMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
            return assembleProjectStatistics({
              rows,
              attachmentBytes: (threadId) =>
                attachmentBytes.get(toSafeThreadAttachmentSegment(threadId) ?? "") ?? 0,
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
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              threadSubscriptionRegistry.acquireShell(),
              threadSubscriptionRegistry.release,
            );
            // Coalesce the live shell stream per aggregate over a small window
            // so bursts of high-frequency events (streaming message deltas,
            // activity appends) collapse into a single shell refetch and never
            // serialize a brand-new thread's `thread.created` behind hundreds
            // of per-event DB reads. See coalesceShellStream.
            // Attach live delivery into a scope-bound buffer BEFORE loading any
            // snapshot or draining catch-up, otherwise an event published while
            // the snapshot query is in flight is lost (it is past the snapshot's
            // sequence but the live subscription is not attached yet). Every
            // path below emits from this same buffered live tail. Overlapping
            // events are deduped by sequence on the client.
            const liveBuffer = yield* ProjectionLiveBuffer.make<ShellLiveInput>({
              capacity: PROJECTION_LIVE_BUFFER_CAPACITY,
              resyncItem: { kind: "resync-required" },
            });
            yield* Effect.forkScoped(
              orchestrationEngine.streamDomainEvents.pipe(
                Stream.runForEach((event) => liveBuffer.offer({ kind: "event", event })),
              ),
              { startImmediately: true },
            );
            // Scheduler transitions append nothing to the event log, so a
            // thread whose queued work resolves after its last event would
            // otherwise keep whatever this client read last — the "Auto-
            // resuming" row that never stops counting. Attached to the same
            // buffer, before any snapshot, for the same reason events are.
            // Only for clients that asked: older ones cannot decode the item.
            if (input.requestPendingWorkUpdates === true) {
              yield* Effect.forkScoped(
                threadPendingWorkSignal.changes.pipe(
                  Stream.runForEach((threadId) =>
                    liveBuffer.offer({ kind: "pending-work", threadId }),
                  ),
                ),
                { startImmediately: true },
              );
            }
            const bufferedLiveStream = coalesceShellLiveStream(liveBuffer.stream);

            const loadSnapshot = projectionSnapshotQuery.getShellSnapshot().pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration shell snapshot load failed", { cause }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to load orchestration shell snapshot",
                    cause,
                  }),
              ),
            );

            // Offer the completion marker into the same queue as live events.
            // Anything buffered while snapshot/replay work was in flight is
            // therefore delivered before the client is told it is synchronized.
            const synchronizedThenLive =
              input.requestCompletionMarker === true
                ? Stream.concat(
                    Stream.fromEffect(
                      liveBuffer
                        .offer({ kind: "synchronized" })
                        .pipe(
                          Effect.andThen(liveBuffer.takeAll),
                          Effect.flatMap(coalesceShellLiveInputs),
                        ),
                    ).pipe(Stream.flatMap((items) => Stream.fromIterable(items))),
                    bufferedLiveStream,
                  )
                : bufferedLiveStream;

            // When the client already holds a shell snapshot (cached, or loaded
            // over HTTP) it passes that snapshot's sequence, and we resume by
            // replaying shell events after it instead of re-sending the whole
            // projects/threads list over the socket. If the client is too far
            // behind, we fall back to a fresh snapshot instead of an unbounded
            // replay (see below).
            if (input.afterSequence !== undefined) {
              const afterSequence = input.afterSequence;
              const headSequence = yield* orchestrationEngine.latestSequence;
              const replayGap = headSequence - afterSequence;
              // Gap too large: replaying every intervening event (each a shell
              // refetch) is far more expensive than a single O(active-threads)
              // snapshot. A cursor ahead of this engine's authoritative state
              // is also invalid, so reset it with a snapshot. Send the snapshot
              // followed by the buffered live tail, exactly as the
              // no-afterSequence path does.
              if (replayGap < 0 || replayGap > SHELL_RESUME_MAX_GAP) {
                const snapshot = yield* loadSnapshot;
                return Stream.concat(
                  Stream.make({ kind: "snapshot" as const, snapshot }),
                  synchronizedThenLive,
                );
              }
              const catchUpStream = coalesceShellStream(
                // Replay only through the head captured above. Newer events
                // are already covered by the live subscription, so this bound
                // cannot chase a moving event-store head or grow the live
                // buffer indefinitely while waiting for an empty page.
                orchestrationEngine.readEvents(afterSequence, replayGap),
              ).pipe(
                Stream.mapError(
                  (cause) =>
                    new OrchestrationGetSnapshotError({
                      message: "Failed to replay orchestration shell events",
                      cause,
                    }),
                ),
              );
              return Stream.concat(catchUpStream, synchronizedThenLive);
            }

            const snapshot = yield* loadSnapshot;
            return Stream.concat(
              Stream.make({
                kind: "snapshot" as const,
                snapshot,
              }),
              synchronizedThenLive,
            );
          }),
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
          pausedThreadResumer.resume(input),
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
            yield* Effect.forkScoped(liveStream.pipe(Stream.runForEach(liveBuffer.offer)));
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
