import { type ProviderRuntimeEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { type ProjectionThreadIngestionContext } from "../../Services/ProjectionSnapshotQuery.ts";
import type { AssistantAndPlanBuffering } from "./assistantAndPlanBuffering.ts";
import type { ProviderRuntimeIngestionContext } from "./ingestionContext.ts";
import { makeRuntimeEventActivityProcessor } from "./runtimeEventActivities.ts";
import { makeRuntimeEventContentProcessor } from "./runtimeEventContent.ts";
import { makeRuntimeEventLifecycleProcessor } from "./runtimeEventLifecycle.ts";

export function makeProcessRuntimeEvent(
  ctx: ProviderRuntimeIngestionContext,
  buffering: AssistantAndPlanBuffering,
) {
  const {
    clearDeliveredContextRecovery,
    observeContextCompactionMetric,
    resolveThreadIngestionContext,
    resolveThreadShell,
  } = ctx;

  const { processLifecycleEvent } = makeRuntimeEventLifecycleProcessor(ctx);
  const { processContentEvent } = makeRuntimeEventContentProcessor(ctx, buffering);
  const { processActivityEvent } = makeRuntimeEventActivityProcessor(ctx);

  const processRuntimeEvent = (event: ProviderRuntimeEvent) =>
    Effect.gen(function* () {
      if (event.type === "message.delivered") {
        yield* clearDeliveredContextRecovery(event);
      }
      const thread = yield* resolveThreadShell(event.threadId);
      if (!thread) return;
      yield* observeContextCompactionMetric(event);

      let loadedThreadContext: ProjectionThreadIngestionContext | null | undefined;
      const getLoadedThreadContext = () =>
        Effect.gen(function* () {
          if (loadedThreadContext !== undefined) {
            return loadedThreadContext;
          }
          loadedThreadContext = (yield* resolveThreadIngestionContext(thread.id)) ?? null;
          return loadedThreadContext;
        });

      const lifecycle = yield* processLifecycleEvent(event, thread);
      yield* processContentEvent({
        event,
        thread,
        lifecycle,
        getLoadedThreadContext,
      });
      yield* processActivityEvent({
        event,
        thread,
        lifecycle,
      });
    });

  return { processRuntimeEvent };
}
