import type {
  OrchestrationEvent,
  OrchestrationReadModel,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { OrchestrationCommand } from "@t3tools/contracts";
import { isThreadWorking } from "@t3tools/shared/threadWorking";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  metricAttributes,
  orchestrationCommandAckDuration,
  orchestrationCommandsTotal,
  orchestrationCommandDuration,
} from "../../observability/Metrics.ts";
import { canDeleteChatHistoryCandidate } from "../../persistence/ChatHistoryCleanup.ts";
import { canArchiveScheduledSideChatCandidate } from "../../persistence/Layers/VmAgentScheduledSideChats.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import { ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON } from "../../persistence/Services/ThreadWorkObligations.ts";
import { activeTurnWorkSourceId } from "../agentModeContinuation.ts";
import {
  OrchestrationCommandIdConflictError,
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
  type OrchestrationProjectorDecodeError,
} from "../Errors.ts";
import { decideOrchestrationCommand } from "../decider.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
const isOrchestrationCommandPreviouslyRejectedError = Schema.is(
  OrchestrationCommandPreviouslyRejectedError,
);
const isOrchestrationCommandIdConflictError = Schema.is(OrchestrationCommandIdConflictError);
const isOrchestrationCommandInvariantError = Schema.is(OrchestrationCommandInvariantError);

interface CommandEnvelope {
  command: OrchestrationCommand;
  result: Deferred.Deferred<{ sequence: number }, OrchestrationDispatchError>;
  startedAtMs: number;
}

function commandToAggregateRef(command: OrchestrationCommand): {
  readonly aggregateKind: "project" | "thread";
  readonly aggregateId: ProjectId | ThreadId;
} {
  switch (command.type) {
    case "project.create":
    case "project.meta.update":
    case "project.delete":
      return {
        aggregateKind: "project",
        aggregateId: command.projectId,
      };
    default:
      return {
        aggregateKind: "thread",
        aggregateId: command.threadId,
      };
  }
}

const makeOrchestrationEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* OrchestrationEventStore;
  const commandReceiptRepository = yield* OrchestrationCommandReceiptRepository;
  const projectionPipeline = yield* OrchestrationProjectionPipeline;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const crypto = yield* Crypto.Crypto;

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  let commandReadModel = createEmptyReadModel(yield* nowIso);

  // Command dispatch is lossless, but callers apply backpressure once this
  // bounded window is full instead of retaining an unlimited number of command
  // payloads and Deferreds during a burst from multiple clients.
  const commandQueue = yield* Queue.bounded<CommandEnvelope>(256);
  const eventPubSub = yield* PubSub.unbounded<OrchestrationEvent>();
  const publishedResponseCommandIds = new Set<string>();

  const projectEventsOntoReadModel = (
    baseReadModel: OrchestrationReadModel,
    events: ReadonlyArray<OrchestrationEvent>,
  ): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError, never> =>
    Effect.gen(function* () {
      let nextReadModel = baseReadModel;
      for (const event of events) {
        nextReadModel = yield* projectEvent(nextReadModel, event);
      }
      return nextReadModel;
    });

  const processEnvelope = (envelope: CommandEnvelope): Effect.Effect<void> => {
    const dispatchStartSequence = commandReadModel.snapshotSequence;
    // Events this dispatch appended. Reconcile republishes only these: a
    // shared state directory can contain events another server already
    // handled, and republishing them starts a second provider turn.
    const appendedEventIds = new Set<OrchestrationEvent["eventId"]>();
    let processingStartedAtMs = 0;
    const aggregateRef = commandToAggregateRef(envelope.command);
    const baseMetricAttributes = {
      commandType: envelope.command.type,
      aggregateKind: aggregateRef.aggregateKind,
    } as const;
    const reconcileReadModelAfterDispatchFailure = Effect.gen(function* () {
      const persistedEvents = yield* Stream.runCollect(
        eventStore.readFromSequence(dispatchStartSequence),
      ).pipe(Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)));
      if (persistedEvents.length === 0) {
        return;
      }

      commandReadModel = yield* projectEventsOntoReadModel(commandReadModel, persistedEvents);

      for (const persistedEvent of persistedEvents) {
        if (appendedEventIds.has(persistedEvent.eventId)) {
          yield* PubSub.publish(eventPubSub, persistedEvent);
        }
      }
    });

    return Effect.exit(
      Effect.gen(function* () {
        processingStartedAtMs = yield* Clock.currentTimeMillis;
        yield* Effect.annotateCurrentSpan({
          "orchestration.command_id": envelope.command.commandId,
          "orchestration.command_type": envelope.command.type,
          "orchestration.aggregate_kind": aggregateRef.aggregateKind,
          "orchestration.aggregate_id": aggregateRef.aggregateId,
        });

        const existingReceipt = yield* commandReceiptRepository.getByCommandId({
          commandId: envelope.command.commandId,
        });
        if (Option.isSome(existingReceipt)) {
          // A receipt only proves this exact command was handled. Replaying it
          // for a command aimed at another aggregate would report success for
          // work that never happened.
          if (
            existingReceipt.value.aggregateKind !== aggregateRef.aggregateKind ||
            existingReceipt.value.aggregateId !== aggregateRef.aggregateId
          ) {
            return yield* new OrchestrationCommandIdConflictError({
              commandId: envelope.command.commandId,
              receiptAggregateKind: existingReceipt.value.aggregateKind,
              receiptAggregateId: existingReceipt.value.aggregateId,
              commandAggregateKind: aggregateRef.aggregateKind,
              commandAggregateId: aggregateRef.aggregateId,
            });
          }
          if (existingReceipt.value.status === "accepted") {
            if (
              (envelope.command.type === "thread.user-input.respond" ||
                envelope.command.type === "thread.approval.respond") &&
              !publishedResponseCommandIds.has(envelope.command.commandId) &&
              existingReceipt.value.resultSequence > 0
            ) {
              // Deterministic response command IDs deduplicate double-clicks,
              // but if a previous server process accepted the command and died
              // before its reactor resolved the request, retrying after restart
              // would silently no-op forever. Replay the persisted event once
              // per process so the live reactor can finish resolving it (or
              // ignore it if already resolved).
              const expectedEventType =
                envelope.command.type === "thread.user-input.respond"
                  ? "thread.user-input-response-requested"
                  : "thread.approval-response-requested";
              const persistedEvent = yield* Stream.runHead(
                eventStore.readThreadEventsFromSequence(
                  envelope.command.threadId,
                  existingReceipt.value.resultSequence - 1,
                  1,
                  existingReceipt.value.resultSequence,
                ),
              ).pipe(Effect.orElseSucceed(() => Option.none<OrchestrationEvent>()));
              publishedResponseCommandIds.add(envelope.command.commandId);
              if (
                Option.isSome(persistedEvent) &&
                persistedEvent.value.sequence === existingReceipt.value.resultSequence &&
                persistedEvent.value.type === expectedEventType
              ) {
                yield* PubSub.publish(eventPubSub, persistedEvent.value);
              }
            }
            return {
              sequence: existingReceipt.value.resultSequence,
            };
          }
          return yield* new OrchestrationCommandPreviouslyRejectedError({
            commandId: envelope.command.commandId,
            detail: existingReceipt.value.error ?? "Previously rejected.",
          });
        }

        const eventBase = yield* decideOrchestrationCommand({
          command: envelope.command,
          readModel: commandReadModel,
        }).pipe(
          Effect.provideService(Crypto.Crypto, crypto),
          Effect.mapError((cause) =>
            isOrchestrationCommandInvariantError(cause)
              ? cause
              : new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Failed to generate an event identifier.",
                  cause,
                }),
          ),
        );
        const eventBases = Array.isArray(eventBase) ? eventBase : [eventBase];
        const committedCommand = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const committedEvents: OrchestrationEvent[] = [];
              let nextCommandReadModel = commandReadModel;
              const command = envelope.command;

              if (command.type === "thread.queued-message.remove") {
                const [delivery] = yield* sql<{ state: string; blockedReason: string | null }>`
                  SELECT state, blocked_reason AS "blockedReason"
                  FROM thread_work_obligations
                  WHERE thread_id = ${command.threadId}
                    AND source_turn_id = ${activeTurnWorkSourceId(command.messageId)}
                    AND kind = 'active-turn-recovery'
                `;
                if (
                  delivery?.state === "completed" ||
                  (delivery?.state === "executing" &&
                    delivery.blockedReason !== ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON)
                ) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "This message is already being sent or has been delivered.",
                  });
                }
              }

              if (
                command.type === "thread.delete" &&
                command.archiveSnapshotSequence !== undefined
              ) {
                const [archive] = yield* sql<{ sequence: number }>`
                  SELECT sequence FROM orchestration_events
                  WHERE aggregate_kind = 'thread' AND stream_id = ${command.threadId}
                    AND event_type = 'thread.archived'
                  ORDER BY sequence DESC LIMIT 1
                `;
                if (!archive || archive.sequence > command.archiveSnapshotSequence) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "The chat was archived after this cleanup was prepared.",
                  });
                }
              }

              if (
                command.type === "thread.delete" &&
                command.historyCleanup !== undefined &&
                !(yield* canDeleteChatHistoryCandidate(sql, command.historyCleanup.cutoff, {
                  threadId: command.threadId,
                  snapshotSequence: command.historyCleanup.snapshotSequence,
                }))
              ) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: "The chat changed or is no longer eligible for history cleanup.",
                });
              }

              if (
                command.type === "thread.archive" &&
                command.scheduledSideChatCleanup !== undefined &&
                eventBases.length > 0 &&
                !(yield* canArchiveScheduledSideChatCandidate(sql, {
                  threadId: command.threadId,
                  ...command.scheduledSideChatCleanup,
                }))
              ) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: "The side chat changed or is no longer eligible for scheduled cleanup.",
                });
              }

              for (const event of eventBases) {
                if (
                  event.type !== "thread.archived" ||
                  event.payload.archivedWithParentThreadId === undefined
                ) {
                  continue;
                }
                const shell = yield* projectionSnapshotQuery.getThreadShellById(
                  event.payload.threadId,
                );
                if (Option.isSome(shell) && isThreadWorking(shell.value, processingStartedAtMs)) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: envelope.command.type,
                    detail:
                      command.type === "thread.delete"
                        ? "A side chat is still working. Wait for it to finish or stop it before deleting the parent chat."
                        : "A side chat is still working. Wait for it to finish or stop it before archiving the parent chat.",
                  });
                }
              }

              for (const nextEvent of eventBases) {
                const savedEvent = yield* eventStore.append(nextEvent);
                appendedEventIds.add(savedEvent.eventId);
                nextCommandReadModel = yield* projectEvent(nextCommandReadModel, savedEvent);
                yield* projectionPipeline.projectEvent(savedEvent);
                committedEvents.push(savedEvent);
              }

              const lastSavedEvent = committedEvents.at(-1) ?? null;
              if (lastSavedEvent === null) {
                // Conditional lifecycle writes can lose to a newer session.
                // Acknowledge that stale command without emitting a status
                // event that would disconnect the replacement provider. A
                // second archive of an archived thread is done already too.
                if (
                  (envelope.command.type === "thread.session.set" &&
                    envelope.command.expectedSession !== undefined) ||
                  envelope.command.type === "thread.archive"
                ) {
                  yield* commandReceiptRepository.upsert({
                    commandId: envelope.command.commandId,
                    ...aggregateRef,
                    acceptedAt:
                      envelope.command.type === "thread.session.set"
                        ? envelope.command.createdAt
                        : yield* nowIso,
                    resultSequence: commandReadModel.snapshotSequence,
                    status: "accepted",
                    error: null,
                  });
                  return {
                    committedEvents,
                    lastSequence: commandReadModel.snapshotSequence,
                    nextCommandReadModel,
                  } as const;
                }
                return yield* new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Command produced no events.",
                });
              }

              yield* commandReceiptRepository.upsert({
                commandId: envelope.command.commandId,
                ...(envelope.command.type === "thread.archive"
                  ? aggregateRef
                  : {
                      aggregateKind: lastSavedEvent.aggregateKind,
                      aggregateId: lastSavedEvent.aggregateId,
                    }),
                acceptedAt: lastSavedEvent.occurredAt,
                resultSequence: lastSavedEvent.sequence,
                status: "accepted",
                error: null,
              });

              return {
                committedEvents,
                lastSequence: lastSavedEvent.sequence,
                nextCommandReadModel,
              } as const;
            }),
          )
          .pipe(
            Effect.catchTag("SqlError", (sqlError) =>
              Effect.fail(
                toPersistenceSqlError("OrchestrationEngine.processEnvelope:transaction")(sqlError),
              ),
            ),
          );

        commandReadModel = committedCommand.nextCommandReadModel;
        if (
          envelope.command.type === "thread.user-input.respond" ||
          envelope.command.type === "thread.approval.respond"
        ) {
          publishedResponseCommandIds.add(envelope.command.commandId);
        }
        for (const [index, event] of committedCommand.committedEvents.entries()) {
          yield* PubSub.publish(eventPubSub, event);
          if (index === 0) {
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationCommandAckDuration,
                metricAttributes({
                  ...baseMetricAttributes,
                  ackEventType: event.type,
                }),
              ),
              Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - envelope.startedAtMs)),
            );
          }
        }
        return { sequence: committedCommand.lastSequence };
      }).pipe(Effect.withSpan(`orchestration.command.${envelope.command.type}`)),
    ).pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const outcome = Exit.isSuccess(exit)
            ? "success"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupt"
              : "failure";
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandDuration,
              metricAttributes(baseMetricAttributes),
            ),
            Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - processingStartedAtMs)),
          );
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandsTotal,
              metricAttributes({
                ...baseMetricAttributes,
                outcome,
              }),
            ),
            1,
          );

          if (Exit.isSuccess(exit)) {
            yield* Deferred.succeed(envelope.result, exit.value);
            return;
          }

          const error = Cause.squash(exit.cause) as OrchestrationDispatchError;
          if (
            !isOrchestrationCommandPreviouslyRejectedError(error) &&
            !isOrchestrationCommandIdConflictError(error)
          ) {
            yield* reconcileReadModelAfterDispatchFailure.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "failed to reconcile orchestration read model after dispatch failure",
                ).pipe(
                  Effect.annotateLogs({
                    commandId: envelope.command.commandId,
                    snapshotSequence: commandReadModel.snapshotSequence,
                  }),
                ),
              ),
            );

            if (isOrchestrationCommandInvariantError(error)) {
              yield* commandReceiptRepository
                .upsert({
                  commandId: envelope.command.commandId,
                  aggregateKind: aggregateRef.aggregateKind,
                  aggregateId: aggregateRef.aggregateId,
                  acceptedAt: yield* nowIso,
                  resultSequence: commandReadModel.snapshotSequence,
                  status: "rejected",
                  error: error.message,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          }

          yield* Deferred.fail(envelope.result, error);
        }),
      ),
    );
  };

  yield* projectionPipeline.bootstrap;
  // Settle turns/sessions/streams the previous process died inside of, before
  // the worker starts and before anything reads the projections. Without this a
  // hard-killed turn stays "running" forever: the UI counts up indefinitely and
  // the resume scan — which only considers settled turns — never sees it.
  yield* projectionPipeline.reconcileOrphanedInFlightWork;
  commandReadModel = yield* projectionSnapshotQuery.getCommandReadModel();

  const worker = Effect.forever(Queue.take(commandQueue).pipe(Effect.flatMap(processEnvelope)));
  yield* Effect.forkScoped(worker);
  yield* Effect.logDebug("orchestration engine started").pipe(
    Effect.annotateLogs({ sequence: commandReadModel.snapshotSequence }),
  );

  const readEvents: OrchestrationEngineShape["readEvents"] = (fromSequenceExclusive, limit) =>
    eventStore.readFromSequence(fromSequenceExclusive, limit);

  const readThreadEvents: OrchestrationEngineShape["readThreadEvents"] = (
    threadId,
    fromSequenceExclusive,
    limit,
    throughSequenceInclusive,
  ) =>
    eventStore.readThreadEventsFromSequence(
      threadId,
      fromSequenceExclusive,
      limit,
      throughSequenceInclusive,
    );

  const dispatch: OrchestrationEngineShape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const result = yield* Deferred.make<{ sequence: number }, OrchestrationDispatchError>();
      yield* Queue.offer(commandQueue, {
        command,
        result,
        startedAtMs: yield* Clock.currentTimeMillis,
      });
      return yield* Deferred.await(result);
    });

  return {
    readEvents,
    readThreadEvents,
    dispatch,
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (wsServer, ProviderRuntimeIngestion, CheckpointReactor, etc.)
    // each independently receive all domain events.
    get streamDomainEvents(): OrchestrationEngineShape["streamDomainEvents"] {
      return Stream.fromPubSub(eventPubSub);
    },
    // The command read model's snapshotSequence tracks the latest committed
    // event sequence (updated on the worker fiber). A plain property read is a
    // consistent, committed value — reassignment of `commandReadModel` is
    // atomic on the single-threaded event loop.
    latestSequence: Effect.sync(() => commandReadModel.snapshotSequence),
  } satisfies OrchestrationEngineShape;
});

export const OrchestrationEngineLive = Layer.effect(
  OrchestrationEngineService,
  makeOrchestrationEngine,
);
