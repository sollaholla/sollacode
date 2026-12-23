// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationEvent,
  type OrchestrationResumePausedThreadsInput,
  type OrchestrationThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { isChatPauseUiSuppressed, isPausedFailedSession } from "@t3tools/shared/threadPause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { isPersonStop } from "./turnInterrupts.ts";

/**
 * How long a resumed chat has to be refused before it counts as working. A
 * refusal comes back in seconds; a slow first reply must not stop the run.
 */
const OUTCOME_TIMEOUT = "45 seconds";
const TURN_START_FAILED_KIND = "provider.turn.start.failed";

/** What one resume proved about the account: it has room, or it refused again. */
export type ResumeOutcome = "working" | "refused";

/** A thread still paused: stopped by a provider, nothing running, no work queued. */
export const isPausedShell = (
  shell: Pick<OrchestrationThreadShell, "session" | "pendingWork" | "archivedAt"> & {
    readonly id?: string | null | undefined;
    readonly settledOverride?: string | null | undefined;
  },
) => shell.archivedAt === null && !isChatPauseUiSuppressed(shell) && isPausedFailedSession(shell);

/** What an event says about a chat just resumed; null when it says nothing yet. */
export function resumeOutcomeOf(event: OrchestrationEvent): ResumeOutcome | null {
  if (event.type === "thread.message-sent")
    return event.payload.role === "assistant" ? "working" : null;
  if (event.type === "thread.activity-appended")
    return event.payload.activity.tone === "tool" ? "working" : null;
  if (event.type === "thread.session-set")
    return event.payload.session.status === "error" ? "refused" : null;
  return null;
}

/**
 * The newest user message when the provider never got it. A resume only tells
 * the provider to carry on with what it has, so that message must go itself.
 */
export function undeliveredMessageId(thread: {
  readonly messages: ReadonlyArray<{
    readonly id: MessageId;
    readonly role: string;
    readonly createdAt: string;
  }>;
  readonly activities: ReadonlyArray<{
    readonly kind: string;
    readonly createdAt: string;
    readonly payload: unknown;
  }>;
}): MessageId | null {
  const newest = thread.messages.findLast((message) => message.role === "user");
  if (newest === undefined) return null;
  if (thread.messages.some((m) => m.role === "assistant" && m.createdAt > newest.createdAt))
    return null;
  const failure = thread.activities.findLast((activity) => {
    if (activity.kind !== TURN_START_FAILED_KIND || activity.createdAt < newest.createdAt)
      return false;
    const payload = activity.payload as { readonly messageId?: unknown } | null;
    return payload?.messageId === newest.id;
  });
  const cancelled = (failure?.payload as { readonly deliveryCancelled?: unknown } | undefined)
    ?.deliveryCancelled;
  return cancelled === true ? newest.id : null;
}

