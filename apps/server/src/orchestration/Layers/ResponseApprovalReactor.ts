/**
 * ResponseApprovalReactor - inspects settled assistant messages across agent
 * threads and ordinary chats. When a reply appears to ask the user for input,
 * a choice, approval, or a sign-in in plain prose without raising a structured
 * card, it sends one collapsed follow-up nudge telling the agent which card
 * tools are available (or letting it dismiss a false positive).
 */
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import {
  ApprovalRequestId,
  CommandId,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { emittedAgentStop, isProviderAuthenticationFailure } from "@t3tools/shared/agentMode";
import { isSyntheticHousekeepingUserMessageId } from "@t3tools/shared/automaticMessages";
import { CREDENTIAL_REQUEST_ID_PREFIX } from "@t3tools/shared/credentialRequest";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import {
  buildResponseRequestNudgePrompt,
  extractResponseApprovalPrompt,
  extractResponseSignInReason,
  isResponseRequestNudgeMessageId,
  responseApprovalRequestId,
  responseRequestNudgeMessageId,
} from "@t3tools/shared/responseApprovalPrompt";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { isAwaitingPersonDecision } from "../agentModeContinuation.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ResponseApprovalReactor,
  type ResponseApprovalReactorShape,
} from "../Services/ResponseApprovalReactor.ts";

/**
 * Only react when the settling event is close to the message's finalization,
 * so late status refreshes on historical threads never dispatch retroactive nudges.
 */
const MAX_EVENT_TO_MESSAGE_LAG_MS = 10 * 60_000;

type CandidateDomainEvent = Extract<
  OrchestrationEvent,
  { readonly type: "thread.session-set" | "thread.message-sent" }
>;

function isCandidateEvent(event: OrchestrationEvent): event is CandidateDomainEvent {
  if (event.type === "thread.session-set") {
    return (
      event.payload.session.activeTurnId === null &&
      (event.payload.session.status === "ready" || event.payload.session.status === "interrupted")
    );
  }
  if (event.type === "thread.message-sent") {
    return (
      event.payload.role === "assistant" &&
      !event.payload.streaming &&
      event.payload.historicalReplay !== true
    );
  }
  return false;
}

function hasActivityForRequestId(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
  requestId: string,
): boolean {
  return activities.some(
    (activity) =>
      (activity.kind === "user-input.requested" || activity.kind === "user-input.resolved") &&
      typeof activity.payload === "object" &&
      activity.payload !== null &&
      (activity.payload as Record<string, unknown>).requestId === requestId,
  );
}

/**
 * Waiting obligation states (`pending`, `sleeping`, `blocked-*`, `waiting-*`)
 * strictly outrank `claimed`/`executing` in `refreshProjectionThreadPendingWork`.
 * When a turn has already settled (`activeTurnId === null`), a remaining
 * `executing`/`claimed` row is the supervision obligation for the turn that
 * just ended (still finishing its poll tick), not a queued successor.
 */
function hasQueuedPendingWork(pendingWork: OrchestrationThreadShell["pendingWork"]): boolean {
  return (
    pendingWork != null && pendingWork.state !== "executing" && pendingWork.state !== "claimed"
  );
}

function detectResponseRequest(text: string): {
  readonly detectedKind: "sign-in" | "waiting-on-you" | "question";
  readonly excerpt: string;
} | null {
  const signInReason = extractResponseSignInReason(text);
  if (signInReason !== null) {
    return { detectedKind: "sign-in", excerpt: signInReason };
  }
  const prompt = extractResponseApprovalPrompt(text);
  if (prompt === null) {
    return null;
  }
  return {
    detectedKind: prompt.kind === "waiting-on-you" ? "waiting-on-you" : "question",
    excerpt: prompt.question,
  };
}

