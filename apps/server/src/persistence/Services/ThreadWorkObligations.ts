import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProviderInstanceId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const ThreadWorkKind = Schema.Literals([
  "agent-continuation",
  "startup-resume",
  "authentication-resume",
  "provider-retry",
  "active-turn-recovery",
]);
export type ThreadWorkKind = typeof ThreadWorkKind.Type;

export const ThreadWorkState = Schema.Literals([
  "pending",
  "claimed",
  "executing",
  "sleeping",
  "blocked-authentication",
  "waiting-approval",
  "waiting-user-input",
  "completed",
  "cancelled",
]);
export type ThreadWorkState = typeof ThreadWorkState.Type;

export const ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON =
  "awaiting durable steer delivery receipt";

export const ACTIVE_TURN_STEER_DELIVERY_UNKNOWN_REASON =
  "steer delivery outcome unknown after restart";

/**
 * A queued message that Stop found undelivered. It is terminal on purpose:
 * `pending` would be re-claimed the instant Stop idles the thread, so the
 * turn the person just killed is replaced by another one a second later and
 * Stop appears not to work at all (observed 2026-09-07 on 0.1.469, which
 * released these rows to `pending`). Every non-terminal state that would
 * survive instead — `sleeping`, `waiting-*` — holds the thread's one active
 * obligation slot and starves everything behind it.
 *
 * So the row ends here and the MESSAGE is what survives: the snapshot reads
 * this reason as "still queued", so it stays in the queue panel, keeps its
 * text and attachments, and goes out when the person asks for it. Stop ends
 * the turn, not the sentence they were writing.
 */
export const STOPPED_BEFORE_SEND_REASON = "queued message stopped before it was sent";

export const QUEUED_MESSAGE_REMOVED_REASON = "queued message removed";

/**
 * Durable admission marker for synthetic prompts that won the race against a
 * later real user turn. A user-supersede sweep may cancel an executing
 * synthetic obligation until this marker is written, but never after it.
 */
export const SYNTHETIC_DISPATCH_ADMITTED_REASON = "native synthetic dispatch admitted";

/**
 * Marker on an executing queued delivery whose message has not been sent
 * because another turn holds the thread. The delivery handler writes it when
 * it starts supervising that blocking turn; a `turn-interrupt` sweep hands
 * rows carrying it back to `pending` instead of cancelling them, because
 * ending the blocking turn does not un-send the message.
 */
export const ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON = "queued behind the active turn";

/**
 * Marker on a `pending` obligation the scheduler cannot admit because its
 * provider (or the whole scheduler) already runs as many turns as it admits at
 * once. Written by the drain when admission refuses the row for capacity and
 * cleared by the claim. Projected as `pendingWork.waitingFor`, so the thread
 * can say what it is waiting for instead of a bare "Queued".
 *
 * It also decides order. Only work the caps apply to ever carries it, so
 * deliveries exempt from the caps may pass a marked row in the same thread:
 * `listSchedulable` offers them, the next turn to start is never bound to the
 * marked row's message, and a steer does not wait for it. Losing the mark while
 * such a delivery is on its way would hand that delivery's turn to the held work.
 */
export const WAITING_FOR_PROVIDER_CAPACITY_REASON = "waiting for provider capacity";

/** Notes how a row became `pending` again; the capacity marker replaces them. */
export const RECOVERED_AFTER_RESTART_REASON = "recovered after scheduler restart";
export const RUNTIME_LEASE_BUSY_REASON = "runtime lease busy";

export const ActiveThreadWorkState = Schema.Literals([
  "claimed",
  "executing",
  "sleeping",
  "blocked-authentication",
  "waiting-approval",
  "waiting-user-input",
]);
export type ActiveThreadWorkState = typeof ActiveThreadWorkState.Type;

