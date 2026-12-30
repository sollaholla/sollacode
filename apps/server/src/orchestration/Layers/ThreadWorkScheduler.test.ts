import { MessageId, ProviderInstanceId, ThreadId, TurnId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ThreadWorkObligationRepositoryLive } from "../../persistence/Layers/ThreadWorkObligations.ts";
import { ThreadPendingWorkSignal } from "../../persistence/Services/ThreadPendingWorkSignal.ts";
import {
  type ThreadWorkObligation,
  ThreadWorkObligationRepository,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../../persistence/Services/ThreadWorkObligations.ts";
import { RuntimeLeaseRegistryLive } from "../../provider/Layers/RuntimeLeaseRegistry.ts";
import { RuntimeLeaseRegistry } from "../../provider/Services/RuntimeLeaseRegistry.ts";
import { activeTurnWorkSourceId } from "../agentModeContinuation.ts";
import { ThreadWorkScheduler } from "../Services/ThreadWorkScheduler.ts";
import { ThreadSubscriptionRegistry } from "../Services/ThreadSubscriptionRegistry.ts";
import { ThreadSubscriptionRegistryLive } from "./ThreadSubscriptionRegistry.ts";
import { makeThreadWorkSchedulerLive } from "./ThreadWorkScheduler.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const alternate = ProviderInstanceId.make("codex-other");
const sharedLimits = (perProvider: number) => ({
  perProvider,
  providers: new Map([
    [codex, codex],
    [claude, claude],
    [alternate, codex],
    ...["startup-uncapped-provider", "startup-capacity-provider", "retry-cap-provider"].map(
      (id) => [ProviderInstanceId.make(id), ProviderInstanceId.make(id)] as const,
    ),
  ]),
});

const persistenceLayer = ThreadWorkObligationRepositoryLive.pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
);
const layer = it.layer(
  makeThreadWorkSchedulerLive({
    sharedLimits: sharedLimits(6),
    pollIntervalMs: 60_000,
    claimLeaseMs: 60_000,
    heartbeatIntervalMs: 30_000,
  }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

const waitUntil = <E, R>(predicate: Effect.Effect<boolean, E, R>, description: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 5_000; attempt += 1) {
      if (yield* predicate) return;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(`Timed out waiting for ${description}`);
  });

const findGauge = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.find(
    (snapshot): snapshot is Extract<Metric.Metric.Snapshot, { readonly type: "Gauge" }> =>
      snapshot.type === "Gauge" &&
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

const findCounter = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.find(
    (snapshot): snapshot is Extract<Metric.Metric.Snapshot, { readonly type: "Counter" }> =>
      snapshot.type === "Counter" &&
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

layer("ThreadWorkScheduler", (it) => {
  it.effect("keeps authentication recovery throttled separately on each provider", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const release = yield* Deferred.make<void>();
        const now = DateTime.formatIso(yield* DateTime.now);
        const providers = [
          ProviderInstanceId.make("codex"),
          ProviderInstanceId.make("claudeAgent"),
        ];

        yield* scheduler.registerHandler("authentication-resume", () =>
          Deferred.await(release).pipe(Effect.as({ state: "completed" as const })),
        );
        yield* scheduler.registerHandler("agent-continuation", () =>
          Deferred.await(release).pipe(Effect.as({ state: "completed" as const })),
        );

        for (let index = 0; index < 16; index += 1) {
          const providerInstanceId = providers[index % providers.length]!;
          const kind =
            index < 8 ? ("authentication-resume" as const) : ("agent-continuation" as const);
          yield* repository.insert({
            obligationId: `scheduler-work-${index}`,
            threadId: ThreadId.make(`scheduler-thread-${index}`),
            sourceTurnId: TurnId.make(`scheduler-turn-${index}`),
            kind,
            state: "pending",
            providerInstanceId,
            attempt: 0,
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: null,
            createdAt: now,
            updatedAt: now,
          });
        }

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          scheduler.snapshot.pipe(Effect.map(({ activeGlobal }) => activeGlobal === 12)),
          "twelve admitted obligations",
        );

        const active = yield* scheduler.snapshot;
        assert.strictEqual(active.activeGlobal, 12);
        assert.isAtMost(active.activeByProvider.codex ?? 0, 6);
        assert.isAtMost(active.activeByProvider.claudeAgent ?? 0, 6);
        assert.isAtMost(active.activeRecoveryByProvider.codex ?? 0, 2);
        assert.isAtMost(active.activeRecoveryByProvider.claudeAgent ?? 0, 2);
        assert.strictEqual(new Set(active.activeThreads).size, active.activeThreads.length);
        assert.isAtMost(active.schedulerWindowSize, 256);

        yield* Deferred.succeed(release, undefined);
        yield* waitUntil(
          repository
            .listByState({
              providerInstanceId: providers[0]!,
              state: "completed",
              afterUpdatedAt: null,
              afterObligationId: null,
              limit: 256,
            })
            .pipe(
              Effect.zip(
                repository.listByState({
                  providerInstanceId: providers[1]!,
                  state: "completed",
                  afterUpdatedAt: null,
                  afterObligationId: null,
                  limit: 256,
                }),
              ),
              Effect.map(([left, right]) => left.length + right.length === 16),
            ),
          "all obligations to finish",
        );
      }),
    ),
  );

  it.effect("frees a provider slot while a thread waits on a human", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Seven Claude threads, one more than the per-provider budget. While
        // the first six sit blocked on unanswered questions they must not keep
        // the budget to themselves: an obligation stays `executing` for the
        // whole time a person takes to answer, and holding the slot starved
        // every other thread on the provider with no error anywhere.
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const release = yield* Deferred.make<void>();
        const now = DateTime.formatIso(yield* DateTime.now);
        const provider = ProviderInstanceId.make("claudeAgent");
        const threadIds = Array.from({ length: 7 }, (_, index) =>
          ThreadId.make(`parked-thread-${index}`),
        );

        yield* scheduler.registerHandler("agent-continuation", () =>
          Deferred.await(release).pipe(Effect.as({ state: "completed" as const })),
        );

        for (const [index, threadId] of threadIds.entries()) {
          yield* repository.insert({
            obligationId: `parked-work-${index}`,
            threadId,
            sourceTurnId: TurnId.make(`parked-turn-${index}`),
            kind: "agent-continuation",
            state: "pending",
            providerInstanceId: provider,
            attempt: 0,
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: null,
            createdAt: now,
            updatedAt: now,
          });
        }

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          scheduler.snapshot.pipe(
            Effect.map(({ activeByProvider }) => (activeByProvider.claudeAgent ?? 0) === 6),
          ),
          "the provider budget to fill",
        );
        const saturated = yield* scheduler.snapshot;
        assert.strictEqual(saturated.activeThreads.length, 6, "seventh thread is starved");

        // The six on screen are all waiting on an answer.
        const parkedThreads = saturated.activeThreads.slice(0, 6);
        for (const threadId of parkedThreads) {
          yield* scheduler.setAdmissionParked({ threadId, parked: true });
        }

        const parked = yield* scheduler.snapshot;
        assert.strictEqual(parked.activeByProvider.claudeAgent ?? 0, 0, "slots handed back");
        assert.strictEqual(parked.activeGlobal, 0);

        // The starved thread can now run while the questions stay open.
        yield* scheduler.wake();
        yield* waitUntil(
          scheduler.snapshot.pipe(Effect.map(({ activeThreads }) => activeThreads.length === 7)),
          "the previously starved thread to be admitted",
        );

        // Answering takes the slot back without re-checking the cap: this work
        // is already running and must keep being supervised.
        for (const threadId of parkedThreads) {
          yield* scheduler.setAdmissionParked({ threadId, parked: false });
        }
        const resumed = yield* scheduler.snapshot;
        assert.strictEqual(resumed.activeByProvider.claudeAgent ?? 0, 7);
        assert.strictEqual(resumed.activeThreads.length, 7);

        // Parking is idempotent and never double-counts.
        yield* scheduler.setAdmissionParked({ threadId: parkedThreads[0]!, parked: false });
        assert.strictEqual(
          (yield* scheduler.snapshot).activeByProvider.claudeAgent ?? 0,
          7,
          "unparking twice must not inflate the count",
        );

        yield* Deferred.succeed(release, undefined);
        yield* waitUntil(
          scheduler.snapshot.pipe(Effect.map(({ activeGlobal }) => activeGlobal === 0)),
          "every obligation to finish and release its slot",
        );
      }),
    ),
  );

  it.effect("retries the same sleeping obligation without growing durable rows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const calls = yield* Ref.make(0);
        const now = DateTime.formatIso(yield* DateTime.now);
        const providerInstanceId = ProviderInstanceId.make("retry-provider");
        const threadId = ThreadId.make("retry-thread");

        yield* scheduler.registerHandler("provider-retry", () =>
          Ref.getAndUpdate(calls, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 0
                ? ({ state: "sleeping", nextAttemptAt: now, reason: "retryable 502" } as const)
                : ({ state: "completed" } as const),
            ),
          ),
        );
        yield* repository.insert({
          obligationId: "retry-work",
          threadId,
          sourceTurnId: TurnId.make("retry-turn"),
          kind: "provider-retry",
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          repository
            .getById("retry-work")
            .pipe(Effect.map((row) => Option.getOrNull(row)?.state === "completed")),
          "retry obligation to complete",
        );

        const completed = Option.getOrThrow(yield* repository.getById("retry-work"));
        assert.strictEqual(completed.attempt, 2);
        assert.strictEqual(yield* Ref.get(calls), 2);
        const rows = yield* repository.listByState({
          providerInstanceId,
          state: "completed",
          afterUpdatedAt: null,
          afterObligationId: null,
          limit: 256,
        });
        assert.deepStrictEqual(
          rows.map(({ obligationId }) => obligationId),
          ["retry-work"],
        );
      }),
    ),
  );

  it.effect("caps provider retry sleeping backoff at fifteen seconds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const nowDateTime = yield* DateTime.now;
        const now = DateTime.formatIso(nowDateTime);
        const providerInstanceId = ProviderInstanceId.make("retry-cap-provider");

        yield* scheduler.registerHandler("provider-retry", () =>
          Effect.succeed({
            state: "sleeping" as const,
            nextAttemptAt: DateTime.formatIso(DateTime.add(nowDateTime, { minutes: 1 })),
            reason: "retryable 503",
          }),
        );
        yield* repository.insert({
          obligationId: "retry-cap-work",
          threadId: ThreadId.make("retry-cap-thread"),
          sourceTurnId: TurnId.make("retry-cap-turn"),
          kind: "provider-retry",
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          repository
            .getById("retry-cap-work")
            .pipe(Effect.map((row) => Option.getOrNull(row)?.state === "sleeping")),
          "retry obligation to enter sleeping state",
        );

        const sleeping = Option.getOrThrow(yield* repository.getById("retry-cap-work"));
        const retryDelayMs =
          Date.parse(sleeping.nextAttemptAt ?? "") - Date.parse(sleeping.updatedAt);
        assert.isAtLeast(retryDelayMs, 0);
        assert.isAtMost(retryDelayMs, 15_000);
      }),
    ),
  );

  it.effect("retains an active-turn runtime lease across transient upstream sleep", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const runtimeLeases = yield* RuntimeLeaseRegistry;
        const nowDateTime = yield* DateTime.now;
        const now = DateTime.formatIso(nowDateTime);
        const providerInstanceId = ProviderInstanceId.make("active-retry-provider");
        const threadId = ThreadId.make("active-retry-thread");
        const sourceTurnId = TurnId.make("active-retry-turn");

        yield* scheduler.registerHandler("active-turn-recovery", () =>
          Effect.succeed({
            state: "sleeping" as const,
            nextAttemptAt: DateTime.formatIso(DateTime.add(nowDateTime, { minutes: 1 })),
            reason: "structured 502",
            retainedRuntimePhase: "provider-retrying" as const,
          }),
        );
        yield* repository.insert({
          obligationId: "active-retry-work",
          threadId,
          sourceTurnId,
          kind: "active-turn-recovery",
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          repository
            .getById("active-retry-work")
            .pipe(Effect.map((row) => Option.getOrNull(row)?.state === "sleeping")),
          "active turn retry to sleep",
        );

        const sleeping = Option.getOrThrow(yield* repository.getById("active-retry-work"));
        assert.isAtMost(
          Date.parse(sleeping.nextAttemptAt ?? "") - Date.parse(sleeping.updatedAt),
          15_000,
        );
        yield* scheduler.wake();
        yield* Effect.yieldNow;
        const retained = Option.getOrThrow(yield* runtimeLeases.getLive(threadId));
        assert.strictEqual(retained.lease.phase, "provider-retrying");
        assert.strictEqual(retained.lease.activeTurnId, sourceTurnId);

        yield* scheduler.unregisterHandler("active-turn-recovery");
        yield* waitUntil(
          runtimeLeases.getLive(threadId).pipe(Effect.map(Option.isNone)),
          "retained active turn lease to release",
        );
      }),
    ),
  );

  it.effect("resumes every turn a restart cut off, whatever the caps", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const release = yield* Deferred.make<void>();
        const now = DateTime.formatIso(yield* DateTime.now);
        const providerInstanceId = ProviderInstanceId.make("startup-uncapped-provider");
        const interrupted = 14;
        yield* scheduler.registerHandler("startup-resume", () =>
          Deferred.await(release).pipe(Effect.as({ state: "completed" as const })),
        );
        yield* scheduler.registerHandler("agent-continuation", () =>
          Deferred.await(release).pipe(Effect.as({ state: "completed" as const })),
        );
        const insert = (kind: "startup-resume" | "agent-continuation", index: number) =>
          repository.insert({
            obligationId: `uncapped-${kind}-${index}`,
            threadId: ThreadId.make(`uncapped-${kind}-thread-${index}`),
            sourceTurnId: TurnId.make(`uncapped-${kind}-turn-${index}`),
            kind,
            state: "pending",
            providerInstanceId,
            attempt: 0,
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: null,
            createdAt: now,
            updatedAt: now,
          });
        for (let index = 0; index < interrupted; index += 1) yield* insert("startup-resume", index);

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          scheduler.snapshot.pipe(Effect.map(({ activeGlobal }) => activeGlobal === interrupted)),
          "every interrupted turn to resume",
        );

        // They take no place under the caps either, so other automatic work still starts.
        yield* insert("agent-continuation", 0);
        yield* scheduler.wake();
        yield* waitUntil(
          scheduler.snapshot.pipe(
            Effect.map(({ activeGlobal }) => activeGlobal === interrupted + 1),
          ),
          "automatic work to start beside them",
        );

        yield* Deferred.succeed(release, undefined);
      }),
    ),
  );

  it.effect("lets startup resumes use normal provider capacity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const release = yield* Deferred.make<void>();
        const now = DateTime.formatIso(yield* DateTime.now);
        const providerInstanceId = ProviderInstanceId.make("startup-capacity-provider");

        const hold = Deferred.await(release).pipe(Effect.as({ state: "completed" as const }));
        yield* scheduler.registerHandler("authentication-resume", () => hold);
        yield* scheduler.registerHandler("startup-resume", () => hold);

        for (let index = 0; index < 3; index += 1) {
          for (const kind of ["authentication-resume", "startup-resume"] as const) {
            yield* repository.insert({
              obligationId: `${kind}-${index}`,
              threadId: ThreadId.make(`${kind}-thread-${index}`),
              sourceTurnId: TurnId.make(`${kind}-turn-${index}`),
              kind,
              state: "pending",
              providerInstanceId,
              attempt: 0,
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              createdAt: now,
              updatedAt: now,
            });
          }
        }

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          scheduler.snapshot.pipe(Effect.map(({ activeGlobal }) => activeGlobal === 5)),
          "two authentication recoveries and three startup resumes",
        );

        const active = yield* scheduler.snapshot;
        assert.strictEqual(active.activeByProvider[providerInstanceId], 5);
        assert.strictEqual(active.activeRecoveryByProvider[providerInstanceId], 2);

        yield* Deferred.succeed(release, undefined);
      }),
    ),
  );
});