export const makeResponseApprovalReactor = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshotQuery = yield* ProjectionSnapshotQuery;

  const evaluateThread = Effect.fn("ResponseApprovalReactor.evaluateThread")(function* (
    event: CandidateDomainEvent,
  ) {
    const { threadId } = event.payload;
    const shellOption = yield* snapshotQuery.getThreadShellById(threadId);
    if (Option.isNone(shellOption)) return;
    const shell = shellOption.value;

    if (shell.archivedAt !== null) return;
    if (isAwaitingPersonDecision(shell)) return;
    const session = shell.session;
    if (!session) return;

    const latestTurn = shell.latestTurn;
    // Wait until the turn has settled so we never steer an agent mid-turn
    // while it may still be about to invoke a structured card tool on its own.
    if (
      hasQueuedPendingWork(shell.pendingWork) ||
      session.activeTurnId !== null ||
      (session.status !== "ready" && session.status !== "interrupted") ||
      !latestTurn ||
      (latestTurn.state !== "completed" && latestTurn.state !== "interrupted")
    ) {
      return;
    }

    const detailOption = yield* snapshotQuery.getThreadDetailSnapshot(threadId);
    if (Option.isNone(detailOption)) return;
    const thread = detailOption.value.thread;

    const assistantIndex = thread.messages.findLastIndex(
      (message) => message.role === "assistant" && message.turnId === latestTurn.turnId,
    );
    const latestAssistantMessage = thread.messages[assistantIndex];
    if (
      latestAssistantMessage === undefined ||
      latestAssistantMessage.streaming ||
      latestAssistantMessage.text.trim().length === 0
    ) {
      return;
    }

    // Never nudge a turn that was itself started by a nudge or automated
    // housekeeping prompt — guarantees at most one nudge per user turn.
    const precedingUserMessage = thread.messages
      .slice(0, assistantIndex)
      .findLast((message) => message.role === "user");
    if (
      precedingUserMessage !== undefined &&
      (isResponseRequestNudgeMessageId(precedingUserMessage.id) ||
        isSyntheticHousekeepingUserMessageId(precedingUserMessage.id))
    ) {
      return;
    }

    // An interrupted turn only qualifies when the provider was interrupted
    // because the assistant deliberately signed off with AGENT_STOP. A manual
    // user Stop mid-turn must never trigger a follow-up nudge.
    const wasInterrupted = latestTurn.state === "interrupted" || session.status === "interrupted";
    if (wasInterrupted && !emittedAgentStop(latestAssistantMessage.text)) {
      return;
    }

    // Skip if the turn already raised a structured user-input or approval card.
    if (
      latestAssistantMessage.turnId !== null &&
      thread.activities.some(
        (activity) =>
          activity.turnId === latestAssistantMessage.turnId &&
          (activity.kind === "user-input.requested" || activity.kind === "approval.requested"),
      )
    ) {
      return;
    }

    // Skip if a real user reply or an earlier nudge already arrived after this assistant message.
    if (
      thread.messages
        .slice(assistantIndex + 1)
        .some(
          (message) =>
            message.role === "user" &&
            (isResponseRequestNudgeMessageId(message.id) ||
              !isSyntheticHousekeepingUserMessageId(message.id)),
        )
    ) {
      return;
    }

    // Skip historical status refreshes far removed from when the message settled.
    const occurredMs = Date.parse(event.occurredAt);
    const messageUpdatedMs = Date.parse(latestAssistantMessage.updatedAt);
    if (
      Number.isFinite(occurredMs) &&
      Number.isFinite(messageUpdatedMs) &&
      occurredMs - messageUpdatedMs > MAX_EVENT_TO_MESSAGE_LAG_MS
    ) {
      return;
    }

    const detected = detectResponseRequest(latestAssistantMessage.text);
    if (
      detected === null ||
      (detected.detectedKind !== "sign-in" &&
        isProviderAuthenticationFailure(latestAssistantMessage.text))
    ) {
      return;
    }

    const messageId = latestAssistantMessage.id;
    const nudgeMessageId = responseRequestNudgeMessageId(messageId);
    if (thread.messages.some((message) => message.id === nudgeMessageId)) {
      return;
    }
    // Skip messages that already received a legacy automated approval/sign-in card.
    const legacyApprovalRequestId = ApprovalRequestId.make(responseApprovalRequestId(messageId));
    const legacySignInRequestId = ApprovalRequestId.make(
      `${CREDENTIAL_REQUEST_ID_PREFIX}response:${messageId}`,
    );
    if (
      hasActivityForRequestId(thread.activities, legacyApprovalRequestId) ||
      hasActivityForRequestId(thread.activities, legacySignInRequestId)
    ) {
      return;
    }

    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const nudgePrompt = buildResponseRequestNudgePrompt({
      detectedKind: detected.detectedKind,
      excerpt: detected.excerpt,
      agentMode: shell.interactionMode === "agent",
      isCustomAgent: isAgentsProjectId(shell.projectId),
    });
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`server:response-request-nudge:${messageId}`),
      threadId,
      message: {
        messageId: nudgeMessageId,
        role: "user",
        inputOrigin: "agent-loop",
        text: nudgePrompt,
        attachments: [],
      },
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      createdAt,
    });
  });

  const processEventSafely = (event: CandidateDomainEvent) =>
    evaluateThread(event).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("response approval reactor failed to process event", {
              eventType: event.type,
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const worker = yield* makeDrainableWorker(processEventSafely);

  const start: ResponseApprovalReactorShape["start"] = Effect.fn("start")(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (!isCandidateEvent(event)) return Effect.void;
        return worker.enqueue(event);
      }),
    );
  });

  return {
    start,
    drain: worker.drain,
  } satisfies ResponseApprovalReactorShape;
});

export const ResponseApprovalReactorLive = Layer.effect(
  ResponseApprovalReactor,
  makeResponseApprovalReactor,
);
