import {
  CommandId,
  type OrchestrationThreadShell,
  type OrchestrationProposedPlanId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  INITIAL_AGENT_STOP_STREAM_STATE,
  type AgentStopStreamState,
} from "@t3tools/shared/agentMode";
import {
  browserTabCleanupIds,
  browserTabCleanupPrompt,
  decideBrowserTabCleanup,
  normalizeBrowserTabSet,
} from "@t3tools/shared/browserTabCleanup";
import { hasResponseWaitingOnPerson } from "@t3tools/shared/responseApprovalPrompt";

import { ProviderService } from "../../../provider/Services/ProviderService.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { isAwaitingPersonDecision } from "../../agentModeContinuation.ts";
import { ProjectionTurnRepository } from "../../../persistence/Services/ProjectionTurns.ts";
import { BrowserTabCleanupStateStore } from "../../../persistence/Services/BrowserTabCleanupState.ts";
import { ActivityFullOutputRepository } from "../../../persistence/Services/ActivityFullOutputs.ts";
import { OrchestrationEngineService } from "../../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../Services/ProjectionSnapshotQuery.ts";
import { ThreadWorkScheduler } from "../../Services/ThreadWorkScheduler.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { ServerConfig } from "../../../config.ts";
import { classifyDeferredRecoveryFailure } from "../../deferredRecovery.ts";
import {
  backgroundContextCompactionDuration,
  metricAttributes,
} from "../../../observability/Metrics.ts";
import { PreviewManager } from "../../../preview/Manager.ts";
import { providerTaskKey, providerTurnKey, sameId } from "./eventMapping.ts";

const TASK_DESCRIPTION_BY_TASK_CACHE_CAPACITY = 10_000;
const TASK_DESCRIPTION_BY_TASK_TTL = Duration.minutes(120);
/**
 * A single runtime event holding the ingestion worker longer than this is
 * logged: the worker is one global FIFO, so one slow event delays every
 * provider's events for every thread.
 */
export const INGESTION_SLOW_EVENT_WARNING_AFTER = Duration.seconds(15);
const CONTEXT_COMPACTION_METRIC_CACHE_CAPACITY = 10_000;
const CONTEXT_COMPACTION_METRIC_TTL = Duration.hours(2);
const AGENT_STOP_STREAM_CACHE_CAPACITY = 10_000;
const AGENT_STOP_STREAM_TTL = Duration.minutes(120);
export const STRICT_PROVIDER_LIFECYCLE_GUARD =
  process.env.T3CODE_STRICT_PROVIDER_LIFECYCLE_GUARD !== "0";

