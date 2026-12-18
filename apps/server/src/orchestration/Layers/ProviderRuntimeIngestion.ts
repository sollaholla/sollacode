import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";

import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { BrowserTabCleanupStateStoreLive } from "../../persistence/Layers/BrowserTabCleanupState.ts";
import { ActivityFullOutputRepositoryLive } from "../../persistence/Layers/ActivityFullOutputs.ts";
import {
  ProviderRuntimeIngestionService,
  type ProviderRuntimeIngestionShape,
} from "../Services/ProviderRuntimeIngestion.ts";
import { makeAssistantAndPlanBuffering } from "./providerRuntimeIngestion/assistantAndPlanBuffering.ts";
import {
  type RuntimeIngestionInput,
  type TurnStartRequestedDomainEvent,
} from "./providerRuntimeIngestion/eventMapping.ts";
import {
  INGESTION_SLOW_EVENT_WARNING_AFTER,
  makeProviderRuntimeIngestionContext,
} from "./providerRuntimeIngestion/ingestionContext.ts";
import { makeProcessRuntimeEvent } from "./providerRuntimeIngestion/processRuntimeEvent.ts";

export {
  contextCompactionSummary,
  runtimeEventToActivities,
  runtimeEventWorkObservation,
} from "./providerRuntimeIngestion/eventMapping.ts";

const make = Effect.gen(function* () {
  const ctx = yield* makeProviderRuntimeIngestionContext();
  const buffering = yield* makeAssistantAndPlanBuffering(ctx);
  const { processRuntimeEvent } = makeProcessRuntimeEvent(ctx, buffering);
  const { orchestrationEngine, providerService } = ctx;

  const processDomainEvent = (_event: TurnStartRequestedDomainEvent) => Effect.void;

  const processInput = (input: RuntimeIngestionInput) =>
    input.source === "runtime" ? processRuntimeEvent(input.event) : processDomainEvent(input.event);

  const processInputSafely = (input: RuntimeIngestionInput) =>
    processInput(input).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("provider runtime ingestion failed to process event", {
          source: input.source,
          eventId: input.event.eventId,
          eventType: input.event.type,
          cause: Cause.pretty(cause),
        });
      }),
      // One global FIFO: a single slow event delays every provider's events
      // for every thread, and nothing else names the culprit. Log it while it
      // is still holding the lane rather than only after it lets go.
      Effect.raceFirst(
        Effect.sleep(INGESTION_SLOW_EVENT_WARNING_AFTER).pipe(
          Effect.andThen(
            Effect.logWarning("provider runtime ingestion event is holding the worker", {
              source: input.source,
              eventId: input.event.eventId,
              eventType: input.event.type,
              threadId:
                input.source === "runtime" ? input.event.threadId : input.event.payload.threadId,
              heldForMs: Duration.toMillis(INGESTION_SLOW_EVENT_WARNING_AFTER),
            }),
          ),
          Effect.andThen(Effect.never),
        ),
      ),
    );

  const worker = yield* makeDrainableWorker(processInputSafely);

  const start: ProviderRuntimeIngestionShape["start"] = () =>
    Effect.gen(function* () {
      yield* Effect.forkScoped(
        Stream.runForEach(providerService.streamEvents, (event) =>
          worker.enqueue({ source: "runtime", event }),
        ),
      );
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
          if (event.type !== "thread.turn-start-requested") {
            return Effect.void;
          }
          return worker.enqueue({ source: "domain", event });
        }),
      );
    });

  return {
    start,
    drain: worker.drain,
  } satisfies ProviderRuntimeIngestionShape;
});

export const ProviderRuntimeIngestionLive = Layer.effect(
  ProviderRuntimeIngestionService,
  make,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectionTurnRepositoryLive,
      BrowserTabCleanupStateStoreLive,
      ActivityFullOutputRepositoryLive,
    ),
  ),
);
