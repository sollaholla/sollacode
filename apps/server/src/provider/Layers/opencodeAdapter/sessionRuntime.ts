/**
 * Scoped runtime state, event emission, session state transitions, and session
 * teardown for the OpenCode provider adapter.
 *
 * @module opencodeAdapter/sessionRuntime
 */
import {
  EventId,
  type OpenCodeSettings,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  RuntimeItemId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import { ServerConfig } from "../../../config.ts";
import {
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
} from "../../Errors.ts";
import { OpenCodeRuntime, runOpenCodeSdk } from "../../opencodeRuntime.ts";
import { openCodeSessionUsage } from "../../opencodeUsage.ts";
import { makeProposedPlanCapture } from "../../proposedPlanBlocks.ts";
import { makeEventNdjsonLogger } from "../EventNdjsonLogger.ts";
import {
  type EventBaseInput,
  isSameOpenCodeDirectory,
  type OpenCodeAdapterLiveOptions,
  type OpenCodeSessionContext,
  PROVIDER,
} from "./messageHelpers.ts";

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const ensureSessionContext = Effect.fn("ensureSessionContext")(function* (
  sessions: ReadonlyMap<ThreadId, OpenCodeSessionContext>,
  threadId: ThreadId,
) {
  const session = sessions.get(threadId);
  if (!session) {
    return yield* new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
    });
  }
  if (yield* Ref.get(session.stopped)) {
    return yield* new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
    });
  }
  return session;
});

export function updateProviderSession(
  context: OpenCodeSessionContext,
  patch: Partial<ProviderSession>,
  options?: {
    readonly clearActiveTurnId?: boolean;
    readonly clearLastError?: boolean;
  },
): Effect.Effect<ProviderSession> {
  return Effect.gen(function* () {
    const updatedAt = yield* nowIso;
    const nextSession = {
      ...context.session,
      ...patch,
      updatedAt,
    } as ProviderSession & Record<string, unknown>;
    const mutableSession = nextSession as Record<string, unknown>;
    if (options?.clearActiveTurnId) {
      delete mutableSession.activeTurnId;
    }
    if (options?.clearLastError) {
      delete mutableSession.lastError;
    }
    context.session = nextSession;
    return nextSession;
  });
}

export const stopOpenCodeContext = Effect.fn("stopOpenCodeContext")(function* (
  context: OpenCodeSessionContext,
) {
  // Race-safe one-shot: first caller flips the flag, everyone else no-ops.
  if (yield* Ref.getAndSet(context.stopped, true)) {
    return false;
  }

  // Best-effort remote abort. The scope close below tears down the local
  // handles (event-pump fiber, server-exit fiber, event-subscribe fetch),
  // but we still want to tell OpenCode that this session is done.
  yield* runOpenCodeSdk("session.abort", () =>
    context.client.session.abort({ sessionID: context.openCodeSessionId }),
  ).pipe(Effect.ignore({ log: true }));

  // Closing the session scope interrupts every fiber forked into it and
  // runs each finalizer we registered — the `AbortController.abort()` call,
  // the child-process termination, etc.
  yield* Scope.close(context.sessionScope, Exit.void);
  return true;
});