const metricsLayer = it.layer(
  makeThreadWorkSchedulerLive({ pollIntervalMs: 60_000 }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

metricsLayer("ThreadWorkScheduler metrics", (it) => {
  it.effect("publishes bounded obligation, queue, and runtime lease gauges", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const runtimeLeases = yield* RuntimeLeaseRegistry;
        const threadSubscriptions = yield* ThreadSubscriptionRegistry;
        const now = DateTime.formatIso(yield* DateTime.now);
        const providerInstanceId = ProviderInstanceId.make("metrics-provider");
        const threadId = ThreadId.make("metrics-thread");
        const runtimeThreadId = ThreadId.make("metrics-runtime-thread");

        yield* threadSubscriptions.acquireShell();
        yield* threadSubscriptions.acquireDetail(runtimeThreadId);

        yield* repository.insert({
          obligationId: "metrics-work",
          threadId,
          sourceTurnId: TurnId.make("metrics-turn"),
          kind: "startup-resume",
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });
        assert.isTrue(
          Option.isSome(
            yield* runtimeLeases.acquire({
              threadId: runtimeThreadId,
              activeTurnId: TurnId.make("metrics-runtime-turn"),
              phase: "tool-running",
              lastHeartbeatAt: now,
              expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 })),
            }),
          ),
        );

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          scheduler.snapshot.pipe(Effect.map(({ schedulerWindowSize }) => schedulerWindowSize > 0)),
          "thread work scheduler to drain",
        );
        const snapshots = yield* Metric.snapshot;
        assert.strictEqual(
          findGauge(snapshots, "t3_thread_work_obligations_current", {
            provider: providerInstanceId,
            kind: "startup-resume",
            state: "pending",
          })?.state.value,
          1,
        );
        assert.strictEqual(
          findGauge(snapshots, "t3_thread_work_scheduler_queue_depth", {
            provider: providerInstanceId,
            priority: "4",
          })?.state.value,
          1,
        );
        assert.strictEqual(
          findGauge(snapshots, "t3_thread_runtime_leases_current", {
            phase: "tool-running",
          })?.state.value,
          1,
        );
        assert.strictEqual(
          findGauge(snapshots, "t3_thread_subscriptions_current", { kind: "shell" })?.state.value,
          1,
        );
        assert.strictEqual(
          findGauge(snapshots, "t3_thread_subscriptions_current", { kind: "detail" })?.state.value,
          1,
        );
        assert.strictEqual(
          findGauge(snapshots, "t3_threads_running_without_client_current", {})?.state.value,
          0,
        );
      }),
    ),
  );
});