export const makeProviderRuntimeIngestionContext = () =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const providerService = yield* ProviderService;
    const providerRegistry = yield* ProviderRegistry;
    const threadWorkScheduler = yield* ThreadWorkScheduler;
    const projectionTurnRepository = yield* ProjectionTurnRepository;
    const browserTabCleanupStateStore = yield* BrowserTabCleanupStateStore;
    const activityFullOutputRepository = yield* ActivityFullOutputRepository;
    const previewManager = yield* PreviewManager;
    const serverSettingsService = yield* ServerSettingsService;
    const serverConfig = yield* ServerConfig;
    const sql = yield* SqlClient.SqlClient;

    const providerCommandId = (event: ProviderRuntimeEvent, tag: string) =>
      crypto.randomUUIDv4.pipe(
        Effect.map((uuid) => CommandId.make(`provider:${event.eventId}:${tag}:${uuid}`)),
      );

    const clearDeliveredContextRecovery = Effect.fn(
      "ProviderRuntimeIngestion.clearDeliveredContextRecovery",
    )(function* (event: Extract<ProviderRuntimeEvent, { type: "message.delivered" }>) {
      const providerInstanceId = event.providerInstanceId;
      if (providerInstanceId === undefined) {
        return;
      }

      // This receipt is the adapter's durable acknowledgement that it accepted
      // the exact recovery prompt. Clearing via one conditional UPDATE avoids a
      // read/merge/write race with ProviderService bookkeeping: a late receipt
      // cannot erase a newer recovery marker or roll back newer session fields.
      yield* sql`
        UPDATE provider_session_runtime
        SET runtime_payload_json = json_set(
          runtime_payload_json,
          '$.pendingContextRecovery',
          json('null')
        )
        WHERE thread_id = ${event.threadId}
          AND provider_instance_id = ${providerInstanceId}
          AND CASE
            WHEN json_valid(runtime_payload_json)
            THEN json_extract(runtime_payload_json, '$.pendingContextRecovery.version')
            ELSE NULL
          END = 1
          AND CASE
            WHEN json_valid(runtime_payload_json)
            THEN json_extract(runtime_payload_json, '$.pendingContextRecovery.kind')
            ELSE NULL
          END = 'native-resume-timeout'
          AND CASE
            WHEN json_valid(runtime_payload_json)
            THEN json_extract(
              runtime_payload_json,
              '$.pendingContextRecovery.providerInstanceId'
            )
            ELSE NULL
          END = ${providerInstanceId}
          AND CASE
            WHEN json_valid(runtime_payload_json)
            THEN json_extract(runtime_payload_json, '$.pendingContextRecovery.sourceMessageId')
            ELSE NULL
          END = ${event.payload.messageId}
      `;
    });

    const agentStopStreamStateByTurnKey = yield* Cache.make<string, AgentStopStreamState>({
      capacity: AGENT_STOP_STREAM_CACHE_CAPACITY,
      timeToLive: AGENT_STOP_STREAM_TTL,
      lookup: () => Effect.succeed(INITIAL_AGENT_STOP_STREAM_STATE),
    });

    // Keep this separate from the per-item parser state. Browser cleanup is
    // planned from a later turn.completed event, after the item that emitted the
    // control stop may already have been finalized and forgotten. The turn-level
    // marker closes that race without treating ordinary mentions of AGENT_STOP
    // as control flow.
    const emittedAgentStopByTurnKey = yield* Cache.make<string, boolean>({
      capacity: AGENT_STOP_STREAM_CACHE_CAPACITY,
      timeToLive: AGENT_STOP_STREAM_TTL,
      lookup: () => Effect.succeed(false),
    });

    // Providers can omit the title on completion. Retain the task identity across
    // progress updates, and replace it when an explicit title arrives.
    const taskDescriptionByTaskKey = yield* Cache.make<string, string>({
      capacity: TASK_DESCRIPTION_BY_TASK_CACHE_CAPACITY,
      timeToLive: TASK_DESCRIPTION_BY_TASK_TTL,
      lookup: () => Effect.succeed(""),
    });

    const contextCompactionStartedAt = yield* Cache.make<string, string>({
      capacity: CONTEXT_COMPACTION_METRIC_CACHE_CAPACITY,
      timeToLive: CONTEXT_COMPACTION_METRIC_TTL,
      lookup: () => Effect.succeed(""),
    });

    const contextCompactionMetricKey = (event: ProviderRuntimeEvent) =>
      `${event.threadId}:${event.turnId ?? "session"}`;

    const listBrowserTabIds = Effect.fn("ProviderRuntimeIngestion.listBrowserTabIds")(function* (
      threadId: ThreadId,
    ) {
      const result = yield* previewManager.list({ threadId });
      return normalizeBrowserTabSet(result.sessions.map((session) => session.tabId));
    });

    const registerBrowserTabCleanupTurn = Effect.fn(
      "ProviderRuntimeIngestion.registerBrowserTabCleanupTurn",
    )(function* (threadId: ThreadId, turnId: TurnId, createdAt: string) {
      const tabIds = yield* listBrowserTabIds(threadId);
      yield* browserTabCleanupStateStore.registerTurn({
        threadId,
        turnId,
        tabIds,
        createdAt,
      });
    });

    const planBrowserTabCleanup = Effect.fn("ProviderRuntimeIngestion.planBrowserTabCleanup")(
      function* (input: {
        readonly thread: OrchestrationThreadShell;
        readonly turnId: TurnId;
        readonly updatedAt: string;
      }) {
        // Housekeeping must never supersede an unanswered human decision. A
        // cleanup reminder is implemented as a synthetic follow-up turn; starting
        // it while an action approval, provider question, or proposed plan is
        // waiting puts an unrelated exchange between the person and the decision
        // (a cleanup turn 13s after a plan once hid it from every client). The
        // next substantive turn will establish a fresh tab baseline.
        if (isAwaitingPersonDecision(input.thread)) {
          return { _tag: "None" } as const;
        }

        // Plan before the ready session is committed so an Agent continuation and
        // its housekeeping follow-up can settle atomically. The projected row is
        // still authoritative: a late raw success after Stop sees interrupted
        // state here and cannot manufacture a cleanup turn.
        const projectedTurn = yield* projectionTurnRepository.getByTurnId({
          threadId: input.thread.id,
          turnId: input.turnId,
        });
        if (
          Option.isNone(projectedTurn) ||
          (projectedTurn.value.state !== "running" &&
            !(
              projectedTurn.value.state === "completed" && projectedTurn.value.completedAt !== null
            ))
        ) {
          return { _tag: "None" } as const;
        }

        // Skip browser tab cleanup when the completing turn's final reply is
        // explicitly waiting on the person (sign-in or Waiting on you):
        // ResponseApprovalReactor may not have projected its card yet, and a
        // housekeeping turn must never stomp over a human handoff.
        if (
          projectedTurn.value.assistantMessageId !== null &&
          projectionSnapshotQuery.getThreadMessageById
        ) {
          const assistantMessage = yield* projectionSnapshotQuery.getThreadMessageById(
            input.thread.id,
            projectedTurn.value.assistantMessageId,
          );
          if (
            Option.isSome(assistantMessage) &&
            !assistantMessage.value.streaming &&
            hasResponseWaitingOnPerson(assistantMessage.value.text)
          ) {
            return { _tag: "None" } as const;
          }
        }

        const currentTabIds = yield* listBrowserTabIds(input.thread.id);
        const preparation = yield* browserTabCleanupStateStore.prepareCompletion({
          threadId: input.thread.id,
          turnId: input.turnId,
          currentTabIds,
          observedAt: input.updatedAt,
        });
        if (preparation._tag !== "Ready") return { _tag: "None" } as const;

        const decision = decideBrowserTabCleanup({
          baseline: { tabIds: preparation.baseline.tabIds },
          currentTabIds,
          sourceMessageId: projectedTurn.value.pendingMessageId,
        });

        const completion = {
          threadId: input.thread.id,
          turnId: input.turnId,
          tabIds: currentTabIds,
          processedAt: input.updatedAt,
        } as const;
        if (decision._tag === "RecordCurrent") {
          return { _tag: "RecordCurrent", completion } as const;
        }

        const ids = browserTabCleanupIds({
          threadId: input.thread.id,
          completedTurnId: input.turnId,
        });
        return {
          _tag: "SendReminder",
          commandId: ids.commandId,
          completion,
          atomicFollowupTurn: {
            sourceTurnId: input.turnId,
            message: {
              messageId: ids.messageId,
              role: "user" as const,
              text: browserTabCleanupPrompt(decision.tabCount, {
                agentMode: input.thread.interactionMode === "agent",
              }),
              inputOrigin: "agent-loop" as const,
              attachments: [],
            },
          },
        } as const;
      },
    );

    const observeContextCompactionMetric = (event: ProviderRuntimeEvent) =>
      Effect.gen(function* () {
        const isStart =
          (event.type === "item.started" || event.type === "item.updated") &&
          event.payload.itemType === "context_compaction";
        const isEnd =
          (event.type === "item.completed" && event.payload.itemType === "context_compaction") ||
          (event.type === "thread.state.changed" && event.payload.state === "compacted");
        if (!isStart && !isEnd) return;

        const key = contextCompactionMetricKey(event);
        if (isStart) {
          const existing = yield* Cache.getOption(contextCompactionStartedAt, key);
          if (Option.isNone(existing)) {
            yield* Cache.set(contextCompactionStartedAt, key, event.createdAt);
          }
          return;
        }

        const startedAt = yield* Cache.getOption(contextCompactionStartedAt, key);
        yield* Cache.invalidate(contextCompactionStartedAt, key);
        if (Option.isNone(startedAt)) return;
        const durationMs = Date.parse(event.createdAt) - Date.parse(startedAt.value);
        if (!Number.isFinite(durationMs) || durationMs < 0) return;
        yield* Metric.update(
          Metric.withAttributes(
            backgroundContextCompactionDuration,
            metricAttributes({ provider: event.providerInstanceId ?? event.provider }),
          ),
          Duration.millis(durationMs),
        );
      });

    const rememberTaskDescription = (threadId: ThreadId, taskId: string, description: string) =>
      Cache.set(taskDescriptionByTaskKey, providerTaskKey(threadId, taskId), description);

    // Entries are left in place after completion so replayed or duplicate
    // terminal events stay titled; TTL, capacity, and the session-exit sweep
    // bound the cache.
    const lookupTaskDescription = (threadId: ThreadId, taskId: string) =>
      Cache.getOption(taskDescriptionByTaskKey, providerTaskKey(threadId, taskId)).pipe(
        Effect.map((description) =>
          Option.filter(description, (value) => value.length > 0).pipe(Option.getOrUndefined),
        ),
      );

    const resolveThreadIngestionContext = Effect.fn("resolveThreadIngestionContext")(function* (
      threadId: ThreadId,
      taskId?: string,
    ) {
      return yield* projectionSnapshotQuery
        .getThreadIngestionContext(threadId, taskId)
        .pipe(Effect.map(Option.getOrUndefined));
    });

    const resolveThreadShell = Effect.fn("resolveThreadShell")(function* (threadId: ThreadId) {
      return yield* projectionSnapshotQuery
        .getThreadShellById(threadId)
        .pipe(Effect.map(Option.getOrUndefined));
    });

    /**
     * Drops a finished turn's AGENT_STOP parser state. It was kept until its
     * two-hour expiry, one entry per assistant segment, and long-lived sessions
     * never reach `session.exited`: under a few busy agents that was thousands of
     * entries, each holding a finished fiber.
     */
    const forgetAgentStopStreamState = (threadId: ThreadId, turnId: TurnId) =>
      Effect.gen(function* () {
        const turnKey = providerTurnKey(threadId, turnId);
        yield* Cache.invalidate(emittedAgentStopByTurnKey, turnKey);
        const prefix = `${turnKey}:`;
        for (const key of yield* Cache.keys(agentStopStreamStateByTurnKey)) {
          if (key.startsWith(prefix)) yield* Cache.invalidate(agentStopStreamStateByTurnKey, key);
        }
      });

    const getSourceProposedPlanReferenceForPendingTurnStart = Effect.fn(
      "getSourceProposedPlanReferenceForPendingTurnStart",
    )(function* (threadId: ThreadId, requestedBeforeOrAt?: string) {
      const pendingTurnStart = yield* projectionTurnRepository.getOldestPendingTurnStartByThreadId({
        threadId,
      });
      if (Option.isNone(pendingTurnStart)) {
        return null;
      }
      if (
        requestedBeforeOrAt !== undefined &&
        pendingTurnStart.value.requestedAt > requestedBeforeOrAt
      ) {
        return null;
      }

      const sourceThreadId = pendingTurnStart.value.sourceProposedPlanThreadId;
      const sourcePlanId = pendingTurnStart.value.sourceProposedPlanId;
      if (sourceThreadId === null || sourcePlanId === null) {
        return null;
      }

      return {
        sourceThreadId,
        sourcePlanId,
      } as const;
    });

    const getExpectedProviderTurnIdForThread = Effect.fn("getExpectedProviderTurnIdForThread")(
      function* (threadId: ThreadId) {
        const sessions = yield* providerService.listSessions();
        const session = sessions.find((entry) => entry.threadId === threadId);
        return session?.activeTurnId;
      },
    );

    const liveProviderRunsTurn = Effect.fn("liveProviderRunsTurn")(function* (
      threadId: ThreadId,
      turnId: TurnId,
    ) {
      const sessions = yield* providerService.listSessions();
      const session = sessions.find((entry) => entry.threadId === threadId);
      return session?.status === "running" && sameId(session.activeTurnId, turnId);
    });

    const getSourceProposedPlanReferenceForAcceptedTurnStart = Effect.fn(
      "getSourceProposedPlanReferenceForAcceptedTurnStart",
    )(function* (threadId: ThreadId, eventTurnId: TurnId | undefined) {
      if (eventTurnId === undefined) {
        return null;
      }

      const expectedTurnId = yield* getExpectedProviderTurnIdForThread(threadId);
      if (!sameId(expectedTurnId, eventTurnId)) {
        return null;
      }

      const existingTurn = yield* projectionTurnRepository.getByTurnId({
        threadId,
        turnId: eventTurnId,
      });
      if (Option.isSome(existingTurn) && existingTurn.value.pendingMessageId !== null) {
        const sourceThreadId = existingTurn.value.sourceProposedPlanThreadId;
        const sourcePlanId = existingTurn.value.sourceProposedPlanId;
        return sourceThreadId === null || sourcePlanId === null
          ? null
          : { sourceThreadId, sourcePlanId };
      }

      return yield* getSourceProposedPlanReferenceForPendingTurnStart(
        threadId,
        Option.isSome(existingTurn)
          ? (existingTurn.value.startedAt ?? existingTurn.value.requestedAt)
          : undefined,
      );
    });

    const markSourceProposedPlanImplemented = Effect.fn("markSourceProposedPlanImplemented")(
      function* (
        sourceThreadId: ThreadId,
        sourcePlanId: OrchestrationProposedPlanId,
        implementationThreadId: ThreadId,
        implementedAt: string,
      ) {
        const sourceContext = yield* resolveThreadIngestionContext(sourceThreadId);
        const sourcePlan = sourceContext?.proposedPlans.find((entry) => entry.id === sourcePlanId);
        if (!sourceContext || !sourcePlan || sourcePlan.implementedAt !== null) {
          return;
        }

        const commandUuid = yield* crypto.randomUUIDv4;
        yield* orchestrationEngine.dispatch({
          type: "thread.proposed-plan.upsert",
          commandId: CommandId.make(
            `provider:source-proposed-plan-implemented:${implementationThreadId}:${commandUuid}`,
          ),
          threadId: sourceThreadId,
          proposedPlan: {
            ...sourcePlan,
            implementedAt,
            implementationThreadId,
            updatedAt: implementedAt,
          },
          createdAt: implementedAt,
        });
      },
    );

    /**
     * Whether an error event belongs to a failure an executing obligation is
     * about to retry. Recording it would only flash a pause the system
     * immediately contradicts, so these stay silent; recovery records exactly
     * once if it gives up. Anything stale, unowned or unclassified is recorded.
     */
    const isDeferredRecoveryError = Effect.fn("isDeferredRecoveryError")(function* (input: {
      readonly event: Extract<ProviderRuntimeEvent, { type: "runtime.error" | "turn.completed" }>;
      readonly thread: OrchestrationThreadShell;
    }) {
      const { event, thread } = input;
      const session = thread.session;
      if (session === null || session === undefined) return false;
      if (event.providerInstanceId === undefined) return false;
      if (session.providerInstanceId !== event.providerInstanceId) return false;
      if (
        event.turnId !== undefined &&
        session.activeTurnId !== null &&
        event.turnId !== session.activeTurnId
      ) {
        return false;
      }
      const message =
        event.type === "runtime.error" ? event.payload.message : (event.payload.errorMessage ?? "");
      if (message.length === 0) return false;
      if (classifyDeferredRecoveryFailure({ driver: event.provider, message }) === null) {
        return false;
      }
      // Replays rebuild state; they never surface errors the live pass owned.
      if (event.historicalReplay) return true;
      const snapshot = yield* threadWorkScheduler.snapshot;
      return snapshot.activeThreads.some((active) => active === thread.id);
    });

    return {
      crypto,
      orchestrationEngine,
      projectionSnapshotQuery,
      providerService,
      providerRegistry,
      threadWorkScheduler,
      projectionTurnRepository,
      browserTabCleanupStateStore,
      activityFullOutputRepository,
      previewManager,
      serverSettingsService,
      serverConfig,
      sql,
      providerCommandId,
      clearDeliveredContextRecovery,
      agentStopStreamStateByTurnKey,
      emittedAgentStopByTurnKey,
      taskDescriptionByTaskKey,
      listBrowserTabIds,
      registerBrowserTabCleanupTurn,
      planBrowserTabCleanup,
      observeContextCompactionMetric,
      rememberTaskDescription,
      lookupTaskDescription,
      resolveThreadIngestionContext,
      resolveThreadShell,
      forgetAgentStopStreamState,
      getSourceProposedPlanReferenceForPendingTurnStart,
      getExpectedProviderTurnIdForThread,
      liveProviderRunsTurn,
      getSourceProposedPlanReferenceForAcceptedTurnStart,
      markSourceProposedPlanImplemented,
      isDeferredRecoveryError,
    };
  });

export type ProviderRuntimeIngestionContext = Effect.Success<
  ReturnType<typeof makeProviderRuntimeIngestionContext>
>;
