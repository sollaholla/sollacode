import { CommandId, type ThreadId, type VmAgentTaskId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
} from "../orchestration/Errors.ts";
import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import { VmAgentScheduledSideChatStore } from "../persistence/Services/VmAgentScheduledSideChats.ts";

/**
 * Number of most recently completed eligible schedule-generated side chats kept
 * visible per `(parentThreadId, scheduleTaskId)` after scheduled reuse cleanup.
 */
export const SCHEDULED_SIDE_CHAT_VISIBLE_LIMIT = 5;

export interface ScheduledSideChatCleanupTarget {
  readonly parentThreadId: ThreadId;
  readonly scheduleTaskId: VmAgentTaskId;
  readonly keepVisible?: number | undefined;
}

export interface ScheduledSideChatCleanupResult {
  readonly evaluated: number;
  readonly kept: number;
  readonly archived: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface ScheduledSideChatRetentionShape {
  /**
   * Run one retry-safe cleanup pass for `(parentThreadId, scheduleTaskId)`.
   * Never throws: concurrent-change rejections are skipped cleanly and
   * unexpected failures are logged without interrupting the caller.
   */
  readonly cleanupNow: (
    target: ScheduledSideChatCleanupTarget,
  ) => Effect.Effect<ScheduledSideChatCleanupResult>;

  /**
   * Schedule non-blocking, per-key coalesced background cleanup. Returns
   * immediately so scheduled run dispatch is never delayed or blocked.
   */
  readonly enqueueCleanup: (target: ScheduledSideChatCleanupTarget) => Effect.Effect<void>;

  /** Wait until all currently queued background cleanups have settled. */
  readonly drain: Effect.Effect<void>;
}

export class ScheduledSideChatRetention extends Context.Service<
  ScheduledSideChatRetention,
  ScheduledSideChatRetentionShape
>()("t3/vm/ScheduledSideChatRetention") {}

const isInvariantError = Schema.is(OrchestrationCommandInvariantError);
const isPreviouslyRejectedError = Schema.is(OrchestrationCommandPreviouslyRejectedError);

const targetKey = (target: ScheduledSideChatCleanupTarget) =>
  `${target.parentThreadId}:${target.scheduleTaskId}`;

export const make = Effect.gen(function* () {
  const store = yield* VmAgentScheduledSideChatStore;
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const serviceScope = yield* Scope.Scope;

  const inFlightTargets = new Map<string, ScheduledSideChatCleanupTarget>();
  const rerunTargets = new Map<string, ScheduledSideChatCleanupTarget>();
  const activeFibers = new Set<Fiber.Fiber<void, never>>();

  const cleanupNow: ScheduledSideChatRetentionShape["cleanupNow"] = Effect.fn(
    "ScheduledSideChatRetention.cleanupNow",
  )(function* (target) {
    const keepVisible = Math.max(0, target.keepVisible ?? SCHEDULED_SIDE_CHAT_VISIBLE_LIMIT);
    const candidates = yield* store
      .listCleanupCandidates({
        parentThreadId: target.parentThreadId,
        scheduleTaskId: target.scheduleTaskId,
      })
      .pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          return Effect.logWarning("scheduled-side-chat.retention.list-failed", {
            parentThreadId: target.parentThreadId,
            scheduleTaskId: target.scheduleTaskId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(null));
        }),
      );

    if (candidates === null) {
      return { evaluated: 0, kept: 0, archived: 0, skipped: 0, failed: 1 };
    }
    if (candidates.length <= keepVisible) {
      return {
        evaluated: candidates.length,
        kept: candidates.length,
        archived: 0,
        skipped: 0,
        failed: 0,
      };
    }

    // Archive oldest overflow candidates first so partial progress under
    // transient errors still trims the oldest backlog cleanly.
    const overflow = candidates.slice(keepVisible).toReversed();
    let archived = 0;
    let skipped = 0;
    let failed = 0;

    for (const candidate of overflow) {
      const commandId = CommandId.make(
        `vm-schedule-side-chat-archive:${candidate.threadId}:${candidate.completedTurnId}:${candidate.updatedAt}`,
      );
      const outcome = yield* engine
        .dispatch({
          type: "thread.archive",
          commandId,
          threadId: candidate.threadId,
          scheduledSideChatCleanup: {
            expectedParentThreadId: candidate.parentThreadId,
            expectedCompletedTurnId: candidate.completedTurnId,
            expectedCompletedAt: candidate.completedAt,
            expectedUpdatedAt: candidate.updatedAt,
          },
        })
        .pipe(
          Effect.as("archived" as const),
          Effect.catch((error) => {
            if (isInvariantError(error) || isPreviouslyRejectedError(error)) {
              return Effect.logDebug("scheduled-side-chat.retention.skipped-concurrent-change", {
                threadId: candidate.threadId,
                parentThreadId: candidate.parentThreadId,
                scheduleTaskId: target.scheduleTaskId,
                detail: error.detail,
              }).pipe(Effect.as("skipped" as const));
            }
            return Effect.logWarning("scheduled-side-chat.retention.archive-failed", {
              threadId: candidate.threadId,
              parentThreadId: candidate.parentThreadId,
              scheduleTaskId: target.scheduleTaskId,
              error,
            }).pipe(Effect.as("failed" as const));
          }),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.interrupt;
            }
            return Effect.logWarning("scheduled-side-chat.retention.archive-defect", {
              threadId: candidate.threadId,
              parentThreadId: candidate.parentThreadId,
              scheduleTaskId: target.scheduleTaskId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as("failed" as const));
          }),
        );

      if (outcome === "archived") archived += 1;
      else if (outcome === "skipped") skipped += 1;
      else failed += 1;
    }