const authMetricsLayer = it.layer(
  makeThreadWorkSchedulerLive({ pollIntervalMs: 60_000 }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

authMetricsLayer("ThreadWorkScheduler authentication metrics", (it) => {
  it.effect("counts an authentication resume only after its durable completion wins", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const providerInstanceId = ProviderInstanceId.make("auth-metrics-provider");
        const now = DateTime.formatIso(yield* DateTime.now);

        yield* scheduler.registerHandler("authentication-resume", () =>
          Effect.succeed({ state: "completed" as const }),
        );
        yield* repository.insert({
          obligationId: "auth-metrics-work",
          threadId: ThreadId.make("auth-metrics-thread"),
          sourceTurnId: TurnId.make("auth-metrics-turn"),
          kind: "authentication-resume",
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          repository
            .getById("auth-metrics-work")
            .pipe(Effect.map((row) => Option.getOrNull(row)?.state === "completed")),
          "authentication resume to complete",
        );

        const snapshots = yield* Metric.snapshot;
        assert.strictEqual(
          findCounter(snapshots, "t3_thread_work_authentication_transitions_total", {
            provider: providerInstanceId,
            transition: "resumed",
          })?.state.count,
          1,
        );
      }),
    ),
  );
});

const phaseLayer = it.layer(
  makeThreadWorkSchedulerLive({
    sharedLimits: sharedLimits(6),
    pollIntervalMs: 60_000,
    claimLeaseMs: 2_000,
    heartbeatIntervalMs: 250,
  }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

phaseLayer("ThreadWorkScheduler runtime observations", (it) => {
  it.effect("heartbeats the observed provider turn and runtime phase", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const runtimeLeases = yield* RuntimeLeaseRegistry;
        const release = yield* Deferred.make<void>();
        const now = DateTime.formatIso(yield* DateTime.now);
        const threadId = ThreadId.make("phase-thread");
        const sourceTurnId = TurnId.make("phase-source-turn");
        const providerTurnId = TurnId.make("phase-provider-turn");

        yield* scheduler.registerHandler("agent-continuation", () =>
          Deferred.await(release).pipe(Effect.as({ state: "completed" as const })),
        );
        yield* repository.insert({
          obligationId: "phase-work",
          threadId,
          sourceTurnId,
          kind: "agent-continuation",
          state: "pending",
          providerInstanceId: ProviderInstanceId.make("phase-provider"),
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          scheduler.snapshot.pipe(
            Effect.map(({ runtimeByThread }) => runtimeByThread[threadId] !== undefined),
          ),
          "runtime observation obligation to register its runtime lease",
        );
        assert.isTrue(
          yield* scheduler.observeRuntime({
            threadId,
            activeTurnId: providerTurnId,
            phase: "context-compacting",
          }),
        );
        assert.deepEqual((yield* scheduler.snapshot).runtimeByThread[threadId], {
          activeTurnId: providerTurnId,
          phase: "context-compacting",
        });

        yield* TestClock.adjust(Duration.millis(350));
        const lease = Option.getOrThrow(yield* runtimeLeases.getLive(threadId));
        assert.strictEqual(lease.lease.activeTurnId, providerTurnId);
        assert.strictEqual(lease.lease.phase, "context-compacting");

        yield* Deferred.succeed(release, undefined);
        yield* waitUntil(
          repository
            .getById("phase-work")
            .pipe(Effect.map((row) => Option.getOrNull(row)?.state === "completed")),
          "runtime observation obligation to finish",
        );
        assert.isFalse(yield* scheduler.observeRuntime({ threadId, phase: "provider-running" }));
      }),
    ),
  );
});

