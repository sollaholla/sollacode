import { MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { isStaleApprovalFailureDetail } from "@t3tools/shared/pendingRequests";

import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import {
  activeTurnWorkSourceId,
  recoveryDeliverySourceMessageId,
} from "../../agentModeContinuation.ts";
import { isPersonStop } from "../../turnInterrupts.ts";
import {
  extractActivityRequestId,
  forkedProjectionMessageId,
  forkedProjectionTurnId,
  settledTurnStateForSessionStatus,
  type ProjectionPipelineContext,
  type ProjectorDefinition,
} from "./pipelineContext.ts";

export function makeTurnAndSessionProjectors(ctx: ProjectionPipelineContext) {
  const {
    projectionThreadSessionRepository,
    projectionTurnRepository,
    projectionPendingApprovalRepository,
    threadWorkObligationRepository,
    refreshPendingUserInputSummary,
    getTurnStartCausality,
    completeResumeOwnerForTurn,
  } = ctx;

  const applyThreadSessionsProjection: ProjectorDefinition["apply"] = Effect.fn(
    "applyThreadSessionsProjection",
  )(function* (event, _attachmentSideEffects) {
    if (event.type === "thread.session-stop-requested") {
      const existing = yield* projectionThreadSessionRepository.getByThreadId({
        threadId: event.payload.threadId,
      });
      if (Option.isNone(existing)) {
        return;
      }
      yield* projectionThreadSessionRepository.upsert({
        ...existing.value,
        status: "stopped",
        activeTurnId: null,
        lastError: null,
        failureKind: null,
        updatedAt: event.payload.createdAt,
      });
      return;
    }
    if (event.type !== "thread.session-set") {
      return;
    }
    yield* projectionThreadSessionRepository.upsert({
      threadId: event.payload.threadId,
      status: event.payload.session.status,
      providerName: event.payload.session.providerName,
      providerInstanceId: event.payload.session.providerInstanceId ?? null,
      runtimeMode: event.payload.session.runtimeMode,
      activeTurnId: event.payload.session.activeTurnId,
      lastError: event.payload.session.lastError,
      failureKind: event.payload.session.failureKind ?? null,
      updatedAt: event.payload.session.updatedAt,
    });
  });

  const applyThreadTurnsProjection: ProjectorDefinition["apply"] = Effect.fn(
    "applyThreadTurnsProjection",
  )(function* (event, _attachmentSideEffects) {
    switch (event.type) {
      case "thread.forked": {
        if (event.payload.isSideChat === true) return;
        const sourceRows = yield* projectionTurnRepository.listByThreadId({
          threadId: event.payload.sourceThreadId,
        });
        yield* Effect.forEach(
          sourceRows.filter((turn) => turn.turnId !== null),
          (turn) => {
            if (turn.turnId === null) return Effect.void;
            return projectionTurnRepository.upsertByTurnId({
              ...turn,
              threadId: event.payload.threadId,
              turnId: forkedProjectionTurnId(event.payload.threadId, turn.turnId),
              pendingMessageId:
                turn.pendingMessageId === null
                  ? null
                  : forkedProjectionMessageId(event.payload.threadId, turn.pendingMessageId),
              assistantMessageId:
                turn.assistantMessageId === null
                  ? null
                  : forkedProjectionMessageId(event.payload.threadId, turn.assistantMessageId),
              state:
                turn.state === "running" || turn.state === "pending" ? "incomplete" : turn.state,
            });
          },
          { concurrency: 1 },
        );
        return;
      }

      case "thread.turn-start-requested": {
        yield* projectionTurnRepository.upsertPendingTurnStart({
          threadId: event.payload.threadId,
          messageId: event.payload.messageId,
          sourceProposedPlanThreadId: event.payload.sourceProposedPlan?.threadId ?? null,
          sourceProposedPlanId: event.payload.sourceProposedPlan?.planId ?? null,
          requestedAt: event.payload.createdAt,
        });
        return;
      }

      case "thread.activity-appended": {
        const activity = event.payload.activity;
        if (activity.kind === "queue.message-removed") {
          const id =
            typeof activity.payload === "object" && activity.payload !== null
              ? (activity.payload as { messageId?: unknown }).messageId
              : undefined;
          if (typeof id !== "string") return;
          const owner = yield* threadWorkObligationRepository.getByKey({
            threadId: event.payload.threadId,
            sourceTurnId: activeTurnWorkSourceId(MessageId.make(id)),
            kind: "active-turn-recovery",
          });
          if (Option.isNone(owner)) return;
          const { state, blockedReason } = owner.value;
          // Waiting behind another turn leaves an unsent message in the queue.
          // A cancelled row is relabelled because some cancel reasons can be
          // revived later (a stopped message by Send now, a superseded
          // scheduled prompt by a retry or restart); a removal is final.
          if (
            ["pending", "sleeping", "claimed", "blocked-authentication"].includes(state) ||
            (state === "cancelled" && blockedReason !== QUEUED_MESSAGE_REMOVED_REASON) ||
            (state === "executing" &&
              blockedReason === ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON)
          ) {
            yield* threadWorkObligationRepository.transition({
              obligationId: owner.value.obligationId,
              expectedState: state,
              expectedAttempt: owner.value.attempt,
              expectedBlockedReason: blockedReason,
              state: "cancelled",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: QUEUED_MESSAGE_REMOVED_REASON,
              updatedAt: activity.createdAt,
            });
          }
          return;
        }
        if (activity.kind !== "message.delivered") return;
        const payload = activity.payload;
        const rawMessageId =
          typeof payload === "object" &&
          payload !== null &&
          "messageId" in payload &&
          typeof payload.messageId === "string"
            ? payload.messageId
            : null;
        if (rawMessageId === null) return;

        // A recovered native turn does not emit another turn-start-requested.
        // Bind its delivery receipt to the original durable intent before the
        // running session arrives. Otherwise finalization sees an orphan turn
        // and silently declines to schedule its next Agent continuation.
        const recoveredSource = recoveryDeliverySourceMessageId(
          event.payload.threadId,
          rawMessageId,
        );
        if (recoveredSource !== null && activity.turnId != null) {
          const causality = yield* getTurnStartCausality({
            threadId: event.payload.threadId,
            messageId: recoveredSource,
            turnId: activity.turnId,
          });
          if (causality === null) return;
          const existing = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: activity.turnId,
          });
          if (Option.isSome(existing)) {
            if (existing.value.pendingMessageId === null) {
              yield* projectionTurnRepository.upsertByTurnId({
                ...existing.value,
                pendingMessageId: recoveredSource,
              });
            }
          } else {
            yield* projectionTurnRepository.upsertByTurnId({
              threadId: event.payload.threadId,
              turnId: activity.turnId,
              pendingMessageId: recoveredSource,
              sourceProposedPlanThreadId: null,
              sourceProposedPlanId: null,
              assistantMessageId: null,
              state: "running",
              requestedAt: activity.createdAt,
              startedAt: activity.createdAt,
              completedAt: null,
              checkpointTurnCount: null,
              checkpointRef: null,
              checkpointStatus: null,
              checkpointFiles: [],
            });
            yield* refreshPendingUserInputSummary(event.payload.threadId);
          }
          return;
        }

        const messageId = MessageId.make(rawMessageId);
        const pending = yield* projectionTurnRepository.getPendingTurnStart({
          threadId: event.payload.threadId,
          messageId,
        });

        const obligation = yield* threadWorkObligationRepository.getByKey({
          threadId: event.payload.threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        });
        const confirmsSteer =
          Option.isSome(obligation) &&
          obligation.value.state === "completed" &&
          obligation.value.blockedReason === ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON;
        // A concrete delivery receipt identifies the input more precisely
        // than FIFO. Send now can withdraw its pending placeholder while the
        // provider is accepting it; adopting the next placeholder then binds
        // a different, still-unsent message to this running turn.
        if (
          !confirmsSteer &&
          activity.turnId != null &&
          (Option.isSome(pending) || Option.isSome(obligation))
        ) {
          const existing = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: activity.turnId,
          });
          if (Option.isSome(existing)) {
            // Follow-up/steer receipts may name the same host turn. They
            // never replace its original input, even if recovery could not
            // recover that input and left the host turn unbound.
            return;
          } else {
            const sourceWasStopped =
              Option.isSome(obligation) &&
              (obligation.value.state === "cancelled" || obligation.value.state === "completed");
            yield* projectionTurnRepository.upsertByTurnId({
              threadId: event.payload.threadId,
              turnId: activity.turnId,
              pendingMessageId: messageId,
              sourceProposedPlanThreadId: Option.isSome(pending)
                ? pending.value.sourceProposedPlanThreadId
                : null,
              sourceProposedPlanId: Option.isSome(pending)
                ? pending.value.sourceProposedPlanId
                : null,
              assistantMessageId: null,
              // A late receipt identifies the source, but only a subsequent
              // running-session event can revive work that was already stopped.
              state: sourceWasStopped ? "incomplete" : "running",
              requestedAt: Option.isSome(pending)
                ? pending.value.requestedAt
                : Option.isSome(obligation)
                  ? obligation.value.createdAt
                  : activity.createdAt,
              startedAt: activity.createdAt,
              completedAt: sourceWasStopped ? activity.createdAt : null,
              checkpointTurnCount: null,
              checkpointRef: null,
              checkpointStatus: null,
              checkpointFiles: [],
            });
            yield* refreshPendingUserInputSummary(event.payload.threadId);
          }
          return;
        }
        if (Option.isNone(pending)) return;
        // The same receipt kind is emitted for ordinary turn/start delivery
        // and for a steer into an already-running turn. Only the latter can
        // consume the null-turn placeholder here: a normal start still needs
        // that row so the subsequent session-set(running) can bind it to the
        // concrete provider turn. Older receipts omit the host turn id, so the
        // pre-claim marker — not activity.turnId — is the cross-provider
        // discriminator.
        if (
          Option.isNone(obligation) ||
          obligation.value.state !== "completed" ||
          obligation.value.blockedReason !== ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON
        ) {
          return;
        }
        yield* threadWorkObligationRepository.transition({
          obligationId: obligation.value.obligationId,
          expectedState: "completed",
          expectedAttempt: obligation.value.attempt,
          expectedBlockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: activity.createdAt,
        });
        return;
      }

      case "thread.session-stop-requested": {
        const existingTurns = yield* projectionTurnRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        yield* Effect.forEach(
          existingTurns.filter((turn) => turn.turnId !== null && turn.state === "running"),
          (turn) =>
            turn.turnId === null
              ? Effect.void
              : projectionTurnRepository.upsertByTurnId({
                  ...turn,
                  turnId: turn.turnId,
                  state: "incomplete",
                  completedAt: event.payload.createdAt,
                }),
          { concurrency: 1 },
        );
        return;
      }

      case "thread.session-set": {
        const turnId = event.payload.session.activeTurnId;
        if (turnId === null || event.payload.session.status !== "running") {
          // Leaving the "running" session status is the turn-end signal:
          // settle still-running turns so their duration reflects the whole
          // turn rather than the last assistant message.
          const settledTurnState = settledTurnStateForSessionStatus(event.payload.session.status);
          if (settledTurnState === null) {
            return;
          }
          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(
            existingTurns.filter((turn) => turn.turnId !== null && turn.state === "running"),
            (turn) =>
              Effect.gen(function* () {
                if (turn.turnId === null) return;
                yield* projectionTurnRepository.upsertByTurnId({
                  ...turn,
                  turnId: turn.turnId,
                  state: settledTurnState,
                  // A running turn's completedAt can only hold a mid-turn
                  // placeholder checkpoint timestamp — the session leaving
                  // "running" is the authoritative turn end.
                  completedAt: event.payload.session.updatedAt,
                });
                yield* completeResumeOwnerForTurn({
                  threadId: event.payload.threadId,
                  turnId: turn.turnId,
                  occurredAt: event.occurredAt,
                });
              }),
            { concurrency: 1 },
          );
          return;
        }

        // A new active turn supersedes any still-running turn on the same
        // thread — steering can open a new turn without the provider ever
        // completing the previous one.
        const otherRunningTurns = yield* projectionTurnRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        yield* Effect.forEach(
          otherRunningTurns.filter(
            (turn) => turn.turnId !== null && turn.turnId !== turnId && turn.state === "running",
          ),
          (turn) =>
            Effect.gen(function* () {
              if (turn.turnId === null) return;
              yield* projectionTurnRepository.upsertByTurnId({
                ...turn,
                turnId: turn.turnId,
                state: "completed",
                completedAt: event.payload.session.updatedAt,
              });
              yield* completeResumeOwnerForTurn({
                threadId: event.payload.threadId,
                turnId: turn.turnId,
                occurredAt: event.occurredAt,
              });
            }),
          { concurrency: 1 },
        );

        const existingTurn = yield* projectionTurnRepository.getByTurnId({
          threadId: event.payload.threadId,
          turnId,
        });
        // A repeated session event for a turn that is already bound must not
        // pop the next message in the queue. Only an unbound/new concrete
        // turn adopts the FIFO head; an already-bound turn merely cleans up
        // a duplicate placeholder for its own immutable source message.
        const pendingTurnStart = yield* Effect.gen(function* () {
          // The previous provider can still emit a reactive turn during handoff.
          // It cannot claim a request reserved for the incoming provider.
          const providerInstanceId = event.payload.session.providerInstanceId;
          const pendingInput = {
            threadId: event.payload.threadId,
            ...(providerInstanceId != null ? { providerInstanceId } : {}),
          };
          if (Option.isNone(existingTurn)) {
            return yield* projectionTurnRepository.getOldestPendingTurnStartByThreadId(
              pendingInput,
            );
          }
          if (existingTurn.value.pendingMessageId !== null) {
            return yield* projectionTurnRepository.getPendingTurnStart({
              threadId: event.payload.threadId,
              messageId: existingTurn.value.pendingMessageId,
            });
          }

          const candidate =
            yield* projectionTurnRepository.getOldestPendingTurnStartByThreadId(pendingInput);
          if (Option.isNone(candidate)) return candidate;
          const turnBeganAt = existingTurn.value.startedAt ?? existingTurn.value.requestedAt;
          return candidate.value.requestedAt <= turnBeganAt ? candidate : Option.none();
        });
        if (Option.isSome(existingTurn)) {
          yield* projectionTurnRepository.upsertByTurnId({
            ...existingTurn.value,
            // The provider session is the authoritative liveness signal.
            // A reconnect can briefly project ready or stopped before
            // the same provider turn is adopted again; preserving that old
            // terminal state leaves an actively streaming turn marked as
            // completed and later produces a false Resume affordance.
            state: "running",
            pendingMessageId:
              existingTurn.value.pendingMessageId ??
              (Option.isSome(pendingTurnStart) ? pendingTurnStart.value.messageId : null),
            sourceProposedPlanThreadId:
              existingTurn.value.sourceProposedPlanThreadId ??
              (Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.sourceProposedPlanThreadId
                : null),
            sourceProposedPlanId:
              existingTurn.value.sourceProposedPlanId ??
              (Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.sourceProposedPlanId
                : null),
            startedAt:
              existingTurn.value.startedAt ??
              (Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.requestedAt
                : event.occurredAt),
            requestedAt:
              existingTurn.value.requestedAt ??
              (Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.requestedAt
                : event.occurredAt),
            // A checkpoint row on this turn requires a non-null completedAt
            // when decoded by ProjectionCheckpoint queries (e.g. if an
            // out-of-order running session-set arrives after CheckpointReactor
            // already recorded turn-diff-completed). Keep the checkpoint's
            // placeholder timestamp until session settle writes the final one.
            completedAt:
              existingTurn.value.checkpointTurnCount !== null
                ? existingTurn.value.completedAt
                : null,
          });
        } else {
          yield* projectionTurnRepository.upsertByTurnId({
            turnId,
            threadId: event.payload.threadId,
            pendingMessageId: Option.isSome(pendingTurnStart)
              ? pendingTurnStart.value.messageId
              : null,
            sourceProposedPlanThreadId: Option.isSome(pendingTurnStart)
              ? pendingTurnStart.value.sourceProposedPlanThreadId
              : null,
            sourceProposedPlanId: Option.isSome(pendingTurnStart)
              ? pendingTurnStart.value.sourceProposedPlanId
              : null,
            assistantMessageId: null,
            state: "running",
            requestedAt: Option.isSome(pendingTurnStart)
              ? pendingTurnStart.value.requestedAt
              : event.occurredAt,
            startedAt: Option.isSome(pendingTurnStart)
              ? pendingTurnStart.value.requestedAt
              : event.occurredAt,
            completedAt: null,
            checkpointTurnCount: null,
            checkpointRef: null,
            checkpointStatus: null,
            checkpointFiles: [],
          });
        }

        if (Option.isSome(pendingTurnStart)) {
          yield* projectionTurnRepository.deletePendingTurnStart({
            threadId: event.payload.threadId,
            messageId: pendingTurnStart.value.messageId,
          });
        }
        yield* refreshPendingUserInputSummary(event.payload.threadId);
        return;
      }

      case "thread.message-sent": {
        if (event.payload.turnId === null || event.payload.role !== "assistant") {
          return;
        }
        // A completed assistant message only settles the turn once the
        // session is no longer running it — providers may emit several
        // assistant messages per turn (commentary between tool calls), and
        // the turn must stay unsettled until the provider reports turn end
        // (projected as thread.session-set leaving the "running" status).
        // A streamed chunk never settles the turn, so only a finished
        // message reads the session (most message events are chunks).
        let settlesTurn = false;
        if (!event.payload.streaming) {
          const session = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          const turnStillRunning =
            Option.isSome(session) &&
            session.value.status === "running" &&
            session.value.activeTurnId === event.payload.turnId;
          settlesTurn = !turnStillRunning;
        }
        const existingTurn = yield* projectionTurnRepository.getByTurnId({
          threadId: event.payload.threadId,
          turnId: event.payload.turnId,
        });
        if (Option.isSome(existingTurn)) {
          yield* projectionTurnRepository.upsertByTurnId({
            ...existingTurn.value,
            assistantMessageId: event.payload.messageId,
            state: settlesTurn
              ? existingTurn.value.state === "interrupted"
                ? "interrupted"
                : existingTurn.value.state === "error"
                  ? "error"
                  : "completed"
              : existingTurn.value.state,
            completedAt: settlesTurn
              ? (existingTurn.value.completedAt ?? event.payload.updatedAt)
              : existingTurn.value.completedAt,
            startedAt: existingTurn.value.startedAt ?? event.payload.createdAt,
            requestedAt: existingTurn.value.requestedAt ?? event.payload.createdAt,
          });
          return;
        }
        yield* projectionTurnRepository.upsertByTurnId({
          turnId: event.payload.turnId,
          threadId: event.payload.threadId,
          pendingMessageId: null,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: event.payload.messageId,
          state: settlesTurn ? "completed" : "running",
          requestedAt: event.payload.createdAt,
          startedAt: event.payload.createdAt,
          completedAt: settlesTurn ? event.payload.updatedAt : null,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        });
        return;
      }

      case "thread.turn-interrupt-requested": {
        // The client only attaches a turn id when the session row happens to
        // read `running` at click time. A thread wedged in any other status —
        // or one whose session update lost a race with the click — sent none,
        // and this case then returned without ever marking the turn
        // interrupted, leaving a permanently "running" turn row behind the
        // stopped session. Fall back to whatever turn the session still
        // claims so Stop terminalizes both halves of the state.
        const interruptedTurnId =
          event.payload.turnId ??
          (yield* projectionThreadSessionRepository
            .getByThreadId({ threadId: event.payload.threadId })
            .pipe(
              Effect.map((session) =>
                Option.isSome(session) ? (session.value.activeTurnId ?? undefined) : undefined,
              ),
            ));
        // Clear every pending launch atomically with the Stop receipt, unless the
        // queued messages those launches belong to are to be kept.
        if (isPersonStop(event)) {
          yield* projectionTurnRepository.deleteAllPendingTurnStartsByThreadId({
            threadId: event.payload.threadId,
          });
        }
        if (interruptedTurnId === undefined) return;
        const existingTurn = yield* projectionTurnRepository.getByTurnId({
          threadId: event.payload.threadId,
          turnId: interruptedTurnId,
        });
        if (Option.isSome(existingTurn)) {
          yield* projectionTurnRepository.upsertByTurnId({
            ...existingTurn.value,
            state: "interrupted",
            completedAt: existingTurn.value.completedAt ?? event.payload.createdAt,
            startedAt: existingTurn.value.startedAt ?? event.payload.createdAt,
            requestedAt: existingTurn.value.requestedAt ?? event.payload.createdAt,
          });
          return;
        }
        yield* projectionTurnRepository.upsertByTurnId({
          turnId: interruptedTurnId,
          threadId: event.payload.threadId,
          pendingMessageId: null,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          state: "interrupted",
          requestedAt: event.payload.createdAt,
          startedAt: event.payload.createdAt,
          completedAt: event.payload.createdAt,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        });
        return;
      }

      case "thread.turn-diff-completed": {
        // Mid-turn diff updates produce placeholder checkpoints; record the
        // checkpoint, but don't settle a turn its session is still running.
        const session = yield* projectionThreadSessionRepository.getByThreadId({
          threadId: event.payload.threadId,
        });
        const turnStillRunning =
          Option.isSome(session) &&
          session.value.status === "running" &&
          session.value.activeTurnId === event.payload.turnId;
        const existingTurn = yield* projectionTurnRepository.getByTurnId({
          threadId: event.payload.threadId,
          turnId: event.payload.turnId,
        });
        // Do not let a placeholder (status "missing") overwrite a checkpoint
        // that has already been captured with a real git ref. In-memory
        // projectEvent already refuses this. SQL did not, so thread detail
        // and diffs could show missing after a ready capture.
        if (
          Option.isSome(existingTurn) &&
          existingTurn.value.checkpointStatus !== null &&
          existingTurn.value.checkpointStatus !== "missing" &&
          event.payload.status === "missing"
        ) {
          return;
        }
        const nextState = event.payload.status === "error" ? "error" : "completed";
        yield* projectionTurnRepository.clearCheckpointTurnConflict({
          threadId: event.payload.threadId,
          turnId: event.payload.turnId,
          checkpointTurnCount: event.payload.checkpointTurnCount,
        });

        if (Option.isSome(existingTurn)) {
          yield* projectionTurnRepository.upsertByTurnId({
            ...existingTurn.value,
            // The checkpoint resolves its assistant pointer from a snapshot
            // taken when diff capture *started*, so on a multi-segment turn
            // it can point at an earlier segment than the one message-sent
            // already recorded — and downstream consumers (agent gate,
            // resumable chip, boot recovery) would then judge the turn by
            // text that predates the final reply. Never regress the pointer.
            assistantMessageId:
              existingTurn.value.assistantMessageId ?? event.payload.assistantMessageId,
            state: turnStillRunning ? existingTurn.value.state : nextState,
            checkpointTurnCount: event.payload.checkpointTurnCount,
            checkpointRef: event.payload.checkpointRef,
            checkpointStatus: event.payload.status,
            checkpointFiles: event.payload.files,
            startedAt: existingTurn.value.startedAt ?? event.payload.completedAt,
            requestedAt: existingTurn.value.requestedAt ?? event.payload.completedAt,
            // Same principle as the assistant pointer above: checkpoint
            // capture is asynchronous and stamps the timestamp it inherited
            // when capture *started* — for a placeholder replacement that is
            // a mid-turn time. The session-set that settled the turn is the
            // authoritative end; rewinding it here broke the Agent
            // continuation gate's freshness check and silently stalled agent
            // threads at their final output.
            completedAt: existingTurn.value.completedAt ?? event.payload.completedAt,
          });
          return;
        }
        yield* projectionTurnRepository.upsertByTurnId({
          turnId: event.payload.turnId,
          threadId: event.payload.threadId,
          pendingMessageId: null,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: event.payload.assistantMessageId,
          state: turnStillRunning ? "running" : nextState,
          requestedAt: event.payload.completedAt,
          startedAt: event.payload.completedAt,
          completedAt: event.payload.completedAt,
          checkpointTurnCount: event.payload.checkpointTurnCount,
          checkpointRef: event.payload.checkpointRef,
          checkpointStatus: event.payload.status,
          checkpointFiles: event.payload.files,
        });
        return;
      }

      case "thread.reverted": {
        const existingTurns = yield* projectionTurnRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        const keptTurns = existingTurns.filter(
          (turn) =>
            turn.turnId !== null &&
            turn.checkpointTurnCount !== null &&
            turn.checkpointTurnCount <= event.payload.turnCount,
        );
        yield* projectionTurnRepository.deleteByThreadId({
          threadId: event.payload.threadId,
        });
        yield* Effect.forEach(
          keptTurns,
          (turn) =>
            turn.turnId === null
              ? Effect.void
              : projectionTurnRepository.upsertByTurnId({
                  ...turn,
                  turnId: turn.turnId,
                }),
          { concurrency: 1 },
        ).pipe(Effect.asVoid);
        return;
      }

      default:
        return;
    }
  });

  const applyCheckpointsProjection: ProjectorDefinition["apply"] = () => Effect.void;

  const applyPendingApprovalsProjection: ProjectorDefinition["apply"] = Effect.fn(
    "applyPendingApprovalsProjection",
  )(function* (event, _attachmentSideEffects) {
    switch (event.type) {
      case "thread.activity-appended": {
        const requestId =
          extractActivityRequestId(event.payload.activity.payload) ??
          event.metadata.requestId ??
          null;
        if (requestId === null) {
          return;
        }
        const existingRow = yield* projectionPendingApprovalRepository.getByRequestId({
          requestId,
        });
        if (event.payload.activity.kind === "approval.resolved") {
          const resolvedDecisionRaw =
            typeof event.payload.activity.payload === "object" &&
            event.payload.activity.payload !== null &&
            "decision" in event.payload.activity.payload
              ? (event.payload.activity.payload as { decision?: unknown }).decision
              : null;
          const resolvedDecision =
            resolvedDecisionRaw === "accept" ||
            resolvedDecisionRaw === "acceptForSession" ||
            resolvedDecisionRaw === "decline" ||
            resolvedDecisionRaw === "cancel"
              ? resolvedDecisionRaw
              : null;
          yield* projectionPendingApprovalRepository.upsert({
            requestId,
            threadId: Option.isSome(existingRow)
              ? existingRow.value.threadId
              : event.payload.threadId,
            turnId: Option.isSome(existingRow)
              ? existingRow.value.turnId
              : event.payload.activity.turnId,
            status: "resolved",
            decision: resolvedDecision,
            createdAt: Option.isSome(existingRow)
              ? existingRow.value.createdAt
              : event.payload.activity.createdAt,
            resolvedAt: event.payload.activity.createdAt,
          });
          return;
        }
        if (event.payload.activity.kind === "provider.approval.respond.failed") {
          const payload =
            typeof event.payload.activity.payload === "object" &&
            event.payload.activity.payload !== null
              ? (event.payload.activity.payload as Record<string, unknown>)
              : null;
          if (isStaleApprovalFailureDetail(payload?.detail)) {
            if (Option.isNone(existingRow)) {
              return;
            }
            if (existingRow.value.status === "resolved") {
              return;
            }
            yield* projectionPendingApprovalRepository.upsert({
              requestId,
              threadId: existingRow.value.threadId,
              turnId: existingRow.value.turnId,
              status: "resolved",
              decision: null,
              createdAt: existingRow.value.createdAt,
              resolvedAt: event.payload.activity.createdAt,
            });
            return;
          }
          return;
        }
        // Only approval-requested activities should create pending-approval
        // rows.  Other activity kinds that happen to carry a requestId
        // (e.g. user-input.requested / user-input.resolved) must not
        // pollute this projection — they have their own accounting via
        // derivePendingUserInputCountFromActivities.
        if (event.payload.activity.kind !== "approval.requested") {
          return;
        }
        if (Option.isSome(existingRow) && existingRow.value.status === "resolved") {
          return;
        }
        yield* projectionPendingApprovalRepository.upsert({
          requestId,
          threadId: event.payload.threadId,
          turnId: event.payload.activity.turnId,
          status: "pending",
          decision: null,
          createdAt: Option.isSome(existingRow)
            ? existingRow.value.createdAt
            : event.payload.activity.createdAt,
          resolvedAt: null,
        });
        return;
      }

      case "thread.approval-response-requested": {
        const existingRow = yield* projectionPendingApprovalRepository.getByRequestId({
          requestId: event.payload.requestId,
        });
        yield* projectionPendingApprovalRepository.upsert({
          requestId: event.payload.requestId,
          threadId: Option.isSome(existingRow)
            ? existingRow.value.threadId
            : event.payload.threadId,
          turnId: Option.isSome(existingRow) ? existingRow.value.turnId : null,
          status: "resolved",
          decision: event.payload.decision,
          createdAt: Option.isSome(existingRow)
            ? existingRow.value.createdAt
            : event.payload.createdAt,
          resolvedAt: event.payload.createdAt,
        });
        return;
      }

      default:
        return;
    }
  });

  return {
    applyThreadSessionsProjection,
    applyThreadTurnsProjection,
    applyCheckpointsProjection,
    applyPendingApprovalsProjection,
  };
}