export const makePausedThreadResumer = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const projection = yield* ProjectionSnapshotQuery;
  const scope = yield* Effect.scope;
  let run: Fiber.Fiber<void> | null = null;

  const commandId = () => CommandId.make(`resume-paused:${NodeCrypto.randomUUID()}`);

  /** Waits for the first sign of how `threadId` is going, then reads its state if none came. */
  const outcomeOf = (threadId: ThreadId) =>
    engine.streamDomainEvents.pipe(
      Stream.filter((event) => event.aggregateKind === "thread" && event.aggregateId === threadId),
      Stream.map(resumeOutcomeOf),
      Stream.filter((outcome) => outcome !== null),
      Stream.runHead,
      Effect.timeoutOption(OUTCOME_TIMEOUT),
      Effect.map(Option.flatten),
      Effect.flatMap(
        Option.match({
          onSome: (outcome) => Effect.succeed<ResumeOutcome>(outcome),
          onNone: () =>
            projection.getThreadShellById(threadId).pipe(
              Effect.map((shell) =>
                Option.isSome(shell) && isPausedShell(shell.value) ? "refused" : "working",
              ),
              Effect.orElseSucceed(() => "working" as const),
            ),
        }),
      ),
    );

  interface ResumeModelSyncHooks {
    readonly onThreadModelSwitched?: (
      threadId: ThreadId,
      modelSelection: ModelSelection,
    ) => Effect.Effect<void>;
    readonly withChatModelUpdateGuard?: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }

  /** Starts one chat again; false when it no longer needs it. */
  const start = Effect.fn("PausedThreadResumer.start")(function* (
    threadId: ThreadId,
    modelSelection: ModelSelection | undefined,
    hooks?: ResumeModelSyncHooks,
  ) {
    const shell = yield* projection.getThreadShellById(threadId);
    if (Option.isNone(shell) || !isPausedShell(shell.value)) return false;
    const detail = yield* projection.getThreadDetailById(threadId, {
      messageLimit: 20,
      activityLimit: 40,
    });
    const unsent = Option.isSome(detail) ? undeliveredMessageId(detail.value) : null;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const runGuarded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      modelSelection !== undefined && hooks?.withChatModelUpdateGuard !== undefined
        ? hooks.withChatModelUpdateGuard(threadId, effect)
        : effect;
    if (unsent !== null) {
      // Normally already moved by `resume`; not when it was mid-turn then.
      if (modelSelection !== undefined) {
        yield* runGuarded(
          engine
            .dispatch({
              type: "thread.meta.update",
              commandId: commandId(),
              threadId,
              modelSelection,
            })
            .pipe(
              Effect.tap(() =>
                hooks?.onThreadModelSwitched !== undefined
                  ? hooks
                      .onThreadModelSwitched(threadId, modelSelection)
                      .pipe(Effect.ignoreCause({ log: true }))
                  : Effect.void,
              ),
            ),
        );
      }
      yield* engine.dispatch({
        type: "thread.queued-message.send-now",
        commandId: commandId(),
        threadId,
        messageId: unsent,
        createdAt,
      });
      return true;
    }
    yield* runGuarded(
      engine
        .dispatch({
          type: "thread.turn.start",
          commandId: commandId(),
          threadId,
          message: {
            messageId: MessageId.make(NodeCrypto.randomUUID()),
            role: "user",
            text: RESUME_PROMPT,
            attachments: [],
          },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          runtimeMode: shell.value.runtimeMode,
          interactionMode: shell.value.interactionMode,
          createdAt,
        })
        .pipe(
          Effect.tap(() =>
            modelSelection !== undefined && hooks?.onThreadModelSwitched !== undefined
              ? hooks
                  .onThreadModelSwitched(threadId, modelSelection)
                  .pipe(Effect.ignoreCause({ log: true }))
              : Effect.void,
          ),
        ),
    );
    return true;
  });

  /** Resumes one chat and reports how it went; null when there was nothing to do. */
  const resumeOne = (
    threadId: ThreadId,
    modelSelection: ModelSelection | undefined,
    hooks?: ResumeModelSyncHooks,
  ) =>
    Effect.gen(function* () {
      // Listening before the start, so a refusal right after it is not missed.
      const outcome = yield* outcomeOf(threadId).pipe(Effect.forkChild({ startImmediately: true }));
      const started = yield* start(threadId, modelSelection, hooks);
      if (!started) {
        yield* Fiber.interrupt(outcome);
        return null;
      }
      return yield* Fiber.join(outcome);
    });

  /**
   * Moves every listed chat that is not mid-turn to `modelSelection` at once.
   * Only restarting them waits its turn: a switch applied as each chat came
   * up meant a run of 15 switched nothing for minutes, skipped any chat with
   * work still pending (a startup resume retrying a dead account), and Stop
   * left the rest on the account the person had just left (2026-12-08).
   */
  const switchAll = Effect.fn("PausedThreadResumer.switchAll")(function* (
    threadIds: ReadonlyArray<ThreadId>,
    modelSelection: ModelSelection,
    hooks?: ResumeModelSyncHooks,
  ) {
    for (const threadId of threadIds) {
      const shell = yield* projection.getThreadShellById(threadId);
      if (Option.isNone(shell)) continue;
      const { archivedAt, session, modelSelection: current } = shell.value;
      if (archivedAt !== null || session?.activeTurnId != null) continue;
      if (Equal.equals(current, modelSelection)) continue;
      const dispatchAndSync = engine
        .dispatch({
          type: "thread.meta.update",
          commandId: commandId(),
          threadId,
          modelSelection,
        })
        .pipe(
          Effect.tap(() =>
            hooks?.onThreadModelSwitched !== undefined
              ? hooks
                  .onThreadModelSwitched(threadId, modelSelection)
                  .pipe(Effect.ignoreCause({ log: true }))
              : Effect.void,
          ),
        );
      yield* hooks?.withChatModelUpdateGuard !== undefined
        ? hooks.withChatModelUpdateGuard(threadId, dispatchAndSync)
        : dispatchAndSync;
    }
  });

  const runThrough = Effect.fn("PausedThreadResumer.run")(function* (
    input: OrchestrationResumePausedThreadsInput,
    hooks?: ResumeModelSyncHooks,
  ) {
    if (
      input.afterThreadId !== undefined &&
      (yield* outcomeOf(input.afterThreadId)) === "refused"
    ) {
      yield* Effect.logInfo("paused chats stay paused: the first one was refused");
      return;
    }
    for (const threadId of input.threadIds) {
      const outcome = yield* resumeOne(threadId, input.modelSelection, hooks).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("could not resume a paused chat", { threadId, cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
      if (outcome === "refused") {
        yield* Effect.logInfo("stopped resuming paused chats: the provider refused again");
        return;
      }
    }
  });

  /** Finishes when any chat in the run is stopped, which is how a phone ends one. */
  const stoppedByPerson = (input: OrchestrationResumePausedThreadsInput) => {
    const chats = new Set<string>([
      ...input.threadIds,
      ...(input.afterThreadId === undefined ? [] : [input.afterThreadId]),
    ]);
    return engine.streamDomainEvents.pipe(
      Stream.filter((event) => isPersonStop(event) && chats.has(event.aggregateId)),
      Stream.runHead,
    );
  };

  const stop = Effect.gen(function* () {
    const running = run;
    run = null;
    if (running === null) return false;
    yield* Fiber.interrupt(running);
    return true;
  });

  return {
    /** Starts a run in the background, replacing any run still going. */
    resume: Effect.fn("PausedThreadResumer.resume")(function* (
      input: OrchestrationResumePausedThreadsInput,
      hooks?: ResumeModelSyncHooks,
    ) {
      yield* stop;
      if (input.modelSelection !== undefined) {
        yield* switchAll(input.threadIds, input.modelSelection, hooks).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not switch every paused chat", { cause }),
          ),
        );
      }
      const fiber: Fiber.Fiber<void> = yield* runThrough(input, hooks).pipe(
        Effect.raceFirst(stoppedByPerson(input)),
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            if (run === fiber) run = null;
          }),
        ),
        Effect.forkIn(scope),
      );
      run = fiber;
      return { queued: input.threadIds.length };
    }),
    /** Ends the run. Chats it had already started carry on; the rest stay paused, already switched. */
    stop: stop.pipe(Effect.map((stopped) => ({ stopped }))),
  };
});

export class PausedThreadResumer extends Context.Service<
  PausedThreadResumer,
  Effect.Success<typeof makePausedThreadResumer>
>()("t3/orchestration/PausedThreadResumer") {}
export const PausedThreadResumerLive = Layer.effect(PausedThreadResumer, makePausedThreadResumer);