// Fresh layer: the scheduler must fork its supervision fibers under THIS
// test's TestClock, not one captured by an earlier block's start() call.
const cancellationLayer = it.layer(
  makeThreadWorkSchedulerLive({
    sharedLimits: sharedLimits(6),
    pollIntervalMs: 60_000,
    claimLeaseMs: 2_000,
    heartbeatIntervalMs: 250,
  }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

cancellationLayer("ThreadWorkScheduler cancellation", (it) => {
  it.effect("releases an orphaned admission after its durable owner and runtime lease end", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const runtimeLeases = yield* RuntimeLeaseRegistry;
        const sql = yield* SqlClient.SqlClient;
        const releaseStrandedHandler = yield* Deferred.make<void>();
        const strandedHandlerReturned = yield* Deferred.make<void>();
        const releaseReclaimedHandler = yield* Deferred.make<void>();
        const now = DateTime.formatIso(yield* DateTime.now);
        const threadId = ThreadId.make("orphaned-admission-thread");
        const providerInstanceId = ProviderInstanceId.make("orphaned-admission-provider");

        // The first attempt simulates a supervisor that cannot finish
        // unwinding after losing both of its leases. A reclaimed second
        // attempt completes normally.
        yield* scheduler.registerHandler("startup-resume", (obligation) =>
          obligation.attempt === 1
            ? Effect.uninterruptible(Deferred.await(releaseStrandedHandler)).pipe(
                Effect.as({ state: "completed" as const }),
                Effect.ensuring(Deferred.succeed(strandedHandlerReturned, undefined)),
              )
            : Effect.uninterruptible(Deferred.await(releaseReclaimedHandler)).pipe(
                Effect.as({ state: "completed" as const }),
              ),
        );
        yield* scheduler.registerHandler("active-turn-recovery", () =>
          Effect.succeed({ state: "completed" as const }),
        );
        yield* repository.insert({
          obligationId: "orphaned-admission-owner",
          threadId,
          sourceTurnId: TurnId.make("orphaned-admission-source-turn"),
          kind: "startup-resume",
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          Effect.zip(scheduler.snapshot, repository.getById("orphaned-admission-owner")).pipe(
            Effect.map(
              ([snapshot, row]) =>
                snapshot.activeGlobal === 1 && Option.getOrNull(row)?.state === "executing",
            ),
          ),
          "the stranded supervisor to acquire its admission",
        );

        const owner = Option.getOrThrow(yield* repository.getById("orphaned-admission-owner"));
        const runtimeHandle = Option.getOrThrow(yield* runtimeLeases.getLive(threadId));
        yield* sql`
          UPDATE thread_work_obligations
          SET lease_expires_at = '1970-01-01T00:00:00.000Z'
          WHERE obligation_id = ${owner.obligationId}
        `;
        assert.isTrue(
          yield* runtimeLeases.release({
            threadId,
            leaseToken: runtimeHandle.leaseToken,
          }),
        );

        // Both ownership leases are gone while the simulated handler is still
        // unwinding, leaving only the stale in-memory admission behind.
        assert.isTrue(Option.isNone(yield* runtimeLeases.getLive(threadId)));
        assert.strictEqual((yield* scheduler.snapshot).activeGlobal, 1);
        const expiredOwner = Option.getOrThrow(
          yield* repository.getById("orphaned-admission-owner"),
        );
        assert.strictEqual(expiredOwner.state, "executing");
        assert.strictEqual(expiredOwner.leaseExpiresAt, "1970-01-01T00:00:00.000Z");

        yield* repository.insert({
          obligationId: "work-after-orphaned-admission",
          threadId,
          sourceTurnId: TurnId.make("work-after-orphaned-admission-turn"),
          kind: "active-turn-recovery",
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        });
        yield* scheduler.wake();
        yield* waitUntil(
          Effect.zip(scheduler.snapshot, repository.getById("orphaned-admission-owner")).pipe(
            Effect.map(([snapshot, row]) => {
              const reclaimed = Option.getOrNull(row);
              return (
                snapshot.activeGlobal === 1 &&
                reclaimed?.state === "executing" &&
                reclaimed.attempt === 2
              );
            }),
          ),
          "the expired owner to be reclaimed under a replacement admission",
        );

        // The old finalizer is fenced by reservation attempt. Unwinding
        // attempt 1 while attempt 2 owns the same obligation/thread must not
        // decrement or remove the replacement admission.
        yield* Deferred.succeed(releaseStrandedHandler, undefined);
        yield* Deferred.await(strandedHandlerReturned);
        for (let index = 0; index < 20; index += 1) yield* Effect.yieldNow;
        assert.strictEqual((yield* scheduler.snapshot).activeGlobal, 1);
        assert.isTrue(Option.isSome(yield* scheduler.runtimeLivenessAt(threadId)));
        const replacementOwner = Option.getOrThrow(
          yield* repository.getById("orphaned-admission-owner"),
        );
        assert.strictEqual(replacementOwner.state, "executing");
        assert.strictEqual(replacementOwner.attempt, 2);

        yield* Deferred.succeed(releaseReclaimedHandler, undefined);
        yield* waitUntil(
          repository
            .getById("work-after-orphaned-admission")
            .pipe(Effect.map((row) => Option.getOrNull(row)?.state === "completed")),
          "later user work to pass the reconciled admission",
        );
        assert.strictEqual((yield* scheduler.snapshot).activeGlobal, 0);
      }),
    ),
  );

  it.effect("interrupts an executing supervisor and releases leases on thread cancellation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const scheduler = yield* ThreadWorkScheduler;
        const runtimeLeases = yield* RuntimeLeaseRegistry;
        const interrupted = yield* Ref.make(false);
        const now = DateTime.formatIso(yield* DateTime.now);
        const threadId = ThreadId.make("cancel-supervisor-thread");

        yield* scheduler.registerHandler("agent-continuation", () =>
          Effect.never.pipe(
            Effect.onInterrupt(() => Ref.set(interrupted, true)),
            Effect.as({ state: "completed" as const }),
          ),
        );
        yield* repository.insert({
          obligationId: "cancel-supervisor-work",
          threadId,
          sourceTurnId: TurnId.make("cancel-supervisor-turn"),
          kind: "agent-continuation",
          state: "pending",
          providerInstanceId: ProviderInstanceId.make("cancel-supervisor-provider"),
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });

        yield* scheduler.start();
        yield* scheduler.wake();
        yield* waitUntil(
          Effect.zip(scheduler.snapshot, repository.getById("cancel-supervisor-work")).pipe(
            Effect.map(
              ([snapshot, row]) =>
                snapshot.activeGlobal === 1 && Option.getOrNull(row)?.state === "executing",
            ),
          ),
          "supervisor to claim the obligation",
        );
        assert.isTrue(yield* runtimeLeases.hasLiveWork(threadId));

        // A terminal thread command cancels the durable row out from under the
        // running supervisor; the next heartbeat must kill the fiber instead of
        // letting orphaned work keep executing against a dead thread.
        const cancelled = yield* repository.cancelByThread({
          threadId,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
          blockedReason: "thread.deleted",
          mode: "thread-terminal",
        });
        assert.strictEqual(cancelled, 1);

        // The heartbeat sleep may register only after this point; advance the
        // clock in small steps until the failed heartbeat kills the supervisor.
        yield* Effect.gen(function* () {
          for (let attempt = 0; attempt < 100; attempt += 1) {
            const done =
              (yield* Ref.get(interrupted)) && (yield* scheduler.snapshot).activeGlobal === 0;
            if (done) return;
            yield* TestClock.adjust(Duration.millis(300));
            yield* Effect.yieldNow;
          }
          return yield* Effect.die(
            "Timed out waiting for supervisor interruption and admission release",
          );
        });
        assert.isFalse(yield* runtimeLeases.hasLiveWork(threadId));
        assert.isTrue(Option.isNone(yield* runtimeLeases.getLive(threadId)));
        const row = Option.getOrThrow(yield* repository.getById("cancel-supervisor-work"));
        assert.strictEqual(row.state, "cancelled");
        assert.strictEqual(row.blockedReason, "thread.deleted");
      }),
    ),
  );
});

