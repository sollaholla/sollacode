/**
 * Native queue compare-and-promote (`x.ai/queue/interject`) orchestration for
 * the Grok ACP adapter.
 *
 * @module grokAdapter/queuePromotion
 */
import { MessageId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import {
  ProviderAdapterRequestError,
  type ProviderAdapterSessionNotFoundError,
} from "../../Errors.ts";
import { type GrokAdapterShape } from "../../Services/GrokAdapter.ts";
import { addBoundedSetEntry, mapAcpToAdapterError } from "../../acp/AcpAdapterSupport.ts";
import { xAiQueueInterjectPayloads } from "../../acp/XAiAcpExtension.ts";
import { type GrokAdapterRuntime, type GrokSessionContext, PROVIDER } from "./sessionRuntime.ts";

export function makeGrokQueuePromotion(runtime: GrokAdapterRuntime) {
  const { withThreadLock, requireSession } = runtime;

  const promoteQueuedTurn: NonNullable<GrokAdapterShape["promoteQueuedTurn"]> = (
    threadId,
    targetMessageIds,
  ) => {
    const requestedMessageIds =
      targetMessageIds === undefined
        ? undefined
        : [...new Set(targetMessageIds.map((messageId) => String(messageId)))];
    const snapshotTargets = Effect.suspend(() =>
      withThreadLock(
        threadId,
        Effect.gen(function* () {
          const ctx = yield* requireSession(threadId);
          const messageIds =
            requestedMessageIds === undefined
              ? Array.from(ctx.queuedPromptVersions.keys())
              : requestedMessageIds.filter((messageId) => ctx.queuedPromptVersions.has(messageId));
          if (requestedMessageIds !== undefined) {
            const failedMessageId = requestedMessageIds.find((messageId) =>
              ctx.failedQueuedPromptAdmissions.has(messageId),
            );
            if (failedMessageId !== undefined) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "x.ai/queue/interject",
                detail:
                  ctx.failedQueuedPromptAdmissions.get(failedMessageId) ??
                  `Grok ended queued prompt '${failedMessageId}' before accepting it.`,
                failureKind: "retryable-upstream",
              });
            }
            const unknownMessageIds = requestedMessageIds.filter(
              (messageId) =>
                !ctx.queuedPromptVersions.has(messageId) &&
                !ctx.confirmedQueuedPromotionIds.has(messageId),
            );
            if (unknownMessageIds.length > 0) {
              const activeTurnId = ctx.activeTurnId ?? ctx.session.activeTurnId;
              if (ctx.session.status !== "running" || !activeTurnId) {
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "x.ai/queue/interject",
                  detail: "Grok no longer has a running turn to receive queued messages.",
                  failureKind: "retryable-upstream",
                });
              }
              return { _tag: "Waiting" as const, signal: ctx.queueChangedSignal };
            }
            if (
              requestedMessageIds.every((messageId) =>
                ctx.confirmedQueuedPromotionIds.has(messageId),
              )
            ) {
              return {
                _tag: "Ready" as const,
                ctx,
                messageIds: [] as ReadonlyArray<string>,
                receiptMessageIds: requestedMessageIds,
              };
            }
          }
          const activeTurnId = ctx.activeTurnId ?? ctx.session.activeTurnId;
          if (messageIds.length > 0 && ctx.session.status === "running" && activeTurnId) {
            return {
              _tag: "Ready" as const,
              ctx,
              messageIds,
              receiptMessageIds: requestedMessageIds ?? messageIds,
            };
          }
          if (ctx.session.status !== "running" || !activeTurnId) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "x.ai/queue/interject",
              detail: "Grok no longer has a running turn to receive queued messages.",
              failureKind: "retryable-upstream",
            });
          }
          return { _tag: "Waiting" as const, signal: ctx.queueChangedSignal };
        }),
      ),
    );

    const waitForTargets = (): Effect.Effect<
      {
        readonly _tag: "Ready";
        readonly ctx: GrokSessionContext;
        readonly messageIds: ReadonlyArray<string>;
        readonly receiptMessageIds: ReadonlyArray<string>;
      },
      ProviderAdapterSessionNotFoundError | ProviderAdapterRequestError
    > =>
      Effect.suspend(() =>
        snapshotTargets.pipe(
          Effect.flatMap((result) =>
            result._tag === "Ready"
              ? Effect.succeed(result)
              : Deferred.await(result.signal).pipe(Effect.andThen(waitForTargets())),
          ),
        ),
      );

    const promoteMessage = Effect.fn("promoteGrokQueuedMessage")(function* (input: {
      readonly ctx: GrokSessionContext;
      readonly messageId: string;
    }) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const dispatched = yield* withThreadLock(
          threadId,
          Effect.gen(function* () {
            const liveCtx = yield* requireSession(threadId);
            if (liveCtx !== input.ctx) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "x.ai/queue/interject",
                detail: "The Grok session changed before queued-message promotion completed.",
                failureKind: "retryable-upstream",
              });
            }
            const activeTurnId = liveCtx.activeTurnId ?? liveCtx.session.activeTurnId;
            if (
              liveCtx.session.status !== "running" ||
              !activeTurnId ||
              !liveCtx.queueRunningPromptId
            ) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "x.ai/queue/interject",
                detail: "Grok's running turn ended before queued-message promotion.",
                failureKind: "retryable-upstream",
              });
            }
            const expectedVersion = liveCtx.queuedPromptVersions.get(input.messageId);
            if (expectedVersion === undefined) {
              if (
                liveCtx.confirmedQueuedPromotionIds.has(input.messageId) ||
                liveCtx.queueRunningPromptId === input.messageId
              ) {
                addBoundedSetEntry(liveCtx.confirmedQueuedPromotionIds, input.messageId);
                return { _tag: "Confirmed" as const };
              }
              const failedAdmission = liveCtx.failedQueuedPromptAdmissions.get(input.messageId);
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "x.ai/queue/interject",
                detail:
                  failedAdmission ??
                  `Queued Grok message '${input.messageId}' left the native queue before promotion could be confirmed.`,
                failureKind: "retryable-upstream",
              });
            }
            const signal = liveCtx.queueChangedSignal;
            const afterSequence = liveCtx.queueSnapshotSequence;
            const [payload] = xAiQueueInterjectPayloads(liveCtx.acpSessionId, [
              { id: input.messageId, version: expectedVersion },
            ]);
            if (payload === undefined) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "x.ai/queue/interject",
                detail: `Could not encode queued Grok message '${input.messageId}'.`,
              });
            }
            liveCtx.pendingQueuedPromotionInterjections.add(input.messageId);
            yield* liveCtx.acp.notify("x.ai/queue/interject", payload).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  liveCtx.pendingQueuedPromotionInterjections.delete(input.messageId);
                }),
              ),
              Effect.mapError((error) =>
                mapAcpToAdapterError(PROVIDER, threadId, "x.ai/queue/interject", error),
              ),
            );
            return { _tag: "Awaiting" as const, afterSequence, expectedVersion, signal };
          }),
        );
        if (dispatched._tag === "Confirmed") return;

        let signal = dispatched.signal;
        while (true) {
          yield* Deferred.await(signal);
          const observation = yield* withThreadLock(
            threadId,
            Effect.gen(function* () {
              const liveCtx = yield* requireSession(threadId);
              if (liveCtx !== input.ctx) {
                input.ctx.pendingQueuedPromotionInterjections.delete(input.messageId);
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "x.ai/queue/interject",
                  detail: "The Grok session changed while confirming queued-message promotion.",
                  failureKind: "retryable-upstream",
                });
              }
              if (liveCtx.queueSnapshotSequence > dispatched.afterSequence) {
                const currentVersion = liveCtx.queuedPromptVersions.get(input.messageId);
                if (currentVersion === undefined) {
                  const failedAdmission = liveCtx.failedQueuedPromptAdmissions.get(input.messageId);
                  if (failedAdmission !== undefined) {
                    liveCtx.pendingQueuedPromotionInterjections.delete(input.messageId);
                    return yield* new ProviderAdapterRequestError({
                      provider: PROVIDER,
                      method: "x.ai/queue/interject",
                      detail: failedAdmission,
                      failureKind: "retryable-upstream",
                    });
                  }
                  if (
                    liveCtx.confirmedQueuedPromotionIds.has(input.messageId) ||
                    liveCtx.queueRunningPromptId === input.messageId
                  ) {
                    liveCtx.pendingQueuedPromotionInterjections.delete(input.messageId);
                    addBoundedSetEntry(liveCtx.confirmedQueuedPromotionIds, input.messageId);
                    return { _tag: "Confirmed" as const };
                  }
                  const activeTurnId = liveCtx.activeTurnId ?? liveCtx.session.activeTurnId;
                  if (
                    liveCtx.session.status !== "running" ||
                    !activeTurnId ||
                    !liveCtx.queueRunningPromptId
                  ) {
                    liveCtx.pendingQueuedPromotionInterjections.delete(input.messageId);
                    return { _tag: "TurnEnded" as const };
                  }
                  return { _tag: "Waiting" as const, signal: liveCtx.queueChangedSignal };
                }
                const activeTurnId = liveCtx.activeTurnId ?? liveCtx.session.activeTurnId;
                if (
                  liveCtx.session.status !== "running" ||
                  !activeTurnId ||
                  !liveCtx.queueRunningPromptId
                ) {
                  liveCtx.pendingQueuedPromotionInterjections.delete(input.messageId);
                  return { _tag: "TurnEnded" as const };
                }
                if (currentVersion !== dispatched.expectedVersion) {
                  liveCtx.pendingQueuedPromotionInterjections.delete(input.messageId);
                  return { _tag: "StaleVersion" as const };
                }
              }
              const activeTurnId = liveCtx.activeTurnId ?? liveCtx.session.activeTurnId;
              if (liveCtx.session.status !== "running" || !activeTurnId) {
                liveCtx.pendingQueuedPromotionInterjections.delete(input.messageId);
                return { _tag: "TurnEnded" as const };
              }
              return { _tag: "Waiting" as const, signal: liveCtx.queueChangedSignal };
            }),
          );
          if (observation._tag === "Waiting") {
            signal = observation.signal;
            continue;
          }
          if (observation._tag === "Confirmed") return;
          if (observation._tag === "TurnEnded") {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "x.ai/queue/interject",
              detail: `Grok's running turn ended before queued message '${input.messageId}' was promoted.`,
              failureKind: "retryable-upstream",
            });
          }
          break;
        }
      }
      input.ctx.pendingQueuedPromotionInterjections.delete(input.messageId);
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "x.ai/queue/interject",
        detail: `Grok retained queued message '${input.messageId}' after promotion; its queue version stayed stale.`,
        failureKind: "retryable-upstream",
      });
    });

    const waitForPromotedDelivery = (
      messageId: string,
    ): Effect.Effect<void, ProviderAdapterSessionNotFoundError | ProviderAdapterRequestError> =>
      Effect.suspend(() =>
        withThreadLock(
          threadId,
          Effect.gen(function* () {
            const liveCtx = yield* requireSession(threadId);
            // `confirmedQueuedPromotionIds` is set in the same queue snapshot
            // that emits `message.delivered`. Waiting here is the read receipt
            // the next interject must not race: bulk-inserting queued prompts
            // into Grok's running turn stalls the native queue.
            if (liveCtx.confirmedQueuedPromotionIds.has(messageId)) {
              return { _tag: "Ready" as const };
            }
            const activeTurnId = liveCtx.activeTurnId ?? liveCtx.session.activeTurnId;
            if (liveCtx.session.status !== "running" || !activeTurnId) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "x.ai/queue/interject",
                detail: `Grok's running turn ended before queued message '${messageId}' was delivered.`,
                failureKind: "retryable-upstream",
              });
            }
            return { _tag: "Waiting" as const, signal: liveCtx.queueChangedSignal };
          }),
        ).pipe(
          Effect.flatMap((result) =>
            result._tag === "Ready"
              ? Effect.void
              : Deferred.await(result.signal).pipe(
                  Effect.andThen(waitForPromotedDelivery(messageId)),
                ),
          ),
        ),
      );

    const promoteAll = Effect.gen(function* () {
      const targets = yield* waitForTargets();
      // One interject, then its read receipt, then the next. Grok's native
      // queue breaks when several queued prompts are inserted at once, and a
      // snapshot mid-batch can look like the whole promote succeeded or failed.
      yield* Effect.forEach(
        targets.messageIds,
        (messageId) =>
          promoteMessage({ ctx: targets.ctx, messageId }).pipe(
            Effect.andThen(waitForPromotedDelivery(messageId)),
          ),
        { concurrency: 1, discard: true },
      );
      return targets.receiptMessageIds.map((messageId) => MessageId.make(messageId));
    });

    return promoteAll.pipe(
      Effect.catchTag(
        "ProviderAdapterSessionNotFoundError",
        () =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "x.ai/queue/interject",
            detail: "The Grok session stopped before queued-message promotion completed.",
            failureKind: "retryable-upstream",
          }),
      ),
    );
  };

  return {
    promoteQueuedTurn,
  };
}

export type GrokQueuePromotion = ReturnType<typeof makeGrokQueuePromotion>;
