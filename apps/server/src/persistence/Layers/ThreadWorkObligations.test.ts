import {
  MessageId,
  PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "./Sqlite.ts";
import { ThreadWorkObligationRepositoryLive } from "./ThreadWorkObligations.ts";
import { schedulableWorkQuery } from "./threadWorkObligations/readAndInsertQueries.ts";
import { ThreadPendingWorkSignal } from "../Services/ThreadPendingWorkSignal.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
  STOPPED_BEFORE_SEND_REASON,
  SYNTHETIC_DISPATCH_ADMITTED_REASON,
  type ThreadWorkObligation,
  ThreadWorkObligationRepository,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../Services/ThreadWorkObligations.ts";

const repositoryLayer = it.layer(
  ThreadWorkObligationRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
);

const now = "2026-08-04T12:00:00.000Z";
const later = "2026-08-04T12:01:00.000Z";
const providerInstanceId = ProviderInstanceId.make("codex");
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);

/** A turn this message actually started — the durable proof it reached the provider. */
const insertStartedTurn = (threadId: ThreadId, messageId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_turns (
        thread_id, turn_id, pending_message_id, assistant_message_id, state,
        requested_at, started_at, completed_at, checkpoint_files_json
      ) VALUES (
        ${threadId}, ${`turn-for-${messageId}`}, ${messageId}, NULL, 'incomplete',
        '2026-09-07T00:00:00.000Z', '2026-09-07T00:00:00.000Z', NULL, '[]'
      )
    `;
  });

const insertThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id,
        project_id,
        title,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        branch,
        worktree_path,
        latest_turn_id,
        created_at,
        updated_at,
        archived_at,
        latest_user_message_at,
        pending_approval_count,
        pending_user_input_count,
        has_actionable_proposed_plan,
        deleted_at
      ) VALUES (
        ${threadId},
        'project-thread-work',
        'Thread work test',
        '{"instanceId":"codex","model":"gpt-5.6-sol"}',
        'full-access',
        'agent',
        NULL,
        NULL,
        NULL,
        ${now},
        ${now},
        NULL,
        NULL,
        0,
        0,
        0,
        NULL
      )
    `;
  });