const userDeliveryLayer = it.layer(
  makeThreadWorkSchedulerLive({ sharedLimits: sharedLimits(1), pollIntervalMs: 60_000 }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

userDeliveryLayer("ThreadWorkScheduler user delivery", (it) => {
  it.effect(
    "delivers user sends at capacity while keeping automatic work capped and each thread serial",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repository = yield* ThreadWorkObligationRepository;
          const scheduler = yield* ThreadWorkScheduler;
          const backgroundStarted = yield* Deferred.make<void>();
          const releaseBackground = yield* Deferred.make<void>();
          const userStarted = yield* Deferred.make<void>();
          const otherProviderStarted = yield* Deferred.make<void>();
          const releaseUser = yield* Deferred.make<void>();
          const nextUserStarted = yield* Deferred.make<void>();
          const now = DateTime.formatIso(yield* DateTime.now);
          const provider = ProviderInstanceId.make("codex");
          const userThread = ThreadId.make("interactive-thread");
          const insert = (
            id: string,
            threadId: ThreadId,
            kind: "agent-continuation" | "active-turn-recovery",
            sourceTurnId: TurnId,
            providerInstanceId = provider,
          ) =>
            repository.insert({
              obligationId: id,
              threadId,
              sourceTurnId,
              kind,
              state: "pending",
              providerInstanceId,
              attempt: 0,
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              createdAt: now,
              updatedAt: now,
            });
          yield* scheduler.registerHandler("agent-continuation", () =>
            Deferred.succeed(backgroundStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseBackground)),
              Effect.as({ state: "completed" as const }),
            ),
          );
          yield* scheduler.registerHandler("active-turn-recovery", (work) =>
            Deferred.succeed(
              work.obligationId === "first-user"
                ? userStarted
                : work.obligationId === "other-provider-user"
                  ? otherProviderStarted
                  : nextUserStarted,
              undefined,
            ).pipe(
              Effect.andThen(Deferred.await(releaseUser)),
              Effect.as({ state: "completed" as const }),
            ),
          );
          yield* insert(
            "running-background",
            ThreadId.make("background-thread"),
            "agent-continuation",
            TurnId.make("background-turn"),
          );
          yield* scheduler.start();
          yield* Deferred.await(backgroundStarted);
          yield* insert(
            "waiting-background",
            ThreadId.make("waiting-background-thread"),
            "agent-continuation",
            TurnId.make("next-background-turn"),
          );
          yield* insert(
            "waiting-recovery",
            ThreadId.make("recovery-thread"),
            "active-turn-recovery",
            TurnId.make("existing-provider-turn"),
          );
          yield* insert(
            "waiting-scheduled-task",
            ThreadId.make("scheduled-thread"),
            "active-turn-recovery",
            activeTurnWorkSourceId(MessageId.make("vm-task:scheduled")),
          );
          yield* insert(
            "first-user",
            userThread,
            "active-turn-recovery",
            activeTurnWorkSourceId(MessageId.make("user-1")),
          );
          yield* insert(
            "other-provider-user",
            ThreadId.make("other-provider-thread"),
            "active-turn-recovery",
            activeTurnWorkSourceId(MessageId.make("user-2")),
            ProviderInstanceId.make("claudeAgent"),
          );
          yield* scheduler.wake();
          yield* Deferred.await(userStarted);
          yield* Deferred.await(otherProviderStarted);
          yield* insert(
            "second-user",
            userThread,
            "active-turn-recovery",
            activeTurnWorkSourceId(MessageId.make("user-3")),
          );
          yield* scheduler.wake();
          assert.strictEqual((yield* scheduler.snapshot).activeGlobal, 3);
          for (const id of [
            "waiting-background",
            "waiting-recovery",
            "waiting-scheduled-task",
            "second-user",
          ]) {
            assert.strictEqual(Option.getOrThrow(yield* repository.getById(id)).state, "pending");
          }
          yield* Deferred.succeed(releaseUser, undefined);
          yield* Deferred.await(nextUserStarted);
          // The original background turn is still running when this thread's
          // next user send starts; neither send waits for another thread to end.
          assert.strictEqual(
            Option.getOrThrow(yield* repository.getById("running-background")).state,
            "executing",
          );
          yield* Deferred.succeed(releaseBackground, undefined);
        }),
      ),
  );

  it.effect(
    "delivers post-turn user-card nudges and browser-tab cleanup even when provider capacity is full",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repository = yield* ThreadWorkObligationRepository;
          const scheduler = yield* ThreadWorkScheduler;
          const backgroundStarted = yield* Deferred.make<void>();
          const releaseBackground = yield* Deferred.make<void>();
          const nudgeStarted = yield* Deferred.make<void>();
          const cleanupStarted = yield* Deferred.make<void>();
          const now = DateTime.formatIso(yield* DateTime.now);
          const provider = ProviderInstanceId.make("codex");
          const insert = (
            id: string,
            threadId: ThreadId,
            kind: "agent-continuation" | "active-turn-recovery",
            sourceTurnId: TurnId,
          ) =>
            repository.insert({
              obligationId: id,
              threadId,
              sourceTurnId,
              kind,
              state: "pending",
              providerInstanceId: provider,
              attempt: 0,
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              createdAt: now,
              updatedAt: now,
            });

          yield* scheduler.registerHandler("agent-continuation", () =>
            Deferred.succeed(backgroundStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseBackground)),
              Effect.as({ state: "completed" as const }),
            ),
          );
          yield* scheduler.registerHandler("active-turn-recovery", (work) =>
            Deferred.succeed(
              work.obligationId === "nudge-followup" ? nudgeStarted : cleanupStarted,
              undefined,
            ).pipe(Effect.as({ state: "completed" as const })),
          );

          yield* insert(
            "busy-background",
            ThreadId.make("busy-bg-thread"),
            "agent-continuation",
            TurnId.make("bg-turn"),
          );
          yield* scheduler.start();
          yield* Deferred.await(backgroundStarted);

          yield* insert(
            "nudge-followup",
            ThreadId.make("nudge-thread"),
            "active-turn-recovery",
            activeTurnWorkSourceId(MessageId.make("response-request-nudge:assistant:turn-1")),
          );
          yield* insert(
            "cleanup-followup",
            ThreadId.make("cleanup-thread"),
            "active-turn-recovery",
            activeTurnWorkSourceId(MessageId.make("browser-tab-cleanup-message:thread-1:turn-1")),
          );
          yield* scheduler.wake();

          yield* Deferred.await(nudgeStarted);
          yield* Deferred.await(cleanupStarted);
          yield* Deferred.succeed(releaseBackground, undefined);
        }),
      ),
  );

  it.effect(
    "starts Vibe board prompts at provider capacity and marks a capped delivery as waiting for it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repository = yield* ThreadWorkObligationRepository;
          const scheduler = yield* ThreadWorkScheduler;
          const backgroundStarted = yield* Deferred.make<void>();
          const releaseBackground = yield* Deferred.make<void>();
          const vibeStarted = yield* Deferred.make<void>();
          const scheduledStarted = yield* Deferred.make<void>();
          const now = DateTime.formatIso(yield* DateTime.now);
          const provider = ProviderInstanceId.make("codex");
          const insert = (
            id: string,
            threadId: ThreadId,
            kind: "agent-continuation" | "active-turn-recovery",
            sourceTurnId: TurnId,
          ) =>
            repository.insert({
              obligationId: id,
              threadId,
              sourceTurnId,
              kind,
              state: "pending",
              providerInstanceId: provider,
              attempt: 0,
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              createdAt: now,
              updatedAt: now,
            });
          const readRow = (id: string) =>
            repository.getById(id).pipe(Effect.map(Option.getOrThrow));

          yield* scheduler.registerHandler("agent-continuation", () =>
            Deferred.succeed(backgroundStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseBackground)),
              Effect.as({ state: "completed" as const }),
            ),
          );
          yield* scheduler.registerHandler("active-turn-recovery", (work) =>
            Deferred.succeed(
              work.obligationId === "vibe-review" ? vibeStarted : scheduledStarted,
              undefined,
            ).pipe(Effect.as({ state: "completed" as const })),
          );

          // A long turn holds the provider's only slot (maxPerProvider: 1),
          // as six long Vibe turns held Codex's six on 2026-12-16.
          yield* insert(
            "capacity-holder",
            ThreadId.make("capacity-holder-thread"),
            "agent-continuation",
            TurnId.make("capacity-holder-turn"),
          );
          yield* scheduler.start();
          yield* Deferred.await(backgroundStarted);

          yield* insert(
            "vibe-review",
            ThreadId.make("vibe-review:item-1"),
            "active-turn-recovery",
            activeTurnWorkSourceId(MessageId.make("vibe:review:round-1")),
          );
          yield* insert(
            "capped-scheduled-task",
            ThreadId.make("capped-agent-thread"),
            "active-turn-recovery",
            activeTurnWorkSourceId(MessageId.make("vm-task:nightly")),
          );
          yield* scheduler.wake();

          // The board's own prompt starts with the provider full...
          yield* Deferred.await(vibeStarted);
          // ...while the capped scheduled run waits and says what for.
          yield* waitUntil(
            readRow("capped-scheduled-task").pipe(
              Effect.map((row) => row.blockedReason === WAITING_FOR_PROVIDER_CAPACITY_REASON),
            ),
            "the capped delivery to be marked as waiting for provider capacity",
          );
          assert.strictEqual((yield* readRow("capped-scheduled-task")).state, "pending");

          // Once the slot frees, the claim admits it and drops the note.
          yield* Deferred.succeed(releaseBackground, undefined);
          yield* Deferred.await(scheduledStarted);
          yield* waitUntil(
            readRow("capped-scheduled-task").pipe(Effect.map((row) => row.state === "completed")),
            "the capped delivery to complete",
          );
          assert.isNull((yield* readRow("capped-scheduled-task")).blockedReason);
        }),
      ),
  );
});

