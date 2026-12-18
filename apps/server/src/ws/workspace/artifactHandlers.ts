import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  MessageId,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  ThreadArtifactNotFoundError,
  ThreadArtifactStorageError,
  WS_METHODS,
} from "@t3tools/contracts";

import {
  buildArtifactCreateRequestPrompt,
  buildArtifactRevisionRequestPrompt,
} from "../../artifacts/artifactRequestPrompts.ts";
import { ThreadArtifactService } from "../../artifacts/ThreadArtifactService.ts";
import { resolveOwningThreadIdWith } from "../../mcp/owningThread.ts";
import * as ProjectionSnapshotQuery from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { nowIso } from "../helpers.ts";
import { type WorkspaceWsHandlers, type WsRpcSessionContext } from "../shared.ts";

type ArtifactWorkspaceHandlers = Pick<
  WorkspaceWsHandlers,
  | typeof WS_METHODS.threadArtifactsList
  | typeof WS_METHODS.threadArtifactsGet
  | typeof WS_METHODS.threadArtifactsRequest
  | typeof WS_METHODS.threadArtifactsRequestRevision
  | typeof WS_METHODS.threadArtifactsCancelRequest
  | typeof WS_METHODS.threadArtifactsArchive
  | typeof WS_METHODS.threadArtifactsRestore
  | typeof WS_METHODS.threadArtifactsDelete
  | typeof WS_METHODS.threadArtifactsSubscribe
>;

