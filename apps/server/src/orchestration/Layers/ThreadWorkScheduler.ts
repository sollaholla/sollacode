import {
  DEFAULT_BACKGROUND_TURNS_GLOBAL,
  DEFAULT_BACKGROUND_TURNS_PER_PROVIDER,
  OrchestrationThreadSlotWait,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { metricAttributes, threadWorkRecoveredTotal } from "../../observability/Metrics.ts";
import {
  ThreadWorkObligationRepository,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../../persistence/Services/ThreadWorkObligations.ts";
import type {
  ThreadWorkKind,
  ThreadWorkObligation,
} from "../../persistence/Services/ThreadWorkObligations.ts";
import { RuntimeLeaseRegistry } from "../../provider/Services/RuntimeLeaseRegistry.ts";
import { ThreadSubscriptionRegistry } from "../Services/ThreadSubscriptionRegistry.ts";
import {
  ThreadWorkScheduler,
  type ThreadWorkHandler,
  type ThreadWorkSchedulerShape,
} from "../Services/ThreadWorkScheduler.ts";
import {
  DEFAULT_CLAIM_LEASE_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MAX_RECOVERY_PER_PROVIDER,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_WINDOW_SIZE,
  TERMINAL_RETENTION_DAYS,
  describeSlotWait,
  emptyAdmissionState,
  isCapacityExempt,
  makeAdmissionController,
  type ActiveRuntimeObservation,
  type AdmissionCaps,
  type AdmissionState,
  type ThreadWorkSchedulerLiveOptions,
} from "./threadWorkScheduler/admissions.ts";
import { makeObligationRunner } from "./threadWorkScheduler/execution.ts";
import { makeSchedulerMetricsRefresher } from "./threadWorkScheduler/metrics.ts";

export type { ThreadWorkSchedulerLiveOptions } from "./threadWorkScheduler/admissions.ts";

const encodeSlotWait = Schema.encodeSync(Schema.fromJsonString(OrchestrationThreadSlotWait));

const make = (options?: ThreadWorkSchedulerLiveOptions) =>
  Effect.gen(function* () {
    const obligations = yield* ThreadWorkObligationRepository;
    const runtimeLeases = yield* RuntimeLeaseRegistry;
    const threadSubscriptions = yield* ThreadSubscriptionRegistry;
    const wakeQueue = yield* Queue.sliding<void>(1);
    const wakeHints = yield* Ref.make<ReadonlySet<string>>(new Set());
    const handlers = yield* Ref.make<ReadonlyMap<ThreadWorkKind, ThreadWorkHandler>>(new Map());
    const admissions = yield* Ref.make<AdmissionState>(emptyAdmissionState());
    const runtimeObservations = yield* Ref.make<ReadonlyMap<ThreadId, ActiveRuntimeObservation>>(
      new Map(),
    );
    const started = yield* Ref.make(false);
    const schedulerWindowSize = yield* Ref.make(0);
    const providerCursor = yield* Ref.make<ProviderInstanceId | null>(null);
    const lastPrunedAt = yield* Ref.make(0);

    const caps = yield* Ref.make<AdmissionCaps>({
      maxGlobal: Math.max(1, options?.maxGlobal ?? DEFAULT_BACKGROUND_TURNS_GLOBAL),
      maxPerProvider: Math.max(1, options?.maxPerProvider ?? DEFAULT_BACKGROUND_TURNS_PER_PROVIDER),
    });
    const maxRecoveryPerProvider = Math.max(
      1,
      options?.maxRecoveryPerProvider ?? DEFAULT_MAX_RECOVERY_PER_PROVIDER,
    );
    const windowSize = Math.max(1, Math.min(256, options?.windowSize ?? DEFAULT_WINDOW_SIZE));
    const pollIntervalMs = Math.max(10, options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    const claimLeaseMs = Math.max(1_000, options?.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS);
    const heartbeatIntervalMs = Math.max(
      250,
      Math.min(claimLeaseMs / 2, options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS),
    );

    const wake: ThreadWorkSchedulerShape["wake"] = (providerInstanceId) =>
      Effect.gen(function* () {
        if (providerInstanceId !== undefined) {
          yield* Ref.update(wakeHints, (current) => {
            const next = new Set(current);
            if (next.size < windowSize || next.has(providerInstanceId)) {
              next.add(providerInstanceId);
            }
            return next;
          });
        }
        yield* Queue.offer(wakeQueue, undefined);
      });

    const setConcurrencyLimits: ThreadWorkSchedulerShape["setConcurrencyLimits"] = (limits) =>
      Effect.gen(function* () {
        const changed = yield* Ref.modify(caps, (current) => {
          const next = {
            maxGlobal: Math.max(1, limits.global),
            maxPerProvider: Math.max(1, limits.perProvider),
          };
          return next.maxGlobal === current.maxGlobal &&
            next.maxPerProvider === current.maxPerProvider
            ? [false, current]
            : [true, next];
        });
        // Work held at the old limit may fit now, or waits for another number.
        if (changed) yield* wake();
      });

    const observeRuntime: ThreadWorkSchedulerShape["observeRuntime"] = (input) =>
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        return yield* Ref.modify(runtimeObservations, (current) => {
          const existing = current.get(input.threadId);
          if (existing === undefined) return [false, current] as const;
          const next = new Map(current);
          next.set(input.threadId, {
            ...existing,
            activeTurnId:
              input.activeTurnId === undefined ? existing.activeTurnId : input.activeTurnId,
            phase: input.phase,
            lastObservedAtMs: nowMs,
          });
          return [true, next] as const;
        });
      });

    const runtimeLivenessAt: ThreadWorkSchedulerShape["runtimeLivenessAt"] = (threadId) =>
      Ref.get(runtimeObservations).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(threadId)?.lastObservedAtMs)),
      );

    const { tryReserve, releaseAdmission, setAdmissionParked, reconcileOrphanedAdmissions } =
      makeAdmissionController({
        admissions,
        runtimeObservations,
        obligations,
        runtimeLeases,
        maxRecoveryPerProvider,
        wake,
      });

    const { runClaimed, releaseRetainedRetryLeases, reconcileRetainedRetryLeases } =
      makeObligationRunner({
        obligations,
        runtimeLeases,
        runtimeObservations,
        claimLeaseMs,
        heartbeatIntervalMs,
        releaseAdmission,
        wake,
      });

    const maybeRefreshMetrics = yield* makeSchedulerMetricsRefresher({
      obligations,
      runtimeLeases,
      threadSubscriptions,
    });

    const maybePruneTerminal = Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const lastPruned = yield* Ref.get(lastPrunedAt);
      const shouldPrune = nowMs - lastPruned >= Duration.toMillis(Duration.hours(1));
      if (!shouldPrune) return;
      const updatedBefore = DateTime.formatIso(
        DateTime.add(now, { days: -TERMINAL_RETENTION_DAYS }),
      );
      for (let page = 0; page < 4; page += 1) {
        const deleted = yield* obligations.pruneTerminal({
          updatedBefore,
          limit: windowSize,
        });
        if (deleted < windowSize) break;
      }
      yield* Ref.set(lastPrunedAt, nowMs);
    });

    // Records which limit a piece of work waits for and which chats fill it, and
    // drops the mark once it waits for something else; the claim clears it on
    // admission. The chat says why the work has not started, and deliveries
    // exempt from the limits may pass it: a new mark wakes the scheduler to
    // offer them. The drain runs every second, so it writes only what changed.
    // Succeeds with whether the row now carries the mark. A failed write must
    // not end the drain that admits everything else.
    const noteCapacityWait = (candidate: ThreadWorkObligation, limits: AdmissionCaps) => {
      const marked =
        candidate.state === "pending" &&
        candidate.blockedReason === WAITING_FOR_PROVIDER_CAPACITY_REASON;
      return Effect.gen(function* () {
        if (candidate.state !== "pending") return false;
        const slotWait = describeSlotWait(yield* Ref.get(admissions), candidate, limits);
        const waiting = slotWait !== null;
        const slotWaitJson = waiting ? encodeSlotWait(slotWait) : null;
        if (waiting === marked && (!waiting || slotWaitJson === (candidate.slotWaitJson ?? null))) {
          return waiting;
        }
        const changed = yield* obligations.markProviderCapacityWait({
          obligationId: candidate.obligationId,
          expectedAttempt: candidate.attempt,
          waiting,
          slotWaitJson,
        });
        if (!waiting) return false;
        if (marked) return true;
        if (!changed) return false;
        yield* wake(candidate.providerInstanceId);
        return true;
      }).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          return Effect.logWarning("thread-work.scheduler.capacity-note-failed", {
            obligationId: candidate.obligationId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(marked));
        }),
      );
    };

    const drain = Effect.gen(function* () {
      yield* maybePruneTerminal;
      yield* reconcileRetainedRetryLeases;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const nowMs = DateTime.toEpochMillis(now);
      // Before choosing work, let the agent's own sleeping loop give its slot
      // back to anything the person has queued. Without this a background task
      // keeps a continuation sleeping in 15s hops forever, and the queued
      // message is never a candidate.
      yield* obligations.yieldSleepingWorkToQueuedUserMessages(nowIso);
      yield* maybeRefreshMetrics(now, nowIso);
      const hints = Array.from(yield* Ref.getAndSet(wakeHints, new Set())).map((value) =>
        ProviderInstanceId.make(value),
      );
      let cursor = yield* Ref.get(providerCursor);
      let providerPage = yield* obligations.listSchedulableProviderIds({
        now: nowIso,
        afterProviderInstanceId: cursor,
        limit: windowSize,
      });
      if (providerPage.length === 0 && cursor !== null) {
        cursor = null;
        providerPage = yield* obligations.listSchedulableProviderIds({
          now: nowIso,
          afterProviderInstanceId: null,
          limit: windowSize,
        });
      }
      yield* Ref.set(
        providerCursor,
        providerPage.length >= windowSize ? (providerPage[providerPage.length - 1] ?? null) : null,
      );

      const providerIds = Array.from(new Set([...hints, ...providerPage])).slice(0, windowSize);
      const perProviderLimit = Math.max(1, Math.ceil(windowSize / Math.max(1, providerIds.length)));
      const providerPages: Array<ReadonlyArray<ThreadWorkObligation>> = [];

      let loaded = 0;
      for (const providerInstanceId of providerIds) {
        if (loaded >= windowSize) break;
        const page = yield* obligations.listSchedulable({
          providerInstanceId,
          now: nowIso,
          limit: Math.min(perProviderLimit, windowSize - loaded),
        });
        loaded += page.length;
        providerPages.push(page);
      }

      const maxProviderPageLength = providerPages.reduce(
        (max, page) => Math.max(max, page.length),
        0,
      );
      let reconciledAdmissions = false;
      // One reading per pass, so the limit a held chat names is the one that held it.
      const limits = yield* Ref.get(caps);
      // A thread's second row in a page may only pass a first one this pass
      // left held for capacity, and only if the caps do not apply to it. Without
      // that a second scheduled task could take a slot freed mid-pass ahead of
      // the first, or a message could start beside work that is starting.
      const offeredThreads = new Map<ThreadId, "held" | "blocking">();
      for (let candidateIndex = 0; candidateIndex < maxProviderPageLength; candidateIndex += 1) {
        for (const page of providerPages) {
          const candidate = page[candidateIndex];
          if (candidate === undefined) continue;
          const offeredBefore = offeredThreads.get(candidate.threadId);
          if (offeredBefore === undefined) offeredThreads.set(candidate.threadId, "blocking");
          const handler = (yield* Ref.get(handlers)).get(candidate.kind);
          if (handler === undefined) continue;
          if (offeredBefore === "blocking") continue;
          if (offeredBefore === "held" && !isCapacityExempt(candidate)) {
            yield* noteCapacityWait(candidate, limits);
            continue;
          }

          const liveRuntimeHandle = yield* runtimeLeases.getLive(candidate.threadId);
          const retainedRetryLease = Option.filter(
            liveRuntimeHandle,
            ({ lease }) =>
              candidate.state === "sleeping" &&
              lease.phase === "provider-retrying" &&
              lease.activeTurnId === candidate.sourceTurnId,
          );
          if (Option.isSome(liveRuntimeHandle) && Option.isNone(retainedRetryLease)) {
            continue;
          }

          let admission = yield* tryReserve(candidate, limits);
          if (Option.isNone(admission) && !reconciledAdmissions) {
            // Admission state is process-local, while its owner is durable.
            // Only pay for the reconciliation when admission pressure actually
            // blocks schedulable work; live runtime leases make the common
            // saturated case an in-memory check, so few owners need a database
            // lookup.
            yield* reconcileOrphanedAdmissions(nowMs);
            reconciledAdmissions = true;
            admission = yield* tryReserve(candidate, limits);
          }
          if (Option.isNone(admission)) {
            const held = yield* noteCapacityWait(candidate, limits);
            if (held && offeredBefore === undefined) {
              offeredThreads.set(candidate.threadId, "held");
            }
            continue;
          }
          // From here the thread is starting this work, or lost it to a race.
          offeredThreads.set(candidate.threadId, "blocking");

          const claimExpiresAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: claimLeaseMs }),
          );
          const claimed = yield* obligations.claim({
            obligationId: candidate.obligationId,
            now: nowIso,
            leaseExpiresAt: claimExpiresAt,
          });
          if (Option.isNone(claimed)) {
            yield* releaseAdmission(admission.value);
            continue;
          }

          yield* Effect.forkScoped(
            runClaimed(claimed.value, handler, admission.value, retainedRetryLease).pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                return Effect.logError("thread-work.scheduler.execution-failed", {
                  obligationId: candidate.obligationId,
                  threadId: candidate.threadId,
                  kind: candidate.kind,
                  cause: Cause.pretty(cause),
                });
              }),
            ),
          );
        }
      }
      yield* Ref.set(schedulerWindowSize, loaded);
    }).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        return Effect.logWarning("thread-work.scheduler.drain-failed", {
          cause: Cause.pretty(cause),
        });
      }),
    );

    const start: ThreadWorkSchedulerShape["start"] = () =>
      Effect.gen(function* () {
        const shouldStart = yield* Ref.modify(started, (value) => [!value, true]);
        if (!shouldStart) return;
        const recoveryAt = DateTime.formatIso(yield* DateTime.now);
        let recoveredClaims = 0;
        while (true) {
          const recovered = yield* obligations.recoverOrphanedClaims({
            updatedAt: recoveryAt,
            limit: windowSize,
          });
          recoveredClaims += recovered;
          if (recovered < windowSize) break;
        }
        if (recoveredClaims > 0) {
          yield* Metric.update(
            Metric.withAttributes(
              threadWorkRecoveredTotal,
              metricAttributes({ recovery: "orphaned-claim" }),
            ),
            recoveredClaims,
          );
        }
        yield* Effect.addFinalizer(() =>
          releaseRetainedRetryLeases.pipe(
            Effect.andThen(Ref.set(started, false)),
            Effect.catchCause((cause) =>
              Effect.logWarning("thread-work.scheduler.shutdown-cleanup-failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        );

        yield* Effect.forkScoped(Effect.forever(Queue.take(wakeQueue).pipe(Effect.andThen(drain))));
        yield* Effect.forkScoped(
          wake().pipe(Effect.repeat(Schedule.spaced(Duration.millis(pollIntervalMs)))),
        );
        yield* wake();
        yield* Effect.logInfo("thread-work.scheduler.started", {
          ...(yield* Ref.get(caps)),
          maxRecoveryPerProvider,
          windowSize,
          pollIntervalMs,
          recoveredClaims,
        });
      }).pipe(
        Effect.catch((error) =>
          Ref.set(started, false).pipe(
            Effect.andThen(
              Effect.logError("thread-work.scheduler.start-failed", {
                error,
              }),
            ),
          ),
        ),
      );

    const snapshot = Effect.all({
      admission: Ref.get(admissions),
      runtimeObservations: Ref.get(runtimeObservations),
      schedulerWindowSize: Ref.get(schedulerWindowSize),
    }).pipe(
      Effect.map(
        ({ admission, runtimeObservations: runtime, schedulerWindowSize: currentWindowSize }) => ({
          activeGlobal: admission.activeGlobal,
          activeByProvider: Object.fromEntries(admission.activeByProvider),
          activeRecoveryByProvider: Object.fromEntries(admission.activeRecoveryByProvider),
          activeThreads: Array.from(admission.activeThreads),
          schedulerWindowSize: currentWindowSize,
          runtimeByThread: Object.fromEntries(
            Array.from(runtime, ([threadId, observation]) => [
              String(threadId),
              {
                activeTurnId: observation.activeTurnId,
                phase: observation.phase,
              },
            ]),
          ),
        }),
      ),
    );

    return {
      start,
      wake,
      setConcurrencyLimits,
      registerHandler: (kind, handler) =>
        Ref.update(handlers, (current) => {
          const next = new Map(current);
          next.set(kind, handler);
          return next;
        }).pipe(Effect.andThen(wake())),
      unregisterHandler: (kind) =>
        Ref.update(handlers, (current) => {
          const next = new Map(current);
          next.delete(kind);
          return next;
        }).pipe(Effect.andThen(releaseRetainedRetryLeases)),
      observeRuntime,
      runtimeLivenessAt,
      setAdmissionParked,
      snapshot,
    } satisfies ThreadWorkSchedulerShape;
  });

export const makeThreadWorkSchedulerLive = (options?: ThreadWorkSchedulerLiveOptions) =>
  Layer.effect(ThreadWorkScheduler, make(options));

export const ThreadWorkSchedulerLive = makeThreadWorkSchedulerLive();
