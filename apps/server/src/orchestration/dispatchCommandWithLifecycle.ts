import {
  CommandId,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import type { VibeStore } from "../persistence/Services/VibeStore.ts";
import type { VibeBoardsShape } from "../vibe/VibeBoards.ts";
import type * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import type * as TerminalManager from "../terminal/Manager.ts";
import { nowIso } from "../ws/helpers.ts";
import { replayOrBootstrapTurn } from "./bootstrapReplay.ts";
import { normalizeDispatchCommand } from "./Normalizer.ts";
import type * as OrchestrationEngine from "./Services/OrchestrationEngine.ts";
import type * as ProjectionSnapshotQuery from "./Services/ProjectionSnapshotQuery.ts";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);

const defaultToDispatchCommandError = (cause: unknown, fallbackMessage: string) =>
  isOrchestrationDispatchCommandError(cause)
    ? cause
    : new OrchestrationDispatchCommandError({
        message: cause instanceof Error ? cause.message : fallbackMessage,
        cause,
      });

export interface OrchestrationDispatchLifecycleDeps {
  readonly projectionSnapshotQuery: ProjectionSnapshotQuery.ProjectionSnapshotQuery["Service"];
  readonly orchestrationEngine: OrchestrationEngine.OrchestrationEngineService["Service"];
  readonly startup?: ServerRuntimeStartup.ServerRuntimeStartup["Service"];
  readonly terminalManager?: TerminalManager.TerminalManager["Service"];
  readonly commandReceipts?: OrchestrationCommandReceiptRepository["Service"];
  readonly vibeStore?: VibeStore["Service"];
  readonly vibeBoards?: Pick<VibeBoardsShape, "syncRoleModelFromChat"> & {
    readonly withChatModelUpdateGuard?: VibeBoardsShape["withChatModelUpdateGuard"];
  };
  readonly dispatchBootstrapTurnStart?: (
    command: Extract<OrchestrationCommand, { type: "thread.turn.start" }>,
  ) => Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError>;
  readonly toDispatchCommandError?: (
    cause: unknown,
    fallbackMessage: string,
  ) => OrchestrationDispatchCommandError;
}

/**
 * Shared orchestration command lifecycle dispatcher used by both WebSocket RPC
 * (`orchestration.dispatchCommand`) and HTTP (`POST /api/orchestration/dispatch`).
 *
 * Ensures both transports share startup queuing, turn-start bootstrap
 * idempotency/provisioning, and post-archive session stop + terminal teardown.
 */
export function makeOrchestrationCommandLifecycleDispatcher(
  deps: OrchestrationDispatchLifecycleDeps,
) {
  const {
    projectionSnapshotQuery,
    orchestrationEngine,
    startup,
    terminalManager,
    commandReceipts,
    vibeStore,
    vibeBoards,
    dispatchBootstrapTurnStart,
    toDispatchCommandError = defaultToDispatchCommandError,
  } = deps;

  const assertNotLockedByActiveVibeRole = (
    normalizedCommand: OrchestrationCommand,
  ): Effect.Effect<void, OrchestrationDispatchCommandError> => {
    const getActiveComposerLock = vibeStore?.getActiveComposerLockForThread;
    if (!getActiveComposerLock) return Effect.void;
    if (
      normalizedCommand.type !== "thread.turn.start" &&
      normalizedCommand.type !== "thread.queued-message.send-now"
    )
      return Effect.void;
    // Owner responses and approvals have their own commands. A pending card
    // must not let an unrelated manual message through.
    return Effect.gen(function* () {
      const lock = yield* getActiveComposerLock(normalizedCommand.threadId).pipe(
        Effect.mapError((cause) =>
          toDispatchCommandError(cause, "Could not verify the Vibe chat assignment"),
        ),
      );
      if (lock) return yield* new OrchestrationDispatchCommandError({ message: lock.message });
    });
  };

  const dispatchNormalizedCommand = (
    normalizedCommand: OrchestrationCommand,
  ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> => {
    const dispatchEffect: Effect.Effect<
      { readonly sequence: number },
      OrchestrationDispatchCommandError
    > =
      normalizedCommand.type === "thread.turn.start" && normalizedCommand.bootstrap
        ? dispatchBootstrapTurnStart !== undefined && commandReceipts !== undefined
          ? replayOrBootstrapTurn(
              normalizedCommand.commandId,
              dispatchBootstrapTurnStart(normalizedCommand),
            ).pipe(Effect.provideService(OrchestrationCommandReceiptRepository, commandReceipts))
          : Effect.fail(
              new OrchestrationDispatchCommandError({
                message: "Turn bootstrap lifecycle services are unavailable.",
              }),
            )
        : orchestrationEngine
            .dispatch(normalizedCommand)
            .pipe(
              Effect.mapError((cause) =>
                toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
              ),
            );

    // Startup can hold a command while a role takes over the chat.
    const guarded = Effect.suspend(() => assertNotLockedByActiveVibeRole(normalizedCommand)).pipe(
      Effect.andThen(dispatchEffect),
    );
    return startup !== undefined
      ? startup
          .enqueueCommand(guarded)
          .pipe(
            Effect.mapError((cause) =>
              toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
            ),
          )
      : guarded;
  };

  const dispatchNormalizedCommandWithLifecycle = (normalizedCommand: OrchestrationCommand) =>
    Effect.gen(function* () {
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
      const userModelSyncTarget =
        vibeBoards === undefined
          ? null
          : normalizedCommand.type === "thread.meta.update" &&
              normalizedCommand.modelSelection !== undefined
            ? {
                threadId: normalizedCommand.threadId,
                modelSelection: normalizedCommand.modelSelection,
              }
            : normalizedCommand.type === "thread.turn.start" &&
                !normalizedCommand.bootstrap &&
                normalizedCommand.modelSelection !== undefined
              ? {
                  threadId: normalizedCommand.threadId,
                  modelSelection: normalizedCommand.modelSelection,
                }
              : null;

      const dispatchAndSync = Effect.gen(function* () {
        const result = yield* dispatchNormalizedCommand(normalizedCommand);
        if (userModelSyncTarget !== null && vibeBoards !== undefined) {
          yield* vibeBoards
            .syncRoleModelFromChat(userModelSyncTarget)
            .pipe(Effect.ignoreCause({ log: true }));
        }
        return result;
      });

      const result =
        userModelSyncTarget !== null && vibeBoards?.withChatModelUpdateGuard !== undefined
          ? yield* vibeBoards.withChatModelUpdateGuard(
              userModelSyncTarget.threadId,
              dispatchAndSync,
            )
          : yield* dispatchAndSync;
      if (normalizedCommand.type === "thread.archive") {
        if (shouldStopSessionAfterArchive) {
          yield* Effect.gen(function* () {
            const stopCommand = yield* normalizeDispatchCommand({
              type: "thread.session.stop",
              commandId: CommandId.make(`session-stop-for-archive:${normalizedCommand.commandId}`),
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

        if (terminalManager !== undefined) {
          yield* terminalManager.close({ threadId: normalizedCommand.threadId }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to close thread terminals after archive", {
                threadId: normalizedCommand.threadId,
                error: error.message,
              }),
            ),
          );
        }
      }
      return result;
    });

  return {
    dispatchNormalizedCommand,
    dispatchNormalizedCommandWithLifecycle,
  };
}