const heldTaskLayer = it.layer(
  makeThreadWorkSchedulerLive({ sharedLimits: sharedLimits(1), pollIntervalMs: 60_000 }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

heldTaskLayer("ThreadWorkScheduler messages behind a held scheduled task", (it) => {
  /**
   * One chat behind a full provider: a long background turn owns the only slot
   * and every delivery the scheduler starts is recorded, then held open until
   * the test finishes it.
   */
  const makeFullProvider = (name: string, holderProvider = ProviderInstanceId.make("codex")) =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const scheduler = yield* ThreadWorkScheduler;
      const provider = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make(`${name}-chat`);
      const holderStarted = yield* Deferred.make<void>();
      const releaseHolder = yield* Deferred.make<void>();
      const started = yield* Ref.make<ReadonlyArray<string>>([]);
      const running = yield* Ref.make({ now: 0, most: 0 });
      const releases = new Map<string, Deferred.Deferred<void>>();
      const base = DateTime.toEpochMillis(yield* DateTime.now);
      let queued = 0;
      const threads = new Set<ThreadId>();
      // The tests share one database: leave nothing for the next one to run.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          for (const leftover of threads) {
            yield* repository.cancelByThread({
              threadId: leftover,
              updatedAt,
              blockedReason: "test finished",
              mode: "thread-terminal",
            });
          }
        }).pipe(Effect.orDie),
      );

      const insert = (
        id: string,
        work: Partial<ThreadWorkObligation> & Pick<ThreadWorkObligation, "sourceTurnId">,
      ) => {
        queued += 1;
        threads.add(work.threadId ?? threadId);
        const at = DateTime.formatIso(DateTime.makeUnsafe(base + queued * 1_000));
        return repository.insert({
          obligationId: `${name}:${id}`,
          threadId,
          kind: "active-turn-recovery",
          state: "pending",
          providerInstanceId: provider,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: at,
          updatedAt: at,
          ...work,
        });
      };
      /** Queues a message in the chat; its turn runs until `finish(id)`. */
      const queue = (id: string, messageId: string, inThread = threadId) =>
        Effect.gen(function* () {
          releases.set(`${name}:${id}`, yield* Deferred.make<void>());
          yield* insert(id, {
            threadId: inThread,
            sourceTurnId: activeTurnWorkSourceId(MessageId.make(messageId)),
          });
        });
      const read = (id: string) =>
        repository.getById(`${name}:${id}`).pipe(Effect.map(Option.getOrThrow));
      const startedIds = Ref.get(started).pipe(
        Effect.map((ids) => ids.map((id) => id.slice(name.length + 1))),
      );
      const awaitStarted = (id: string) =>
        waitUntil(startedIds.pipe(Effect.map((ids) => ids.includes(id))), `${id} to start`);
      const finish = (id: string) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(releases.get(`${name}:${id}`)!, undefined);
          yield* waitUntil(
            read(id).pipe(Effect.map((row) => row.state === "completed")),
            `${id} to complete`,
          );
        });
      let probes = 0;
      /**
       * Returns once a whole scheduler pass has considered everything queued so
       * far: an exempt message queued last, in a chat of its own, has started.
       */
      const settlePass = Effect.gen(function* () {
        probes += 1;
        const id = `probe-${probes}`;
        releases.set(`${name}:${id}`, yield* Deferred.make<void>());
        yield* insert(id, {
          threadId: ThreadId.make(`${name}-${id}`),
          sourceTurnId: activeTurnWorkSourceId(MessageId.make(`${name}-${id}`)),
        });
        yield* scheduler.wake();
        yield* awaitStarted(id);
        yield* finish(id);
      });

      yield* scheduler.registerHandler("agent-continuation", () =>
        Deferred.succeed(holderStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseHolder)),
          Effect.as({ state: "completed" as const }),
        ),
      );
      yield* scheduler.registerHandler("active-turn-recovery", (work) =>
        Effect.gen(function* () {
          yield* Ref.update(started, (ids) => [...ids, work.obligationId]);
          if (work.threadId !== threadId) {
            yield* Deferred.await(releases.get(work.obligationId)!);
            return { state: "completed" as const };
          }
          yield* Ref.update(running, ({ now, most }) => ({
            now: now + 1,
            most: Math.max(most, now + 1),
          }));
          yield* Deferred.await(releases.get(work.obligationId)!);
          yield* Ref.update(running, (count) => ({ ...count, now: count.now - 1 }));
          return { state: "completed" as const };
        }),
      );
      yield* insert("holder", {
        threadId: ThreadId.make(`${name}-holder-chat`),
        kind: "agent-continuation",
        providerInstanceId: holderProvider,
        sourceTurnId: TurnId.make(`${name}-holder-turn`),
      });
      yield* scheduler.start();
      yield* Deferred.await(holderStarted);

      return {
        scheduler,
        insert,
        queue,
        read,
        awaitStarted,
        finish,
        settlePass,
        /** Deliveries started in the order the scheduler started them, without probes. */
        started: startedIds.pipe(Effect.map((ids) => ids.filter((id) => !id.startsWith("probe-")))),
        mostAtOnce: Ref.get(running).pipe(Effect.map(({ most }) => most)),
        freeSlot: Deferred.succeed(releaseHolder, undefined).pipe(
          Effect.andThen(
            waitUntil(
              read("holder").pipe(Effect.map((row) => row.state === "completed")),
              "the background turn to give its slot back",
            ),
          ),
        ),
      };
    });

  it.effect.each([
    ["typed messages", "typed-1", "typed-2"],
    ["incoming texts", "agent-messages:text-1", "agent-messages:text-2"],
    ["messages from another chat", "consult-ask-1", "consult-ask-2"],
  ] as const)(
    "lets %s pass a scheduled task held for a provider slot, in order, and runs the task once after",
    ([name, firstMessageId, secondMessageId]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const chat = yield* makeFullProvider(name.replaceAll(" ", "-"));
          yield* chat.queue("task", "vm-task:nightly");
          yield* chat.queue("first", firstMessageId);
          yield* chat.queue("second", secondMessageId);
          yield* chat.scheduler.wake();

          // No slot is free, yet the first message starts, and only it.
          yield* chat.awaitStarted("first");
          yield* chat.settlePass;
          assert.deepEqual(yield* chat.started, ["first"]);
          assert.strictEqual((yield* chat.read("second")).state, "pending");
          const held = yield* chat.read("task");
          assert.strictEqual(held.state, "pending");
          assert.strictEqual(held.blockedReason, WAITING_FOR_PROVIDER_CAPACITY_REASON);

          yield* chat.finish("first");
          yield* chat.awaitStarted("second");
          yield* chat.finish("second");

          // The provider is still full, so the task is still waiting.
          yield* chat.settlePass;
          assert.deepEqual(yield* chat.started, ["first", "second"]);
          assert.strictEqual(
            (yield* chat.read("task")).blockedReason,
            WAITING_FOR_PROVIDER_CAPACITY_REASON,
          );

          yield* chat.freeSlot;
          yield* chat.awaitStarted("task");
          yield* chat.finish("task");
          yield* chat.settlePass;
          assert.deepEqual(yield* chat.started, ["first", "second", "task"]);
          assert.strictEqual((yield* chat.read("task")).attempt, 1);
          assert.strictEqual(yield* chat.mostAtOnce, 1);
        }),
      ),
  );

  it.effect("starts a scheduled task beside Vibe turns that would fill every place", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chat = yield* makeFullProvider("vibe-holds-no-place");
        yield* chat.freeSlot;
        yield* chat.queue("vibe", "vibe:item-1:1");
        yield* chat.scheduler.wake();
        yield* chat.awaitStarted("vibe");
        yield* chat.queue("task", "vm-task:hourly", ThreadId.make("vibe-holds-no-place-agent"));
        yield* chat.scheduler.wake();
        yield* chat.awaitStarted("task");
        assert.strictEqual((yield* chat.read("vibe")).state, "executing");
        yield* chat.finish("task");
        yield* chat.finish("vibe");
      }),
    ),
  );

  it.effect("keeps same-chat order when only another provider is full", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chat = yield* makeFullProvider("independent", claude);
        yield* chat.queue("task", "vm-task:nightly");
        yield* chat.queue("typed", "typed-independent");
        yield* chat.scheduler.wake();
        yield* chat.awaitStarted("task");
        yield* chat.settlePass;
        assert.deepEqual(yield* chat.started, ["task"]);
        yield* chat.finish("task");
        yield* chat.awaitStarted("typed");
        yield* chat.finish("typed");
        yield* chat.freeSlot;
        assert.deepEqual(yield* chat.started, ["task", "typed"]);
        assert.strictEqual(yield* chat.mostAtOnce, 1);
      }),
    ),
  );

  it.effect("passes every scheduled task held in the chat and keeps those tasks in order", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chat = yield* makeFullProvider("two-tasks");
        yield* chat.queue("task-1", "vm-task:morning");
        yield* chat.queue("task-2", "vm-task:evening");
        yield* chat.queue("typed", "typed-after-two-tasks");
        yield* chat.scheduler.wake();
        yield* chat.awaitStarted("typed");
        for (const id of ["task-1", "task-2"]) {
          assert.strictEqual((yield* chat.read(id)).state, "pending");
        }
        yield* chat.freeSlot;
        yield* chat.finish("typed");
        yield* chat.awaitStarted("task-1");
        yield* chat.settlePass;
        assert.deepEqual(yield* chat.started, ["typed", "task-1"]);
        yield* chat.finish("task-1");
        yield* chat.awaitStarted("task-2");
        yield* chat.finish("task-2");
        assert.deepEqual(yield* chat.started, ["typed", "task-1", "task-2"]);
        assert.strictEqual(yield* chat.mostAtOnce, 1);
      }),
    ),
  );

  it.effect("passes a held task that was recovered after a restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chat = yield* makeFullProvider("restarted-task");
        yield* chat.insert("task", {
          sourceTurnId: activeTurnWorkSourceId(MessageId.make("vm-task:restarted")),
          blockedReason: "recovered after scheduler restart",
        });
        yield* chat.queue("typed", "typed-after-restart");
        yield* chat.scheduler.wake();
        yield* chat.awaitStarted("typed");
        assert.strictEqual(
          (yield* chat.read("task")).blockedReason,
          WAITING_FOR_PROVIDER_CAPACITY_REASON,
        );
        yield* chat.finish("typed");
      }),
    ),
  );

  it.effect.each([
    ["retry backoff", { state: "sleeping", nextAttemptAt: "2099-01-01T00:00:00.000Z" }],
    ["sign-in", { state: "blocked-authentication" }],
    ["an approval", { state: "waiting-approval" }],
    ["a question", { state: "waiting-user-input" }],
    [
      "a running turn",
      {
        state: "executing",
        attempt: 1,
        claimedAt: "2026-01-01T00:00:00.000Z",
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    ],
  ] as const)("keeps a typed message behind work that waits for %s", ([name, blocker]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const chat = yield* makeFullProvider(`blocked-by-${name.replaceAll(" ", "-")}`);
        yield* chat.insert("blocker", {
          sourceTurnId: activeTurnWorkSourceId(MessageId.make("vm-task:blocked")),
          ...blocker,
        });
        yield* chat.queue("typed", "typed-behind-blocker");
        yield* chat.settlePass;
        yield* chat.settlePass;
        assert.deepEqual(yield* chat.started, []);
        assert.strictEqual((yield* chat.read("typed")).state, "pending");
        assert.strictEqual((yield* chat.read("blocker")).state, blocker.state);
      }),
    ),
  );
});

