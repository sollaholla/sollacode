import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { increment, threadWorkDuplicateConflictsTotal } from "../../observability/Metrics.ts";
import { toPersistenceSqlError } from "../Errors.ts";
import { refreshProjectionThreadPendingWork } from "../PendingWorkProjection.ts";
import { ThreadPendingWorkSignal } from "../Services/ThreadPendingWorkSignal.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  ThreadWorkObligation,
  ThreadWorkObligationRepository,
  type ThreadWorkObligationRepositoryShape,
} from "../Services/ThreadWorkObligations.ts";
import { ThreadPendingWorkSignalLive } from "./ThreadPendingWorkSignal.ts";
import { makeThreadWorkLifecycleQueries } from "./threadWorkObligations/lifecycleQueries.ts";
import { makeThreadWorkReadAndInsertQueries } from "./threadWorkObligations/readAndInsertQueries.ts";
import { ThreadWorkHandoffConflict } from "./threadWorkObligations/shared.ts";

/** Whether a message someone sent this chat can still be released to the agent. */
export const threadHasWaitingUserDelivery = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly waiting: number }>`
    SELECT EXISTS (
      SELECT 1 FROM thread_work_obligations
      WHERE thread_id = ${threadId}
        AND state IN ('pending', 'sleeping')
        AND kind = 'active-turn-recovery'
        AND (
          state = 'pending'
          OR blocked_reason = ${ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON}
        )
    ) AS "waiting"
  `.pipe(Effect.map((rows) => rows[0]?.waiting === 1));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pendingWorkSignal = yield* ThreadPendingWorkSignal;

  const readAndInsert = makeThreadWorkReadAndInsertQueries(sql);
  const lifecycle = makeThreadWorkLifecycleQueries(sql);

  const mapError = (operation: string) =>
    Effect.mapError(toPersistenceSqlError(`ThreadWorkObligationRepository.${operation}:query`));

  const announcePendingWork = (threadId: string) =>
    pendingWorkSignal.publish(ThreadId.make(threadId));

  // Every mutation that can change which obligation is a thread's "next work"
  // re-derives the denormalized pending-work columns on projection_threads, so
  // shell snapshots and event-driven shell refetches always read current
  // scheduler state. Lease heartbeats and terminal-row pruning are exempt:
  // neither changes the surfaced obligation.
  //
  // The refresh is then announced, because these transitions are the only shell
  // changes with no domain event behind them — see ThreadPendingWorkSignal. The
  // signal is best-effort by design: it carries no data, so a lost one costs a
  // refetch, never correctness, and it must not fail a scheduler mutation.
  const refreshPendingWork = (threadId: string) =>
    refreshProjectionThreadPendingWork(sql, threadId).pipe(
      Effect.mapError(
        toPersistenceSqlError("ThreadWorkObligationRepository.refreshPendingWork:query"),
      ),
      Effect.tap(() => announcePendingWork(threadId)),
    );

  return {
    insert: (obligation, options) =>
      (options?.reviveUndeliveredCompleted === true
        ? options.reviveSleeping === true
          ? readAndInsert.insertOrReviveUndeliveredSleepingRow
          : readAndInsert.insertOrReviveUndeliveredRow
        : options?.reviveSleeping === true
          ? readAndInsert.insertOrReviveSleepingRow
          : options?.reviveCancelled === true
            ? readAndInsert.insertOrReviveRow
            : readAndInsert.insertRow)(obligation).pipe(
        mapError("insert"),
        Effect.map(Option.isSome),
        Effect.tap((inserted) =>
          inserted
            ? refreshPendingWork(obligation.threadId)
            : increment(threadWorkDuplicateConflictsTotal, {
                provider: obligation.providerInstanceId,
                kind: obligation.kind,
              }),
        ),
      ),
    getById: (obligationId) => readAndInsert.getByIdRow({ obligationId }).pipe(mapError("getById")),
    getByKey: (key) => readAndInsert.getByKeyRow(key).pipe(mapError("getByKey")),
    listSchedulable: (input) =>
      readAndInsert.listSchedulableRows(input).pipe(mapError("listSchedulable")),
    listSchedulableProviderIds: (input) =>
      readAndInsert.listSchedulableProviderIdRows(input).pipe(
        mapError("listSchedulableProviderIds"),
        Effect.map((rows) => rows.map(({ providerInstanceId }) => providerInstanceId)),
      ),
    listByState: (input) => readAndInsert.listRowsByState(input).pipe(mapError("listByState")),
    listPendingUserDeliveriesBefore: (input) =>
      readAndInsert
        .listPendingUserDeliveriesBeforeRows(input)
        .pipe(mapError("listPendingUserDeliveriesBefore")),
    listUndeliveredUserDeliveries: (input) =>
      readAndInsert
        .listUndeliveredUserDeliveriesRows(input)
        .pipe(mapError("listUndeliveredUserDeliveries")),
    hasWaitingUserDelivery: (threadId) =>
      threadHasWaitingUserDelivery(sql, threadId).pipe(mapError("hasWaitingUserDelivery")),
    summarize: () => readAndInsert.summarizeRows().pipe(mapError("summarize")),
    summarizeSchedulable: (now) =>
      readAndInsert.summarizeSchedulableRows({ now }).pipe(mapError("summarizeSchedulable")),
    claim: (input) =>
      lifecycle.claimRow(input).pipe(
        mapError("claim"),
        Effect.tap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (claimed) => refreshPendingWork(claimed.threadId),
          }),
        ),
      ),
    transition: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const transitioned = yield* lifecycle.transitionRow(input);
            if (Option.isNone(transitioned)) return transitioned;

            // A terminal delivery owner and a visible pending placeholder may
            // not coexist. The sole exception is the short live-steer claim
            // window: provider acceptance has not yet become a durable receipt.
            if (
              (input.state === "completed" || input.state === "cancelled") &&
              !(
                input.state === "completed" &&
                input.blockedReason === ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON
              )
            ) {
              yield* lifecycle.clearTerminalPendingTurnStart(input.obligationId);
            }
            yield* refreshProjectionThreadPendingWork(sql, transitioned.value.threadId);
            return transitioned;
          }),
        )
        .pipe(
          mapError("transition"),
          Effect.tap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (transitioned) => announcePendingWork(transitioned.threadId),
            }),
          ),
          Effect.map(Option.isSome),
        ),
    replaceActive: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* readAndInsert.getByIdRow({
              obligationId: input.currentObligationId,
            });
            if (
              Option.isNone(current) ||
              current.value.threadId !== input.replacement.threadId ||
              current.value.sourceTurnId !== input.replacement.sourceTurnId ||
              current.value.providerInstanceId !== input.replacement.providerInstanceId ||
              current.value.state !== input.expectedCurrentState ||
              current.value.attempt !== input.expectedCurrentAttempt ||
              input.replacement.state === "completed" ||
              input.replacement.state === "cancelled"
            ) {
              return yield* new ThreadWorkHandoffConflict();
            }

            yield* readAndInsert.insertRow({
              ...input.replacement,
              state: "pending",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
            });

            const currentTransitioned = yield* lifecycle
              .transitionRow({
                obligationId: input.currentObligationId,
                expectedState: input.expectedCurrentState,
                expectedAttempt: input.expectedCurrentAttempt,
                state: input.currentTerminalState,
                nextAttemptAt: null,
                claimedAt: null,
                leaseExpiresAt: null,
                blockedReason: `replaced by ${input.replacement.kind}`,
                updatedAt: input.updatedAt,
              })
              .pipe(Effect.map(Option.isSome));
            if (!currentTransitioned) {
              return yield* new ThreadWorkHandoffConflict();
            }
            yield* lifecycle.clearTerminalPendingTurnStart(input.currentObligationId);

            const pendingReplacement = yield* readAndInsert.getByKeyRow({
              threadId: input.replacement.threadId,
              sourceTurnId: input.replacement.sourceTurnId,
              kind: input.replacement.kind,
            });
            if (Option.isNone(pendingReplacement)) {
              return yield* new ThreadWorkHandoffConflict();
            }

            if (input.replacement.state !== "pending") {
              const promoted = yield* lifecycle
                .transitionRow({
                  obligationId: pendingReplacement.value.obligationId,
                  expectedState: "pending",
                  expectedAttempt: pendingReplacement.value.attempt,
                  state: input.replacement.state,
                  nextAttemptAt: input.replacement.nextAttemptAt,
                  claimedAt: input.replacement.claimedAt,
                  leaseExpiresAt: input.replacement.leaseExpiresAt,
                  blockedReason: input.replacement.blockedReason,
                  updatedAt: input.updatedAt,
                })
                .pipe(Effect.map(Option.isSome));
              if (!promoted) {
                return yield* new ThreadWorkHandoffConflict();
              }
            }

            // The inner statements above are the raw rows, not the wrapped
            // service methods, so refresh once here; a conflict rolls the
            // whole transaction back and leaves the columns untouched.
            yield* refreshProjectionThreadPendingWork(sql, input.replacement.threadId);

            return yield* readAndInsert.getByKeyRow({
              threadId: input.replacement.threadId,
              sourceTurnId: input.replacement.sourceTurnId,
              kind: input.replacement.kind,
            });
          }),
        )
        .pipe(
          Effect.catchTag("ThreadWorkHandoffConflict", () =>
            Effect.succeed(Option.none<ThreadWorkObligation>()),
          ),
          mapError("replaceActive"),
          // The handoff refreshes inside its transaction (see above), so the
          // announcement belongs out here, after it commits — and only when it
          // committed: a conflict rolled everything back and changed nothing.
          Effect.tap((replaced) =>
            Option.isSome(replaced) ? announcePendingWork(input.replacement.threadId) : Effect.void,
          ),
        ),
    heartbeatClaim: (input) =>
      lifecycle
        .heartbeatClaimRow(input)
        .pipe(mapError("heartbeatClaim"), Effect.map(Option.isSome)),
    markExecutingReason: (input) =>
      lifecycle
        .markExecutingReasonRow(input)
        .pipe(mapError("markExecutingReason"), Effect.map(Option.isSome)),
    markProviderCapacityWait: (input) =>
      lifecycle.markProviderCapacityWaitRow(input).pipe(
        mapError("markProviderCapacityWait"),
        Effect.tap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (marked) => refreshPendingWork(marked.threadId),
          }),
        ),
        Effect.map(Option.isSome),
      ),
    tryAdmitSyntheticDispatch: (input) =>
      lifecycle
        .tryAdmitSyntheticDispatchRow(input)
        .pipe(mapError("tryAdmitSyntheticDispatch"), Effect.map(Option.isSome)),
    yieldSleepingWorkToQueuedUserMessages: (now) =>
      lifecycle.yieldSleepingWorkRows({ now }).pipe(
        mapError("yieldSleepingWorkToQueuedUserMessages"),
        Effect.tap((rows) =>
          Effect.forEach(
            Array.from(new Set(rows.map(({ threadId }) => threadId))),
            (threadId) => refreshPendingWork(threadId),
            { concurrency: 1, discard: true },
          ),
        ),
        Effect.map((rows) => rows.length),
      ),
    cancelByThread: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // A person pressing Stop is ending the agent's turn, not
            // un-typing the messages they have not sent yet. `user-stop` was
            // excluded here, so the whole release path was dead for the only
            // button that actually triggers it — the marker added for exactly
            // this in 0.1.372 protected nothing. Terminal modes (delete,
            // settle) still take everything with them.
            const settled =
              input.mode === "turn-interrupt" || input.mode === "user-stop"
                ? yield* lifecycle.settleUndeliveredQueuedDeliveries(input)
                : [];
            // Under `user-stop` those rows were parked terminal, so they are
            // cancelled work and belong with the sweep's: they are counted as
            // cancelled and their pending turn start is cleared, or a launch
            // already staged for the message fires anyway and Stop is undone.
            // Under `turn-interrupt` the same rows went back to `pending` and
            // are the opposite — live work that must keep its launch.
            const parked = input.mode === "user-stop" ? settled : [];
            const rows = [...(yield* lifecycle.cancelRowsByThread(input)), ...parked];
            if (rows.length === 0 && settled.length === 0) {
              return { cancelled: rows, changed: false };
            }
            yield* Effect.forEach(
              rows,
              ({ obligationId }) => lifecycle.clearTerminalPendingTurnStart(obligationId),
              { concurrency: 1, discard: true },
            );
            yield* refreshProjectionThreadPendingWork(sql, input.threadId);
            return { cancelled: rows, changed: true };
          }),
        )
        .pipe(
          mapError("cancelByThread"),
          Effect.tap(({ changed }) =>
            changed ? announcePendingWork(input.threadId) : Effect.void,
          ),
          Effect.map(({ cancelled }) => cancelled.length),
        ),
    reconcileProviderSwitch: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const cancelled = yield* lifecycle.cancelStaleProviderObligations(input);
            const retargeted = yield* lifecycle.retargetQueuedUserDeliveries(input);
            if (cancelled.length === 0 && retargeted.length === 0) {
              return { cancelled: 0, retargeted: 0, changed: false };
            }
            yield* Effect.forEach(
              cancelled,
              ({ obligationId }) => lifecycle.clearTerminalPendingTurnStart(obligationId),
              { concurrency: 1, discard: true },
            );
            yield* refreshProjectionThreadPendingWork(sql, input.threadId);
            return {
              cancelled: cancelled.length,
              retargeted: retargeted.length,
              changed: true,
            };
          }),
        )
        .pipe(
          mapError("reconcileProviderSwitch"),
          Effect.tap(({ changed }) =>
            changed ? announcePendingWork(input.threadId) : Effect.void,
          ),
          Effect.map(({ cancelled, retargeted }) => ({ cancelled, retargeted })),
        ),
    recoverOrphanedClaims: (input) =>
      lifecycle.recoverOrphanedClaimRows(input).pipe(
        mapError("recoverOrphanedClaims"),
        Effect.tap((rows) =>
          Effect.forEach(new Set(rows.map(({ threadId }) => threadId)), refreshPendingWork, {
            discard: true,
          }),
        ),
        Effect.map((rows) => rows.length),
      ),
    pruneTerminal: (input) =>
      lifecycle.pruneTerminalRows(input).pipe(
        mapError("pruneTerminal"),
        Effect.map((rows) => rows.length),
      ),
  } satisfies ThreadWorkObligationRepositoryShape;
});

// The signal is merged in rather than required: every consumer of this
// repository is, by definition, a producer of the transitions nothing else
// reports, so the two belong together and `subscribeShell` reads the same
// instance from the merged output.
export const ThreadWorkObligationRepositoryLive = Layer.effect(
  ThreadWorkObligationRepository,
  make,
).pipe(Layer.provideMerge(ThreadPendingWorkSignalLive));
