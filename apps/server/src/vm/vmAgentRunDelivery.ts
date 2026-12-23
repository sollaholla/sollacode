/**
 * The queued prompt of an agent's run: how far its delivery has got, taking it
 * back before it starts, and ending it once it has. Shared by the scheduler,
 * which posts it, and by collaboration, which can cancel the delegated work it
 * belongs to.
 */
import { CommandId, MessageId, type ThreadId, type VmAgentTaskRunId } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  activeTurnWorkSourceId,
  VM_AGENT_TASK_MESSAGE_ID_PREFIX,
} from "../orchestration/agentModeContinuation.ts";
import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
  type ThreadWorkObligation,
  ThreadWorkObligationRepository,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../persistence/Services/ThreadWorkObligations.ts";

// Built from the shared prefix: the continuation budget and the turn-start
// launch path both recognize scheduled prompts by it, so drift here would
// silently reclassify every run prompt as a synthetic continuation.
export const runMessageId = (runId: VmAgentTaskRunId) =>
  MessageId.make(`${VM_AGENT_TASK_MESSAGE_ID_PREFIX}${runId}`);

/**
 * How far a run's prompt has got, read from the work row that delivers it.
 *
 * - `none`: no row, so nothing is left that could start it.
 * - `held`: waiting for a provider slot. Healthy, only bounded.
 * - `behind-turn`: waiting for another turn in the same chat. Also healthy.
 * - `retrying`: an attempt did not send it and the next one is booked. That
 *   attempt gave its slot back, so once due it can wait for a slot again, and
 *   such a row never carries the capacity mark. Healthy for the same reason.
 * - `in-flight`: being handed to the provider right now.
 * - `delivered`: the provider has it.
 * - `withdrawn`: taken back for good; it can never start.
 * - `queued`: anything else that has not been sent.
 */
type RunDeliveryPhase =
  | "none"
  | "held"
  | "behind-turn"
  | "retrying"
  | "in-flight"
  | "delivered"
  | "withdrawn"
  | "queued";

export const runDeliveryPhase = (row: ThreadWorkObligation | null): RunDeliveryPhase => {
  if (row === null) return "none";
  switch (row.state) {
    case "completed":
    case "waiting-approval":
    case "waiting-user-input":
      return "delivered";
    case "claimed":
      return "in-flight";
    case "executing":
      return row.blockedReason === ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON
        ? "behind-turn"
        : "in-flight";
    case "sleeping":
      return "retrying";
    case "pending":
      return row.blockedReason === WAITING_FOR_PROVIDER_CAPACITY_REASON ? "held" : "queued";
    case "cancelled":
      return row.blockedReason === QUEUED_MESSAGE_REMOVED_REASON ? "withdrawn" : "queued";
    default:
      return "queued";
  }
};

export const makeRunDelivery = Effect.gen(function* () {
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const obligations = yield* ThreadWorkObligationRepository;
  const projections = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;

  const readRunDeliveryRow = (threadId: ThreadId, messageId: MessageId) =>
    obligations
      .getByKey({
        threadId,
        sourceTurnId: activeTurnWorkSourceId(messageId),
        kind: "active-turn-recovery",
      })
      .pipe(Effect.map(Option.getOrNull));

  /**
   * Takes a run's undelivered prompt back out of the chat's queue, so it can
   * never start later. Every report that a run did not happen goes through here
   * first.
   *
   * Succeeds with `delivered` when the provider has the prompt, or is being
   * handed it: the run may not be reported as not run, and if it is no longer
   * wanted the scheduler ends it with `endRunPrompt` once its turn is known.
   * `none` means there was no prompt to take back. Fails when that cannot be
   * established, which must not be read as either.
   */
  const withdrawRunMessage = Effect.fn("VmAgentRunDelivery.withdrawRunMessage")(function* (
    runId: VmAgentTaskRunId,
    messageId: MessageId,
    threadId: ThreadId | null,
  ) {
    if (threadId === null) return "none" as const;
    const row = yield* readRunDeliveryRow(threadId, messageId);
    const phase = runDeliveryPhase(row);
    if (phase === "none" || phase === "delivered" || phase === "withdrawn") return phase;
    yield* engine
      .dispatch({
        type: "thread.queued-message.remove",
        // Fresh every time: a refusal is receipted against its command id, so a
        // fixed one would stay refused after the delivery went back to waiting.
        commandId: CommandId.make(`vm-task-withdraw:${runId}:${NodeCrypto.randomUUID()}`),
        threadId,
        messageId,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      })
      .pipe(
        // Refused because delivery began first, or because the chat was deleted.
        // The row says which.
        Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.void),
      );
    const after = yield* readRunDeliveryRow(threadId, messageId);
    return after === null || after.state === "cancelled"
      ? ("withdrawn" as const)
      : ("delivered" as const);
  });

  /**
   * Ends a run that is no longer wanted, however far its prompt has got: one
   * still waiting is withdrawn, and one whose own turn is running is
   * interrupted. While the prompt is being handed over neither is possible yet,
   * so this does nothing and the caller tries again on its next drain.
   *
   * Only the turn this prompt started is ever interrupted, and other messages
   * queued in the chat are kept.
   */
  const endRunPrompt = Effect.fn("VmAgentRunDelivery.endRunPrompt")(function* (input: {
    readonly runId: VmAgentTaskRunId;
    readonly messageId: MessageId;
    readonly threadId: ThreadId;
  }) {
    const { runId, messageId, threadId } = input;
    const phase = runDeliveryPhase(yield* readRunDeliveryRow(threadId, messageId));
    // Not while it is in flight: every refused removal is recorded, and this is
    // called again each second until the turn is known.
    if (phase !== "in-flight") yield* withdrawRunMessage(runId, messageId, threadId);
    const turn = Option.getOrNull(
      yield* (
        projections.getThreadProviderTurnForMessage?.(threadId, messageId) ?? Effect.succeedNone
      ),
    );
    if (turn?.state !== "running") return;
    // Interrupting stops whatever the chat is running, so it must be this turn.
    const thread = Option.getOrNull(yield* projections.getThreadShellById(threadId));
    const activeTurnId =
      thread?.session?.activeTurnId ??
      (thread?.latestTurn?.state === "running" ? thread.latestTurn.turnId : null);
    if (activeTurnId !== turn.turnId) return;
    yield* engine.dispatch({
      type: "thread.turn.interrupt",
      commandId: CommandId.make(`vm-task-interrupt:${runId}:${turn.turnId}`),
      threadId,
      turnId: turn.turnId,
      keepQueuedMessages: true,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    });
  });

  return { readRunDeliveryRow, withdrawRunMessage, endRunPrompt };
});
