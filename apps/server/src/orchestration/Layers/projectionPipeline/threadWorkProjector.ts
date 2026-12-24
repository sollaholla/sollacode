import { MessageId, type ThreadId, TurnId } from "@t3tools/contracts";
import { threadNextTurnInstanceId } from "@t3tools/shared/threadAssignment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  isProviderAuthenticationFailure,
  shouldAgentContinueAfterReply,
} from "@t3tools/shared/agentMode";
import {
  browserTabCleanupSourceTurnId,
  isBrowserTabCleanupMessageId,
} from "@t3tools/shared/browserTabCleanup";
import {
  isProjectStorageCleanupMessageId,
  isTextingNudgeMessageId,
} from "@t3tools/shared/automaticMessages";
import {
  extractResponseApprovalPrompt,
  hasResponseWaitingOnPerson,
  isResponseRequestNudgeMessageId,
} from "@t3tools/shared/responseApprovalPrompt";
import { SETTINGS_UPDATE_MESSAGE_PREFIX } from "@t3tools/shared/settingsPrompt";

import { toPersistenceSqlError } from "../../../persistence/Errors.ts";
import { notTextingNudge } from "../../../persistence/notTextingNudge.ts";
import {
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  SYNTHETIC_DISPATCH_ADMITTED_REASON,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import type { ProjectionThreadMessage } from "../../../persistence/Services/ProjectionThreadMessages.ts";
import {
  activeTurnWorkSourceId,
  agentLoopSignedOffSinceUserIntent,
  isAgentAutoResumeMessageId,
  isUserScheduledPromptMessageId,
  startupResumeSourceTurnId,
  threadWorkObligationId,
} from "../../agentModeContinuation.ts";
import {
  increment,
  threadWorkAuthenticationTransitionsTotal,
} from "../../../observability/Metrics.ts";
import { isPersonStop } from "../../turnInterrupts.ts";
import { type ProjectionPipelineContext, type ProjectorDefinition } from "./pipelineContext.ts";

export function makeThreadWorkProjector(ctx: ProjectionPipelineContext) {
  const {
    sql,
    projectionThreadRepository,
    projectionThreadMessageRepository,
    projectionThreadSessionRepository,
    projectionTurnRepository,
    threadWorkObligationRepository,
    getTurnStartCausality,
    resolveTurnCausalSource,
    completeResumeOwnerForTurn,
    isSettingsOnlyTurn,
  } = ctx;

  /**
   * Cancel un-dispatched `agent-continuation` rows from older turns once a
   * newer provider turn has started or settled (for example, a reactive
   * wakeup turn after a background task finishes). Those older rows can never
   * legally dispatch (`latestTurn.turnId !== sourceTurnId`), and leaving them
   * `sleeping` both wastes retries and blocks the newer turn's own
   * continuation from being claimed.
   */
  const cancelSupersededAgentContinuations = Effect.fn("cancelSupersededAgentContinuations")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly activeTurnId: TurnId;
      readonly occurredAt: string;
    }) {
      const staleRows = yield* sql<{
        readonly obligationId: string;
        readonly state: "pending" | "sleeping" | "claimed" | "executing";
        readonly attempt: number;
        readonly blockedReason: string | null;
      }>`
        SELECT
          work.obligation_id AS "obligationId",
          work.state AS state,
          work.attempt AS attempt,
          work.blocked_reason AS "blockedReason"
        FROM thread_work_obligations AS work
        WHERE work.thread_id = ${input.threadId}
          AND work.kind = 'agent-continuation'
          AND (
            work.state IN ('pending', 'sleeping', 'claimed')
            OR (
              work.state = 'executing'
              AND work.blocked_reason IS NOT ${SYNTHETIC_DISPATCH_ADMITTED_REASON}
            )
          )
          AND work.source_turn_id <> ${input.activeTurnId}
          AND NOT EXISTS (
            SELECT 1
            FROM projection_thread_messages AS dispatched
            WHERE dispatched.thread_id = work.thread_id
              AND dispatched.message_id =
                'agent-auto-resume-message:' || work.thread_id || ':' || work.source_turn_id
          )
      `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionPipeline.cancelSupersededAgentContinuations:query"),
        ),
      );
      for (const row of staleRows) {
        yield* threadWorkObligationRepository
          .transition({
            obligationId: row.obligationId,
            expectedState: row.state,
            expectedAttempt: row.attempt,
            ...(row.state === "executing" ? { expectedBlockedReason: row.blockedReason } : {}),
            state: "cancelled",
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: "superseded by newer turn",
            updatedAt: input.occurredAt,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("could not cancel superseded agent continuation", {
                threadId: input.threadId,
                activeTurnId: input.activeTurnId,
                obligationId: row.obligationId,
                cause,
              }),
            ),
          );
      }
    },
  );

  /**
   * Whether an agent loop was still going when a texting nudge took the
   * thread's next turn. The nudge stands in for the continuation it overtook,
   * so its turn carries that loop on, but it must not start one: not after the
   * person pressed Stop, not while a reply waits on the person, and not after
   * an ordinary turn. Judged by the newest turn that was not itself a nudge.
   */
  const textingNudgeInterruptedAgentLoop = Effect.fn("textingNudgeInterruptedAgentLoop")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly messages: ReadonlyArray<ProjectionThreadMessage>;
    }) {
      const [before] = yield* sql<{
        readonly turnId: string;
        readonly state: string;
        readonly pendingMessageId: string | null;
      }>`
        SELECT turn_id AS "turnId", state, pending_message_id AS "pendingMessageId"
        FROM projection_turns
        WHERE thread_id = ${input.threadId}
          AND turn_id IS NOT NULL
          AND row_id < (
            SELECT nudge.row_id FROM projection_turns AS nudge
            WHERE nudge.thread_id = ${input.threadId} AND nudge.turn_id = ${input.turnId}
          )
          AND ${notTextingNudge(sql, sql`COALESCE(pending_message_id, '')`)}
        ORDER BY row_id DESC
        LIMIT 1
      `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionPipeline.textingNudgeInterruptedAgentLoop:query"),
        ),
      );
      if (before === undefined || before.state === "interrupted") return false;
      const turnId = TurnId.make(before.turnId);
      const lastReply = input.messages.findLast(
        (message) => message.role === "assistant" && message.turnId === turnId,
      );
      if (
        lastReply !== undefined &&
        (hasResponseWaitingOnPerson(lastReply.text) ||
          extractResponseApprovalPrompt(lastReply.text) !== null)
      ) {
        return false;
      }
      const source = yield* resolveTurnCausalSource({
        threadId: input.threadId,
        turnId,
        pendingMessageId:
          before.pendingMessageId === null ? null : MessageId.make(before.pendingMessageId),
      });
      if (source === null) return false;
      const causality = yield* getTurnStartCausality({
        threadId: input.threadId,
        messageId: source.sourceMessageId,
        turnId,
        lineageTurnIds: source.lineageTurnIds,
      });
      return causality?.interactionMode === "agent";
    },
  );

  /**
   * The Agent continuation gate, evaluated only from projected state so
   * every trigger — the turn-settling session-set, or an assistant segment
   * that finalizes after it — reaches the same verdict. The turn is judged
   * by its NEWEST non-streaming assistant message, never by the turn's
   * assistant pointer: a late checkpoint used to rewind that pointer to a
   * mid-turn segment, and the gate then continued straight over a final
   * reply whose text said AGENT_STOP.
   */
  const maybeEnqueueAgentContinuation = Effect.fn("maybeEnqueueAgentContinuation")(
    function* (input: { readonly threadId: ThreadId; readonly occurredAt: string }) {
      const thread = yield* projectionThreadRepository.getById({ threadId: input.threadId });
      if (
        Option.isNone(thread) ||
        thread.value.interactionMode !== "agent" ||
        thread.value.settledOverride === "settled" ||
        thread.value.deletedAt !== null ||
        thread.value.pendingApprovalCount > 0 ||
        thread.value.pendingUserInputCount > 0 ||
        thread.value.latestTurnId === null
      ) {
        return;
      }
      const session = yield* projectionThreadSessionRepository.getByThreadId({
        threadId: input.threadId,
      });
      if (
        Option.isNone(session) ||
        session.value.status !== "ready" ||
        session.value.activeTurnId !== null
      ) {
        return;
      }
      const turn = yield* projectionTurnRepository.getByTurnId({
        threadId: input.threadId,
        turnId: thread.value.latestTurnId,
      });
      if (
        Option.isNone(turn) ||
        turn.value.state !== "completed" ||
        turn.value.completedAt === null ||
        // Only a session row OLDER than the completion is disqualifying —
        // it means the ready state predates this turn ending, so the gate is
        // reading a stale row and must wait for the settling session-set.
        // The previous strict equality also rejected every session-set that
        // arrived AFTER the settle (status refreshes, reconnects) and every
        // async checkpoint that touched the turn row in the settle→finalize
        // window, which permanently stalled agent threads: the gate has no
        // trigger after the assistant finalize, so one interleaved event
        // meant no continuation, ever.
        session.value.updatedAt < turn.value.completedAt
      ) {
        return;
      }

      // A concrete causal source and its exact start event are required here.
      // Normal turns carry `pendingMessageId`; provider-initiated reactive
      // turns inherit causality from the most recent prior bound turn on this
      // thread. If neither exists, projection catch-up is incomplete or the
      // turn is orphaned and must fail closed.
      const causalSource = yield* resolveTurnCausalSource({
        threadId: input.threadId,
        turnId: thread.value.latestTurnId,
        pendingMessageId: turn.value.pendingMessageId,
      });
      if (causalSource === null) return;
      const sourceCausality = yield* getTurnStartCausality({
        threadId: input.threadId,
        messageId: causalSource.sourceMessageId,
        turnId: thread.value.latestTurnId,
        lineageTurnIds: causalSource.lineageTurnIds,
      });
      if (sourceCausality === null || sourceCausality.hasLaterRealUserTurn) return;
      if (
        causalSource.isReactiveTurn &&
        (sourceCausality.interactionMode !== "agent" || sourceCausality.hasLaterUserInterrupt)
      ) {
        return;
      }

      const messages = yield* projectionThreadMessageRepository.listByThreadId({
        threadId: input.threadId,
      });
      const assistantMessage = messages.findLast(
        (message) => message.role === "assistant" && message.turnId === turn.value.turnId,
      );
      // No reply text yet, or the final segment is still streaming: judging
      // now would use an unfinished reply. The finalizing message-sent
      // re-runs this gate, so deferring never drops a continuation.
      if (assistantMessage === undefined || assistantMessage.isStreaming) return;

      // A ready refresh can interleave replayed progress and final segments.
      // Persisted replay provenance keeps every continuation entry point from
      // treating transcript restoration as authorization for another turn.
      const finalized = yield* sql<{ readonly historicalReplay: number | null }>`
        SELECT json_extract(payload_json, '$.historicalReplay') AS "historicalReplay"
        FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${input.threadId}
          AND event_type = 'thread.message-sent'
          AND json_extract(payload_json, '$.messageId') = ${assistantMessage.messageId}
          AND json_extract(payload_json, '$.streaming') = 0
        ORDER BY sequence DESC LIMIT 1
      `.pipe(Effect.mapError(toPersistenceSqlError("ProjectionPipeline.replayProvenance:query")));
      if (finalized[0]?.historicalReplay === 1) return;

      if (isProviderAuthenticationFailure(assistantMessage.text)) return;
      if (
        hasResponseWaitingOnPerson(assistantMessage.text) ||
        extractResponseApprovalPrompt(assistantMessage.text) !== null
      ) {
        return;
      }
      // A later fragment on the same turn must not hide an earlier AGENT_STOP.
      if (agentLoopSignedOffSinceUserIntent(messages)) return;
      if (!shouldAgentContinueAfterReply(assistantMessage.text)) return;

      const sourceMessage = messages.find(
        (message) => message.messageId === causalSource.sourceMessageId,
      );
      if (sourceMessage === undefined || sourceMessage.role !== "user") {
        return;
      }
      if (isResponseRequestNudgeMessageId(String(sourceMessage.messageId))) {
        return;
      }
      if (
        isTextingNudgeMessageId(String(sourceMessage.messageId)) &&
        !(yield* textingNudgeInterruptedAgentLoop({
          threadId: input.threadId,
          turnId: turn.value.turnId,
          messages,
        }))
      ) {
        return;
      }
      if (
        !causalSource.isReactiveTurn &&
        sourceMessage.text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX) &&
        (yield* isSettingsOnlyTurn({
          threadId: input.threadId,
          turnId: turn.value.turnId,
          sourceMessageId: sourceMessage.messageId,
          sourceText: sourceMessage.text,
          messages,
        }))
      ) {
        return;
      }
      // A cleanup turn is housekeeping on behalf of the latest substantive
      // turn, not a fresh authorization to keep an Agent loop alive. Judge
      // both replies: the cleanup reply itself must be continuable (checked
      // above), and the exact substantive source turn encoded in the cleanup
      // message must also be continuable. Following that turn's immutable
      // assistant pointer handles interleavings such as A -> cleanup C,
      // queued B -> cleanup D and the Grok projection race that can relabel
      // B's assistant row as belonging to D: housekeeping must never hide
      // B's later AGENT_STOP.
      if (
        !causalSource.isReactiveTurn &&
        sourceMessage !== undefined &&
        isBrowserTabCleanupMessageId(String(sourceMessage.messageId))
      ) {
        const cleanupSourceTurnId = browserTabCleanupSourceTurnId({
          threadId: input.threadId,
          messageId: String(sourceMessage.messageId),
        });
        if (cleanupSourceTurnId === null) return;
        const cleanupSourceTurn = yield* projectionTurnRepository.getByTurnId({
          threadId: input.threadId,
          turnId: cleanupSourceTurnId,
        });
        if (Option.isNone(cleanupSourceTurn)) return;
        const substantiveAssistantMessage = messages.find(
          (message) =>
            cleanupSourceTurn.value.assistantMessageId !== null &&
            message.messageId === cleanupSourceTurn.value.assistantMessageId,
        );
        if (
          substantiveAssistantMessage === undefined ||
          substantiveAssistantMessage.isStreaming ||
          isProviderAuthenticationFailure(substantiveAssistantMessage.text) ||
          hasResponseWaitingOnPerson(substantiveAssistantMessage.text) ||
          !shouldAgentContinueAfterReply(substantiveAssistantMessage.text)
        ) {
          return;
        }
      }
      yield* cancelSupersededAgentContinuations({
        threadId: input.threadId,
        activeTurnId: turn.value.turnId,
        occurredAt: input.occurredAt,
      });
      const kind = "agent-continuation" as const;
      const providerInstanceId = threadNextTurnInstanceId({
        modelSelection: thread.value.modelSelection,
        session: session.value,
      });
      yield* threadWorkObligationRepository.insert({
        obligationId: threadWorkObligationId({
          threadId: input.threadId,
          sourceTurnId: turn.value.turnId,
          kind,
        }),
        threadId: input.threadId,
        sourceTurnId: turn.value.turnId,
        kind,
        state: "pending",
        providerInstanceId,
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        createdAt: input.occurredAt,
        updatedAt: input.occurredAt,
      });
    },
  );

  const applyThreadWorkProjection: ProjectorDefinition["apply"] = Effect.fn(
    "applyThreadWorkProjection",
  )(function* (event, _attachmentSideEffects) {
    if (
      event.type === "thread.deleted" ||
      event.type === "thread.settled" ||
      event.type === "thread.session-stop-requested" ||
      event.type === "thread.turn-interrupt-requested"
    ) {
      yield* threadWorkObligationRepository.cancelByThread({
        threadId: event.payload.threadId,
        updatedAt: event.occurredAt,
        blockedReason: event.type,
        // Explicit Stop cancels every delivery already queued for this thread.
        // Internal session stops, and interrupts that ask for it, still preserve
        // queued user messages.
        mode:
          event.type === "thread.deleted" || event.type === "thread.settled"
            ? "thread-terminal"
            : isPersonStop(event)
              ? "user-stop"
              : "turn-interrupt",
      });
      return;
    }

    if (event.type === "thread.meta-updated") {
      if (event.payload.modelSelection !== undefined) {
        yield* (
          threadWorkObligationRepository.reconcileProviderSwitch?.({
            threadId: event.payload.threadId,
            nextProviderInstanceId: event.payload.modelSelection.instanceId,
            updatedAt: event.occurredAt,
          }) ?? Effect.void
        );
      }
      return;
    }

    if (event.type === "thread.turn-start-requested") {
      const sourceMessage = yield* projectionThreadMessageRepository.getByMessageId({
        messageId: event.payload.messageId,
      });
      if (
        Option.isSome(sourceMessage) &&
        sourceMessage.value.role === "user" &&
        // Only continuation auto-resume prompts own their launch elsewhere.
        // Other agent-loop messages — scheduled VM-agent task prompts — need
        // this obligation or nothing ever starts their turn.
        !isAgentAutoResumeMessageId(event.payload.messageId)
      ) {
        const startupSourceTurnId = startupResumeSourceTurnId({
          threadId: event.payload.threadId,
          messageId: event.payload.messageId,
        });
        const sourceTurnId = startupSourceTurnId ?? activeTurnWorkSourceId(event.payload.messageId);
        const kind =
          startupSourceTurnId === null
            ? ("active-turn-recovery" as const)
            : ("startup-resume" as const);
        const existing = yield* threadWorkObligationRepository.getByKey({
          threadId: event.payload.threadId,
          sourceTurnId,
          kind,
        });
        // Reapplying the same event must not cancel work that it already
        // created. The deterministic row is the projector's replay receipt.
        if (Option.isSome(existing)) {
          // …but a *cancelled* row is no receipt of work done. A fresh
          // turn-start for the same message is a retry — the task scheduler
          // re-dispatches under new command ids with the message id reused —
          // and skipping it here left nothing at all to drive the turn.
          // Revive the row instead; delivery re-checks supersession on
          // claim, so a genuinely overtaken turn is still cancelled there.
          if (
            existing.value.state === "cancelled" &&
            isUserScheduledPromptMessageId(event.payload.messageId) &&
            existing.value.blockedReason === "turn-start was superseded"
          ) {
            yield* threadWorkObligationRepository.transition({
              obligationId: existing.value.obligationId,
              expectedState: "cancelled",
              expectedAttempt: existing.value.attempt,
              state: "pending",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              updatedAt: event.occurredAt,
            });
          }
          return;
        }

        // A newer user message supersedes queued *synthetic* work — agent
        // continuations, startup resumes, retries — but never earlier user
        // messages: those deliver FIFO once the thread frees up, exactly as
        // the "Sent" indicator promised. Cancelling them here meant every
        // follow-up send silently destroyed the one before it.
        // Housekeeping is not newer intent, so it supersedes nothing.
        if (
          !isProjectStorageCleanupMessageId(event.payload.messageId) &&
          !isResponseRequestNudgeMessageId(event.payload.messageId) &&
          !isTextingNudgeMessageId(event.payload.messageId)
        ) {
          yield* threadWorkObligationRepository.cancelByThread({
            threadId: event.payload.threadId,
            updatedAt: event.occurredAt,
            blockedReason: "superseded by user turn",
            mode: "user-supersede",
          });
        }

        const thread = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (
          Option.isNone(thread) ||
          thread.value.settledOverride === "settled" ||
          thread.value.deletedAt !== null
        ) {
          return;
        }
        const session = yield* projectionThreadSessionRepository.getByThreadId({
          threadId: event.payload.threadId,
        });
        // File the work under the account the turn will run on. A failed or
        // idle session can still sit on an account the chat has since been
        // moved off; filing under it parked a message sent after the move
        // behind that account's expired sign-in, forever (2026-12-09).
        const providerInstanceId =
          event.payload.modelSelection?.instanceId ??
          threadNextTurnInstanceId({
            modelSelection: thread.value.modelSelection,
            session: Option.getOrNull(session),
          });
        yield* threadWorkObligationRepository.insert({
          obligationId: threadWorkObligationId({
            threadId: event.payload.threadId,
            sourceTurnId,
            kind,
          }),
          threadId: event.payload.threadId,
          sourceTurnId,
          kind,
          state: "pending",
          providerInstanceId,
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: event.occurredAt,
          updatedAt: event.occurredAt,
        });

        // This projector trails the turn projector, so future C may already
        // have a visible row while B's owner is being created. Repair only
        // rows that sort before the current event, and do it after the
        // current owner exists. That makes a user's next send clear a legacy
        // false queue entry without deleting B/C during normal batch replay.
        yield* sql`
            DELETE FROM projection_turns AS pending
            WHERE pending.thread_id = ${event.payload.threadId}
              AND pending.turn_id IS NULL
              AND pending.state = 'pending'
              AND pending.pending_message_id IS NOT NULL
              AND pending.checkpoint_turn_count IS NULL
              AND (
                pending.requested_at < ${event.payload.createdAt}
                OR (
                  pending.requested_at = ${event.payload.createdAt}
                  AND pending.pending_message_id < ${event.payload.messageId}
                )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM thread_work_obligations AS work
                WHERE work.thread_id = pending.thread_id
                  AND (
                    work.state NOT IN ('completed', 'cancelled')
                    OR (
                      work.state = 'completed'
                      AND work.blocked_reason IS ${ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON}
                    )
                  )
                  AND (
                    (
                      work.kind = 'active-turn-recovery'
                      AND work.source_turn_id = 'turn-start:' || pending.pending_message_id
                    )
                    OR (
                      work.kind = 'startup-resume'
                      AND pending.pending_message_id =
                        'startup-auto-resume-message:' || work.thread_id || ':' || work.source_turn_id
                    )
                    OR (
                      work.kind = 'agent-continuation'
                      AND pending.pending_message_id =
                        'agent-auto-resume-message:' || work.thread_id || ':' || work.source_turn_id
                    )
                  )
              )
          `.pipe(
          Effect.mapError(
            toPersistenceSqlError("ProjectionPipeline.repairPendingTurnStarts:query"),
          ),
        );
      }
      return;
    }

    if (
      event.type === "thread.activity-appended" &&
      (event.payload.activity.kind === "queue.message-removed" ||
        (event.payload.activity.kind === "message.delivered" &&
          event.payload.activity.turnId != null))
    ) {
      yield* maybeEnqueueAgentContinuation({
        threadId: event.payload.threadId,
        occurredAt: event.occurredAt,
      });
      return;
    }

    if (
      event.type === "thread.message-sent" &&
      event.payload.role === "assistant" &&
      event.payload.turnId !== null &&
      !event.payload.streaming
    ) {
      if (event.payload.historicalReplay) return;
      yield* completeResumeOwnerForTurn({
        threadId: event.payload.threadId,
        turnId: event.payload.turnId,
        occurredAt: event.occurredAt,
      });
      const projectedAssistant = yield* projectionThreadMessageRepository.getByMessageId({
        messageId: event.payload.messageId,
      });
      const assistantText = Option.isSome(projectedAssistant)
        ? projectedAssistant.value.text
        : event.payload.text;
      if (!isProviderAuthenticationFailure(assistantText)) {
        // The deferral landing point for the continuation gate: on the
        // common path the turn-settling session-set is dispatched *before*
        // the final assistant segment finalizes, so the gate declined to
        // judge a still-streaming reply. This finalize is the moment the
        // full text exists — re-run the gate against it.
        yield* maybeEnqueueAgentContinuation({
          threadId: event.payload.threadId,
          occurredAt: event.occurredAt,
        });
        return;
      }
      const sourceTurn = yield* projectionTurnRepository.getByTurnId({
        threadId: event.payload.threadId,
        turnId: event.payload.turnId,
      });
      if (Option.isNone(sourceTurn)) return;
      const causalSource = yield* resolveTurnCausalSource({
        threadId: event.payload.threadId,
        turnId: event.payload.turnId,
        pendingMessageId: sourceTurn.value.pendingMessageId,
      });
      if (causalSource === null) return;
      const sourceCausality = yield* getTurnStartCausality({
        threadId: event.payload.threadId,
        messageId: causalSource.sourceMessageId,
        turnId: event.payload.turnId,
        lineageTurnIds: causalSource.lineageTurnIds,
      });
      // Authentication recovery replays the failed source turn. If newer
      // user intent already exists, that newer turn owns recovery instead;
      // replacing it with an auth replay would run stale work after login.
      if (
        sourceCausality === null ||
        sourceCausality.hasLaterRealUserTurn ||
        (causalSource.isReactiveTurn &&
          (sourceCausality.interactionMode !== "agent" || sourceCausality.hasLaterUserInterrupt))
      ) {
        return;
      }
      const thread = yield* projectionThreadRepository.getById({
        threadId: event.payload.threadId,
      });
      if (
        Option.isNone(thread) ||
        thread.value.interactionMode !== "agent" ||
        thread.value.settledOverride === "settled" ||
        thread.value.deletedAt !== null
      ) {
        return;
      }
      const session = yield* projectionThreadSessionRepository.getByThreadId({
        threadId: event.payload.threadId,
      });
      const providerInstanceId =
        Option.isSome(session) && session.value.providerInstanceId !== null
          ? session.value.providerInstanceId
          : thread.value.modelSelection.instanceId;
      const existing = yield* threadWorkObligationRepository.getByKey({
        threadId: event.payload.threadId,
        sourceTurnId: event.payload.turnId,
        kind: "authentication-resume",
      });
      if (Option.isSome(existing)) return;

      // Authentication loss supersedes every prior execution owner for the
      // thread. Do this in the projector transaction before inserting the
      // blocked replacement so an offline restart cannot run the original
      // user turn and the auth resume as two separate turns. This sweep
      // deliberately does NOT exempt active-turn-recovery: the auth resume
      // redelivers the failing turn's message itself, so leaving that
      // delivery row alive would run the turn twice.
      yield* threadWorkObligationRepository.cancelByThread({
        threadId: event.payload.threadId,
        updatedAt: event.occurredAt,
        blockedReason: "replaced by authentication-resume",
        mode: "thread-terminal",
      });
      const inserted = yield* threadWorkObligationRepository.insert({
        obligationId: threadWorkObligationId({
          threadId: event.payload.threadId,
          sourceTurnId: event.payload.turnId,
          kind: "authentication-resume",
        }),
        threadId: event.payload.threadId,
        sourceTurnId: event.payload.turnId,
        kind: "authentication-resume",
        state: "blocked-authentication",
        providerInstanceId,
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: "provider authentication required",
        createdAt: event.occurredAt,
        updatedAt: event.occurredAt,
      });
      if (inserted) {
        yield* increment(threadWorkAuthenticationTransitionsTotal, {
          provider: providerInstanceId,
          transition: "paused",
        });
      }
      return;
    }

    if (
      event.type === "thread.session-set" &&
      event.payload.session.status === "running" &&
      event.payload.session.activeTurnId !== null
    ) {
      yield* cancelSupersededAgentContinuations({
        threadId: event.payload.threadId,
        activeTurnId: event.payload.session.activeTurnId,
        occurredAt: event.occurredAt,
      });
      return;
    }

    if (
      event.type !== "thread.session-set" ||
      event.payload.session.status !== "ready" ||
      event.payload.session.activeTurnId !== null
    ) {
      return;
    }

    yield* maybeEnqueueAgentContinuation({
      threadId: event.payload.threadId,
      occurredAt: event.occurredAt,
    });
  });

  return {
    applyThreadWorkProjection,
  };
}