/** Chats whose turns run until `finish(chat)`, and what a held chat is told. */
const makeChats = (name: string) =>
  Effect.gen(function* () {
    const repository = yield* ThreadWorkObligationRepository;
    const scheduler = yield* ThreadWorkScheduler;
    const sql = yield* SqlClient.SqlClient;
    const releases = new Map<string, Deferred.Deferred<void>>();
    const starts = new Map<string, Deferred.Deferred<void>>();
    const changes = yield* Stream.toQueue((yield* ThreadPendingWorkSignal).changes, {
      capacity: 1,
      strategy: "sliding",
    });
    const afterChange = <E>(ready: Effect.Effect<boolean, E>) =>
      Effect.gen(function* () {
        while (!(yield* ready)) yield* Queue.take(changes);
      });
    const at = DateTime.formatIso(yield* DateTime.now);
    const idOf = (chat: string) => ThreadId.make(`${name}-${chat}`);
    const run = (work: ThreadWorkObligation) =>
      Deferred.succeed(starts.get(work.threadId)!, undefined).pipe(
        Effect.andThen(Deferred.await(releases.get(work.threadId)!)),
        Effect.as({ state: "completed" as const }),
      );
    yield* scheduler.registerHandler("agent-continuation", run);
    yield* scheduler.registerHandler("active-turn-recovery", run);
    yield* scheduler.start();

    const insert = (
      chat: string,
      providerInstanceId: ProviderInstanceId,
      kind: "agent-continuation" | "active-turn-recovery",
      messageId: string,
    ) =>
      Effect.gen(function* () {
        starts.set(idOf(chat), yield* Deferred.make<void>());
        releases.set(idOf(chat), yield* Deferred.make<void>());
        yield* repository.insert({
          obligationId: idOf(chat),
          threadId: idOf(chat),
          sourceTurnId: activeTurnWorkSourceId(MessageId.make(messageId)),
          kind,
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: at,
          updatedAt: at,
        });
        yield* scheduler.wake();
      });
    const awaitStarted = (chat: string) => Deferred.await(starts.get(idOf(chat))!);
    const start = (chat: string, provider: ProviderInstanceId, messageId?: string) =>
      insert(
        chat,
        provider,
        messageId === undefined ? "agent-continuation" : "active-turn-recovery",
        messageId ?? `${name}-${chat}-turn`,
      ).pipe(Effect.andThen(() => awaitStarted(chat)));
    const finish = (chat: string) =>
      Deferred.succeed(releases.get(idOf(chat))!, undefined).pipe(
        Effect.andThen(
          afterChange(
            repository
              .getById(idOf(chat))
              .pipe(Effect.map((row) => Option.getOrThrow(row).state === "completed")),
          ),
        ),
      );
    const slotWait = (chat: string) =>
      sql<{ readonly reason: string | null; readonly detail: string | null }>`
        SELECT blocked_reason AS "reason", slot_wait_json AS "detail"
        FROM thread_work_obligations WHERE obligation_id = ${idOf(chat)}
      `.pipe(
        Effect.map((rows) =>
          rows[0]!.reason === WAITING_FOR_PROVIDER_CAPACITY_REASON && rows[0]!.detail !== null
            ? (JSON.parse(rows[0]!.detail) as unknown)
            : null,
        ),
      );
    return { sql, scheduler, idOf, insert, awaitStarted, start, finish, slotWait, afterChange };
  });