export const ThreadWorkObligation = Schema.Struct({
  obligationId: TrimmedNonEmptyString,
  threadId: ThreadId,
  sourceTurnId: TurnId,
  kind: ThreadWorkKind,
  state: ThreadWorkState,
  providerInstanceId: ProviderInstanceId,
  attempt: NonNegativeInt,
  nextAttemptAt: Schema.NullOr(IsoDateTime),
  claimedAt: Schema.NullOr(IsoDateTime),
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  blockedReason: Schema.NullOr(Schema.String),
  /**
   * What the capacity marker waits for, as JSON (`OrchestrationThreadSlotWait`).
   * Only `listSchedulable` reads it, for the scheduler to tell whether it
   * changed, and only `markProviderCapacityWait` writes it. It means nothing on
   * a row without the marker.
   */
  slotWaitJson: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ThreadWorkObligation = typeof ThreadWorkObligation.Type;

export const ThreadWorkObligationSummary = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  kind: ThreadWorkKind,
  state: ThreadWorkState,
  count: NonNegativeInt,
  oldestCreatedAt: IsoDateTime,
  oldestUpdatedAt: IsoDateTime,
});
export type ThreadWorkObligationSummary = typeof ThreadWorkObligationSummary.Type;

export const ThreadWorkQueueSummary = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  kind: ThreadWorkKind,
  count: NonNegativeInt,
  oldestCreatedAt: IsoDateTime,
});
export type ThreadWorkQueueSummary = typeof ThreadWorkQueueSummary.Type;

export const ThreadWorkObligationKey = Schema.Struct({
  threadId: ThreadId,
  sourceTurnId: TurnId,
  kind: ThreadWorkKind,
});
export type ThreadWorkObligationKey = typeof ThreadWorkObligationKey.Type;

export const ListSchedulableThreadWorkInput = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  now: IsoDateTime,
  limit: NonNegativeInt,
});
export type ListSchedulableThreadWorkInput = typeof ListSchedulableThreadWorkInput.Type;

export const ListSchedulableProviderIdsInput = Schema.Struct({
  now: IsoDateTime,
  afterProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  limit: NonNegativeInt,
});
export type ListSchedulableProviderIdsInput = typeof ListSchedulableProviderIdsInput.Type;

export const ClaimThreadWorkInput = Schema.Struct({
  obligationId: TrimmedNonEmptyString,
  now: IsoDateTime,
  leaseExpiresAt: IsoDateTime,
});
export type ClaimThreadWorkInput = typeof ClaimThreadWorkInput.Type;

export const ListThreadWorkByStateInput = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  state: ThreadWorkState,
  afterUpdatedAt: Schema.NullOr(IsoDateTime),
  afterObligationId: Schema.NullOr(TrimmedNonEmptyString),
  limit: NonNegativeInt,
});
export type ListThreadWorkByStateInput = typeof ListThreadWorkByStateInput.Type;

