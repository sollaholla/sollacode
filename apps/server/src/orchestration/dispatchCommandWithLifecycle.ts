import {
  CommandId,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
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
    dispatchBootstrapTurnStart,
    toDispatchCommandError = defaultToDispatchCommandError,
  } = deps;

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

    return startup !== undefined
      ? startup
          .enqueueCommand(dispatchEffect)
          .pipe(
            Effect.mapError((cause) =>
              toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
            ),
          )
      : dispatchEffect;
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
      const result = yield* dispatchNormalizedCommand(normalizedCommand);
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