export const makeOpenCodeAdapterRuntime = Effect.fnUntraced(function* (
  openCodeSettings: OpenCodeSettings,
  options?: OpenCodeAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("opencode");
  const serverConfig = yield* ServerConfig;
  const openCodeRuntime = yield* OpenCodeRuntime;
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sameDirectory = (left: string, right: string) =>
    isSameOpenCodeDirectory(fileSystem, path, left, right);
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);
  // Only close loggers we created. If the caller passed one in via
  // `options.nativeEventLogger`, they own its lifecycle.
  const managedNativeEventLogger =
    options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;
  const runtimeEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const sessions = new Map<ThreadId, OpenCodeSessionContext>();
  const randomUUIDv4 = crypto.randomUUIDv4.pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "crypto/randomUUIDv4",
          detail: "Failed to generate OpenCode runtime identifier.",
          cause,
        }),
    ),
  );
  const buildEventBase = (input: EventBaseInput) =>
    Effect.all({
      eventId: randomUUIDv4.pipe(Effect.map(EventId.make)),
      createdAt: input.createdAt === undefined ? nowIso : Effect.succeed(input.createdAt),
    }).pipe(
      Effect.map(({ eventId, createdAt }) => ({
        eventId,
        provider: PROVIDER,
        threadId: input.threadId,
        createdAt,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.itemId ? { itemId: RuntimeItemId.make(input.itemId) } : {}),
        ...(input.requestId ? { requestId: RuntimeRequestId.make(input.requestId) } : {}),
        ...(input.raw !== undefined
          ? {
              raw: {
                source: "opencode.sdk.event" as const,
                payload: input.raw,
              },
            }
          : {}),
      })),
    );

  // Plan mode asks OpenCode for a `<proposed_plan>` block (see promptAsync
  // in OpenCodeAdapter); this turns it into a plan the person can implement.
  const captureProposedPlans = makeProposedPlanCapture();
  const emit = (event: ProviderRuntimeEvent) =>
    Queue.offer(runtimeEvents, event).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Effect.forEach(
            captureProposedPlans(event),
            (planEvent) => Queue.offer(runtimeEvents, planEvent),
            { discard: true },
          ),
        ),
      ),
      Effect.asVoid,
    );

  const emitSessionUsage = Effect.fn("OpenCode.emitSessionUsage")(function* (
    context: OpenCodeSessionContext,
    info: unknown,
  ) {
    const usage = openCodeSessionUsage(info);
    if (!usage || usage.sessionId !== context.openCodeSessionId) return;
    const previous = context.sessionUsage;
    if (
      previous &&
      (usage.updatedAt < previous.updatedAt ||
        (usage.updatedAt === previous.updatedAt && usage.sessionCost === previous.sessionCost))
    )
      return;
    context.sessionUsage = usage;
    yield* emit({
      ...(yield* buildEventBase({ threadId: context.session.threadId })),
      type: "account.rate-limits.updated",
      payload: { rateLimits: usage },
    });
  });

  const writeNativeEvent = (
    threadId: ThreadId,
    event: {
      readonly observedAt: string;
      readonly event: Record<string, unknown>;
    },
  ) => (nativeEventLogger ? nativeEventLogger.write(event, threadId) : Effect.void);

  const writeNativeEventBestEffort = (
    threadId: ThreadId,
    event: {
      readonly observedAt: string;
      readonly event: Record<string, unknown>;
    },
  ) => writeNativeEvent(threadId, event).pipe(Effect.catchCause(() => Effect.void));

  const emitUnexpectedExit = Effect.fn("emitUnexpectedExit")(function* (
    context: OpenCodeSessionContext,
    message: string,
  ) {
    // Atomic one-shot: two fibers can race here (the event-pump on stream
    // failure and the server-exit watcher). `getAndSet` flips the flag in
    // a single step so the loser observes `true` and returns; a plain
    // `Ref.get` would let both racers slip past and emit duplicates.
    if (yield* Ref.getAndSet(context.stopped, true)) {
      return;
    }
    const turnId = context.activeTurnId;
    sessions.delete(context.session.threadId);
    // Emit lifecycle events BEFORE tearing down the scope. Both call sites
    // run this inside a fiber forked via `Effect.forkIn(context.sessionScope)`;
    // closing that scope triggers the fiber-interrupt finalizer, so any
    // subsequent yield point would unwind and silently drop these emits.
    yield* emit({
      ...(yield* buildEventBase({
        threadId: context.session.threadId,
        turnId,
      })),
      type: "runtime.error",
      payload: {
        message,
        class: "transport_error",
      },
    }).pipe(Effect.ignore);
    yield* emit({
      ...(yield* buildEventBase({
        threadId: context.session.threadId,
        turnId,
      })),
      type: "session.exited",
      payload: {
        reason: message,
        recoverable: false,
        exitKind: "error",
      },
    }).pipe(Effect.ignore);
    // Inline the teardown that `stopOpenCodeContext` would do; we can't
    // delegate to it because our `getAndSet` above already flipped the
    // one-shot guard, so the call would no-op.
    yield* runOpenCodeSdk("session.abort", () =>
      context.client.session.abort({ sessionID: context.openCodeSessionId }),
    ).pipe(Effect.ignore({ log: true }));
    yield* Scope.close(context.sessionScope, Exit.void);
  });

  const ensureSession = (threadId: ThreadId) => ensureSessionContext(sessions, threadId);

  return {
    openCodeSettings,
    options,
    boundInstanceId,
    serverConfig,
    openCodeRuntime,
    sameDirectory,
    managedNativeEventLogger,
    runtimeEvents,
    sessions,
    randomUUIDv4,
    buildEventBase,
    emit,
    emitSessionUsage,
    writeNativeEventBestEffort,
    emitUnexpectedExit,
    ensureSession,
  };
});

export type OpenCodeAdapterRuntime = Effect.Success<ReturnType<typeof makeOpenCodeAdapterRuntime>>;