    return {
      evaluated: candidates.length,
      kept: candidates.length - archived,
      archived,
      skipped,
      failed,
    };
  });

  const enqueueCleanup: ScheduledSideChatRetentionShape["enqueueCleanup"] = (target) =>
    Effect.gen(function* () {
      const key = targetKey(target);
      if (inFlightTargets.has(key)) {
        rerunTargets.set(key, target);
        return;
      }
      inFlightTargets.set(key, target);

      let fiberRef: Fiber.Fiber<void, never> | null = null;
      let finished = false;
      const runner = Effect.gen(function* () {
        let nextTarget: ScheduledSideChatCleanupTarget | undefined = target;
        while (nextTarget !== undefined) {
          yield* cleanupNow(nextTarget).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("scheduled-side-chat.retention.background-failed", {
                    parentThreadId: nextTarget!.parentThreadId,
                    scheduleTaskId: nextTarget!.scheduleTaskId,
                    cause: Cause.pretty(cause),
                  }),
            ),
          );
          nextTarget = rerunTargets.get(key);
          if (nextTarget !== undefined) {
            rerunTargets.delete(key);
          } else {
            inFlightTargets.delete(key);
          }
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finished = true;
            inFlightTargets.delete(key);
            rerunTargets.delete(key);
            if (fiberRef !== null) {
              activeFibers.delete(fiberRef);
            }
          }),
        ),
      );

      const fiber = yield* runner.pipe(Effect.forkIn(serviceScope));
      fiberRef = fiber;
      if (!finished) {
        activeFibers.add(fiber);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("scheduled-side-chat.retention.enqueue-failed", {
              parentThreadId: target.parentThreadId,
              scheduleTaskId: target.scheduleTaskId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const drain: ScheduledSideChatRetentionShape["drain"] = Effect.gen(function* () {
    while (activeFibers.size > 0) {
      const batch = [...activeFibers];
      yield* Effect.forEach(batch, (fiber) => Fiber.await(fiber).pipe(Effect.asVoid), {
        concurrency: "unbounded",
      });
    }
  });

  return {
    cleanupNow,
    enqueueCleanup,
    drain,
  } satisfies ScheduledSideChatRetentionShape;
});

export const ScheduledSideChatRetentionLive = Layer.effect(ScheduledSideChatRetention, make);
