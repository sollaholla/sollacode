import { makeLocalFileTracer, type EffectTraceRecord } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import { shouldPersistServerEffectSpan } from "./Layers/Observability.ts";

/**
 * Records what `server.trace.ndjson` would get from the effects run through
 * `traced`: the production filter, with log lines as span events.
 */
export const recordServerTrace = Effect.gen(function* () {
  const records: Array<EffectTraceRecord> = [];
  const tracer = yield* Effect.scoped(
    makeLocalFileTracer({
      filePath: "unused",
      maxBytes: 1,
      maxFiles: 1,
      batchWindowMs: 1,
      sink: {
        filePath: "unused",
        push: (record) => {
          if (record.type === "effect-span") records.push(record);
        },
        flush: Effect.void,
        close: () => Effect.void,
      },
      shouldPersist: shouldPersistServerEffectSpan,
    }),
  );
  const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([Logger.tracerLogger])));
  return { records, traced };
});
