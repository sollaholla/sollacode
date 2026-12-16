import type {
  OrchestrationThreadShell,
  ProviderRuntimeEvent,
  ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import { idleCompactionDueAtMs, type IdleCompactionReading } from "@t3tools/shared/idleCompaction";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { getProviderOrchestrationCapabilities } from "../provider/providerCapabilities.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { sharedBackendThreadCheck } from "../provider/sharedBackend/SharedBackendPoolManager.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

/**
 * Compacts idle Claude threads shortly before their prompt cache lapses, for
 * people who chose "Before the cache expires".
 *
 * A thread that goes quiet with a large history is read back cheaply for
 * about an hour. Compacting it inside that hour costs a cached read; leaving
 * it means the next message, whenever it comes, re-sends the whole history at
 * full price. The compaction runs on the provider session between turns, not
 * as a turn of the thread: nothing is added to the conversation, the thread
 * never shows as working, and Agent mode has no turn to continue from.
 *
 * Timers live in memory. After a restart a thread that was waiting is simply
 * compacted when its next message arrives, like under "When you return".
 */

type IdleSettings = Pick<
  ServerSettings,
  "claudeIdleCompaction" | "claudeIdleCompactionKeptThreadIds"
>;

/** When this thread should be compacted ahead of expiry, or null. */
export function idleCompactionTimerDueAtMs(input: {
  readonly driver: ProviderRuntimeEvent["provider"];
  readonly threadId: ThreadId;
  readonly settings: IdleSettings;
  readonly reading: IdleCompactionReading | undefined;
}): number | null {
  if (!getProviderOrchestrationCapabilities(input.driver).supportsIdleCompaction) return null;
  return idleCompactionDueAtMs({
    driver: input.driver,
    mode: input.settings.claudeIdleCompaction,
    exempt: input.settings.claudeIdleCompactionKeptThreadIds.includes(String(input.threadId)),
    reading: input.reading ?? null,
  });
}

/** True when nothing is running, waiting or queued on the thread. */
export function isThreadIdleForCompaction(
  shell: Pick<
    OrchestrationThreadShell,
    "archivedAt" | "pendingWork" | "backgroundTasks" | "session"
  >,
): boolean {
  return (
    shell.archivedAt === null &&
    shell.pendingWork == null &&
    (shell.backgroundTasks?.count ?? 0) === 0 &&
    shell.session !== null &&
    shell.session.activeTurnId === null &&
    shell.session.status !== "running" &&
    shell.session.status !== "starting"
  );
}

/** What a context reading event says, or undefined when it is not one. */
export function idleCompactionReadingOf(
  event: ProviderRuntimeEvent,
): IdleCompactionReading | undefined {
  if (event.type !== "thread.token-usage.updated") return undefined;
  const atMs = Date.parse(event.createdAt);
  if (!Number.isFinite(atMs)) return undefined;
  const expiresAt = event.payload.usage.promptCacheExpiresAt;
  const cacheExpiresAtMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  return {
    usedTokens: event.payload.usage.usedTokens,
    atMs,
    ...(Number.isFinite(cacheExpiresAtMs) ? { cacheExpiresAtMs } : {}),
  };
}

export interface IdleCompactionServiceShape {
  /** Starts watching provider events. Run in a scope that lives as long as the server. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class IdleCompactionService extends Context.Service<
  IdleCompactionService,
  IdleCompactionServiceShape
>()("t3/orchestration/IdleCompactionService") {}

export const makeIdleCompactionService = Effect.gen(function* () {
  const providerService = yield* ProviderService;
  const settingsService = yield* ServerSettingsService;
  const projection = yield* ProjectionSnapshotQuery;
  const isSharedBackendThread = yield* sharedBackendThreadCheck;

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(function* (
    driver: ProviderRuntimeEvent["provider"],
    threadId: ThreadId,
    reading: IdleCompactionReading,
  ) {
    const scheduledAtMs = idleCompactionTimerDueAtMs({
      driver,
      threadId,
      settings: yield* settingsService.getSettings,
      reading,
    });
    if (scheduledAtMs === null) return;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (scheduledAtMs > nowMs) yield* Effect.sleep(Duration.millis(scheduledAtMs - nowMs));

    // The wait is most of an hour: the setting or the thread may have changed.
    const dueAtMs = idleCompactionTimerDueAtMs({
      driver,
      threadId,
      settings: yield* settingsService.getSettings,
      reading,
    });
    const expiresAtMs = reading.cacheExpiresAtMs;
    if (dueAtMs === null || expiresAtMs === undefined) return;
    // Past expiry the compaction itself would re-read everything at full
    // price. The thread is compacted when its next message arrives instead.
    if (DateTime.toEpochMillis(yield* DateTime.now) >= expiresAtMs) return;
    // A pooled thread has no session of its own to compact; its pool
    // rotates instead.
    if (yield* isSharedBackendThread(threadId)) return;
    const shell = yield* projection.getThreadShellById(threadId);
    if (Option.isNone(shell) || !isThreadIdleForCompaction(shell.value)) return;

    const compacted = yield* providerService.compactIdleSession({ threadId });
    yield* Effect.logInfo("idle compaction ran before the prompt cache lapsed", {
      threadId,
      compacted,
      usedTokens: reading.usedTokens,
    });
  });

  const start: IdleCompactionServiceShape["start"] = Effect.fn("IdleCompactionService.start")(
    function* () {
      // One timer per thread: a newer turn replaces the one that was waiting.
      const timers = yield* FiberMap.make<ThreadId>();
      const readings = new Map<ThreadId, IdleCompactionReading>();
      const onEvent = (event: ProviderRuntimeEvent) => {
        if (!getProviderOrchestrationCapabilities(event.provider).supportsIdleCompaction) {
          return Effect.void;
        }
        const reading = idleCompactionReadingOf(event);
        if (reading !== undefined) {
          readings.set(event.threadId, reading);
          return Effect.void;
        }
        if (event.type === "turn.started") return FiberMap.remove(timers, event.threadId);
        if (event.type === "session.exited") {
          readings.delete(event.threadId);
          return Effect.void;
        }
        if (event.type !== "turn.completed") return Effect.void;
        const latest = readings.get(event.threadId);
        if (latest === undefined) return Effect.void;
        return FiberMap.run(
          timers,
          event.threadId,
          compactWhenDue(event.provider, event.threadId, latest).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("idle compaction skipped", { threadId: event.threadId, cause }),
            ),
          ),
        ).pipe(Effect.asVoid);
      };
      yield* Effect.forkScoped(Stream.runForEach(providerService.streamEvents, onEvent));
    },
  );

  return { start } satisfies IdleCompactionServiceShape;
});

export const IdleCompactionServiceLive = Layer.effect(
  IdleCompactionService,
  makeIdleCompactionService,
);
