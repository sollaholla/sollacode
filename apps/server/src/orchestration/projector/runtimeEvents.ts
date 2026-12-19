import { MESSAGE_ERASED_ACTIVITY_KIND, erasedMessageId } from "@t3tools/shared/messageErase";
import type {
  OrchestrationEvent,
  OrchestrationReadModel,
  OrchestrationThread,
} from "@t3tools/contracts";
import {
  OrchestrationCheckpointSummary,
  OrchestrationMessage,
  OrchestrationSession,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { appendAgentStreamText } from "@t3tools/shared/agentMode";

import { type OrchestrationProjectorDecodeError } from "../Errors.ts";
import {
  MessageSentPayloadSchema,
  ThreadActivityAppendedPayload,
  ThreadProposedPlanUpsertedPayload,
  ThreadRevertedPayload,
  ThreadSessionSetPayload,
  ThreadSessionStopRequestedPayload,
  ThreadTurnDiffCompletedPayload,
  ThreadTurnInterruptRequestedPayload,
} from "../Schemas.ts";
import {
  MAX_THREAD_ACTIVITIES,
  MAX_THREAD_CHECKPOINTS,
  MAX_THREAD_MESSAGES,
  checkpointStatusToLatestTurnState,
  decodeForEvent,
  patchThreadAt,
  settledTurnStateForSessionStatus,
  updateThread,
} from "./shared.ts";

export type RuntimeOrchestrationEvent = Extract<
  OrchestrationEvent,
  {
    readonly type:
      | "thread.message-sent"
      | "thread.session-stop-requested"
      | "thread.turn-interrupt-requested"
      | "thread.queued-turn-promote-requested"
      | "thread.capacity-queue-promote-requested"
      | "thread.queued-message-send-now-requested"
      | "thread.session-set"
      | "thread.proposed-plan-upserted"
      | "thread.turn-diff-completed"
      | "thread.reverted"
      | "thread.activity-appended";
  }
>;

function retainThreadMessagesAfterRevert(
  messages: ReadonlyArray<OrchestrationMessage>,
  retainedTurnIds: ReadonlySet<string>,
  turnCount: number,
): ReadonlyArray<OrchestrationMessage> {
  const retainedMessageIds = new Set<string>();
  for (const message of messages) {
    if (message.role === "system") {
      retainedMessageIds.add(message.id);
      continue;
    }
    if (message.turnId !== null && retainedTurnIds.has(message.turnId)) {
      retainedMessageIds.add(message.id);
    }
  }

  const retainedUserCount = messages.filter(
    (message) => message.role === "user" && retainedMessageIds.has(message.id),
  ).length;
  const missingUserCount = Math.max(0, turnCount - retainedUserCount);
  if (missingUserCount > 0) {
    const fallbackUserMessages = messages
      .filter(
        (message) =>
          message.role === "user" &&
          !retainedMessageIds.has(message.id) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
      )
      .slice(0, missingUserCount);
    for (const message of fallbackUserMessages) {
      retainedMessageIds.add(message.id);
    }
  }

  const retainedAssistantCount = messages.filter(
    (message) => message.role === "assistant" && retainedMessageIds.has(message.id),
  ).length;
  const missingAssistantCount = Math.max(0, turnCount - retainedAssistantCount);
  if (missingAssistantCount > 0) {
    const fallbackAssistantMessages = messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !retainedMessageIds.has(message.id) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
      )
      .slice(0, missingAssistantCount);
    for (const message of fallbackAssistantMessages) {
      retainedMessageIds.add(message.id);
    }
  }

  return messages.filter((message) => retainedMessageIds.has(message.id));
}