repositoryLayer("ThreadWorkObligationRepository", (it) => {
  it.effect("normalizes provider timestamps to the trigger's millisecond contract", () =>
    Effect.gen(function* () {
      // An external bridge stamps events at microsecond precision (27
      // characters). The validation triggers accept exactly 24, so live
      // 2026-09-02 the retirement of a turn's resume owner aborted, the
      // session-set that settles the turn rolled back, and the thread sat on
      // "Working" after its reply had finished.
      const sql = yield* SqlClient.SqlClient;
      const repository = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-work-micros");
      yield* insertThread(threadId);
      const micros = "2026-09-02T15:13:47.995966Z";

      assert.isTrue(
        yield* repository.insert({
          obligationId: "work-micros",
          threadId,
          sourceTurnId: TurnId.make("turn-micros"),
          kind: "startup-resume",
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: micros,
          updatedAt: micros,
        }),
      );
      assert.isTrue(
        yield* repository.transition({
          obligationId: "work-micros",
          expectedState: "pending",
          expectedAttempt: 0,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: "2026-09-02T15:13:48.001234Z",
        }),
      );
      const rows = yield* sql<{
        readonly createdAt: string;
        readonly updatedAt: string;
        readonly state: string;
      }>`
        SELECT created_at AS "createdAt", updated_at AS "updatedAt", state
        FROM thread_work_obligations WHERE obligation_id = 'work-micros'
      `;
      assert.strictEqual(rows[0]?.state, "completed");
      assert.strictEqual(rows[0]?.createdAt, "2026-09-02T15:13:47.995Z");
      assert.strictEqual(rows[0]?.updatedAt, "2026-09-02T15:13:48.001Z");
    }),
  );

  it.effect("revives a cancelled obligation for the same key only when asked", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-work-revive");
      yield* insertThread(threadId);
      const row = {
        obligationId: "work-revive",
        threadId,
        sourceTurnId: TurnId.make("turn-revive"),
        kind: "startup-resume" as const,
        state: "pending" as const,
        providerInstanceId,
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      };
      const endAs = (state: "cancelled" | "completed") =>
        repository.transition({
          obligationId: row.obligationId,
          expectedState: "pending",
          expectedAttempt: 0,
          state,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: state === "cancelled" ? "gave up" : null,
          updatedAt: later,
        });
      assert.isTrue(yield* repository.insert(row));
      assert.isTrue(yield* endAs("cancelled"));
      // The plain insert still respects the cancelled row.
      assert.isFalse(yield* repository.insert({ ...row, updatedAt: later }));
      // The boot backfill's insert revives it as a fresh pending obligation.
      assert.isTrue(
        yield* repository.insert({ ...row, updatedAt: later }, { reviveCancelled: true }),
      );
      const revived = yield* repository.getById(row.obligationId);
      assert.isTrue(Option.isSome(revived));
      if (Option.isSome(revived)) {
        assert.strictEqual(revived.value.state, "pending");
        assert.strictEqual(revived.value.attempt, 0);
        assert.isNull(revived.value.blockedReason);
      }
      // A completed row is never revived.
      assert.isTrue(yield* endAs("completed"));
      assert.isFalse(
        yield* repository.insert({ ...row, updatedAt: later }, { reviveCancelled: true }),
      );
    }),
  );

  it.effect(
    "insert with reviveSleeping wakes a sleeping row immediately without clobbering executing work",
    () =>
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const threadId = ThreadId.make("thread-work-revive-sleeping");
        yield* insertThread(threadId);
        const wakeAt = "2026-08-04T12:10:00.000Z";
        const nextProvider = ProviderInstanceId.make("claudeAgent");
        const row = {
          obligationId: "work-revive-sleeping",
          threadId,
          sourceTurnId: TurnId.make("turn-start:held-user-message:sleeping-1"),
          kind: "active-turn-recovery" as const,
          state: "pending" as const,
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        };
        assert.isTrue(yield* repository.insert(row));
        assert.isTrue(
          yield* repository.transition({
            obligationId: row.obligationId,
            expectedState: "pending",
            expectedAttempt: 0,
            state: "sleeping",
            nextAttemptAt: wakeAt,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: "waiting for retry",
            updatedAt: later,
          }),
        );
        // Plain reviveCancelled leaves sleeping rows alone.
        assert.isFalse(
          yield* repository.insert(
            { ...row, providerInstanceId: nextProvider, updatedAt: later },
            { reviveCancelled: true },
          ),
        );
        // reviveSleeping resets state to pending, clears nextAttemptAt, and adopts the new provider.
        assert.isTrue(
          yield* repository.insert(
            { ...row, providerInstanceId: nextProvider, updatedAt: later },
            { reviveCancelled: true, reviveSleeping: true },
          ),
        );
        const revived = Option.getOrThrow(yield* repository.getById(row.obligationId));
        assert.strictEqual(revived.state, "pending");
        assert.isNull(revived.nextAttemptAt);
        assert.isNull(revived.blockedReason);
        assert.strictEqual(revived.providerInstanceId, nextProvider);

        // An executing row is still untouched by reviveSleeping.
        assert.isTrue(
          yield* repository.transition({
            obligationId: row.obligationId,
            expectedState: "pending",
            expectedAttempt: 0,
            state: "executing",
            nextAttemptAt: null,
            claimedAt: later,
            leaseExpiresAt: wakeAt,
            blockedReason: null,
            updatedAt: later,
          }),
        );
        assert.isFalse(
          yield* repository.insert(
            { ...row, updatedAt: wakeAt },
            { reviveCancelled: true, reviveSleeping: true },
          ),
        );
      }),
  );

  it.effect("deduplicates, pages, and claims one active obligation per thread", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-work-claim");
      yield* insertThread(threadId);

      const first = {
        obligationId: "work-1",
        threadId,
        sourceTurnId: TurnId.make("turn-1"),
        kind: "agent-continuation" as const,
        state: "pending" as const,
        providerInstanceId,
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      };
      assert.isTrue(yield* repository.insert(first));
      assert.isFalse(yield* repository.insert({ ...first, obligationId: "work-duplicate" }));
      assert.isTrue(
        (yield* Metric.snapshot).some(
          (snapshot) =>
            snapshot.type === "Counter" &&
            snapshot.id === "t3_thread_work_duplicate_conflicts_total" &&
            snapshot.attributes?.provider === providerInstanceId &&
            snapshot.attributes?.kind === "agent-continuation" &&
            snapshot.state.count >= 1,
        ),
      );
      assert.isTrue(
        yield* repository.insert({
          ...first,
          obligationId: "work-2",
          sourceTurnId: TurnId.make("turn-2"),
          kind: "startup-resume",
        }),
      );

      const page = yield* repository.listSchedulable({ providerInstanceId, now, limit: 1 });
      assert.deepStrictEqual(
        page.map(({ obligationId }) => obligationId),
        ["work-1"],
      );

      const claimed = yield* repository.claim({
        obligationId: "work-1",
        now,
        leaseExpiresAt: later,
      });
      assert.strictEqual(Option.getOrNull(claimed)?.attempt, 1);

      const blockedClaim = yield* repository.claim({
        obligationId: "work-2",
        now,
        leaseExpiresAt: later,
      });
      assert.isTrue(Option.isNone(blockedClaim));

      assert.isTrue(
        yield* repository.transition({
          obligationId: "work-1",
          expectedState: "claimed",
          expectedAttempt: 1,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: later,
        }),
      );

      assert.isTrue(
        Option.isSome(
          yield* repository.claim({
            obligationId: "work-2",
            now,
            leaseExpiresAt: later,
          }),
        ),
      );
    }),
  );

  it.effect("keeps sleeping work out of the due page and prunes terminal rows in bounds", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-work-sleep");
      yield* insertThread(threadId);

      yield* repository.insert({
        obligationId: "sleeping-work",
        threadId,
        sourceTurnId: TurnId.make("turn-sleep"),
        kind: "provider-retry",
        state: "sleeping",
        providerInstanceId,
        attempt: 7,
        nextAttemptAt: later,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: "upstream unavailable",
        createdAt: now,
        updatedAt: now,
      });

      const beforeDue = yield* repository.listSchedulable({ providerInstanceId, now, limit: 256 });
      assert.isFalse(beforeDue.some(({ obligationId }) => obligationId === "sleeping-work"));
      const whenDue = yield* repository.listSchedulable({
        providerInstanceId,
        now: later,
        limit: 256,
      });
      assert.isTrue(whenDue.some(({ obligationId }) => obligationId === "sleeping-work"));

      const cancelled = yield* repository.cancelByThread({
        threadId,
        updatedAt: later,
        blockedReason: "thread settled",
        mode: "thread-terminal",
      });
      assert.strictEqual(cancelled, 1);
      assert.strictEqual(
        yield* repository.pruneTerminal({
          updatedBefore: "2026-08-05T00:00:00.000Z",
          limit: 1,
        }),
        1,
      );
      assert.isTrue(Option.isNone(yield* repository.getById("sleeping-work")));
    }),
  );

  it.effect("prunes ordinary terminal rows but retains an unconfirmed steer owner", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-work-prune-unconfirmed");
      const messageId = "message-work-prune-unconfirmed";
      yield* insertThread(threadId);

      const base = {
        threadId,
        providerInstanceId,
        state: "completed" as const,
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        createdAt: now,
        updatedAt: now,
      } as const;
      yield* repository.insert({
        ...base,
        obligationId: "ordinary-terminal-work",
        sourceTurnId: TurnId.make("turn-ordinary-terminal-work"),
        kind: "provider-retry",
        blockedReason: null,
      });
      yield* repository.insert({
        ...base,
        obligationId: "unconfirmed-terminal-work",
        sourceTurnId: TurnId.make(`turn-start:${messageId}`),
        kind: "active-turn-recovery",
        blockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
      });
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES (
          ${threadId}, NULL, ${messageId}, NULL, 'pending',
          ${now}, NULL, NULL, '[]'
        )
      `;

      assert.isAtLeast(
        yield* repository.pruneTerminal({
          updatedBefore: "2026-08-05T00:00:00.000Z",
          limit: 256,
        }),
        1,
      );
      assert.isTrue(Option.isNone(yield* repository.getById("ordinary-terminal-work")));
      assert.isTrue(Option.isSome(yield* repository.getById("unconfirmed-terminal-work")));
      const pending = yield* sql<{ readonly messageId: string }>`
        SELECT pending_message_id AS "messageId"
        FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id IS NULL AND state = 'pending'
      `;
      assert.deepEqual(pending, [{ messageId }]);
    }),
  );

  it.effect("cancelByThread modes protect user deliveries and live supervisors", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const base = (threadId: ThreadId) =>
        ({
          threadId,
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        }) as const;
      const pendingDelivery = (threadId: ThreadId) =>
        repository.insert({
          ...base(threadId),
          obligationId: `${threadId}:user-delivery`,
          sourceTurnId: TurnId.make("turn-start:user-message"),
          kind: "active-turn-recovery",
          state: "pending",
        });
      const stateOf = (obligationId: string) =>
        Effect.map(repository.getById(obligationId), (row) => Option.getOrThrow(row).state);

      // A newer user send spares the queued real delivery, but beats both an
      // executing synthetic prompt that has not won native admission yet and
      // queued synthetic work.
      const supersedeThread = ThreadId.make("thread-work-mode-supersede");
      yield* insertThread(supersedeThread);
      yield* pendingDelivery(supersedeThread);
      yield* repository.insert({
        ...base(supersedeThread),
        obligationId: `${supersedeThread}:supervisor`,
        sourceTurnId: TurnId.make("turn-running"),
        kind: "agent-continuation",
        state: "executing",
        attempt: 1,
        claimedAt: now,
        leaseExpiresAt: later,
      });
      yield* repository.insert({
        ...base(supersedeThread),
        obligationId: `${supersedeThread}:queued-continuation`,
        sourceTurnId: TurnId.make("turn-queued-continuation"),
        kind: "agent-continuation",
        state: "pending",
      });
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: supersedeThread,
          updatedAt: later,
          blockedReason: "superseded by user turn",
          mode: "user-supersede",
        }),
        2,
      );
      assert.strictEqual(yield* stateOf(`${supersedeThread}:user-delivery`), "pending");
      assert.strictEqual(yield* stateOf(`${supersedeThread}:supervisor`), "cancelled");
      assert.strictEqual(yield* stateOf(`${supersedeThread}:queued-continuation`), "cancelled");

      const heldThread = ThreadId.make("thread-held-cooldown");
      yield* insertThread(heldThread);
      yield* repository.insert({
        ...base(heldThread),
        obligationId: `${heldThread}:held-delivery`,
        sourceTurnId: TurnId.make("turn-start:held-user-message:first"),
        kind: "active-turn-recovery",
        state: "sleeping",
        nextAttemptAt: later,
        blockedReason: "waiting to retry",
      });
      yield* repository.cancelByThread({
        threadId: heldThread,
        updatedAt: later,
        blockedReason: "superseded by user turn",
        mode: "user-supersede",
      });
      assert.strictEqual(yield* stateOf(`${heldThread}:held-delivery`), "sleeping");

      // A user send may also land after the scheduler claimed a synthetic
      // resume but before its handler reached executing. Both continuation
      // kinds must lose that race; an executing supervisor remains protected.
      for (const kind of [
        "agent-continuation",
        "startup-resume",
        "authentication-resume",
      ] as const) {
        const threadId = ThreadId.make(`thread-work-mode-claimed-${kind}`);
        const obligationId = `${threadId}:claimed-resume`;
        yield* insertThread(threadId);
        yield* repository.insert({
          ...base(threadId),
          obligationId,
          sourceTurnId: TurnId.make(`turn-${kind}`),
          kind,
          state: "claimed",
          claimedAt: now,
          leaseExpiresAt: later,
        });
        assert.strictEqual(
          yield* repository.cancelByThread({
            threadId,
            updatedAt: later,
            blockedReason: "superseded by user turn",
            mode: "user-supersede",
          }),
          1,
        );
        assert.strictEqual(yield* stateOf(obligationId), "cancelled");
      }

      // A sleeping retry was already surfaced as a failure; the newer message
      // replaces it even though the queued delivery survives.
      const retryThread = ThreadId.make("thread-work-mode-supersede-retry");
      yield* insertThread(retryThread);
      yield* pendingDelivery(retryThread);
      yield* repository.insert({
        ...base(retryThread),
        obligationId: `${retryThread}:failing-retry`,
        sourceTurnId: TurnId.make("turn-start:failing-message"),
        kind: "active-turn-recovery",
        state: "sleeping",
        attempt: 3,
        nextAttemptAt: later,
      });
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: retryThread,
          updatedAt: later,
          blockedReason: "superseded by user turn",
          mode: "user-supersede",
        }),
        1,
      );
      assert.strictEqual(yield* stateOf(`${retryThread}:user-delivery`), "pending");
      assert.strictEqual(yield* stateOf(`${retryThread}:failing-retry`), "cancelled");

      // Stop button: ends current work (supervisor included) but the queued
      // user delivery survives to dispatch once the thread is idle.
      const interruptThread = ThreadId.make("thread-work-mode-interrupt");
      yield* insertThread(interruptThread);
      yield* pendingDelivery(interruptThread);
      yield* repository.insert({
        ...base(interruptThread),
        obligationId: `${interruptThread}:supervisor`,
        sourceTurnId: TurnId.make("turn-running"),
        kind: "agent-continuation",
        state: "executing",
        attempt: 1,
        claimedAt: now,
        leaseExpiresAt: later,
      });
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: interruptThread,
          updatedAt: later,
          blockedReason: "thread.turn-interrupt-requested",
          mode: "turn-interrupt",
        }),
        1,
      );
      assert.strictEqual(yield* stateOf(`${interruptThread}:user-delivery`), "pending");
      assert.strictEqual(yield* stateOf(`${interruptThread}:supervisor`), "cancelled");

      // Stop must not lose a queued user message the scheduler had already
      // claimed to supervise the blocking turn (marked as queued behind it):
      // it goes back to pending with its attempt intact. It is the thread's
      // only active row — that is exactly how it got claimed — so nothing is
      // cancelled.
      const claimedDeliveryThread = ThreadId.make("thread-work-mode-interrupt-claimed-delivery");
      yield* insertThread(claimedDeliveryThread);
      yield* repository.insert({
        ...base(claimedDeliveryThread),
        obligationId: `${claimedDeliveryThread}:queued-delivery`,
        sourceTurnId: TurnId.make("turn-start:queued-message"),
        kind: "active-turn-recovery",
        state: "claimed",
        attempt: 2,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
      });
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: claimedDeliveryThread,
          updatedAt: later,
          blockedReason: "thread.turn-interrupt-requested",
          mode: "turn-interrupt",
        }),
        0,
      );
      const requeued = Option.getOrThrow(
        yield* repository.getById(`${claimedDeliveryThread}:queued-delivery`),
      );
      assert.strictEqual(requeued.state, "pending");
      assert.strictEqual(requeued.attempt, 2);
      assert.isNull(requeued.claimedAt);
      assert.isNull(requeued.leaseExpiresAt);
      assert.isNull(requeued.blockedReason);
      assert.strictEqual(requeued.updatedAt, later);

      // A delivery whose own turn already started is the interrupted work and
      // cancels like any supervisor. What marks it is the turn it started —
      // a projection_turns row keyed by its message — not the absence of a
      // blocked_reason: the marker is best-effort and written on only one of
      // the handler's two branches, so "no marker" also describes a message
      // that never sent at all.
      const startedDeliveryThread = ThreadId.make("thread-work-mode-interrupt-started-delivery");
      yield* insertThread(startedDeliveryThread);
      yield* insertStartedTurn(startedDeliveryThread, "running-message");
      yield* repository.insert({
        ...base(startedDeliveryThread),
        obligationId: `${startedDeliveryThread}:running-delivery`,
        sourceTurnId: TurnId.make("turn-start:running-message"),
        kind: "active-turn-recovery",
        state: "executing",
        attempt: 1,
        claimedAt: now,
        leaseExpiresAt: later,
      });
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: startedDeliveryThread,
          updatedAt: later,
          blockedReason: "thread.turn-interrupt-requested",
          mode: "turn-interrupt",
        }),
        1,
      );
      assert.strictEqual(yield* stateOf(`${startedDeliveryThread}:running-delivery`), "cancelled");

      // Stop is the button a person reaches for when queued messages are not
      // going out, so it must not be the thing that destroys them. Observed
      // 2026-09-07: four messages typed while a turn ran, none ever sent, all
      // four cancelled by one Stop. `thread.turn-interrupt-requested` maps to
      // `user-stop`, and the release path was gated on `turn-interrupt`, so
      // the protection added for exactly this never ran for the real button.
      const stopThread = ThreadId.make("thread-work-mode-user-stop-queue");
      yield* insertThread(stopThread);
      // Only one row may be active per thread (the partial unique index), so
      // the queue behind a turn is two unclaimed messages plus the one the
      // scheduler is working — exactly the shape that was lost.
      for (const [suffix, state] of [
        ["never-claimed", "pending"],
        ["waiting-its-turn", "pending"],
        ["supervising", "executing"],
      ] as const) {
        yield* repository.insert({
          ...base(stopThread),
          obligationId: `${stopThread}:${suffix}`,
          sourceTurnId: TurnId.make(`turn-start:held-user-message:${suffix}`),
          kind: "active-turn-recovery",
          state,
          ...(state === "executing" ? { claimedAt: now, leaseExpiresAt: later } : {}),
        });
      }
      // All three are cancelled as scheduler work — parked, not destroyed.
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: stopThread,
          updatedAt: later,
          blockedReason: "thread.turn-interrupt-requested",
          mode: "user-stop",
        }),
        3,
      );
      // Every message that never left the queue survives, whatever state the
      // scheduler had it in — parked, not pending. `pending` is claimable the
      // instant Stop idles the thread, so releasing here made Stop kill one
      // turn and start the next a second later; the person pressing it saw a
      // model that would not stop (observed 2026-09-07 on 0.1.469).
      for (const suffix of ["never-claimed", "waiting-its-turn", "supervising"] as const) {
        const parked = yield* repository.getById(`${stopThread}:${suffix}`);
        assert.isTrue(Option.isSome(parked));
        if (Option.isNone(parked)) continue;
        assert.strictEqual(parked.value.state, "cancelled");
        assert.strictEqual(parked.value.blockedReason, STOPPED_BEFORE_SEND_REASON);
      }
      // Nothing on the thread is claimable afterwards: that is the whole point.
      const stopSql = yield* SqlClient.SqlClient;
      const claimableAfterStop = yield* stopSql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count"
        FROM thread_work_obligations
        WHERE thread_id = ${stopThread}
          AND state NOT IN ('completed', 'cancelled')
      `;
      assert.strictEqual(
        claimableAfterStop[0]?.count,
        0,
        "Stop left a live obligation behind, so a new turn starts by itself",
      );

      // A queued message that DID reach the provider is the interrupted work
      // itself, and Stop still ends it.
      const stopSentThread = ThreadId.make("thread-work-mode-user-stop-sent");
      yield* insertThread(stopSentThread);
      yield* insertStartedTurn(stopSentThread, "held-user-message:sent");
      yield* repository.insert({
        ...base(stopSentThread),
        obligationId: `${stopSentThread}:already-sent`,
        sourceTurnId: TurnId.make("turn-start:held-user-message:sent"),
        kind: "active-turn-recovery",
        state: "executing",
        attempt: 1,
        claimedAt: now,
        leaseExpiresAt: later,
      });
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: stopSentThread,
          updatedAt: later,
          blockedReason: "thread.turn-interrupt-requested",
          mode: "user-stop",
        }),
        1,
      );
      assert.strictEqual(yield* stateOf(`${stopSentThread}:already-sent`), "cancelled");

      // The marker only ever lands on an executing claim of the same attempt.
      const markerThread = ThreadId.make("thread-work-mode-marker");
      yield* insertThread(markerThread);
      yield* repository.insert({
        ...base(markerThread),
        obligationId: `${markerThread}:executing-delivery`,
        sourceTurnId: TurnId.make("turn-start:marked-message"),
        kind: "active-turn-recovery",
        state: "executing",
        attempt: 1,
        claimedAt: now,
        leaseExpiresAt: later,
      });
      assert.isFalse(
        yield* repository.markExecutingReason({
          obligationId: `${markerThread}:executing-delivery`,
          expectedAttempt: 2,
          blockedReason: ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
          updatedAt: later,
        }),
      );
      assert.isTrue(
        yield* repository.markExecutingReason({
          obligationId: `${markerThread}:executing-delivery`,
          expectedAttempt: 1,
          blockedReason: ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
          updatedAt: later,
        }),
      );
      const marked = Option.getOrThrow(
        yield* repository.getById(`${markerThread}:executing-delivery`),
      );
      assert.strictEqual(marked.state, "executing");
      assert.strictEqual(marked.leaseExpiresAt, later);
      assert.strictEqual(marked.blockedReason, ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON);

      // Stop during provider startup targets the delivery itself. It must not
      // survive and immediately requeue after the user has stopped it.
      const pendingStartThread = ThreadId.make("thread-work-mode-user-stop");
      yield* insertThread(pendingStartThread);
      yield* pendingDelivery(pendingStartThread);
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: pendingStartThread,
          updatedAt: later,
          blockedReason: "thread.turn-interrupt-requested",
          mode: "user-stop",
        }),
        1,
      );
      assert.strictEqual(yield* stateOf(`${pendingStartThread}:user-delivery`), "cancelled");

      // Deleting/settling the thread drops everything, deliveries included.
      const terminalThread = ThreadId.make("thread-work-mode-terminal");
      yield* insertThread(terminalThread);
      yield* pendingDelivery(terminalThread);
      yield* repository.insert({
        ...base(terminalThread),
        obligationId: `${terminalThread}:supervisor`,
        sourceTurnId: TurnId.make("turn-running"),
        kind: "agent-continuation",
        state: "executing",
        attempt: 1,
        claimedAt: now,
        leaseExpiresAt: later,
      });
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: terminalThread,
          updatedAt: later,
          blockedReason: "thread.deleted",
          mode: "thread-terminal",
        }),
        2,
      );
      assert.strictEqual(yield* stateOf(`${terminalThread}:user-delivery`), "cancelled");
      assert.strictEqual(yield* stateOf(`${terminalThread}:supervisor`), "cancelled");
    }),
  );

  it.effect("Stop prevents an unacknowledged steer from requeueing after delivery fails", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      for (const mode of ["user-stop", "thread-terminal", "turn-interrupt"] as const) {
        const threadId = ThreadId.make(`thread-stop-unconfirmed-${mode}`);
        yield* insertThread(threadId);
        const row = {
          threadId,
          kind: "active-turn-recovery" as const,
          state: "completed" as const,
          providerInstanceId,
          attempt: 1,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          createdAt: now,
          updatedAt: now,
        };
        const obligationId = `${threadId}:steering`;
        yield* repository.insert({
          ...row,
          obligationId,
          sourceTurnId: TurnId.make("turn-start:steering"),
          blockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
        });
        yield* repository.insert({
          ...row,
          obligationId: `${threadId}:delivered`,
          sourceTurnId: TurnId.make("turn-start:delivered"),
          blockedReason: null,
        });

        const cancelSteer = mode !== "turn-interrupt";
        assert.strictEqual(
          yield* repository.cancelByThread({
            threadId,
            updatedAt: later,
            blockedReason: "thread.turn-interrupt-requested",
            mode,
          }),
          cancelSteer ? 1 : 0,
        );
        // This is the delivery reactor's fallback after its native request
        // fails. Stop must win this CAS; internal handoffs can still retry.
        assert.strictEqual(
          yield* repository.transition({
            obligationId,
            expectedState: "completed",
            expectedAttempt: 1,
            expectedBlockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
            state: "pending",
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: null,
            updatedAt: later,
          }),
          !cancelSteer,
        );
        assert.strictEqual(
          Option.getOrThrow(yield* repository.getById(`${threadId}:delivered`)).state,
          "completed",
        );
      }
    }),
  );

  it.effect("atomically admits synthetic dispatch before a later real user turn", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const sql = yield* SqlClient.SqlClient;

      const seed = (input: {
        readonly suffix: string;
        readonly laterMessageIds?: ReadonlyArray<string>;
        readonly includeSourceEvent?: boolean;
        readonly kind?: "agent-continuation" | "active-turn-recovery" | "startup-resume";
        readonly pendingMessageId?: string | null;
      }) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread-work-admit-${input.suffix}`);
          const sourceTurnId = TurnId.make(`turn-work-admit-${input.suffix}`);
          const sourceMessageId = `message-work-admit-${input.suffix}`;
          const obligationId = `work-admit-${input.suffix}`;
          yield* insertThread(threadId);
          yield* sql`
            INSERT INTO projection_turns (
              thread_id, turn_id, pending_message_id, assistant_message_id, state,
              requested_at, started_at, completed_at, checkpoint_files_json
            ) VALUES (
              ${threadId}, ${sourceTurnId},
              ${input.pendingMessageId === undefined ? sourceMessageId : input.pendingMessageId},
              ${`assistant-${input.suffix}`},
              'completed', ${now}, ${now}, ${now}, '[]'
            )
          `;
          if (input.includeSourceEvent !== false) {
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, command_id, causation_event_id, correlation_id,
                actor_kind, payload_json, metadata_json
              ) VALUES (
                ${`event-work-admit-source-${input.suffix}`}, 'thread', ${threadId}, 1,
                'thread.turn-start-requested', ${now}, ${`command-source-${input.suffix}`},
                NULL, NULL, 'user',
                ${encodeUnknownJson({ threadId, messageId: sourceMessageId })}, '{}'
              )
            `;
          }
          for (const [index, messageId] of (input.laterMessageIds ?? []).entries()) {
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, command_id, causation_event_id, correlation_id,
                actor_kind, payload_json, metadata_json
              ) VALUES (
                ${`event-work-admit-later-${input.suffix}-${index}`}, 'thread', ${threadId},
                ${index + 2}, 'thread.turn-start-requested', ${later},
                ${`command-later-${input.suffix}-${index}`}, NULL, NULL, 'user',
                ${encodeUnknownJson({ threadId, messageId })}, '{}'
              )
            `;
          }
          yield* repository.insert({
            obligationId,
            threadId,
            sourceTurnId,
            kind: input.kind ?? "agent-continuation",
            state: "executing",
            providerInstanceId,
            attempt: 1,
            nextAttemptAt: null,
            claimedAt: now,
            leaseExpiresAt: later,
            blockedReason: null,
            createdAt: now,
            updatedAt: now,
          });
          return { threadId, sourceTurnId, sourceMessageId, obligationId };
        });

      const admitted = yield* seed({ suffix: "wins" });
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: admitted.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );

      // A user message whose provider turn already started and then failed is
      // re-dispatched by an active-turn-recovery obligation, which the reactor
      // routes through this same admission. Excluded from the kind list it
      // could never be admitted, so the recovery was retired as "a later user
      // turn won" with no later user turn in the stream, and the message was
      // silently unrecoverable (thread 92806586, 2026-08-29).
      const recovery = yield* seed({ suffix: "recovery", kind: "active-turn-recovery" });
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: recovery.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );
      // A turn born from a continuation carries no pending_message_id, so a
      // startup-resume keyed on it resolves its admission source to
      // COALESCE(NULL, NULL). The EXISTS over turn-start events can then never
      // match and the obligation is retired as "a later user turn won" without
      // that guard ever running — every restart mid-turn stranded the thread
      // on "Queued for Claude" (thread 92806586, 2026-08-31). The reactor now
      // passes the synthetic resume message id it just dispatched.
      const orphaned = yield* seed({
        suffix: "orphaned",
        kind: "startup-resume",
        pendingMessageId: null,
      });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: orphaned.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: orphaned.obligationId,
          expectedAttempt: 1,
          sourceMessageId: MessageId.make(orphaned.sourceMessageId),
          updatedAt: later,
        }),
      );

      // The guard itself still applies to it: newer user intent wins.
      const supersededRecovery = yield* seed({
        suffix: "recovery-superseded",
        kind: "active-turn-recovery",
        laterMessageIds: ["message-typed-after"],
      });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: supersededRecovery.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );
      assert.strictEqual(
        Option.getOrThrow(yield* repository.getById(admitted.obligationId)).blockedReason,
        SYNTHETIC_DISPATCH_ADMITTED_REASON,
      );

      // A definitely-undispatched provider retry must revalidate admission.
      // The durable marker keeps a concurrent supersede sweep from mutating
      // the executing owner, but it cannot authorize a second native attempt
      // after newer user intent arrives.
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          'event-work-admit-after-win', 'thread', ${admitted.threadId}, 2,
          'thread.turn-start-requested', ${later}, 'command-after-win',
          NULL, NULL, 'user',
          ${encodeUnknownJson({ threadId: admitted.threadId, messageId: "message-after-win" })}, '{}'
        )
      `;
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: admitted.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: admitted.threadId,
          updatedAt: later,
          blockedReason: "superseded by user turn",
          mode: "user-supersede",
        }),
        0,
      );

      const superseded = yield* seed({
        suffix: "loses",
        laterMessageIds: ["message-real-user-after-source"],
      });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: superseded.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: superseded.threadId,
          updatedAt: later,
          blockedReason: "superseded by user turn",
          mode: "user-supersede",
        }),
        1,
      );

      // Synthetic descendants are part of the same autonomous chain, not new
      // user intent, so they do not block the exact source obligation.
      const syntheticOnly = yield* seed({
        suffix: "synthetic-descendant",
        laterMessageIds: [
          `agent-auto-resume-message:thread-work-admit-synthetic-descendant:next`,
          `startup-auto-resume-message:thread-work-admit-synthetic-descendant:next`,
        ],
      });
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: syntheticOnly.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );

      // A later turn-start that Grok already absorbed as a steer on the
      // source turn is not newer user intent. Refusing it here dispatched the
      // synthetic resume message, then cancelled native send, leaving
      // "Queued for Grok" with no provider turn.
      const absorbedSteer = yield* seed({
        suffix: "absorbed-steer",
        laterMessageIds: ["message-steer-into-source"],
      });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          'event-work-admit-absorbed-steer-delivered', 'thread', ${absorbedSteer.threadId}, 10,
          'thread.activity-appended', ${later}, 'command-absorbed-steer-delivered',
          NULL, NULL, 'system',
          ${encodeUnknownJson({
            threadId: absorbedSteer.threadId,
            activity: {
              kind: "message.delivered",
              payload: { messageId: "message-steer-into-source" },
              turnId: absorbedSteer.sourceTurnId,
            },
          })},
          '{}'
        )
      `;
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: absorbedSteer.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );
      assert.strictEqual(
        Option.getOrThrow(yield* repository.getById(absorbedSteer.obligationId)).blockedReason,
        SYNTHETIC_DISPATCH_ADMITTED_REASON,
      );

      // Steers absorbed into any turn of a reactive lineage (bound Turn 1 ->
      // reactive Turn 2 -> reactive Turn 3) must not block Turn 3's admission,
      // while an intervening bound turn breaks the lineage and rejects it.
      const reactiveSteerThreadId = ThreadId.make("thread-work-admit-reactive-steer");
      const reactiveSourceMsg = MessageId.make("message-work-admit-reactive-source");
      const reactiveTurn1 = TurnId.make("turn-work-admit-reactive-1");
      const reactiveTurn2 = TurnId.make("turn-work-admit-reactive-2");
      const reactiveTurn3 = TurnId.make("turn-work-admit-reactive-3");
      yield* insertThread(reactiveSteerThreadId);
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (
            ${reactiveSteerThreadId}, ${reactiveTurn1}, ${reactiveSourceMsg}, 'a-r1',
            'completed', ${now}, ${now}, ${now}, '[]'
          ),
          (
            ${reactiveSteerThreadId}, ${reactiveTurn2}, NULL, 'a-r2',
            'completed', ${later}, ${later}, ${later}, '[]'
          ),
          (
            ${reactiveSteerThreadId}, ${reactiveTurn3}, NULL, 'a-r3',
            'completed', ${later}, ${later}, ${later}, '[]'
          )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          (
            'evt-reactive-admit-source', 'thread', ${reactiveSteerThreadId}, 1,
            'thread.turn-start-requested', ${now}, 'cmd-r-src', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: reactiveSteerThreadId, messageId: reactiveSourceMsg })}, '{}'
          ),
          (
            'evt-reactive-admit-s1', 'thread', ${reactiveSteerThreadId}, 2,
            'thread.turn-start-requested', ${later}, 'cmd-r-s1', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: reactiveSteerThreadId, messageId: "steer-on-t1" })}, '{}'
          ),
          (
            'evt-reactive-admit-s2', 'thread', ${reactiveSteerThreadId}, 3,
            'thread.turn-start-requested', ${later}, 'cmd-r-s2', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: reactiveSteerThreadId, messageId: "steer-on-t2" })}, '{}'
          ),
          (
            'evt-reactive-admit-s3', 'thread', ${reactiveSteerThreadId}, 4,
            'thread.turn-start-requested', ${later}, 'cmd-r-s3', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: reactiveSteerThreadId, messageId: "steer-on-t3" })}, '{}'
          ),
          (
            'evt-reactive-admit-d1', 'thread', ${reactiveSteerThreadId}, 5,
            'thread.activity-appended', ${later}, 'cmd-r-d1', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: reactiveSteerThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "steer-on-t1" },
                turnId: reactiveTurn1,
              },
            })}, '{}'
          ),
          (
            'evt-reactive-admit-d2', 'thread', ${reactiveSteerThreadId}, 6,
            'thread.activity-appended', ${later}, 'cmd-r-d2', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: reactiveSteerThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "steer-on-t2" },
                turnId: reactiveTurn2,
              },
            })}, '{}'
          ),
          (
            'evt-reactive-admit-d3', 'thread', ${reactiveSteerThreadId}, 7,
            'thread.activity-appended', ${later}, 'cmd-r-d3', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: reactiveSteerThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "steer-on-t3" },
                turnId: reactiveTurn3,
              },
            })}, '{}'
          )
      `;
      yield* repository.insert({
        obligationId: "work-admit-reactive-steer",
        threadId: reactiveSteerThreadId,
        sourceTurnId: reactiveTurn3,
        kind: "agent-continuation",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: "work-admit-reactive-steer",
          expectedAttempt: 1,
          sourceMessageId: reactiveSourceMsg,
          updatedAt: later,
        }),
      );

      const reactiveBrokenThreadId = ThreadId.make("thread-work-admit-reactive-broken");
      const reactiveBrokenSource = MessageId.make("message-work-admit-reactive-broken-source");
      const reactiveBrokenTurn1 = TurnId.make("turn-work-admit-reactive-broken-1");
      const reactiveBrokenIntervening = TurnId.make("turn-work-admit-reactive-broken-x");
      const reactiveBrokenTurn3 = TurnId.make("turn-work-admit-reactive-broken-3");
      yield* insertThread(reactiveBrokenThreadId);
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (
            ${reactiveBrokenThreadId}, ${reactiveBrokenTurn1}, ${reactiveBrokenSource}, 'a-b1',
            'completed', ${now}, ${now}, ${now}, '[]'
          ),
          (
            ${reactiveBrokenThreadId}, ${reactiveBrokenIntervening}, 'message-intervening-bound', 'a-bx',
            'completed', ${later}, ${later}, ${later}, '[]'
          ),
          (
            ${reactiveBrokenThreadId}, ${reactiveBrokenTurn3}, NULL, 'a-b3',
            'completed', ${later}, ${later}, ${later}, '[]'
          )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          (
            'evt-reactive-broken-source', 'thread', ${reactiveBrokenThreadId}, 1,
            'thread.turn-start-requested', ${now}, 'cmd-rb-src', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: reactiveBrokenThreadId, messageId: reactiveBrokenSource })}, '{}'
          ),
          (
            'evt-reactive-broken-steer', 'thread', ${reactiveBrokenThreadId}, 2,
            'thread.turn-start-requested', ${later}, 'cmd-rb-steer', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: reactiveBrokenThreadId, messageId: "steer-broken" })}, '{}'
          ),
          (
            'evt-reactive-broken-delivered', 'thread', ${reactiveBrokenThreadId}, 3,
            'thread.activity-appended', ${later}, 'cmd-rb-delivered', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: reactiveBrokenThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "steer-broken" },
                turnId: reactiveBrokenTurn1,
              },
            })}, '{}'
          )
      `;
      yield* repository.insert({
        obligationId: "work-admit-reactive-broken",
        threadId: reactiveBrokenThreadId,
        sourceTurnId: reactiveBrokenTurn3,
        kind: "agent-continuation",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: "work-admit-reactive-broken",
          expectedAttempt: 1,
          sourceMessageId: reactiveBrokenSource,
          updatedAt: later,
        }),
      );

      // An active-turn-recovery obligation keys source_turn_id as
      // `turn-start:<sourceMessageId>`, not the provider turn id. A follow-up
      // steered into that running turn (or into an unbroken reactive / recovery
      // turn after it) must still count as absorbed so recovery is admitted
      // instead of cancelled as superseded (2026-12-19).
      const activeSteerThreadId = ThreadId.make("thread-work-admit-active-steer");
      const activeSteerSourceMsg = MessageId.make("message-active-steer-source");
      const activeSteerProviderTurn = TurnId.make("turn-provider-active-steer-1");
      const activeSteerReactiveTurn = TurnId.make("turn-provider-active-steer-reactive");
      const activeSteerRecoveryTurn = TurnId.make("turn-provider-active-steer-recovery");
      yield* insertThread(activeSteerThreadId);
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (
            ${activeSteerThreadId}, ${activeSteerProviderTurn}, ${activeSteerSourceMsg}, 'a-as1',
            'error', ${now}, ${now}, ${later}, '[]'
          ),
          (
            ${activeSteerThreadId}, ${activeSteerReactiveTurn}, NULL, 'a-as2',
            'error', ${later}, ${later}, ${later}, '[]'
          ),
          (
            ${activeSteerThreadId}, ${activeSteerRecoveryTurn},
            ${`active-turn-recovery-delivery:${activeSteerThreadId}:${activeSteerSourceMsg}`},
            'a-as3', 'error', ${later}, ${later}, ${later}, '[]'
          )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          (
            'evt-active-steer-source', 'thread', ${activeSteerThreadId}, 1,
            'thread.turn-start-requested', ${now}, 'cmd-as-src', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: activeSteerThreadId, messageId: activeSteerSourceMsg })}, '{}'
          ),
          (
            'evt-active-steer-1', 'thread', ${activeSteerThreadId}, 2,
            'thread.turn-start-requested', ${later}, 'cmd-as-s1', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: activeSteerThreadId, messageId: "steer-into-active-turn" })}, '{}'
          ),
          (
            'evt-active-steer-1-delivered', 'thread', ${activeSteerThreadId}, 3,
            'thread.activity-appended', ${later}, 'cmd-as-d1', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: activeSteerThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "steer-into-active-turn" },
                turnId: activeSteerProviderTurn,
              },
            })}, '{}'
          ),
          (
            'evt-active-steer-2', 'thread', ${activeSteerThreadId}, 4,
            'thread.turn-start-requested', ${later}, 'cmd-as-s2', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: activeSteerThreadId, messageId: "steer-into-reactive-turn" })}, '{}'
          ),
          (
            'evt-active-steer-2-delivered', 'thread', ${activeSteerThreadId}, 5,
            'thread.activity-appended', ${later}, 'cmd-as-d2', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: activeSteerThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "steer-into-reactive-turn" },
                turnId: activeSteerReactiveTurn,
              },
            })}, '{}'
          ),
          (
            'evt-active-steer-3', 'thread', ${activeSteerThreadId}, 6,
            'thread.turn-start-requested', ${later}, 'cmd-as-s3', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: activeSteerThreadId, messageId: "steer-into-recovery-turn" })}, '{}'
          ),
          (
            'evt-active-steer-3-delivered', 'thread', ${activeSteerThreadId}, 7,
            'thread.activity-appended', ${later}, 'cmd-as-d3', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: activeSteerThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "steer-into-recovery-turn" },
                turnId: activeSteerRecoveryTurn,
              },
            })}, '{}'
          )
      `;
      yield* repository.insert({
        obligationId: `thread-work:active-turn-recovery:${activeSteerThreadId}:turn-start:${activeSteerSourceMsg}`,
        threadId: activeSteerThreadId,
        sourceTurnId: TurnId.make(`turn-start:${activeSteerSourceMsg}`),
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 2,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:active-turn-recovery:${activeSteerThreadId}:turn-start:${activeSteerSourceMsg}`,
          expectedAttempt: 2,
          sourceMessageId: activeSteerSourceMsg,
          updatedAt: later,
        }),
      );

      // An unabsorbed real user message sent after the active turn still supersedes recovery.
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          'evt-active-steer-real-newer', 'thread', ${activeSteerThreadId}, 8,
          'thread.turn-start-requested', ${later}, 'cmd-as-newer', NULL, NULL, 'user',
          ${encodeUnknownJson({ threadId: activeSteerThreadId, messageId: "real-newer-unabsorbed" })}, '{}'
        )
      `;
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:active-turn-recovery:${activeSteerThreadId}:turn-start:${activeSteerSourceMsg}`,
          expectedAttempt: 2,
          sourceMessageId: activeSteerSourceMsg,
          updatedAt: later,
        }),
      );

      // A follow-up delivered only to an older attempt of the same source
      // message does not exempt a newer attempt of that source message.
      const activeOldAttemptThreadId = ThreadId.make("thread-work-admit-active-old-attempt");
      const activeOldAttemptSourceMsg = MessageId.make("message-active-old-attempt-source");
      const activeOldTurn1 = TurnId.make("turn-provider-active-old-1");
      const activeOldTurn2 = TurnId.make("turn-provider-active-old-2");
      yield* insertThread(activeOldAttemptThreadId);
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (
            ${activeOldAttemptThreadId}, ${activeOldTurn1}, ${activeOldAttemptSourceMsg}, 'a-ao1',
            'error', ${now}, ${now}, ${now}, '[]'
          ),
          (
            ${activeOldAttemptThreadId}, ${activeOldTurn2}, ${activeOldAttemptSourceMsg}, 'a-ao2',
            'error', ${later}, ${later}, ${later}, '[]'
          )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          (
            'evt-active-old-source', 'thread', ${activeOldAttemptThreadId}, 1,
            'thread.turn-start-requested', ${now}, 'cmd-ao-src', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: activeOldAttemptThreadId, messageId: activeOldAttemptSourceMsg })}, '{}'
          ),
          (
            'evt-active-old-steer', 'thread', ${activeOldAttemptThreadId}, 2,
            'thread.turn-start-requested', ${later}, 'cmd-ao-s1', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: activeOldAttemptThreadId, messageId: "steer-on-older-attempt" })}, '{}'
          ),
          (
            'evt-active-old-steer-delivered', 'thread', ${activeOldAttemptThreadId}, 3,
            'thread.activity-appended', ${later}, 'cmd-ao-d1', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: activeOldAttemptThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "steer-on-older-attempt" },
                turnId: activeOldTurn1,
              },
            })}, '{}'
          )
      `;
      yield* repository.insert({
        obligationId: `thread-work:active-turn-recovery:${activeOldAttemptThreadId}:turn-start:${activeOldAttemptSourceMsg}`,
        threadId: activeOldAttemptThreadId,
        sourceTurnId: TurnId.make(`turn-start:${activeOldAttemptSourceMsg}`),
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 2,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:active-turn-recovery:${activeOldAttemptThreadId}:turn-start:${activeOldAttemptSourceMsg}`,
          expectedAttempt: 2,
          sourceMessageId: activeOldAttemptSourceMsg,
          updatedAt: later,
        }),
      );

      // A provider-confirmed automatic recovery continues the original work.
      // Its next retry must not mistake the original turn's steer for a new send.
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          'active-recovered-delivery', ${activeOldAttemptThreadId}, ${activeOldTurn2}, 'info',
          'message.delivered', 'Recovery delivered',
          ${encodeUnknownJson({
            messageId: `active-turn-recovery-delivery:${activeOldAttemptThreadId}:${activeOldAttemptSourceMsg}`,
          })}, ${later}
        )
      `;
      const retryAfterRecovery = repository.tryAdmitSyntheticDispatch({
        obligationId: `thread-work:active-turn-recovery:${activeOldAttemptThreadId}:turn-start:${activeOldAttemptSourceMsg}`,
        expectedAttempt: 2,
        sourceMessageId: activeOldAttemptSourceMsg,
        updatedAt: later,
      });
      assert.isTrue(yield* retryAfterRecovery);
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, actor_kind, payload_json, metadata_json
        ) VALUES (
          'evt-new-after-recovery', 'thread', ${activeOldAttemptThreadId}, 4,
          'thread.turn-start-requested', ${later}, 'cmd-new-after-recovery', 'user',
          ${encodeUnknownJson({ threadId: activeOldAttemptThreadId, messageId: "new-follow-up" })}, '{}'
        )
      `;
      assert.isFalse(yield* retryAfterRecovery);

      // Interrupted builder resumed by startup-auto-resume: human and consultation
      // follow-ups durably delivered into the resumed turn B (or an unbroken synthetic
      // descendant C) must count as absorbed, while unabsorbed or broken-chain
      // follow-ups still block synthetic dispatch.
      const resumedThreadId = ThreadId.make("thread-work-admit-resumed-turn-followups");
      const resumedSourceMsg = MessageId.make("vibe:item-example:1");
      const resumedTurnA = TurnId.make("turn-resumed-a");
      const resumedTurnB = TurnId.make("turn-resumed-b");
      const resumedTurnC = TurnId.make("turn-resumed-c");
      const resumedStartupMsg = MessageId.make(
        `startup-auto-resume-message:${resumedThreadId}:${resumedTurnA}`,
      );
      const resumedAgentMsg = MessageId.make(
        `agent-auto-resume-message:${resumedThreadId}:${resumedTurnB}`,
      );
      yield* insertThread(resumedThreadId);
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id,
          state, requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (
            ${resumedThreadId}, ${resumedTurnA}, ${resumedSourceMsg}, 'a-res-1',
            'interrupted', ${now}, ${now}, ${now}, '[]'
          ),
          (
            ${resumedThreadId}, ${resumedTurnB}, ${resumedStartupMsg}, 'a-res-2',
            'error', ${later}, ${later}, ${later}, '[]'
          ),
          (
            ${resumedThreadId}, ${resumedTurnC}, ${resumedAgentMsg}, 'a-res-3',
            'error', ${later}, ${later}, ${later}, '[]'
          )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          (
            'evt-res-source', 'thread', ${resumedThreadId}, 1,
            'thread.turn-start-requested', ${now}, 'cmd-res-src', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: resumedThreadId, messageId: resumedSourceMsg })}, '{}'
          ),
          (
            'evt-res-human-followup', 'thread', ${resumedThreadId}, 2,
            'thread.turn-start-requested', ${later}, 'cmd-res-human', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: resumedThreadId, messageId: "human-steer-on-resumed-b" })}, '{}'
          ),
          (
            'evt-res-human-delivered', 'thread', ${resumedThreadId}, 3,
            'thread.activity-appended', ${later}, 'cmd-res-human-del', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: resumedThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "human-steer-on-resumed-b" },
                turnId: resumedTurnB,
              },
            })}, '{}'
          ),
          (
            'evt-res-consult-followup', 'thread', ${resumedThreadId}, 4,
            'thread.turn-start-requested', ${later}, 'cmd-res-consult', NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId: resumedThreadId, messageId: "consult-steer-on-resumed-c" })}, '{}'
          ),
          (
            'evt-res-consult-delivered', 'thread', ${resumedThreadId}, 5,
            'thread.activity-appended', ${later}, 'cmd-res-consult-del', NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId: resumedThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "consult-steer-on-resumed-c" },
                turnId: resumedTurnC,
              },
            })}, '{}'
          )
      `;
      yield* repository.insert({
        obligationId: `thread-work:active-turn-recovery:${resumedThreadId}:turn-start:${resumedSourceMsg}`,
        threadId: resumedThreadId,
        sourceTurnId: TurnId.make(`turn-start:${resumedSourceMsg}`),
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:active-turn-recovery:${resumedThreadId}:turn-start:${resumedSourceMsg}`,
          expectedAttempt: 1,
          sourceMessageId: resumedSourceMsg,
          updatedAt: later,
        }),
      );
      // Exact incident shape: startup-resume obligation keyed directly to interrupted
      // turn A must also admit when human/consultation follow-ups were durably delivered
      // to startup-resumed turn B or unbroken synthetic descendant C (row_id > A.row_id).
      yield* repository.cancelByThread({
        threadId: resumedThreadId,
        mode: "thread-terminal",
        updatedAt: later,
        blockedReason: "test reset for startup-resume admission check",
      });
      yield* repository.insert({
        obligationId: `thread-work:startup-resume:${resumedThreadId}:${resumedTurnA}`,
        threadId: resumedThreadId,
        sourceTurnId: resumedTurnA,
        kind: "startup-resume",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isTrue(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:startup-resume:${resumedThreadId}:${resumedTurnA}`,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );

      // A genuinely unabsorbed follow-up after the resumed turn MUST still block admission
      // for both active-turn-recovery and startup-resume obligations.
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, actor_kind, payload_json, metadata_json
        ) VALUES (
          'evt-res-unabsorbed', 'thread', ${resumedThreadId}, 6,
          'thread.turn-start-requested', ${later}, 'cmd-res-unabsorbed', 'user',
          ${encodeUnknownJson({ threadId: resumedThreadId, messageId: "unabsorbed-later-human" })}, '{}'
        )
      `;
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:startup-resume:${resumedThreadId}:${resumedTurnA}`,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );
      yield* repository.cancelByThread({
        threadId: resumedThreadId,
        mode: "thread-terminal",
        updatedAt: later,
        blockedReason: "test reset for active-turn-recovery negative check",
      });
      yield* repository.insert({
        obligationId: `thread-work:active-turn-recovery:${resumedThreadId}:turn-start:${resumedSourceMsg}:recheck`,
        threadId: resumedThreadId,
        sourceTurnId: TurnId.make(`turn-start:${resumedSourceMsg}`),
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:active-turn-recovery:${resumedThreadId}:turn-start:${resumedSourceMsg}:recheck`,
          expectedAttempt: 1,
          sourceMessageId: resumedSourceMsg,
          updatedAt: later,
        }),
      );

      // Negative control: an intervening distinct non-synthetic user turn breaks the
      // chain, so a follow-up delivered after that turn does not count as absorbed.
      const brokenChainThreadId = ThreadId.make("thread-work-admit-broken-chain");
      const brokenSourceMsg = MessageId.make("vibe:item-broken:1");
      const brokenTurnA = TurnId.make("turn-broken-a");
      const brokenTurnUser = TurnId.make("turn-broken-user");
      const brokenTurnB = TurnId.make("turn-broken-b");
      yield* insertThread(brokenChainThreadId);
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id,
          state, requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (${brokenChainThreadId}, ${brokenTurnA}, ${brokenSourceMsg}, 'a-br-1', 'interrupted', ${now}, ${now}, ${now}, '[]'),
          (${brokenChainThreadId}, ${brokenTurnUser}, 'distinct-user-turn', 'a-br-u', 'completed', ${later}, ${later}, ${later}, '[]'),
          (${brokenChainThreadId}, ${brokenTurnB}, ${`startup-auto-resume-message:${brokenChainThreadId}:${brokenTurnA}`}, 'a-br-2', 'error', ${later}, ${later}, ${later}, '[]')
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, actor_kind, payload_json, metadata_json
        ) VALUES
          ('evt-br-src', 'thread', ${brokenChainThreadId}, 1, 'thread.turn-start-requested', ${now}, 'cmd-br-1', 'user',
            ${encodeUnknownJson({ threadId: brokenChainThreadId, messageId: brokenSourceMsg })}, '{}'),
          ('evt-br-fu', 'thread', ${brokenChainThreadId}, 2, 'thread.turn-start-requested', ${later}, 'cmd-br-2', 'user',
            ${encodeUnknownJson({ threadId: brokenChainThreadId, messageId: "fu-after-break" })}, '{}'),
          ('evt-br-del', 'thread', ${brokenChainThreadId}, 3, 'thread.activity-appended', ${later}, 'cmd-br-3', 'system',
            ${encodeUnknownJson({
              threadId: brokenChainThreadId,
              activity: {
                kind: "message.delivered",
                payload: { messageId: "fu-after-break" },
                turnId: brokenTurnB,
              },
            })}, '{}')
      `;
      yield* repository.insert({
        obligationId: `thread-work:active-turn-recovery:${brokenChainThreadId}:turn-start:${brokenSourceMsg}`,
        threadId: brokenChainThreadId,
        sourceTurnId: TurnId.make(`turn-start:${brokenSourceMsg}`),
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:active-turn-recovery:${brokenChainThreadId}:turn-start:${brokenSourceMsg}`,
          expectedAttempt: 1,
          sourceMessageId: brokenSourceMsg,
          updatedAt: later,
        }),
      );
      yield* repository.cancelByThread({
        threadId: brokenChainThreadId,
        mode: "thread-terminal",
        updatedAt: later,
        blockedReason: "test reset for broken-chain startup-resume check",
      });
      yield* repository.insert({
        obligationId: `thread-work:startup-resume:${brokenChainThreadId}:${brokenTurnA}`,
        threadId: brokenChainThreadId,
        sourceTurnId: brokenTurnA,
        kind: "startup-resume",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: `thread-work:startup-resume:${brokenChainThreadId}:${brokenTurnA}`,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );

      const missingSource = yield* seed({ suffix: "missing-source", includeSourceEvent: false });
      assert.isFalse(
        yield* repository.tryAdmitSyntheticDispatch({
          obligationId: missingSource.obligationId,
          expectedAttempt: 1,
          updatedAt: later,
        }),
      );
      assert.strictEqual(
        yield* repository.cancelByThread({
          threadId: missingSource.threadId,
          updatedAt: later,
          blockedReason: "superseded by user turn",
          mode: "user-supersede",
        }),
        1,
      );
    }),
  );

  it.effect("terminal owners consume only their exact queued placeholders", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-work-terminal-placeholder-cleanup");
      yield* insertThread(threadId);

      const insertPending = (messageId: string, offset: number) => sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES (
          ${threadId}, NULL, ${messageId}, NULL, 'pending',
          ${`2026-08-24T20:00:0${offset}.000Z`}, NULL, NULL, '[]'
        )
      `;
      const base = {
        threadId,
        providerInstanceId,
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      } as const;

      const activeMessageId = "message-terminal-active";
      const startupSourceTurnId = TurnId.make("turn-terminal-startup");
      const startupMessageId =
        `startup-auto-resume-message:${threadId}:${startupSourceTurnId}` as const;
      const agentSourceTurnId = TurnId.make("turn-terminal-agent");
      const agentMessageId = `agent-auto-resume-message:${threadId}:${agentSourceTurnId}` as const;
      const unconfirmedMessageId = "message-unconfirmed-steer";

      yield* Effect.all(
        [
          insertPending(activeMessageId, 1),
          insertPending(startupMessageId, 2),
          insertPending(agentMessageId, 3),
          insertPending(unconfirmedMessageId, 4),
        ],
        { concurrency: 1, discard: true },
      );
      yield* repository.insert({
        ...base,
        obligationId: "terminal-active-owner",
        sourceTurnId: TurnId.make(`turn-start:${activeMessageId}`),
        kind: "active-turn-recovery",
        state: "pending",
      });
      yield* repository.insert({
        ...base,
        obligationId: "terminal-startup-owner",
        sourceTurnId: startupSourceTurnId,
        kind: "startup-resume",
        state: "pending",
      });
      yield* repository.insert({
        ...base,
        obligationId: "terminal-agent-owner",
        sourceTurnId: agentSourceTurnId,
        kind: "agent-continuation",
        state: "pending",
      });
      yield* repository.insert({
        ...base,
        obligationId: "unconfirmed-steer-owner",
        sourceTurnId: TurnId.make(`turn-start:${unconfirmedMessageId}`),
        kind: "active-turn-recovery",
        state: "pending",
      });

      assert.isTrue(
        yield* repository.transition({
          obligationId: "terminal-active-owner",
          expectedState: "pending",
          expectedAttempt: 0,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: later,
        }),
      );
      assert.isTrue(
        yield* repository.transition({
          obligationId: "terminal-startup-owner",
          expectedState: "pending",
          expectedAttempt: 0,
          state: "cancelled",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: "stopped",
          updatedAt: later,
        }),
      );
      assert.isTrue(
        yield* repository.transition({
          obligationId: "terminal-agent-owner",
          expectedState: "pending",
          expectedAttempt: 0,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: later,
        }),
      );
      assert.isTrue(
        yield* repository.transition({
          obligationId: "unconfirmed-steer-owner",
          expectedState: "pending",
          expectedAttempt: 0,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
          updatedAt: later,
        }),
      );

      let pending = yield* sql<{ readonly messageId: string }>`
        SELECT pending_message_id AS "messageId"
        FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id IS NULL AND state = 'pending'
      `;
      assert.deepEqual(pending, [{ messageId: unconfirmedMessageId }]);

      assert.isTrue(
        yield* repository.transition({
          obligationId: "unconfirmed-steer-owner",
          expectedState: "completed",
          expectedAttempt: 0,
          expectedBlockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: later,
        }),
      );
      pending = yield* sql<{ readonly messageId: string }>`
        SELECT pending_message_id AS "messageId"
        FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id IS NULL AND state = 'pending'
      `;
      assert.deepEqual(pending, []);

      // A provider-send failure racing the durable receipt/finalizer must not
      // resurrect the already accepted delivery.
      assert.isFalse(
        yield* repository.transition({
          obligationId: "unconfirmed-steer-owner",
          expectedState: "completed",
          expectedAttempt: 0,
          expectedBlockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
          state: "pending",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: "stale provider failure",
          updatedAt: later,
        }),
      );
      const finalized = yield* repository.getById("unconfirmed-steer-owner");
      assert.equal(Option.getOrNull(finalized)?.state, "completed");
      assert.equal(Option.getOrNull(finalized)?.blockedReason, null);
    }),
  );

  it.effect("user supersession clears synthetic queue rows but preserves user delivery", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-work-synthetic-placeholder-cancel");
      yield* insertThread(threadId);
      const activeMessageId = "message-user-delivery";
      const startupSourceTurnId = TurnId.make("turn-startup-cancel");
      const startupMessageId = `startup-auto-resume-message:${threadId}:${startupSourceTurnId}`;
      const agentSourceTurnId = TurnId.make("turn-agent-cancel");
      const agentMessageId = `agent-auto-resume-message:${threadId}:${agentSourceTurnId}`;

      for (const [index, messageId] of [
        activeMessageId,
        startupMessageId,
        agentMessageId,
      ].entries()) {
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            requested_at, started_at, completed_at, checkpoint_files_json
          ) VALUES (
            ${threadId}, NULL, ${messageId}, NULL, 'pending',
            ${`2026-08-24T20:01:0${index}.000Z`}, NULL, NULL, '[]'
          )
        `;
      }
      const insertOwner = (input: {
        readonly obligationId: string;
        readonly sourceTurnId: TurnId;
        readonly kind: "active-turn-recovery" | "startup-resume" | "agent-continuation";
      }) =>
        repository.insert({
          ...input,
          threadId,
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
      yield* insertOwner({
        obligationId: "cancel-user-owner",
        sourceTurnId: TurnId.make(`turn-start:${activeMessageId}`),
        kind: "active-turn-recovery",
      });
      yield* insertOwner({
        obligationId: "cancel-startup-owner",
        sourceTurnId: startupSourceTurnId,
        kind: "startup-resume",
      });
      yield* insertOwner({
        obligationId: "cancel-agent-owner",
        sourceTurnId: agentSourceTurnId,
        kind: "agent-continuation",
      });

      assert.equal(
        yield* repository.cancelByThread({
          threadId,
          updatedAt: later,
          blockedReason: "superseded by user turn",
          mode: "user-supersede",
        }),
        2,
      );
      const pending = yield* sql<{ readonly messageId: string }>`
        SELECT pending_message_id AS "messageId"
        FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id IS NULL AND state = 'pending'
      `;
      assert.deepEqual(pending, [{ messageId: activeMessageId }]);
    }),
  );

  it.effect("summarizes obligation state and age without loading individual rows", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const threadIds = [
        ThreadId.make("thread-work-summary-1"),
        ThreadId.make("thread-work-summary-2"),
      ];
      for (const threadId of threadIds) yield* insertThread(threadId);

      for (const [index, threadId] of threadIds.entries()) {
        yield* repository.insert({
          obligationId: `summary-${index}`,
          threadId,
          sourceTurnId: TurnId.make(`turn-summary-${index}`),
          kind: "provider-retry",
          state: "sleeping",
          providerInstanceId,
          attempt: index,
          nextAttemptAt: later,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: "upstream unavailable",
          createdAt: index === 0 ? now : later,
          updatedAt: index === 0 ? now : later,
        });
      }

      const summary = yield* repository.summarize();
      assert.deepInclude(summary, {
        providerInstanceId,
        kind: "provider-retry",
        state: "sleeping",
        count: 2,
        oldestCreatedAt: now,
        oldestUpdatedAt: now,
      });
      assert.deepEqual(
        (yield* repository.summarizeSchedulable(now)).filter(
          ({ kind }) => kind === "provider-retry",
        ),
        [],
      );
      assert.deepInclude(yield* repository.summarizeSchedulable(later), {
        providerInstanceId,
        kind: "provider-retry",
        count: 2,
        oldestCreatedAt: now,
      });
    }),
  );

  it.effect("recovers expired execution and fences the stale attempt", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-work-expired-execution");
      yield* insertThread(threadId);
      yield* repository.insert({
        obligationId: "expired-execution",
        threadId,
        sourceTurnId: TurnId.make("turn-expired-execution"),
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: "2026-08-04T10:00:00.000Z",
        leaseExpiresAt: "2026-08-04T11:00:00.000Z",
        blockedReason: null,
        createdAt: "2026-08-04T10:00:00.000Z",
        updatedAt: "2026-08-04T10:00:00.000Z",
      });

      const due = yield* repository.listSchedulable({ providerInstanceId, now, limit: 256 });
      assert.isTrue(due.some(({ obligationId }) => obligationId === "expired-execution"));
      const reclaimed = Option.getOrThrow(
        yield* repository.claim({
          obligationId: "expired-execution",
          now,
          leaseExpiresAt: later,
        }),
      );
      assert.strictEqual(reclaimed.attempt, 2);
      assert.isFalse(
        yield* repository.heartbeatClaim({
          obligationId: "expired-execution",
          expectedAttempt: 1,
          leaseExpiresAt: later,
          updatedAt: now,
        }),
      );
      assert.isFalse(
        yield* repository.transition({
          obligationId: "expired-execution",
          expectedState: "claimed",
          expectedAttempt: 1,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: later,
        }),
      );
      assert.isTrue(
        yield* repository.transition({
          obligationId: "expired-execution",
          expectedState: "claimed",
          expectedAttempt: 2,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: later,
        }),
      );
    }),
  );

  it.effect("returns no claim when another logical-active state owns the thread", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const activeStates = [
        "sleeping",
        "blocked-authentication",
        "waiting-approval",
        "waiting-user-input",
      ] as const;

      for (const [index, state] of activeStates.entries()) {
        const threadId = ThreadId.make(`thread-work-blocked-${state}`);
        yield* insertThread(threadId);
        yield* repository.insert({
          obligationId: `active-${state}`,
          threadId,
          sourceTurnId: TurnId.make(`turn-active-${state}`),
          kind: "provider-retry",
          state,
          providerInstanceId,
          attempt: 1,
          nextAttemptAt: state === "sleeping" ? later : null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: state,
          createdAt: now,
          updatedAt: now,
        });
        yield* repository.insert({
          obligationId: `pending-behind-${state}`,
          threadId,
          sourceTurnId: TurnId.make(`turn-pending-${state}`),
          kind: "startup-resume",
          state: "pending",
          providerInstanceId,
          attempt: index,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });
        assert.isTrue(
          Option.isNone(
            yield* repository.claim({
              obligationId: `pending-behind-${state}`,
              now,
              leaseExpiresAt: later,
            }),
          ),
        );
      }
    }),
  );

  it.effect("a sleeping agent loop yields its slot to a queued user message", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const row = (input: {
        readonly threadId: ThreadId;
        readonly obligationId: string;
        readonly sourceTurnId: string;
        readonly kind: "agent-continuation" | "active-turn-recovery" | "provider-retry";
        readonly state: "pending" | "executing" | "sleeping";
      }) => ({
        obligationId: input.obligationId,
        threadId: input.threadId,
        sourceTurnId: TurnId.make(input.sourceTurnId),
        kind: input.kind,
        state: input.state,
        providerInstanceId,
        attempt: input.state === "pending" ? 0 : 1,
        nextAttemptAt: input.state === "sleeping" ? later : null,
        claimedAt: input.state === "executing" ? now : null,
        leaseExpiresAt: input.state === "executing" ? later : null,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      const stateOf = (obligationId: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql`
            SELECT state FROM thread_work_obligations WHERE obligation_id = ${obligationId}
          `;
          return (rows[0] as { readonly state: string }).state;
        });

      // The reported bug. While a background task lives the continuation sleeps
      // in short hops, and `sleeping` holds the thread's one active slot, so a
      // message typed meanwhile was never a candidate and only went out when
      // the user pressed Stop.
      const held = ThreadId.make("thread-yield-held");
      yield* insertThread(held);
      yield* repository.insert(
        row({
          threadId: held,
          obligationId: `${held}:continuation`,
          sourceTurnId: "turn-continuation",
          kind: "agent-continuation",
          state: "sleeping",
        }),
      );
      yield* repository.insert(
        row({
          threadId: held,
          obligationId: `${held}:held`,
          sourceTurnId: "turn-start:held-user-message:first",
          kind: "active-turn-recovery",
          state: "pending",
        }),
      );
      assert.isTrue(
        Option.isNone(
          yield* repository.claim({ obligationId: `${held}:held`, now, leaseExpiresAt: later }),
        ),
      );

      assert.strictEqual(yield* repository.yieldSleepingWorkToQueuedUserMessages(now), 1);
      assert.strictEqual(yield* stateOf(`${held}:continuation`), "pending");

      // The delivery outranks the loop it displaced, so it is the thread's one
      // scheduled candidate and claims cleanly.
      const due = yield* repository.listSchedulable({ providerInstanceId, now, limit: 256 });
      const forThread = due.filter((entry) => entry.threadId === held);
      assert.deepStrictEqual(
        forThread.map((entry) => entry.obligationId),
        [`${held}:held`],
      );
      assert.isTrue(
        Option.isSome(
          yield* repository.claim({ obligationId: `${held}:held`, now, leaseExpiresAt: later }),
        ),
      );

      // A live turn is not demoted: the queued message waits for it to finish,
      // which is the contract the queue panel states.
      const running = ThreadId.make("thread-yield-running");
      yield* insertThread(running);
      yield* repository.insert(
        row({
          threadId: running,
          obligationId: `${running}:continuation`,
          sourceTurnId: "turn-continuation",
          kind: "agent-continuation",
          state: "executing",
        }),
      );
      yield* repository.insert(
        row({
          threadId: running,
          obligationId: `${running}:held`,
          sourceTurnId: "turn-start:held-user-message:first",
          kind: "active-turn-recovery",
          state: "pending",
        }),
      );

      // A sleeping retry keeps its backoff; re-running it early is what
      // hammers a failing provider.
      const retry = ThreadId.make("thread-yield-retry");
      yield* insertThread(retry);
      yield* repository.insert(
        row({
          threadId: retry,
          obligationId: `${retry}:retry`,
          sourceTurnId: "turn-retry",
          kind: "provider-retry",
          state: "sleeping",
        }),
      );
      yield* repository.insert(
        row({
          threadId: retry,
          obligationId: `${retry}:held`,
          sourceTurnId: "turn-start:held-user-message:first",
          kind: "active-turn-recovery",
          state: "pending",
        }),
      );

      // And a sleeping loop with nothing queued behind it stays asleep.
      const quiet = ThreadId.make("thread-yield-quiet");
      yield* insertThread(quiet);
      yield* repository.insert(
        row({
          threadId: quiet,
          obligationId: `${quiet}:continuation`,
          sourceTurnId: "turn-continuation",
          kind: "agent-continuation",
          state: "sleeping",
        }),
      );

      assert.strictEqual(yield* repository.yieldSleepingWorkToQueuedUserMessages(now), 0);
      assert.strictEqual(yield* stateOf(`${running}:continuation`), "executing");
      assert.strictEqual(yield* stateOf(`${retry}:retry`), "sleeping");
      assert.strictEqual(yield* stateOf(`${quiet}:continuation`), "sleeping");
    }),
  );

  it.effect("paginates authentication wakeups and distinguishes key conflicts", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const authProviderInstanceId = ProviderInstanceId.make("codex-auth-page");
      for (let index = 0; index < 3; index += 1) {
        const threadId = ThreadId.make(`thread-work-auth-page-${index}`);
        yield* insertThread(threadId);
        yield* repository.insert({
          obligationId: `auth-page-${index}`,
          threadId,
          sourceTurnId: TurnId.make(`turn-auth-page-${index}`),
          kind: "authentication-resume",
          state: "blocked-authentication",
          providerInstanceId: authProviderInstanceId,
          attempt: 1,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: "credentials expired",
          createdAt: now,
          updatedAt: index < 2 ? now : later,
        });
      }

      const firstPage = yield* repository.listByState({
        providerInstanceId: authProviderInstanceId,
        state: "blocked-authentication",
        afterUpdatedAt: null,
        afterObligationId: null,
        limit: 2,
      });
      assert.strictEqual(firstPage.length, 2);
      const cursor = firstPage[1]!;
      const secondPage = yield* repository.listByState({
        providerInstanceId: authProviderInstanceId,
        state: "blocked-authentication",
        afterUpdatedAt: cursor.updatedAt,
        afterObligationId: cursor.obligationId,
        limit: 2,
      });
      assert.deepStrictEqual(
        secondPage.map(({ obligationId }) => obligationId),
        ["auth-page-2"],
      );

      const primaryKeyCollision = yield* repository
        .insert({
          ...firstPage[0]!,
          threadId: ThreadId.make("different-thread-same-id"),
          sourceTurnId: TurnId.make("different-turn-same-id"),
          state: "pending",
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(primaryKeyCollision));
    }),
  );

  it.effect("atomically hands active work to a deterministic replacement", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-work-handoff");
      const sourceMessageId = "message-work-handoff";
      const sourceTurnId = TurnId.make(`turn-start:${sourceMessageId}`);
      yield* insertThread(threadId);
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES (
          ${threadId}, NULL, ${sourceMessageId}, NULL, 'pending',
          ${now}, NULL, NULL, '[]'
        )
      `;
      yield* repository.insert({
        obligationId: "handoff-current",
        threadId,
        sourceTurnId,
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 3,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });

      const replacement = Option.getOrThrow(
        yield* repository.replaceActive({
          currentObligationId: "handoff-current",
          expectedCurrentState: "executing",
          expectedCurrentAttempt: 3,
          currentTerminalState: "cancelled",
          replacement: {
            obligationId: "handoff-auth-resume",
            threadId,
            sourceTurnId,
            kind: "authentication-resume",
            state: "blocked-authentication",
            providerInstanceId,
            attempt: 3,
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: "credentials expired",
            createdAt: later,
            updatedAt: later,
          },
          updatedAt: later,
        }),
      );

      assert.strictEqual(replacement.state, "blocked-authentication");
      const current = Option.getOrThrow(yield* repository.getById("handoff-current"));
      assert.strictEqual(current.state, "cancelled");
      assert.strictEqual(current.blockedReason, "replaced by authentication-resume");
      const pending = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count"
        FROM projection_turns
        WHERE thread_id = ${threadId} AND pending_message_id = ${sourceMessageId}
      `;
      assert.deepEqual(pending, [{ count: 0 }]);
    }),
  );

  it.effect("rolls back the current transition when replacement promotion conflicts", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-work-handoff-rollback");
      const sourceTurnId = TurnId.make("turn-work-handoff-rollback");
      yield* insertThread(threadId);
      yield* repository.insert({
        obligationId: "rollback-current",
        threadId,
        sourceTurnId,
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 2,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });
      yield* repository.insert({
        obligationId: "rollback-existing-replacement",
        threadId,
        sourceTurnId,
        kind: "authentication-resume",
        state: "completed",
        providerInstanceId,
        attempt: 2,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });

      const result = yield* repository.replaceActive({
        currentObligationId: "rollback-current",
        expectedCurrentState: "executing",
        expectedCurrentAttempt: 2,
        currentTerminalState: "cancelled",
        replacement: {
          obligationId: "rollback-new-id-for-same-key",
          threadId,
          sourceTurnId,
          kind: "authentication-resume",
          state: "blocked-authentication",
          providerInstanceId,
          attempt: 2,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: "credentials expired",
          createdAt: later,
          updatedAt: later,
        },
        updatedAt: later,
      });

      assert.isTrue(Option.isNone(result));
      const current = Option.getOrThrow(yield* repository.getById("rollback-current"));
      assert.strictEqual(current.state, "executing");
      const existingReplacement = Option.getOrThrow(
        yield* repository.getById("rollback-existing-replacement"),
      );
      assert.strictEqual(existingReplacement.state, "completed");
      assert.isTrue(Option.isNone(yield* repository.getById("rollback-new-id-for-same-key")));
    }),
  );

  it.effect("refuses to hand active work to a different thread", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const currentThreadId = ThreadId.make("thread-work-handoff-current-thread");
      const otherThreadId = ThreadId.make("thread-work-handoff-other-thread");
      const sourceTurnId = TurnId.make("turn-work-handoff-thread-mismatch");
      yield* insertThread(currentThreadId);
      yield* insertThread(otherThreadId);
      yield* repository.insert({
        obligationId: "thread-mismatch-current",
        threadId: currentThreadId,
        sourceTurnId,
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: later,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      });

      const result = yield* repository.replaceActive({
        currentObligationId: "thread-mismatch-current",
        expectedCurrentState: "executing",
        expectedCurrentAttempt: 1,
        currentTerminalState: "cancelled",
        replacement: {
          obligationId: "thread-mismatch-replacement",
          threadId: otherThreadId,
          sourceTurnId,
          kind: "authentication-resume",
          state: "blocked-authentication",
          providerInstanceId,
          attempt: 1,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: "credentials expired",
          createdAt: later,
          updatedAt: later,
        },
        updatedAt: later,
      });

      assert.isTrue(Option.isNone(result));
      const current = Option.getOrThrow(yield* repository.getById("thread-mismatch-current"));
      assert.strictEqual(current.state, "executing");
      assert.isTrue(Option.isNone(yield* repository.getById("thread-mismatch-replacement")));
    }),
  );

  it.effect("requeues orphaned claims in bounded restart pages", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const firstThreadId = ThreadId.make("thread-work-recover-first");
      const secondThreadId = ThreadId.make("thread-work-recover-second");
      yield* insertThread(firstThreadId);
      yield* insertThread(secondThreadId);

      for (const [index, threadId, state] of [
        [1, firstThreadId, "claimed"],
        [2, secondThreadId, "executing"],
      ] as const) {
        yield* repository.insert({
          obligationId: `recover-${index}`,
          threadId,
          sourceTurnId: TurnId.make(`recover-turn-${index}`),
          kind: "active-turn-recovery",
          state,
          providerInstanceId,
          attempt: 1,
          nextAttemptAt: null,
          claimedAt: now,
          leaseExpiresAt: later,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });
      }

      let recovered = 0;
      for (let page = 0; page < 32; page += 1) {
        const pageSize = yield* repository.recoverOrphanedClaims({ updatedAt: later, limit: 1 });
        assert.isAtMost(pageSize, 1);
        recovered += pageSize;
        if (pageSize === 0) break;
      }
      // The shared in-memory layer can contain earlier test rows in claimed or
      // executing state. Recovery is intentionally global, so only require
      // that both rows created here were included in bounded pages.
      assert.isAtLeast(recovered, 2);
      assert.strictEqual(
        Option.getOrThrow(yield* repository.getById("recover-1")).state,
        "pending",
      );
      assert.strictEqual(
        Option.getOrThrow(yield* repository.getById("recover-2")).state,
        "pending",
      );
    }),
  );

  it.effect("keeps the projection_threads pending-work columns in sync with the lifecycle", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-work-pending-columns");
      yield* insertThread(threadId);

      const readPendingWork = Effect.gen(function* () {
        const rows = yield* sql<{
          readonly kind: string | null;
          readonly state: string | null;
          readonly since: string | null;
        }>`
          SELECT
            pending_work_kind AS "kind",
            pending_work_state AS "state",
            pending_work_since AS "since"
          FROM projection_threads
          WHERE thread_id = ${threadId}
        `;
        return rows[0];
      });

      const base = {
        threadId,
        providerInstanceId,
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        createdAt: now,
        updatedAt: now,
      } as const;

      yield* repository.insert({
        ...base,
        obligationId: "pw-continuation",
        sourceTurnId: TurnId.make("turn-pw-1"),
        kind: "agent-continuation",
        state: "pending",
      });
      assert.deepStrictEqual(yield* readPendingWork, {
        kind: "agent-continuation",
        state: "pending",
        since: now,
      });

      yield* repository.claim({ obligationId: "pw-continuation", now, leaseExpiresAt: later });
      assert.strictEqual((yield* readPendingWork)?.state, "claimed");

      assert.isTrue(
        yield* repository.transition({
          obligationId: "pw-continuation",
          expectedState: "claimed",
          expectedAttempt: 1,
          state: "executing",
          nextAttemptAt: null,
          claimedAt: now,
          leaseExpiresAt: later,
          blockedReason: null,
          updatedAt: now,
        }),
      );
      assert.strictEqual((yield* readPendingWork)?.state, "executing");

      // A freshly queued successor outranks the executing supervisor: the
      // executing row is already represented by the running turn, while the
      // pending row is what the thread does next.
      yield* repository.insert({
        ...base,
        obligationId: "pw-next",
        sourceTurnId: TurnId.make("turn-pw-2"),
        kind: "agent-continuation",
        state: "pending",
        createdAt: later,
        updatedAt: later,
      });
      assert.deepStrictEqual(yield* readPendingWork, {
        kind: "agent-continuation",
        state: "pending",
        since: later,
      });

      // Retiring the supervisor leaves the successor surfaced.
      assert.isTrue(
        yield* repository.transition({
          obligationId: "pw-continuation",
          expectedState: "executing",
          expectedAttempt: 1,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: later,
        }),
      );
      assert.deepStrictEqual(yield* readPendingWork, {
        kind: "agent-continuation",
        state: "pending",
        since: later,
      });

      // Terminal for the whole thread: the columns clear rather than pointing
      // at cancelled work.
      yield* repository.cancelByThread({
        threadId,
        updatedAt: later,
        blockedReason: "thread settled",
        mode: "thread-terminal",
      });
      assert.deepStrictEqual(yield* readPendingWork, { kind: null, state: null, since: null });
    }),
  );

  // Nothing else reports this transition. A resume that resolves after its
  // thread's last event appends no orchestration event, so shell subscribers
  // never refetch — which is how cancelled work left rows reading
  // "Auto-resuming" for hours (2026-08-11). The signal is that report.
  it.effect("announces the thread when a resolved obligation clears its pending work", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const signal = yield* ThreadPendingWorkSignal;
      const threadId = ThreadId.make("thread-work-pending-signal");
      yield* insertThread(threadId);

      yield* repository.insert({
        obligationId: "signal-resume",
        threadId,
        sourceTurnId: TurnId.make("turn-signal"),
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

      const announced = yield* Stream.runHead(
        signal.changes.pipe(Stream.filter((announced) => announced === threadId)),
      ).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      assert.isTrue(
        yield* repository.transition({
          obligationId: "signal-resume",
          expectedState: "pending",
          expectedAttempt: 0,
          state: "cancelled",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: "agent signed off with AGENT_STOP",
          updatedAt: later,
        }),
      );

      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(announced)), threadId);
    }),
  );

  it.effect(
    "notes a capacity wait on a pending delivery, projects it, and overwrites only recovery notes",
    () =>
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-work-capacity-wait");
        yield* insertThread(threadId);
        const readWaitingFor = Effect.gen(function* () {
          const rows = yield* sql<{ readonly waitingFor: string | null }>`
            SELECT pending_work_waiting_for AS "waitingFor"
            FROM projection_threads
            WHERE thread_id = ${threadId}
          `;
          return rows[0]?.waitingFor ?? null;
        });
        const readReason = (obligationId: string) =>
          repository
            .getById(obligationId)
            .pipe(Effect.map((row) => Option.getOrThrow(row).blockedReason));
        const base = {
          threadId,
          providerInstanceId,
          kind: "active-turn-recovery",
          state: "pending",
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          createdAt: now,
          updatedAt: now,
        } as const;

        yield* repository.insert({
          ...base,
          obligationId: "capacity-task",
          sourceTurnId: TurnId.make("turn-start:vm-task:nightly"),
          blockedReason: null,
        });
        assert.isNull(yield* readWaitingFor);

        assert.isTrue(
          yield* repository.markProviderCapacityWait({
            obligationId: "capacity-task",
            expectedAttempt: 0,
            waiting: true,
          }),
        );
        assert.strictEqual(
          yield* readReason("capacity-task"),
          WAITING_FOR_PROVIDER_CAPACITY_REASON,
        );
        assert.strictEqual(yield* readWaitingFor, PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY);
        // Idempotent: a second note changes nothing and reports so.
        assert.isFalse(
          yield* repository.markProviderCapacityWait({
            obligationId: "capacity-task",
            expectedAttempt: 0,
            waiting: true,
          }),
        );

        // The note goes when the wait is for something else.
        assert.isTrue(
          yield* repository.markProviderCapacityWait({
            obligationId: "capacity-task",
            expectedAttempt: 0,
            waiting: false,
          }),
        );
        assert.isNull(yield* readReason("capacity-task"));
        assert.isNull(yield* readWaitingFor);

        // The claim that admits the delivery clears the note and the projection.
        yield* repository.markProviderCapacityWait({
          obligationId: "capacity-task",
          expectedAttempt: 0,
          waiting: true,
        });
        const claimed = yield* repository.claim({
          obligationId: "capacity-task",
          now: later,
          leaseExpiresAt: later,
        });
        assert.isNull(Option.getOrThrow(claimed).blockedReason);
        assert.isNull(yield* readWaitingFor);

        // Nothing reads these two notes about how a row became pending again, so
        // they give way: an unmarked held task blocks the messages behind it.
        for (const [index, blockedReason] of [
          "recovered after scheduler restart",
          "runtime lease busy",
        ].entries()) {
          yield* repository.insert({
            ...base,
            threadId: ThreadId.make(`thread-work-capacity-note-${index}`),
            obligationId: `capacity-note-${index}`,
            sourceTurnId: TurnId.make("turn-start:vm-task:hourly"),
            blockedReason,
          });
          assert.isTrue(
            yield* repository.markProviderCapacityWait({
              obligationId: `capacity-note-${index}`,
              expectedAttempt: 0,
              waiting: true,
            }),
          );
          assert.strictEqual(
            yield* readReason(`capacity-note-${index}`),
            WAITING_FOR_PROVIDER_CAPACITY_REASON,
          );
        }

        // Any other reason stays.
        yield* repository.insert({
          ...base,
          threadId: ThreadId.make("thread-work-capacity-other-reason"),
          obligationId: "capacity-other-reason",
          sourceTurnId: TurnId.make("turn-start:vm-task:hourly"),
          blockedReason: "held for another reason",
        });
        for (const waiting of [true, false]) {
          assert.isFalse(
            yield* repository.markProviderCapacityWait({
              obligationId: "capacity-other-reason",
              expectedAttempt: 0,
              waiting,
            }),
          );
        }
        assert.strictEqual(yield* readReason("capacity-other-reason"), "held for another reason");
      }),
  );

  /** Pending `active-turn-recovery` work, one second apart in the order given. */
  const insertQueue = (
    threadId: ThreadId,
    provider: ProviderInstanceId,
    rows: ReadonlyArray<Partial<ThreadWorkObligation> & { readonly obligationId: string }>,
  ) =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      yield* Effect.forEach(
        rows,
        (row, index) => {
          const at = `2026-08-04T12:00:${String(index + 1).padStart(2, "0")}.000Z`;
          return repository.insert({
            threadId,
            sourceTurnId: TurnId.make(`turn-start:${row.obligationId}`),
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
            ...row,
          });
        },
        { discard: true },
      );
    });
  const heldForSlot = { blockedReason: WAITING_FOR_PROVIDER_CAPACITY_REASON } as const;

  it.effect("offers the oldest delivery behind work held for a provider slot, and only that", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const cases = [
        {
          name: "unmarked work blocks everything behind it",
          rows: [{ obligationId: "task" }, { obligationId: "typed-1" }],
          offered: ["task"],
        },
        {
          name: "the held task first, then the next message, never the one after",
          rows: [
            { obligationId: "task", ...heldForSlot },
            { obligationId: "typed-1" },
            { obligationId: "typed-2" },
          ],
          offered: ["task", "typed-1"],
        },
        {
          name: "every held task steps aside",
          rows: [
            { obligationId: "task-1", ...heldForSlot },
            { obligationId: "task-2", ...heldForSlot },
            { obligationId: "typed-1" },
          ],
          offered: ["task-1", "typed-1"],
        },
        {
          name: "a message queued before the task keeps its place",
          rows: [
            { obligationId: "typed-1" },
            { obligationId: "task", ...heldForSlot },
            { obligationId: "typed-2" },
          ],
          offered: ["typed-1"],
        },
        {
          name: "automatic continuations stay behind the held task",
          rows: [
            { obligationId: "task", ...heldForSlot },
            { obligationId: "continuation", kind: "agent-continuation" },
          ],
          offered: ["task"],
        },
        {
          name: "another reason still blocks",
          rows: [
            { obligationId: "task", blockedReason: "held for another reason" },
            { obligationId: "typed-1" },
          ],
          offered: ["task"],
        },
        ...(["startup-resume", "authentication-resume"] as const).flatMap((kind) => [
          {
            name: `a texting nudge lets a waiting ${kind} go first`,
            rows: [
              {
                obligationId: "nudge",
                sourceTurnId: TurnId.make("turn-start:texting-enabled:a:1"),
              },
              { obligationId: "resume", kind },
            ],
            offered: ["resume"],
          },
          {
            name: `a texting nudge goes once the ${kind} is over`,
            rows: [
              {
                obligationId: "nudge",
                sourceTurnId: TurnId.make("turn-start:texting-disabled:a:1"),
              },
              { obligationId: "resume", kind, state: "cancelled" as const },
            ],
            offered: ["nudge"],
          },
        ]),
        {
          name: "a person's message does not wait for a resume",
          rows: [{ obligationId: "typed-1" }, { obligationId: "resume", kind: "startup-resume" }],
          offered: ["typed-1"],
        },
        ...(
          [
            { state: "sleeping", nextAttemptAt: later },
            { state: "blocked-authentication" },
            { state: "waiting-approval" },
            { state: "waiting-user-input" },
            { state: "executing", attempt: 1, claimedAt: now, leaseExpiresAt: later },
          ] as const
        ).map((active) => ({
          name: `${active.state} work blocks the whole chat`,
          rows: [
            { obligationId: "active", ...active },
            { obligationId: "task", ...heldForSlot },
            { obligationId: "typed-1" },
          ],
          offered: [],
        })),
      ] satisfies ReadonlyArray<{
        readonly name: string;
        readonly rows: Parameters<typeof insertQueue>[2];
        readonly offered: ReadonlyArray<string>;
      }>;
      for (const [index, { name, rows, offered }] of cases.entries()) {
        const provider = ProviderInstanceId.make(`ranking-${index}`);
        const prefix = `ranking-${index}:`;
        yield* insertQueue(
          ThreadId.make(`thread-ranking-${index}`),
          provider,
          rows.map((row) => ({ ...row, obligationId: `${prefix}${row.obligationId}` })),
        );
        const page = yield* repository.listSchedulable({
          providerInstanceId: provider,
          now,
          limit: 256,
        });
        assert.deepEqual(
          page.map((row) => row.obligationId.slice(prefix.length)),
          [...offered],
          name,
        );
      }
    }),
  );

  it.effect("searches indexes for schedulable work instead of scanning finished rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const repository = yield* ThreadWorkObligationRepository;
      const provider = ProviderInstanceId.make("busy-host");
      // A host with history: thousands of finished rows and a few chats queued.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
        INSERT INTO thread_work_obligations (
          obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
          attempt, created_at, updated_at
        )
        SELECT 'history-' || i, 'history-thread-' || (i % 200), 'turn-start:history-' || i,
          'active-turn-recovery', 'completed', ${provider}, 1, ${now}, ${now}
        FROM n
      `;
      for (let chat = 0; chat < 20; chat += 1) {
        yield* insertQueue(ThreadId.make(`history-thread-${chat}`), provider, [
          { obligationId: `busy-${chat}-task`, ...heldForSlot },
          { obligationId: `busy-${chat}-typed-1` },
          { obligationId: `busy-${chat}-typed-2` },
        ]);
      }
      const input = { providerInstanceId: provider, now, limit: 256 };
      const page = yield* repository.listSchedulable(input);
      assert.lengthOf(page, 40);
      assert.isFalse(page.some((row) => row.obligationId.endsWith("typed-2")));

      const plan = (yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN ${schedulableWorkQuery(sql, input)}
      `).map((row) => row.detail);
      const reads = plan.filter((detail) => /\b(candidate|active)\b/.test(detail));
      assert.isTrue(
        reads.some((detail) =>
          /SEARCH candidate USING INDEX \S+ \(provider_instance_id=\? AND state=\?/.test(detail),
        ),
        plan.join("\n"),
      );
      assert.isTrue(
        reads.some((detail) => /SEARCH active USING .*INDEX/.test(detail)),
        plan.join("\n"),
      );
      assert.isFalse(
        plan.some((detail) => /SCAN (candidate|active)/.test(detail)),
        plan.join("\n"),
      );
    }),
  );

  it.effect("does not count a held task as an earlier message a steer has to wait for", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-steer-past-held-task");
      yield* insertQueue(threadId, providerInstanceId, [
        { obligationId: "steer-held-task", ...heldForSlot },
        { obligationId: "steer-unmarked" },
        { obligationId: "steer-other-reason", blockedReason: "held for another reason" },
      ]);
      const earlier = yield* repository.listPendingUserDeliveriesBefore!({
        threadId,
        beforeCreatedAt: later,
        excludeSourceTurnId: TurnId.make("turn-start:steering"),
      });
      assert.deepEqual(
        earlier.map((row) => row.obligationId),
        ["steer-unmarked", "steer-other-reason"],
      );
    }),
  );

  it.effect("reports a held task only while nothing else in the chat is on its way", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-held-task-projection");
      yield* insertThread(threadId);
      const reported = sql<{
        readonly state: string | null;
        readonly since: string | null;
        readonly waitingFor: string | null;
      }>`
        SELECT pending_work_state AS "state", pending_work_since AS "since",
          pending_work_waiting_for AS "waitingFor"
        FROM projection_threads WHERE thread_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]!));
      const waitingTask = {
        state: "pending",
        since: "2026-08-04T12:00:01.000Z",
        waitingFor: PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
      };
      yield* insertQueue(threadId, providerInstanceId, [
        { obligationId: "projected-task", ...heldForSlot },
      ]);
      assert.deepEqual(yield* reported, waitingTask);

      // Queued, then running: the typed message is what happens next.
      const typedSince = "2026-08-04T12:00:09.000Z";
      yield* insertQueue(threadId, providerInstanceId, [
        { obligationId: "projected-typed", createdAt: typedSince, updatedAt: typedSince },
      ]);
      assert.deepEqual(yield* reported, { state: "pending", since: typedSince, waitingFor: null });
      yield* repository.claim({
        obligationId: "projected-typed",
        now: later,
        leaseExpiresAt: "2026-08-04T12:02:00.000Z",
      });
      assert.deepEqual(yield* reported, { state: "claimed", since: typedSince, waitingFor: null });

      // Its turn is over and the task still waits.
      yield* repository.transition({
        obligationId: "projected-typed",
        expectedState: "claimed",
        expectedAttempt: 1,
        state: "completed",
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        updatedAt: later,
      });
      assert.deepEqual(yield* reported, waitingTask);
    }),
  );

  const readProjectedWork = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{
        readonly kind: string | null;
        readonly state: string | null;
        readonly waitingFor: string | null;
        readonly slotWaitJson: string | null;
      }>`
        SELECT pending_work_kind AS "kind", pending_work_state AS "state",
          pending_work_waiting_for AS "waitingFor",
          pending_work_slot_wait_json AS "slotWaitJson"
        FROM projection_threads WHERE thread_id = ${threadId}
      `;
      return rows[0]!;
    });

  it.effect("projects which limit holds a task and drops it with the mark", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-slot-wait-detail");
      yield* insertThread(threadId);
      yield* insertQueue(threadId, providerInstanceId, [{ obligationId: "detail-task" }]);
      const note = (waiting: boolean, slotWaitJson: string | null) =>
        repository.markProviderCapacityWait({
          obligationId: "detail-task",
          expectedAttempt: 0,
          waiting,
          slotWaitJson,
        });
      const projected = readProjectedWork(threadId).pipe(
        Effect.map(({ waitingFor, slotWaitJson }) => ({ waitingFor, slotWaitJson })),
      );
      const waitingFor = PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY;

      assert.isTrue(yield* note(true, '{"holders":1}'));
      assert.deepEqual(yield* projected, { waitingFor, slotWaitJson: '{"holders":1}' });
      // Only a different detail is a change.
      assert.isFalse(yield* note(true, '{"holders":1}'));
      assert.isTrue(yield* note(true, '{"holders":2}'));
      assert.deepEqual(yield* projected, { waitingFor, slotWaitJson: '{"holders":2}' });

      // Another account has limits of its own.
      const nextProviderInstanceId = ProviderInstanceId.make("codex-work");
      yield* repository.reconcileProviderSwitch!({
        threadId,
        nextProviderInstanceId,
        updatedAt: later,
      });
      assert.deepEqual(yield* projected, { waitingFor: null, slotWaitJson: null });

      assert.isTrue(yield* note(true, '{"holders":3}'));
      assert.isTrue(yield* note(false, null));
      assert.deepEqual(yield* projected, { waitingFor: null, slotWaitJson: null });

      assert.isTrue(yield* note(true, '{"holders":4}'));
      yield* repository.claim({
        obligationId: "detail-task",
        now: later,
        leaseExpiresAt: "2026-08-04T12:02:00.000Z",
      });
      assert.deepEqual(yield* projected, { waitingFor: null, slotWaitJson: null });
      // Released to pending, it must not wear the old wait.
      yield* repository.recoverOrphanedClaims({ updatedAt: later, limit: 256 });
      assert.deepEqual(yield* projected, { waitingFor: null, slotWaitJson: null });
    }),
  );

  it.effect.each([
    ["a sleeping retry", "provider-retry", "sleeping"],
    ["a sleeping continuation", "agent-continuation", "sleeping"],
    ["a sign-in", "authentication-resume", "blocked-authentication"],
    ["an approval", "agent-continuation", "waiting-approval"],
    ["a question", "agent-continuation", "waiting-user-input"],
    ["a running turn", "agent-continuation", "executing"],
  ] as const)("does not blame the slots while the chat waits for %s", ([, kind, state]) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread-slot-wait-beside-${kind}-${state}`);
      yield* insertThread(threadId);
      yield* insertQueue(threadId, providerInstanceId, [
        { obligationId: `beside-${kind}-${state}-task`, ...heldForSlot },
        {
          obligationId: `beside-${kind}-${state}-work`,
          kind,
          state,
          ...(state === "sleeping" ? { nextAttemptAt: "2099-01-01T00:00:00.000Z" } : {}),
          ...(state === "executing"
            ? { attempt: 1, claimedAt: now, leaseExpiresAt: "2099-01-01T00:00:00.000Z" }
            : {}),
        },
      ]);
      assert.deepEqual(yield* readProjectedWork(threadId), {
        kind,
        state,
        waitingFor: null,
        slotWaitJson: null,
      });
    }),
  );

  it.effect("keeps a held task marked while a message that passed it is being delivered", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const reasonOf = (obligationId: string) =>
        repository
          .getById(obligationId)
          .pipe(Effect.map((row) => Option.getOrThrow(row).blockedReason));
      const executing = {
        state: "executing",
        attempt: 1,
        claimedAt: now,
        leaseExpiresAt: later,
      } as const;

      // The typed message moves the chat to another account as it is accepted.
      const switched = ThreadId.make("thread-held-task-switch");
      yield* insertQueue(switched, providerInstanceId, [
        { obligationId: "switch-task", ...heldForSlot },
        { obligationId: "switch-typed", ...executing },
      ]);
      const nextProviderInstanceId = ProviderInstanceId.make("codex-work");
      yield* repository.reconcileProviderSwitch!({
        threadId: switched,
        nextProviderInstanceId,
        updatedAt: later,
      });
      const task = Option.getOrThrow(yield* repository.getById("switch-task"));
      assert.strictEqual(task.providerInstanceId, nextProviderInstanceId);
      assert.strictEqual(task.blockedReason, WAITING_FOR_PROVIDER_CAPACITY_REASON);

      // The server replaces the turn's session.
      const replaced = ThreadId.make("thread-held-task-replaced");
      yield* insertQueue(replaced, providerInstanceId, [
        { obligationId: "replaced-task", ...heldForSlot },
        { obligationId: "replaced-typed", ...executing },
      ]);
      yield* repository.cancelByThread({
        threadId: replaced,
        updatedAt: later,
        blockedReason: "thread.session-stop-requested",
        mode: "turn-interrupt",
      });
      assert.strictEqual(yield* reasonOf("replaced-task"), WAITING_FOR_PROVIDER_CAPACITY_REASON);
      assert.isNull(yield* reasonOf("replaced-typed"));
    }),
  );

  it.effect(
    "reconcileProviderSwitch cancels stale nudges/retries on the old provider and retargets queued user sends and continuations",
    () =>
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const threadId = ThreadId.make("thread-provider-switch-reconcile");
        yield* insertThread(threadId);
        const codex = ProviderInstanceId.make("codex");
        const antigravity = ProviderInstanceId.make("antigravity");

        yield* repository.insert({
          obligationId: "pending-continuation",
          threadId,
          sourceTurnId: TurnId.make("turn-old-1"),
          kind: "agent-continuation",
          state: "pending",
          providerInstanceId: codex,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });
        yield* repository.insert({
          obligationId: "stale-retry",
          threadId,
          sourceTurnId: TurnId.make("turn-old-retry"),
          kind: "provider-retry",
          state: "sleeping",
          providerInstanceId: codex,
          attempt: 1,
          nextAttemptAt: later,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: "transient error",
          createdAt: now,
          updatedAt: now,
        });
        yield* repository.insert({
          obligationId: "stale-nudge",
          threadId,
          sourceTurnId: TurnId.make("turn-start:response-request-nudge:msg-1"),
          kind: "active-turn-recovery",
          state: "pending",
          providerInstanceId: codex,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });
        yield* repository.insert({
          obligationId: "queued-user-msg",
          threadId,
          sourceTurnId: TurnId.make("turn-start:user-msg-1"),
          kind: "active-turn-recovery",
          state: "pending",
          providerInstanceId: codex,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: WAITING_FOR_PROVIDER_CAPACITY_REASON,
          createdAt: now,
          updatedAt: now,
        });

        const result = yield* repository.reconcileProviderSwitch!({
          threadId,
          nextProviderInstanceId: antigravity,
          updatedAt: later,
        });
        assert.deepEqual(result, { cancelled: 2, retargeted: 2 });

        const retryRow = Option.getOrThrow(yield* repository.getById("stale-retry"));
        assert.strictEqual(retryRow.state, "cancelled");
        const nudge = Option.getOrThrow(yield* repository.getById("stale-nudge"));
        assert.strictEqual(nudge.state, "cancelled");
        const cont = Option.getOrThrow(yield* repository.getById("pending-continuation"));
        assert.strictEqual(cont.state, "pending");
        assert.strictEqual(cont.providerInstanceId, antigravity);
        const userRow = Option.getOrThrow(yield* repository.getById("queued-user-msg"));
        assert.strictEqual(userRow.state, "pending");
        assert.strictEqual(userRow.providerInstanceId, antigravity);
        assert.isNull(userRow.blockedReason);
      }),
  );

  it.effect(
    "lists earlier pending user deliveries for FIFO steering and cancels pending nudges on user supersede",
    () =>
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const threadId = ThreadId.make("thread-fifo-steer-order");
        yield* insertThread(threadId);
        yield* repository.insert({
          obligationId: "nudge-before-user",
          threadId,
          sourceTurnId: TurnId.make("turn-start:response-request-nudge:a1"),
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
        yield* repository.insert({
          obligationId: "user-first",
          threadId,
          sourceTurnId: TurnId.make("turn-start:user-1"),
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

        const earlier = yield* repository.listPendingUserDeliveriesBefore!({
          threadId,
          beforeCreatedAt: later,
          excludeSourceTurnId: TurnId.make("turn-start:user-2"),
        });
        assert.deepEqual(
          earlier.map((row) => row.obligationId),
          ["user-first"],
        );

        yield* repository.cancelByThread({
          threadId,
          updatedAt: later,
          blockedReason: "superseded by user turn",
          mode: "user-supersede",
        });
        assert.strictEqual(
          Option.getOrThrow(yield* repository.getById("nudge-before-user")).state,
          "cancelled",
        );
        assert.strictEqual(
          Option.getOrThrow(yield* repository.getById("user-first")).state,
          "pending",
        );
      }),
  );

  it.effect(
    "admits synthetic dispatch when later-sequenced sends were already consumed by distinct earlier turns",
    () =>
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-admit-out-of-order");
        const earlierTurnId = TurnId.make("turn-admit-ooo-earlier");
        const promotedTurnId = TurnId.make("turn-admit-ooo-promoted");
        const targetTurnId = TurnId.make("turn-admit-ooo-target");
        const earlierMsg = "msg-admit-ooo-earlier";
        const sourceMsg = "msg-admit-ooo-source";
        const steeredLaterMsg = "msg-admit-ooo-steered-earlier";
        const promotedLaterMsg = "msg-admit-ooo-promoted-earlier";
        const obligationId = "work-admit-ooo-startup-resume";

        yield* insertThread(threadId);
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            requested_at, started_at, completed_at, checkpoint_files_json
          ) VALUES
            (${threadId}, ${earlierTurnId}, ${earlierMsg}, NULL, 'incomplete',
             ${now}, ${now}, ${now}, '[]'),
            (${threadId}, ${promotedTurnId}, ${promotedLaterMsg}, NULL, 'completed',
             ${now}, ${now}, ${now}, '[]'),
            (${threadId}, ${targetTurnId}, ${sourceMsg}, NULL, 'incomplete',
             ${now}, ${now}, ${later}, '[]')
        `;
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, causation_event_id, correlation_id,
            actor_kind, payload_json, metadata_json
          ) VALUES
            ('evt-admit-ooo-1', 'thread', ${threadId}, 1, 'thread.turn-start-requested',
             ${now}, 'cmd-admit-ooo-1', NULL, NULL, 'user',
             ${encodeUnknownJson({ threadId, messageId: earlierMsg })}, '{}'),
            ('evt-admit-ooo-2', 'thread', ${threadId}, 2, 'thread.turn-start-requested',
             ${now}, 'cmd-admit-ooo-2', NULL, NULL, 'user',
             ${encodeUnknownJson({ threadId, messageId: sourceMsg })}, '{}'),
            ('evt-admit-ooo-3', 'thread', ${threadId}, 3, 'thread.turn-start-requested',
             ${now}, 'cmd-admit-ooo-3', NULL, NULL, 'user',
             ${encodeUnknownJson({ threadId, messageId: steeredLaterMsg })}, '{}'),
            ('evt-admit-ooo-4', 'thread', ${threadId}, 4, 'thread.turn-start-requested',
             ${now}, 'cmd-admit-ooo-4', NULL, NULL, 'user',
             ${encodeUnknownJson({ threadId, messageId: promotedLaterMsg })}, '{}'),
            ('evt-admit-ooo-5', 'thread', ${threadId}, 5, 'thread.activity-appended',
             ${now}, 'cmd-admit-ooo-5', NULL, NULL, 'provider',
             ${encodeUnknownJson({
               threadId,
               activity: {
                 id: "act-admit-ooo-steered",
                 kind: "message.delivered",
                 turnId: earlierTurnId,
                 payload: { messageId: steeredLaterMsg },
               },
             })}, '{}')
        `;
        yield* repository.insert({
          obligationId,
          threadId,
          sourceTurnId: targetTurnId,
          kind: "startup-resume",
          state: "executing",
          providerInstanceId,
          attempt: 1,
          nextAttemptAt: null,
          claimedAt: now,
          leaseExpiresAt: later,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });

        assert.isTrue(
          yield* repository.tryAdmitSyntheticDispatch({
            obligationId,
            expectedAttempt: 1,
            updatedAt: later,
          }),
        );
      }),
  );

  it.effect(
    "lists undelivered and stopped/removed queued user deliveries for handoff history filtering",
    () =>
      Effect.gen(function* () {
        const repository = yield* ThreadWorkObligationRepository;
        const threadId = ThreadId.make("thread-undelivered-handoff-filter");
        yield* insertThread(threadId);
        yield* repository.insert({
          obligationId: "u-completed",
          threadId,
          sourceTurnId: TurnId.make("turn-start:msg-completed"),
          kind: "active-turn-recovery",
          state: "completed",
          providerInstanceId,
          attempt: 1,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });
        yield* repository.insert({
          obligationId: "u-pending",
          threadId,
          sourceTurnId: TurnId.make("turn-start:msg-pending"),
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
        yield* repository.insert({
          obligationId: "u-stopped",
          threadId,
          sourceTurnId: TurnId.make("turn-start:msg-stopped"),
          kind: "active-turn-recovery",
          state: "cancelled",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: STOPPED_BEFORE_SEND_REASON,
          createdAt: now,
          updatedAt: now,
        });
        yield* repository.insert({
          obligationId: "u-removed",
          threadId,
          sourceTurnId: TurnId.make("turn-start:msg-removed"),
          kind: "active-turn-recovery",
          state: "cancelled",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: QUEUED_MESSAGE_REMOVED_REASON,
          createdAt: now,
          updatedAt: now,
        });

        const undelivered = yield* repository.listUndeliveredUserDeliveries!({ threadId });
        assert.deepEqual(undelivered.map((row) => row.obligationId).sort(), [
          "u-pending",
          "u-removed",
          "u-stopped",
        ]);
      }),
  );

  it.effect("hasWaitingUserDelivery sees only messages that can still be released", () =>
    Effect.gen(function* () {
      const repository = yield* ThreadWorkObligationRepository;
      const expectWaiting = (name: string, row: Partial<ThreadWorkObligation>, expected: boolean) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread-waiting-${name}`);
          yield* insertThread(threadId);
          assert.isFalse(yield* repository.hasWaitingUserDelivery(threadId), name);
          yield* repository.insert({
            obligationId: `waiting-${name}`,
            threadId,
            sourceTurnId: TurnId.make(`turn-start:msg-${name}`),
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
            ...row,
          });
          assert.strictEqual(yield* repository.hasWaitingUserDelivery(threadId), expected, name);
        });
      const asleep = { state: "sleeping", nextAttemptAt: later } as const;
      yield* expectWaiting("pending", {}, true);
      yield* expectWaiting(
        "behind-turn",
        { ...asleep, blockedReason: ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON },
        true,
      );
      yield* expectWaiting("retrying", { ...asleep, blockedReason: "retry later" }, false);
      yield* expectWaiting("no-reason", asleep, false);
      yield* expectWaiting("delivered", { state: "completed" }, false);
      yield* expectWaiting("stopped", { state: "cancelled" }, false);
      yield* expectWaiting("continuation", { kind: "agent-continuation" }, false);
    }),
  );
});