export const makeArtifactWorkspaceHandlers = (
  ctx: WsRpcSessionContext,
  deps: {
    readonly dispatchNormalizedCommand: (
      command: OrchestrationCommand,
    ) => Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError>;
  },
) =>
  Effect.gen(function* () {
    const { observeRpcEffect, observeRpcStream, randomUUID, serverCommandId } = ctx;
    const { dispatchNormalizedCommand } = deps;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const threadArtifacts = yield* ThreadArtifactService;

    const handlers: ArtifactWorkspaceHandlers = {
      [WS_METHODS.threadArtifactsList]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsList,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.list({ ...input, threadId: artifactThreadId });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsGet]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsGet,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.get({ ...input, threadId: artifactThreadId });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRequest,
          Effect.gen(function* () {
            const thread = yield* projectionSnapshotQuery.getThreadShellById(input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadArtifactStorageError({
                    operation: "loading the owning thread",
                    cause,
                  }),
              ),
            );
            if (Option.isNone(thread)) {
              return yield* new ThreadArtifactNotFoundError({ threadId: input.threadId });
            }
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            const detail = yield* threadArtifacts.createPendingRequest({
              ...input,
              threadId: artifactThreadId,
            });
            const createdAt = yield* nowIso;
            const prompt = buildArtifactCreateRequestPrompt({
              artifactId: detail.artifact.artifactId,
              key: detail.artifact.key,
              description: input.description,
              requestedTitle: detail.artifact.pendingRequest?.requestedTitle ?? null,
            });
            yield* Effect.gen(function* () {
              if (thread.value.interactionMode === "plan") {
                yield* dispatchNormalizedCommand({
                  type: "thread.interaction-mode.set",
                  commandId: yield* serverCommandId("artifact-request-interaction-mode"),
                  threadId: input.threadId,
                  interactionMode: "default",
                  createdAt,
                });
              }
              const commandId = yield* serverCommandId("artifact-request-turn-start");
              const messageId = MessageId.make(yield* randomUUID);
              yield* dispatchNormalizedCommand({
                type: "thread.turn.start",
                commandId,
                threadId: input.threadId,
                message: {
                  messageId,
                  role: "user",
                  text: prompt,
                  attachments: [],
                },
                modelSelection: thread.value.modelSelection,
                runtimeMode: thread.value.runtimeMode,
                interactionMode:
                  thread.value.interactionMode === "plan"
                    ? "default"
                    : thread.value.interactionMode,
                createdAt,
              });
            }).pipe(
              Effect.catch((cause) =>
                threadArtifacts
                  .cancelPendingRequest({
                    threadId: artifactThreadId,
                    artifactId: detail.artifact.artifactId,
                  })
                  .pipe(
                    Effect.ignoreCause({ log: true }),
                    Effect.andThen(
                      Effect.fail(
                        new ThreadArtifactStorageError({
                          operation: "starting the artifact request turn",
                          cause,
                        }),
                      ),
                    ),
                  ),
              ),
            );
            return detail;
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsRequestRevision]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRequestRevision,
          Effect.gen(function* () {
            const thread = yield* projectionSnapshotQuery.getThreadShellById(input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadArtifactStorageError({
                    operation: "loading the owning thread",
                    cause,
                  }),
              ),
            );
            if (Option.isNone(thread)) {
              return yield* new ThreadArtifactNotFoundError({ threadId: input.threadId });
            }
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            const priorPending = yield* threadArtifacts
              .get({ threadId: artifactThreadId, artifactId: input.artifactId })
              .pipe(
                Effect.map((existing) => existing.artifact.pendingRequest ?? null),
                Effect.orElseSucceed(() => null),
              );
            const detail = yield* threadArtifacts.createRevisionRequest({
              ...input,
              threadId: artifactThreadId,
            });
            const createdAt = yield* nowIso;
            const prompt = buildArtifactRevisionRequestPrompt({
              artifactId: detail.artifact.artifactId,
              key: detail.artifact.key,
              currentTitle: detail.artifact.title,
              currentRevision: detail.artifact.currentRevision,
              kind: detail.artifact.kind,
              description: input.description,
              requestedTitle: detail.artifact.pendingRequest?.requestedTitle ?? null,
            });
            yield* Effect.gen(function* () {
              if (thread.value.interactionMode === "plan") {
                yield* dispatchNormalizedCommand({
                  type: "thread.interaction-mode.set",
                  commandId: yield* serverCommandId("artifact-revision-interaction-mode"),
                  threadId: input.threadId,
                  interactionMode: "default",
                  createdAt,
                });
              }
              const commandId = yield* serverCommandId("artifact-revision-turn-start");
              const messageId = MessageId.make(yield* randomUUID);
              yield* dispatchNormalizedCommand({
                type: "thread.turn.start",
                commandId,
                threadId: input.threadId,
                message: {
                  messageId,
                  role: "user",
                  text: prompt,
                  attachments: [],
                },
                modelSelection: thread.value.modelSelection,
                runtimeMode: thread.value.runtimeMode,
                interactionMode:
                  thread.value.interactionMode === "plan"
                    ? "default"
                    : thread.value.interactionMode,
                createdAt,
              });
            }).pipe(
              Effect.catch((cause) => {
                const rollback =
                  priorPending?.kind === "revise"
                    ? threadArtifacts
                        .createRevisionRequest({
                          threadId: artifactThreadId,
                          artifactId: detail.artifact.artifactId,
                          description: priorPending.prompt,
                          ...(priorPending.requestedTitle !== null
                            ? { title: priorPending.requestedTitle }
                            : {}),
                        })
                        .pipe(Effect.asVoid)
                    : threadArtifacts
                        .cancelPendingRequest({
                          threadId: artifactThreadId,
                          artifactId: detail.artifact.artifactId,
                        })
                        .pipe(Effect.asVoid);
                return rollback.pipe(
                  Effect.ignoreCause({ log: true }),
                  Effect.andThen(
                    Effect.fail(
                      new ThreadArtifactStorageError({
                        operation: "starting the artifact revision turn",
                        cause,
                      }),
                    ),
                  ),
                );
              }),
            );
            return detail;
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsCancelRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsCancelRequest,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.cancelPendingRequest({
              ...input,
              threadId: artifactThreadId,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsArchive]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsArchive,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.setArchived({
              ...input,
              threadId: artifactThreadId,
              archived: true,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsRestore]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRestore,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.setArchived({
              ...input,
              threadId: artifactThreadId,
              archived: false,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsDelete]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsDelete,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.deleteArtifact({
              ...input,
              threadId: artifactThreadId,
            });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.threadArtifactsSubscribe,
          Stream.unwrap(
            resolveOwningThreadIdWith(projectionSnapshotQuery, input.threadId).pipe(
              Effect.map((artifactThreadId) =>
                threadArtifacts.subscribe({ ...input, threadId: artifactThreadId }),
              ),
            ),
          ),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
    };
    return handlers;
  });