export const TransitionThreadWorkInput = Schema.Struct({
  obligationId: TrimmedNonEmptyString,
  expectedState: ThreadWorkState,
  expectedAttempt: NonNegativeInt,
  expectedBlockedReason: Schema.optional(Schema.NullOr(Schema.String)),
  state: ThreadWorkState,
  nextAttemptAt: Schema.NullOr(IsoDateTime),
  claimedAt: Schema.NullOr(IsoDateTime),
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  blockedReason: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type TransitionThreadWorkInput = typeof TransitionThreadWorkInput.Type;

export const ReplaceActiveThreadWorkInput = Schema.Struct({
  currentObligationId: TrimmedNonEmptyString,
  expectedCurrentState: ActiveThreadWorkState,
  expectedCurrentAttempt: NonNegativeInt,
  currentTerminalState: Schema.Literals(["completed", "cancelled"]),
  replacement: ThreadWorkObligation,
  updatedAt: IsoDateTime,
});
export type ReplaceActiveThreadWorkInput = typeof ReplaceActiveThreadWorkInput.Type;

export const HeartbeatThreadWorkClaimInput = Schema.Struct({
  obligationId: TrimmedNonEmptyString,
  expectedAttempt: NonNegativeInt,
  leaseExpiresAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type HeartbeatThreadWorkClaimInput = typeof HeartbeatThreadWorkClaimInput.Type;

export const MarkExecutingThreadWorkReasonInput = Schema.Struct({
  obligationId: TrimmedNonEmptyString,
  expectedAttempt: NonNegativeInt,
  blockedReason: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type MarkExecutingThreadWorkReasonInput = typeof MarkExecutingThreadWorkReasonInput.Type;

export const MarkProviderCapacityWaitInput = Schema.Struct({
  obligationId: TrimmedNonEmptyString,
  expectedAttempt: NonNegativeInt,
  waiting: Schema.Boolean,
  /** See `ThreadWorkObligation.slotWaitJson`; dropped when `waiting` is false. */
  slotWaitJson: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type MarkProviderCapacityWaitInput = typeof MarkProviderCapacityWaitInput.Type;

export const TryAdmitSyntheticDispatchInput = Schema.Struct({
  obligationId: TrimmedNonEmptyString,
  expectedAttempt: NonNegativeInt,
  sourceMessageId: Schema.optional(MessageId),
  updatedAt: IsoDateTime,
});
export type TryAdmitSyntheticDispatchInput = typeof TryAdmitSyntheticDispatchInput.Type;

export const CancelThreadWorkByThreadInput = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
  blockedReason: Schema.NullOr(Schema.String),
  /** Handoffs preserve the replacement delivery even if it was already claimed. */
  exceptSourceTurnId: Schema.optional(TurnId),
  /** Cancel only while the observed outgoing session is still projected. */
  expectedSession: Schema.optional(
    Schema.Struct({
      updatedAt: IsoDateTime,
      activeTurnId: Schema.NullOr(TurnId),
    }),
  ),
  /**
   * Which rows the sweep may cancel. The policy lives here so no call site can
   * accidentally drop user work with a too-broad sweep.
   *
   * - `thread-terminal` (delete/settle/auth-replacement): cancel everything —
   *   the thread is over or a replacement owner is inserted in the same
   *   transaction.
   * - `turn-interrupt` (internal session stop, provider handoff, an interrupt
   *   with `keepQueuedMessages`): cancel current work but spare
   *   `active-turn-recovery` rows whose message has not started a provider
   *   turn — queued deliveries of real user messages the UI has marked "Sent".
   *   A queued delivery the scheduler had already claimed to supervise the
   *   blocking turn is handed back to `pending` rather than cancelled; either
   *   way they dispatch once the thread is idle.
   * - `user-stop` (explicit Stop at any stage): cancel everything, including
   *   queued deliveries, so nothing restarts until the user sends again.
   * - `user-supersede` (a newer user send): additionally spare `claimed` and
   *   `executing` rows of every kind. Those are live supervisors whose
   *   scheduler fiber holds the thread's runtime lease; cancelling the row
   *   kills their durable heartbeat mid-run, which releases the lease and lets
   *   a queued delivery dispatch into a busy provider session. Sleeping
   *   retries are still superseded: their failure was already surfaced, and
   *   the newer message replaces them.
   */
  mode: Schema.Literals(["thread-terminal", "turn-interrupt", "user-stop", "user-supersede"]),
});
export type CancelThreadWorkByThreadInput = typeof CancelThreadWorkByThreadInput.Type;

export const PruneTerminalThreadWorkInput = Schema.Struct({
  updatedBefore: IsoDateTime,
  limit: NonNegativeInt,
});
export type PruneTerminalThreadWorkInput = typeof PruneTerminalThreadWorkInput.Type;

export const RecoverOrphanedThreadWorkInput = Schema.Struct({
  updatedAt: IsoDateTime,
  limit: NonNegativeInt,
});
export type RecoverOrphanedThreadWorkInput = typeof RecoverOrphanedThreadWorkInput.Type;

export const ReconcileProviderSwitchInput = Schema.Struct({
  threadId: ThreadId,
  nextProviderInstanceId: ProviderInstanceId,
  updatedAt: IsoDateTime,
});
export type ReconcileProviderSwitchInput = typeof ReconcileProviderSwitchInput.Type;

export const ListPendingUserDeliveriesBeforeInput = Schema.Struct({
  threadId: ThreadId,
  beforeCreatedAt: IsoDateTime,
  excludeSourceTurnId: TurnId,
});
export type ListPendingUserDeliveriesBeforeInput = typeof ListPendingUserDeliveriesBeforeInput.Type;

export const ListUndeliveredUserDeliveriesInput = Schema.Struct({
  threadId: ThreadId,
});
export type ListUndeliveredUserDeliveriesInput = typeof ListUndeliveredUserDeliveriesInput.Type;

export interface ThreadWorkObligationRepositoryShape {
  /**
   * Insert once by deterministic id/key. Returns false for a duplicate.
   *
   * With `reviveCancelled`, a row for the same key that ended `cancelled` is
   * reset to `pending` (attempt 0, no lease, no reason) and counts as
   * inserted; live, completed, and explicitly stopped work is left alone. The boot
   * backfill needs this: a thread whose earlier resume of the SAME turn gave
   * up ("Gave up after 11 failed attempts", thread 3112ffe4 2026-09-02
   * 16:27) was killed again by the next relaunch, and the plain insert's
   * conflict no-op meant it never got a resume at all -- the user had to
   * type "Resume" while three sibling threads recovered on their own.
   *
   * `reviveUndeliveredCompleted` also revives a `completed` row (and implies
   * `reviveCancelled`). Only Send now uses it, for a queued message with no
   * delivery receipt: before 0.1.872 a turn the provider started on its own
   * could be bound to that message's slot, and its end retired the delivery
   * without the message ever being sent.
   *
   * `reviveSleeping` wakes a `sleeping` row back to `pending` immediately
   * (clearing `nextAttemptAt` and updating `providerInstanceId`) while leaving
   * `claimed` and `executing` rows untouched. Send now uses it so an explicit
   * user click does not sit behind a retry backoff timer.
   */
  readonly insert: (
    obligation: ThreadWorkObligation,
    options?: {
      readonly reviveCancelled?: boolean;
      readonly reviveUndeliveredCompleted?: boolean;
      readonly reviveSleeping?: boolean;
    },
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  readonly getById: (
    obligationId: string,
  ) => Effect.Effect<Option.Option<ThreadWorkObligation>, ProjectionRepositoryError>;

  readonly getByKey: (
    key: ThreadWorkObligationKey,
  ) => Effect.Effect<Option.Option<ThreadWorkObligation>, ProjectionRepositoryError>;

  /**
   * Return one bounded provider-scoped scheduling page. Sleeping work is only
   * included when due; expired claims are eligible for restart recovery.
   *
   * A thread offers its first piece of work. When its first deliveries carry
   * WAITING_FOR_PROVIDER_CAPACITY_REASON it also offers, later in the page, the
   * first delivery that does not. That second row may only be admitted if the
   * caps do not apply to it.
   */
  readonly listSchedulable: (
    input: ListSchedulableThreadWorkInput,
  ) => Effect.Effect<ReadonlyArray<ThreadWorkObligation>, ProjectionRepositoryError>;

  readonly listSchedulableProviderIds: (
    input: ListSchedulableProviderIdsInput,
  ) => Effect.Effect<ReadonlyArray<ProviderInstanceId>, ProjectionRepositoryError>;

  /**
   * Free a thread's single active slot for a message the person already typed.
   *
   * An agent thread's continuation sleeps in short hops for as long as a
   * background task lives, and `sleeping` counts as active, so a queued user
   * delivery could never be claimed — it waited for a Stop instead. Demoting
   * the sleeper to `pending` hands the slot to the delivery, which outranks it.
   * Returns how many rows yielded.
   */
  readonly yieldSleepingWorkToQueuedUserMessages: (
    now: IsoDateTime,
  ) => Effect.Effect<number, ProjectionRepositoryError>;

  /** Keyset page used by authentication wakeups, recovery, and local metrics. */
  readonly listByState: (
    input: ListThreadWorkByStateInput,
  ) => Effect.Effect<ReadonlyArray<ThreadWorkObligation>, ProjectionRepositoryError>;

  /** Database-side aggregate for bounded local telemetry; never loads obligation rows. */
  readonly summarize: () => Effect.Effect<
    ReadonlyArray<ThreadWorkObligationSummary>,
    ProjectionRepositoryError
  >;

  /** Database-side aggregate of currently due work, grouped by provider and kind. */
  readonly summarizeSchedulable: (
    now: IsoDateTime,
  ) => Effect.Effect<ReadonlyArray<ThreadWorkQueueSummary>, ProjectionRepositoryError>;

  /** Atomically acquire work while preserving the one-active-turn invariant. */
  readonly claim: (
    input: ClaimThreadWorkInput,
  ) => Effect.Effect<Option.Option<ThreadWorkObligation>, ProjectionRepositoryError>;

  /** Compare-and-set lifecycle transition. */
  readonly transition: (
    input: TransitionThreadWorkInput,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  /**
   * Atomically terminalize one active obligation and promote its deterministic
   * replacement. Used when the kind changes (for example, auth pause) without
   * opening a crash gap or violating the one-active-thread index.
   */
  readonly replaceActive: (
    input: ReplaceActiveThreadWorkInput,
  ) => Effect.Effect<Option.Option<ThreadWorkObligation>, ProjectionRepositoryError>;

  readonly heartbeatClaim: (
    input: HeartbeatThreadWorkClaimInput,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  /**
   * Atomically admit an executing synthetic prompt only when no later real
   * user turn exists in the thread event stream. Follow-ups that were already
   * delivered into the source turn (Grok steers) are not later intent. Once
   * admitted, retries in the same claim must revalidate the event stream
   * before a definitely-undispatched provider retry; restart recovery clears
   * the marker.
   */
  readonly tryAdmitSyntheticDispatch: (
    input: TryAdmitSyntheticDispatchInput,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  /**
   * Rewrite the reason on this attempt's executing claim without touching its
   * lease. Leaves durable markers the cancel sweep keys on (see
   * ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON). False when the row is no
   * longer this attempt's executing claim.
   */
  readonly markExecutingReason: (
    input: MarkExecutingThreadWorkReasonInput,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  /**
   * Set (`waiting: true`) or clear the WAITING_FOR_PROVIDER_CAPACITY_REASON
   * marker on this attempt's `pending` row. Setting it replaces no reason or a
   * note about how the row became pending again (RECOVERED_AFTER_RESTART_REASON,
   * RUNTIME_LEASE_BUSY_REASON), never another reason. On a row that already
   * carries it, only a different `slotWaitJson` is a change. `updated_at` stays
   * as it is: the row's state did not change. False when there was nothing to
   * change.
   */
  readonly markProviderCapacityWait: (
    input: MarkProviderCapacityWaitInput,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  readonly cancelByThread: (
    input: CancelThreadWorkByThreadInput,
  ) => Effect.Effect<number, ProjectionRepositoryError>;

  /**
   * Reconcile pending/sleeping obligations when a thread switches providers:
   * cancel stale synthetic/nudge rows bound to the old provider and retarget
   * any undelivered real user messages to the newly selected provider.
   */
  readonly reconcileProviderSwitch?: (
    input: ReconcileProviderSwitchInput,
  ) => Effect.Effect<
    { readonly cancelled: number; readonly retargeted: number },
    ProjectionRepositoryError
  >;

  /**
   * List earlier pending/sleeping user-delivery obligations for a thread before
   * a newer live-steer message so steering cannot overtake earlier queued sends.
   */
  readonly listPendingUserDeliveriesBefore?: (
    input: ListPendingUserDeliveriesBeforeInput,
  ) => Effect.Effect<ReadonlyArray<ThreadWorkObligation>, ProjectionRepositoryError>;

  /**
   * List still-undelivered or stopped/removed queued user-delivery obligations
   * for a thread so handoff digests never leak future or cancelled queued sends
   * into an earlier turn's history.
   */
  readonly listUndeliveredUserDeliveries?: (
    input: ListUndeliveredUserDeliveriesInput,
  ) => Effect.Effect<ReadonlyArray<ThreadWorkObligation>, ProjectionRepositoryError>;

  /**
   * Whether any of the thread's messages still waits to be sent: pending, or
   * asleep behind the running turn. Cheap enough to ask on every session change.
   */
  readonly hasWaitingUserDelivery: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  /** Requeue a bounded page of claims left behind by a previous server process. */
  readonly recoverOrphanedClaims: (
    input: RecoverOrphanedThreadWorkInput,
  ) => Effect.Effect<number, ProjectionRepositoryError>;

  /** Delete a bounded page of terminal metadata after the seven-day window. */
  readonly pruneTerminal: (
    input: PruneTerminalThreadWorkInput,
  ) => Effect.Effect<number, ProjectionRepositoryError>;
}

export class ThreadWorkObligationRepository extends Context.Service<
  ThreadWorkObligationRepository,
  ThreadWorkObligationRepositoryShape
>()("t3/persistence/Services/ThreadWorkObligations/ThreadWorkObligationRepository") {}