const slotWaitLayer = it.layer(
  makeThreadWorkSchedulerLive({ sharedLimits: sharedLimits(2), pollIntervalMs: 60_000 }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

slotWaitLayer("ThreadWorkScheduler slot waits", (it) => {
  it.effect("tells a held task which provider limit it hit and follows who fills it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chats = yield* makeChats("provider");
        const { sql, idOf } = chats;
        yield* chats.start("first", codex);
        yield* chats.start("second", codex);
        yield* chats.insert("held", codex, "active-turn-recovery", "vm-task:nightly");
        yield* chats.afterChange(chats.slotWait("held").pipe(Effect.map((wait) => wait !== null)));
        const full = {
          scope: "provider",
          limit: 2,
          holderCount: 2,
          providerInstanceId: codex,
          holderThreadIds: [idOf("first"), idOf("second")],
        };
        assert.deepEqual(yield* chats.slotWait("held"), full);

        yield* sql`CREATE TABLE slot_wait_writes (detail TEXT)`;
        yield* sql`
          CREATE TRIGGER count_slot_wait_writes
          AFTER UPDATE OF slot_wait_json ON thread_work_obligations
          WHEN NEW.blocked_reason = ${sql.literal(`'${WAITING_FOR_PROVIDER_CAPACITY_REASON}'`)}
          BEGIN INSERT INTO slot_wait_writes VALUES (NEW.slot_wait_json); END
        `;
        const writes = sql<{ readonly count: number }>`
          SELECT count(*) AS "count" FROM slot_wait_writes
        `.pipe(Effect.map((rows) => rows[0]!.count));
        // A message on another provider starts in a pass that also reconsiders
        // the held task, and leaves Codex as full as it was.
        let probes = 0;
        const passes = Effect.forEach(
          [1, 2],
          () =>
            Effect.gen(function* () {
              const probe = `probe-${(probes += 1)}`;
              yield* chats.start(probe, claude, `typed-${probe}`);
              yield* chats.finish(probe);
            }),
          { discard: true },
        );
        yield* passes;
        assert.strictEqual(yield* writes, 0);

        // A typed message takes up no place, so it is never named as filling one.
        yield* chats.start("typed", codex, "typed-codex");
        yield* passes;
        assert.deepEqual(yield* chats.slotWait("held"), full);
        assert.strictEqual(yield* writes, 0);
        yield* chats.finish("typed");

        yield* chats.finish("first");
        yield* chats.awaitStarted("held");
        assert.isNull(yield* chats.slotWait("held"));
        yield* chats.finish("held");
        yield* chats.finish("second");
        yield* sql`DROP TRIGGER count_slot_wait_writes`;
        yield* sql`DROP TABLE slot_wait_writes`;
      }),
    ),
  );

  it.effect("tells a held continuation the same until a slot frees", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chats = yield* makeChats("continuation");
        yield* chats.start("first", codex);
        yield* chats.start("second", codex);
        yield* chats.insert("held", codex, "agent-continuation", "continuation-held-turn");
        yield* chats.afterChange(chats.slotWait("held").pipe(Effect.map((wait) => wait !== null)));
        assert.deepEqual(yield* chats.slotWait("held"), {
          scope: "provider",
          limit: 2,
          holderCount: 2,
          providerInstanceId: codex,
          holderThreadIds: [chats.idOf("first"), chats.idOf("second")],
        });
        yield* chats.finish("first");
        yield* chats.awaitStarted("held");
        assert.isNull(yield* chats.slotWait("held"));
        yield* chats.finish("held");
        yield* chats.finish("second");
      }),
    ),
  );
});

// A default scheduler starts in ordinary mode.
const modeLayer = it.layer(
  makeThreadWorkSchedulerLive({ pollIntervalMs: 60_000 }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

modeLayer("ThreadWorkScheduler mode changes", (it) => {
  it.effect(
    "charges only shared admissions to their effective provider and releases waits once on exit",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const chats = yield* makeChats("mode");
          const ordinary = Array.from({ length: 13 }, (_, i) => "ordinary-" + i);
          for (const chat of ordinary) yield* chats.start(chat, codex, "vm-task:" + chat);
          assert.strictEqual((yield* chats.scheduler.snapshot).activeByProvider.codex, 13);

          yield* chats.scheduler.setConcurrencyLimits(sharedLimits(7));
          const shared = Array.from({ length: 7 }, (_, i) => "shared-" + i);
          for (const chat of shared) yield* chats.start(chat, alternate);
          yield* chats.insert("codex-next", codex, "agent-continuation", "codex-next");
          for (const chat of shared) yield* chats.start("other-" + chat, claude);
          yield* chats.insert("claude-next", claude, "active-turn-recovery", "vm-task:next");
          for (const [chat, provider, prefix] of [
            ["codex-next", codex, ""],
            ["claude-next", claude, "other-"],
          ] as const) {
            yield* chats.afterChange(
              chats.slotWait(chat).pipe(Effect.map((wait) => wait !== null)),
            );
            assert.deepEqual(yield* chats.slotWait(chat), {
              scope: "provider",
              limit: 7,
              holderCount: 7,
              providerInstanceId: provider,
              holderThreadIds: shared.map((id) => chats.idOf(prefix + id)),
            });
          }
          assert.strictEqual((yield* chats.scheduler.snapshot).activeGlobal, 27);
          yield* chats.scheduler.setConcurrencyLimits(null);
          for (const chat of ["codex-next", "claude-next"]) {
            yield* chats.awaitStarted(chat);
            assert.isNull(yield* chats.slotWait(chat));
          }
          assert.strictEqual((yield* chats.scheduler.snapshot).activeGlobal, 29);
          for (const chat of [
            ...ordinary,
            ...shared,
            ...shared.map((id) => "other-" + id),
            "codex-next",
            "claude-next",
          ]) {
            yield* chats.finish(chat);
          }
          const rows = yield* chats.sql`SELECT attempt, state FROM thread_work_obligations`;
          assert.lengthOf(rows, 29);
          for (const row of rows) assert.deepEqual(row, { attempt: 1, state: "completed" });
        }),
      ),
  );
});

// Its own scheduler: these tests change the limits the others rely on.
const changingLimitsLayer = it.layer(
  makeThreadWorkSchedulerLive({ sharedLimits: sharedLimits(2), pollIntervalMs: 60_000 }).pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(RuntimeLeaseRegistryLive),
    Layer.provideMerge(ThreadSubscriptionRegistryLive),
  ),
);

changingLimitsLayer("ThreadWorkScheduler changing limits", (it) => {
  it.effect("starts held work once a limit is raised, and holds the next once it is lowered", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chats = yield* makeChats("limits");
        const awaitLimit = (chat: string, limit: number) =>
          chats.afterChange(
            chats
              .slotWait(chat)
              .pipe(Effect.map((wait) => (wait as { limit: number } | null)?.limit === limit)),
          );
        yield* chats.start("first", codex);
        yield* chats.start("second", codex);
        yield* chats.insert("third", codex, "active-turn-recovery", "vm-task:third");
        yield* awaitLimit("third", 2);

        // Nothing finished: the new limit alone lets it start.
        yield* chats.scheduler.setConcurrencyLimits(sharedLimits(3));
        yield* chats.awaitStarted("third");
        assert.isNull(yield* chats.slotWait("third"));
        yield* chats.insert("fourth", codex, "active-turn-recovery", "vm-task:fourth");
        yield* awaitLimit("fourth", 3);

        // Lowering it stops nobody, and the held chat names the new limit.
        yield* chats.scheduler.setConcurrencyLimits(sharedLimits(1));
        yield* awaitLimit("fourth", 1);
        assert.deepEqual(yield* chats.slotWait("fourth"), {
          scope: "provider",
          limit: 1,
          holderCount: 3,
          providerInstanceId: codex,
          holderThreadIds: ["first", "second", "third"].map(chats.idOf),
        });
        assert.strictEqual((yield* chats.scheduler.snapshot).activeByProvider.codex, 3);

        // It starts only when the running turns are down to the new limit.
        yield* chats.finish("first");
        yield* chats.finish("second");
        yield* chats.afterChange(
          chats
            .slotWait("fourth")
            .pipe(
              Effect.map((wait) => (wait as { holderCount: number } | null)?.holderCount === 1),
            ),
        );
        yield* chats.finish("third");
        yield* chats.awaitStarted("fourth");

        yield* chats.finish("fourth");
      }),
    ),
  );
});
