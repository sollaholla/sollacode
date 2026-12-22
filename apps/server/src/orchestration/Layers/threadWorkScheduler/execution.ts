import type { ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import {
  metricAttributes,
  threadWorkAuthenticationTransitionsTotal,
} from "../../../observability/Metrics.ts";
import {
  RUNTIME_LEASE_BUSY_REASON,
  type ThreadWorkObligation,
  type ThreadWorkObligationRepositoryShape,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import type {
  RuntimeLeaseRegistryShape,
  ThreadRuntimeLeaseHandle,
} from "../../../provider/Services/RuntimeLeaseRegistry.ts";
import type {
  ThreadWorkExecutionOutcome,
  ThreadWorkHandler,
  ThreadWorkSchedulerShape,
} from "../../Services/ThreadWorkScheduler.ts";
import {
  PROVIDER_RETRY_BACKOFF_CAP_MS,
  THREAD_WORK_KINDS,
  outcomeTransition,
  runtimePhase,
  type ActiveRuntimeObservation,
  type Admission,
} from "./admissions.ts";

export function makeObligationRunner(deps: {
  readonly obligations: ThreadWorkObligationRepositoryShape;
  readonly runtimeLeases: RuntimeLeaseRegistryShape;
  readonly runtimeObservations: Ref.Ref<ReadonlyMap<ThreadId, ActiveRuntimeObservation>>;
  readonly claimLeaseMs: number;
  readonly heartbeatIntervalMs: number;
  readonly releaseAdmission: (admission: Admission) => Effect.Effect<void>;
  readonly wake: ThreadWorkSchedulerShape["wake"];
}) {
  const {
    obligations,
    runtimeLeases,
    runtimeObservations,
    claimLeaseMs,
    heartbeatIntervalMs,
    releaseAdmission,
    wake,
  } = deps;

  const runClaimed = (
    claimed: ThreadWorkObligation,
    handler: ThreadWorkHandler,
    admission: Admission,
    retainedRuntimeHandle: Option.Option<ThreadRuntimeLeaseHandle>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const executingAt = yield* DateTime.now;
        const executingAtIso = DateTime.formatIso(executingAt);
        const initialLeaseExpiresAt = DateTime.formatIso(
          DateTime.add(executingAt, { milliseconds: claimLeaseMs }),
        );
        const transitioned = yield* obligations.transition({
          obligationId: claimed.obligationId,
          expectedState: "claimed",
          expectedAttempt: claimed.attempt,
          state: "executing",
          nextAttemptAt: null,
          claimedAt: claimed.claimedAt,
          leaseExpiresAt: initialLeaseExpiresAt,
          blockedReason: claimed.blockedReason,
          updatedAt: executingAtIso,
        });
        if (!transitioned) return;

        let runtimeHandleOption = Option.none<ThreadRuntimeLeaseHandle>();
        if (Option.isSome(retainedRuntimeHandle)) {
          const retained = yield* runtimeLeases.heartbeat({
            threadId: claimed.threadId,
            leaseToken: retainedRuntimeHandle.value.leaseToken,
            phase: runtimePhase(claimed.kind),
            lastHeartbeatAt: executingAtIso,
            expiresAt: initialLeaseExpiresAt,
          });
          if (retained) runtimeHandleOption = retainedRuntimeHandle;
        }
        if (Option.isNone(runtimeHandleOption)) {
          runtimeHandleOption = yield* runtimeLeases.acquire({
            threadId: claimed.threadId,
            activeTurnId: claimed.sourceTurnId,
            phase: runtimePhase(claimed.kind),
            lastHeartbeatAt: executingAtIso,
            expiresAt: initialLeaseExpiresAt,
          });
        }
        if (Option.isNone(runtimeHandleOption)) {
          yield* obligations.transition({
            obligationId: claimed.obligationId,
            expectedState: "executing",
            expectedAttempt: claimed.attempt,
            state: "pending",
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: RUNTIME_LEASE_BUSY_REASON,
            updatedAt: executingAtIso,
          });
          return;
        }

        const runtimeHandle = runtimeHandleOption.value;
        yield* Ref.update(runtimeObservations, (current) => {
          const next = new Map(current);
          next.set(claimed.threadId, {
            obligationId: claimed.obligationId,
            attempt: claimed.attempt,
            activeTurnId: claimed.sourceTurnId,
            phase: runtimePhase(claimed.kind),
            lastObservedAtMs: DateTime.toEpochMillis(executingAt),
          });
          return next;
        });
        yield* Effect.addFinalizer(() =>
          Ref.update(runtimeObservations, (current) => {
            const existing = current.get(claimed.threadId);
            if (
              existing?.obligationId !== claimed.obligationId ||
              existing.attempt !== claimed.attempt
            ) {
              return current;
            }
            const next = new Map(current);
            next.delete(claimed.threadId);
            return next;
          }),
        );
        let retainRuntimeLease = false;
        yield* Effect.addFinalizer(() =>
          retainRuntimeLease
            ? Effect.void
            : runtimeLeases
                .release({
                  threadId: claimed.threadId,
                  leaseToken: runtimeHandle.leaseToken,
                })
                .pipe(Effect.asVoid),
        );

        const leaseLoss = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(Duration.millis(heartbeatIntervalMs));
            const heartbeatAt = yield* DateTime.now;
            const heartbeatAtIso = DateTime.formatIso(heartbeatAt);
            const leaseExpiresAt = DateTime.formatIso(
              DateTime.add(heartbeatAt, { milliseconds: claimLeaseMs }),
            );
            const durableAlive = yield* obligations.heartbeatClaim({
              obligationId: claimed.obligationId,
              expectedAttempt: claimed.attempt,
              leaseExpiresAt,
              updatedAt: heartbeatAtIso,
            });
            if (!durableAlive) return;
            const observation = (yield* Ref.get(runtimeObservations)).get(claimed.threadId);
            const liveObservation =
              observation?.obligationId === claimed.obligationId &&
              observation.attempt === claimed.attempt
                ? observation
                : {
                    activeTurnId: claimed.sourceTurnId,
                    phase: runtimePhase(claimed.kind),
                  };
            const runtimeAlive = yield* runtimeLeases.heartbeat({
              threadId: claimed.threadId,
              leaseToken: runtimeHandle.leaseToken,
              activeTurnId: liveObservation.activeTurnId,
              phase: liveObservation.phase,
              lastHeartbeatAt: heartbeatAtIso,
              expiresAt: leaseExpiresAt,
            });
            if (!runtimeAlive) return;
          }
        });

        const handlerAttempt = handler({ ...claimed, state: "executing" }).pipe(
          Effect.map((outcome): Option.Option<ThreadWorkExecutionOutcome> => Option.some(outcome)),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause);
            }
            return Effect.gen(function* () {
              const failedAt = yield* DateTime.now;
              const nextAttemptAt = DateTime.formatIso(DateTime.add(failedAt, { seconds: 15 }));
              yield* Effect.logError("thread-work.scheduler.handler-defect", {
                obligationId: claimed.obligationId,
                threadId: claimed.threadId,
                kind: claimed.kind,
                cause: Cause.pretty(cause),
              });
              return Option.some<ThreadWorkExecutionOutcome>({
                state: "sleeping",
                nextAttemptAt,
                reason: "scheduler handler defect",
              });
            });
          }),
        );
        const supervisedOutcome = yield* Effect.raceFirst(
          handlerAttempt,
          leaseLoss.pipe(Effect.as(Option.none<ThreadWorkExecutionOutcome>())),
        );
        if (Option.isNone(supervisedOutcome)) {
          yield* Effect.logWarning("thread-work.scheduler.lease-lost", {
            obligationId: claimed.obligationId,
            threadId: claimed.threadId,
            kind: claimed.kind,
            attempt: claimed.attempt,
          });
          return;
        }
        const handlerOutcome = supervisedOutcome.value;
        const outcomeObservedAt = yield* DateTime.now;
        const retainsRetryRuntime =
          handlerOutcome.state === "sleeping" &&
          (claimed.kind === "provider-retry" ||
            handlerOutcome.retainedRuntimePhase === "provider-retrying");
        const outcome = retainsRetryRuntime
          ? (() => {
              const requestedAt = Date.parse(handlerOutcome.nextAttemptAt);
              const cappedAt = DateTime.add(outcomeObservedAt, {
                milliseconds: PROVIDER_RETRY_BACKOFF_CAP_MS,
              });
              const cappedAtMs = DateTime.toEpochMillis(cappedAt);
              return {
                ...handlerOutcome,
                nextAttemptAt: DateTime.formatIso(
                  Number.isFinite(requestedAt) && requestedAt <= cappedAtMs
                    ? DateTime.makeUnsafe(requestedAt)
                    : cappedAt,
                ),
              };
            })()
          : handlerOutcome;
        const transition = outcomeTransition(outcome);
        const completedAt = yield* DateTime.now;
        const completedAtIso = DateTime.formatIso(completedAt);
        const transitionedToOutcome = yield* obligations.transition({
          obligationId: claimed.obligationId,
          expectedState: "executing",
          expectedAttempt: claimed.attempt,
          state: transition.state,
          nextAttemptAt: transition.nextAttemptAt,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: transition.blockedReason,
          updatedAt: completedAtIso,
        });

        if (
          transitionedToOutcome &&
          claimed.kind === "authentication-resume" &&
          outcome.state === "completed"
        ) {
          yield* Metric.update(
            Metric.withAttributes(
              threadWorkAuthenticationTransitionsTotal,
              metricAttributes({
                provider: claimed.providerInstanceId,
                transition: "resumed",
              }),
            ),
            1,
          );
        }

        if (transitionedToOutcome && outcome.state === "sleeping" && retainsRetryRuntime) {
          const retryAtMs = Date.parse(outcome.nextAttemptAt);
          const retainedUntil = DateTime.formatIso(
            DateTime.add(completedAt, {
              milliseconds:
                Math.max(
                  0,
                  Number.isFinite(retryAtMs) ? retryAtMs - DateTime.toEpochMillis(completedAt) : 0,
                ) + claimLeaseMs,
            }),
          );
          const retained = yield* runtimeLeases.heartbeat({
            threadId: claimed.threadId,
            leaseToken: runtimeHandle.leaseToken,
            phase: outcome.retainedRuntimePhase ?? "provider-retrying",
            lastHeartbeatAt: completedAtIso,
            expiresAt: retainedUntil,
          });
          if (retained) {
            retainRuntimeLease = true;
          }
        }
      }).pipe(
        Effect.ensuring(
          releaseAdmission(admission).pipe(
            Effect.andThen(wake()),
            Effect.catchCause((cause) =>
              Effect.logWarning("thread-work.scheduler.release-failed", { cause }),
            ),
          ),
        ),
      ),
    );

  const releaseRetainedRetryLeases = Effect.gen(function* () {
    const liveLeases = yield* runtimeLeases.listLive();
    yield* Effect.forEach(
      liveLeases,
      (handle) =>
        handle.lease.phase === "provider-retrying"
          ? runtimeLeases
              .release({
                threadId: handle.lease.threadId,
                leaseToken: handle.leaseToken,
              })
              .pipe(Effect.asVoid)
          : Effect.void,
      { discard: true },
    );
  });

  const reconcileRetainedRetryLeases = Effect.gen(function* () {
    const liveLeases = yield* runtimeLeases.listLive();
    yield* Effect.forEach(
      liveLeases,
      (handle) =>
        Effect.gen(function* () {
          if (handle.lease.phase !== "provider-retrying") return;
          if (handle.lease.activeTurnId === null) {
            yield* runtimeLeases.release({
              threadId: handle.lease.threadId,
              leaseToken: handle.leaseToken,
            });
            return;
          }
          const matchingObligations = yield* Effect.forEach(
            THREAD_WORK_KINDS,
            (kind) =>
              obligations.getByKey({
                threadId: handle.lease.threadId,
                sourceTurnId: handle.lease.activeTurnId!,
                kind,
              }),
            { concurrency: THREAD_WORK_KINDS.length },
          );
          const hasActiveOwner = matchingObligations.some(
            (obligation) =>
              Option.isSome(obligation) &&
              ["sleeping", "claimed", "executing"].includes(obligation.value.state),
          );
          if (!hasActiveOwner) {
            yield* runtimeLeases.release({
              threadId: handle.lease.threadId,
              leaseToken: handle.leaseToken,
            });
          }
        }),
      { concurrency: 4, discard: true },
    );
  });

  return {
    runClaimed,
    releaseRetainedRetryLeases,
    reconcileRetainedRetryLeases,
  };
}