function retainThreadActivitiesAfterRevert(
  activities: ReadonlyArray<OrchestrationThread["activities"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["activities"][number]> {
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainThreadProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<OrchestrationThread["proposedPlans"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["proposedPlans"][number]> {
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function compareThreadActivities(
  left: OrchestrationThread["activities"][number],
  right: OrchestrationThread["activities"][number],
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

type ThreadActivity = OrchestrationThread["activities"][number];

// Activity lists this projector produced, all already in compareThreadActivities order.
// Lists from elsewhere (startup, fork, revert) carry no such guarantee and are sorted in full.
const sortedActivityLists = new WeakSet<ReadonlyArray<ThreadActivity>>();

/**
 * Replaces any activity with the same id and keeps the newest 500 in
 * compareThreadActivities order, exactly as a stable sort of the list with
 * the activity appended would. On a list this function produced, which is
 * already in order, the activity goes after the last entry that does not sort
 * after it, so one append costs a binary search instead of a sort.
 */
function insertThreadActivity(
  activities: ReadonlyArray<ThreadActivity>,
  activity: ThreadActivity,
): ReadonlyArray<ThreadActivity> {
  const next = activities.filter((entry) => entry.id !== activity.id);
  if (sortedActivityLists.has(activities)) {
    let low = 0;
    let high = next.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareThreadActivities(next[middle]!, activity) > 0) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    next.splice(low, 0, activity);
  } else {
    next.push(activity);
    next.sort(compareThreadActivities);
  }
  const capped = next.slice(-MAX_THREAD_ACTIVITIES);
  sortedActivityLists.add(capped);
  return capped;
}

export function projectRuntimeEvent(
  nextBase: OrchestrationReadModel,
  event: RuntimeOrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  switch (event.type) {
    case "thread.message-sent":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          MessageSentPayloadSchema,
          event.payload,
          event.type,
          "payload",
        );
        const threadIndex = nextBase.threads.findIndex((entry) => entry.id === payload.threadId);
        const thread = nextBase.threads[threadIndex];
        if (!thread) {
          return nextBase;
        }

        const message: OrchestrationMessage = yield* decodeForEvent(
          OrchestrationMessage,
          {
            id: payload.messageId,
            role: payload.role,
            text: payload.text,
            ...(payload.senderThreadId !== undefined
              ? { senderThreadId: payload.senderThreadId }
              : {}),
            ...(payload.senderThreadTitle !== undefined
              ? { senderThreadTitle: payload.senderThreadTitle }
              : {}),
            ...(payload.inputOrigin !== undefined ? { inputOrigin: payload.inputOrigin } : {}),
            ...(payload.delegationId !== undefined ? { delegationId: payload.delegationId } : {}),
            ...(payload.voiceTranscript === true ? { voiceTranscript: true } : {}),
            ...(payload.replyTo !== undefined ? { replyTo: payload.replyTo } : {}),
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
            turnId: payload.turnId,
            streaming: payload.streaming,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
          },
          event.type,
          "message",
        );

        // Streamed text arrives for a message that already exists. Copy the
        // list once and update the matching entries in place, from the first
        // match on, rather than scanning for it and then mapping every entry.
        const firstMatch = thread.messages.findIndex((entry) => entry.id === message.id);
        let messages: Array<OrchestrationMessage>;
        if (firstMatch === -1) {
          messages = [...thread.messages, message];
        } else {
          messages = thread.messages.slice();
          for (let index = firstMatch; index < messages.length; index++) {
            const entry = messages[index]!;
            if (entry.id !== message.id) continue;
            messages[index] = {
              ...entry,
              text:
                payload.textMode === "replace"
                  ? message.text
                  : message.streaming
                    ? appendAgentStreamText(entry.text, message.text)
                    : message.text.length > 0
                      ? message.text
                      : entry.text,
              streaming: message.streaming,
              updatedAt: message.updatedAt,
              turnId: message.turnId,
              ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
            };
          }
        }
        const cappedMessages = messages.slice(-MAX_THREAD_MESSAGES);

        return {
          ...nextBase,
          threads: patchThreadAt(nextBase.threads, threadIndex, {
            messages: cappedMessages,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.session-stop-requested":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadSessionStopRequestedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread?.session) {
          return nextBase;
        }
        const { failureKind: _failureKind, ...sessionWithoutFailure } = thread.session;
        const session: OrchestrationSession = {
          ...sessionWithoutFailure,
          status: "stopped",
          activeTurnId: null,
          lastError: null,
          updatedAt: payload.createdAt,
        };
        const settledTurnState = settledTurnStateForSessionStatus(session.status);
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            session,
            latestTurn:
              thread.latestTurn !== null &&
              thread.latestTurn.state === "running" &&
              settledTurnState !== null
                ? {
                    ...thread.latestTurn,
                    state: settledTurnState,
                    completedAt: session.updatedAt,
                  }
                : thread.latestTurn,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.turn-interrupt-requested":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnInterruptRequestedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) return nextBase;

        const interruptedTurnId =
          payload.turnId ??
          (thread.session?.status === "running" ? thread.session.activeTurnId : null);
        if (
          interruptedTurnId === null ||
          interruptedTurnId === undefined ||
          thread.latestTurn?.turnId !== interruptedTurnId ||
          thread.latestTurn.state !== "running"
        ) {
          return nextBase;
        }
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            latestTurn: {
              ...thread.latestTurn,
              state: "interrupted",
              completedAt: payload.createdAt,
            },
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.queued-turn-promote-requested":
    case "thread.capacity-queue-promote-requested":
    case "thread.queued-message-send-now-requested":
      return Effect.succeed(nextBase);

    case "thread.session-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadSessionSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const session: OrchestrationSession = yield* decodeForEvent(
          OrchestrationSession,
          payload.session,
          event.type,
          "session",
        );

        // Leaving the "running" session status is the turn-end signal: settle
        // a still-running latest turn so its duration reflects the whole turn.
        const settledTurnState = settledTurnStateForSessionStatus(session.status);
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            session,
            latestTurn:
              session.status === "running" && session.activeTurnId !== null
                ? {
                    turnId: session.activeTurnId,
                    state: "running",
                    requestedAt:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? thread.latestTurn.requestedAt
                        : session.updatedAt,
                    startedAt:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? (thread.latestTurn.startedAt ?? session.updatedAt)
                        : session.updatedAt,
                    completedAt: null,
                    assistantMessageId:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? thread.latestTurn.assistantMessageId
                        : null,
                  }
                : thread.latestTurn !== null &&
                    thread.latestTurn.state === "running" &&
                    settledTurnState !== null
                  ? {
                      ...thread.latestTurn,
                      state: settledTurnState,
                      // A running turn's completedAt can only hold a mid-turn
                      // placeholder checkpoint timestamp — the session leaving
                      // "running" is the authoritative turn end.
                      completedAt: session.updatedAt,
                    }
                  : thread.latestTurn,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.proposed-plan-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadProposedPlanUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const proposedPlans = [
          ...thread.proposedPlans.filter((entry) => entry.id !== payload.proposedPlan.id),
          payload.proposedPlan,
        ]
          .toSorted(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
          )
          .slice(-200);

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            proposedPlans,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.turn-diff-completed":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnDiffCompletedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const checkpoint = yield* decodeForEvent(
          OrchestrationCheckpointSummary,
          {
            turnId: payload.turnId,
            checkpointTurnCount: payload.checkpointTurnCount,
            checkpointRef: payload.checkpointRef,
            status: payload.status,
            files: payload.files,
            assistantMessageId: payload.assistantMessageId,
            completedAt: payload.completedAt,
          },
          event.type,
          "checkpoint",
        );

        // Do not let a placeholder (status "missing") overwrite a checkpoint
        // that has already been captured with a real git ref (status "ready").
        // ProviderRuntimeIngestion may fire multiple turn.diff.updated events
        // per turn; without this guard later placeholders would clobber the
        // real capture dispatched by CheckpointReactor.
        const existing = thread.checkpoints.find((entry) => entry.turnId === checkpoint.turnId);
        if (existing && existing.status !== "missing" && checkpoint.status === "missing") {
          return nextBase;
        }

        const checkpoints = [
          ...thread.checkpoints.filter((entry) => entry.turnId !== checkpoint.turnId),
          checkpoint,
        ]
          .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
          .slice(-MAX_THREAD_CHECKPOINTS);

        // Mid-turn diff updates produce placeholder checkpoints; record the
        // checkpoint, but don't settle a turn its session is still running.
        const turnStillRunning =
          thread.session?.status === "running" && thread.session.activeTurnId === payload.turnId;
        const diffTargetsLatestTurn =
          thread.latestTurn === null || thread.latestTurn.turnId === payload.turnId;

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            checkpoints,
            latestTurn:
              turnStillRunning || !diffTargetsLatestTurn
                ? thread.latestTurn
                : {
                    turnId: payload.turnId,
                    state: checkpointStatusToLatestTurnState(payload.status),
                    requestedAt:
                      thread.latestTurn?.turnId === payload.turnId
                        ? thread.latestTurn.requestedAt
                        : payload.completedAt,
                    startedAt:
                      thread.latestTurn?.turnId === payload.turnId
                        ? (thread.latestTurn.startedAt ?? payload.completedAt)
                        : payload.completedAt,
                    // Checkpoint capture is asynchronous and carries the
                    // timestamp it inherited when capture started — a mid-turn
                    // time for placeholder replacements. The session leaving
                    // "running" already stamped the authoritative turn end;
                    // rewinding it here desynced this read model from the
                    // sqlite projection the continuation gate judges.
                    completedAt:
                      thread.latestTurn?.turnId === payload.turnId
                        ? (thread.latestTurn.completedAt ?? payload.completedAt)
                        : payload.completedAt,
                    assistantMessageId: payload.assistantMessageId,
                  },
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.reverted":
      return decodeForEvent(ThreadRevertedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          const checkpoints = thread.checkpoints
            .filter((entry) => entry.checkpointTurnCount <= payload.turnCount)
            .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
            .slice(-MAX_THREAD_CHECKPOINTS);
          const retainedTurnIds = new Set(checkpoints.map((checkpoint) => checkpoint.turnId));
          const messages = retainThreadMessagesAfterRevert(
            thread.messages,
            retainedTurnIds,
            payload.turnCount,
          ).slice(-MAX_THREAD_MESSAGES);
          const proposedPlans = retainThreadProposedPlansAfterRevert(
            thread.proposedPlans,
            retainedTurnIds,
          ).slice(-200);
          const activities = retainThreadActivitiesAfterRevert(thread.activities, retainedTurnIds);

          const latestCheckpoint = checkpoints.at(-1) ?? null;
          const latestTurn =
            latestCheckpoint === null
              ? null
              : {
                  turnId: latestCheckpoint.turnId,
                  state: checkpointStatusToLatestTurnState(latestCheckpoint.status),
                  requestedAt: latestCheckpoint.completedAt,
                  startedAt: latestCheckpoint.completedAt,
                  completedAt: latestCheckpoint.completedAt,
                  assistantMessageId: latestCheckpoint.assistantMessageId,
                };

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              checkpoints,
              messages,
              proposedPlans,
              activities,
              latestTurn,
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.activity-appended":
      return decodeForEvent(
        ThreadActivityAppendedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const threadIndex = nextBase.threads.findIndex((entry) => entry.id === payload.threadId);
          const thread = nextBase.threads[threadIndex];
          if (!thread) {
            return nextBase;
          }

          const existing = payload.historicalReplay
            ? thread.activities.find((entry) => entry.id === payload.activity.id)
            : undefined;
          const { sequence: _replayedSequence, ...replayed } = payload.activity;
          const activity = existing
            ? {
                ...replayed,
                createdAt: existing.createdAt,
                ...(existing.sequence !== undefined ? { sequence: existing.sequence } : {}),
              }
            : payload.activity;
          const activities = insertThreadActivity(thread.activities, activity);
          // A message the person erased leaves the chat with this marker.
          const erased =
            activity.kind === MESSAGE_ERASED_ACTIVITY_KIND
              ? erasedMessageId(activity.payload)
              : null;

          return {
            ...nextBase,
            threads: patchThreadAt(nextBase.threads, threadIndex, {
              activities,
              ...(erased !== null
                ? { messages: thread.messages.filter((message) => message.id !== erased) }
                : {}),
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );
  }
}
