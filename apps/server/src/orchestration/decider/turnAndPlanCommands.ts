import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  MESSAGE_ERASED_ACTIVITY_KIND,
  messageErasedActivityId,
} from "@t3tools/shared/messageErase";
import { isHeldMessageId } from "@t3tools/shared/heldMessages";
import {
  isProjectStorageCleanupMessageId,
  VM_AGENT_TASK_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/automaticMessages";
import { waitingProposedPlan } from "@t3tools/shared/proposedPlans";
import { isVibeBuilderPickup } from "@t3tools/shared/vibe";
import { isResumePrompt } from "@t3tools/shared/resumePrompt";
import {
  EventId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import type * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";

import { OrchestrationCommandInvariantError } from "../Errors.ts";
import { requireThreadNotArchived, requireThreadNotDeleted } from "../commandInvariants.ts";
import { type DecideOrchestrationCommandResult, withEventBase } from "./shared.ts";

export type TurnAndPlanOrchestrationCommand = Extract<
  OrchestrationCommand,
  {
    type:
      | "thread.queued-message.remove"
      | "thread.message.erase"
      | "thread.queued-message.send-now"
      | "thread.turn.start"
      | "thread.turn.interrupt"
      | "thread.queued-turn.promote"
      | "thread.capacity-queue.promote"
      | "thread.task.stop"
      | "thread.approval.respond"
      | "thread.user-input.respond"
      | "thread.checkpoint.revert"
      | "thread.session.stop"
      | "thread.plan.refresh"
      | "thread.proposed-plan.close"
      | "thread.proposed-plan.reopen"
      | "thread.voice-transcript.record";
  }
>;

export const decideTurnAndPlanCommand = Effect.fn("decideTurnAndPlanCommand")(function* ({
  command,
  readModel,
}: {
  readonly command: TurnAndPlanOrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
}): Effect.fn.Return<
  DecideOrchestrationCommandResult,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  switch (command.type) {
    case "thread.queued-message.remove": {
      yield* requireThreadNotDeleted({
        command,
        readModel,
        threadId: command.threadId,
      });
      // A scheduled task's prompt waits in the same queue. Its scheduler takes
      // it back before reporting that the task did not run.
      if (
        !isHeldMessageId(command.messageId) &&
        !command.messageId.startsWith(VM_AGENT_TASK_MESSAGE_ID_PREFIX)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Only a queued message can be removed from the queue.",
        });
      }
      // The engine checks this message's durable delivery state in the
      // transaction. The command read model can omit messages from before startup.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: {
            id: EventId.make(`queue-remove:${command.commandId}`),
            kind: "queue.message-removed",
            tone: "info",
            summary: "Queued message removed",
            payload: { messageId: command.messageId },
            turnId: null,
            createdAt: command.createdAt,
          },
        },
      };
    }

    case "thread.message.erase": {
      const thread = yield* requireThreadNotDeleted({
        command,
        readModel,
        threadId: command.threadId,
      });
      // Always stop any live turn or queued/retrying send before erasing so the
      // user never has to click Stop first, and so a pending obligation created
      // after server boot (which `readModel.pendingWork` does not track) cannot
      // race the transcript scrub. Only attach `turnId` when a turn is actually
      // running so an already-completed turn keeps its status.
      const activeTurnId =
        thread.session?.status === "running" && thread.session.activeTurnId !== null
          ? thread.session.activeTurnId
          : undefined;
      // No "does the message exist?" check: the command read model boots with
      // empty message lists (see the queued-message remove above). The reactor
      // re-reads durable state and does nothing for a message that is gone.
      return [
        {
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.turn-interrupt-requested",
          payload: {
            threadId: command.threadId,
            ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
            createdAt: command.createdAt,
          },
        },
        {
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.activity-appended",
          payload: {
            threadId: command.threadId,
            activity: {
              id: EventId.make(messageErasedActivityId(command.messageId)),
              kind: MESSAGE_ERASED_ACTIVITY_KIND,
              tone: "info",
              summary: "Message deleted",
              payload: { messageId: command.messageId },
              turnId: null,
              createdAt: command.createdAt,
            },
          },
        },
      ];
    }

    case "thread.queued-message.send-now": {
      yield* requireThreadNotDeleted({
        command,
        readModel,
        threadId: command.threadId,
      });
      // A stale client can still offer Send again after the board has received
      // a late acknowledgement. Only Vibe reconciles that receipt under its lock.
      if (isVibeBuilderPickup(command.messageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Retry the item in Vibe so the board can check whether it was already delivered.",
        });
      }
      // Besides a queued message, this is "Send again" for a
      // delivery that failed for good, and those have ordinary ids. The
      // reactor revives only a queued message or a cancelled delivery.
      //
      // No "is it still queued?" check, for the same reason the remove case
      // above skips one: the command read model boots with empty message
      // lists, so any message from before the last restart reads as absent and
      // the command would fail as an invariant violation — and a long-parked
      // queued message is exactly what someone reaches for this button to
      // rescue. The reactor re-reads durable state and no-ops if there is
      // nothing left to send.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.queued-message-send-now-requested",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.turn.start": {
      const storageCleanup = isProjectStorageCleanupMessageId(command.message.messageId);
      const requireTarget = storageCleanup ? requireThreadNotArchived : requireThreadNotDeleted;
      const targetThread = yield* requireTarget({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        storageCleanup &&
        (targetThread.settledOverride === "settled" ||
          (targetThread.snoozedUntil && targetThread.snoozedUntil > command.createdAt) ||
          waitingProposedPlan(targetThread.proposedPlans) !== null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This chat is paused or waiting on a plan decision.",
        });
      }
      // A start meant only for work in progress (moving a working chat to
      // another model) is refused once that turn is over. The client decided
      // from a snapshot; by the time the command lands the chat may have
      // stopped, and starting it then would resume a stopped chat. Refusing,
      // rather than quietly recording nothing, lets the client report that the
      // chat was changed but not moved.
      if (
        command.expectedActiveTurnId !== undefined &&
        (targetThread.session?.status !== "running" ||
          targetThread.session.activeTurnId !== command.expectedActiveTurnId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This chat is no longer working on the turn this was meant for.",
        });
      }
      const expectedResume = command.expectedResumeSource;
      if (
        expectedResume !== undefined &&
        (targetThread.latestTurn?.turnId !== expectedResume.turnId ||
          targetThread.session?.updatedAt !== expectedResume.sessionUpdatedAt ||
          (targetThread.messages.findLast((message) => message.role === "user")?.id ?? null) !==
            expectedResume.latestUserMessageId ||
          targetThread.settledOverride === "settled")
      )
        return [];
      const sourceProposedPlan = command.sourceProposedPlan;
      const sourceThread = sourceProposedPlan
        ? yield* requireThreadNotDeleted({
            readModel,
            command,
            threadId: sourceProposedPlan.threadId,
          })
        : null;
      const sourcePlan =
        sourceProposedPlan && sourceThread
          ? sourceThread.proposedPlans.find((entry) => entry.id === sourceProposedPlan.planId)
          : null;
      if (sourceProposedPlan && !sourcePlan) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan.planId}' does not exist on thread '${sourceProposedPlan.threadId}'.`,
        });
      }
      if (sourceThread && sourceThread.projectId !== targetThread.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan?.planId}' belongs to thread '${sourceThread.id}' in a different project.`,
        });
      }
      // A person who answers a waiting plan with a Build or Agent message has
      // approved it: "go ahead", or switching modes and continuing, is how most
      // plans get built (both cases in the 2026-10-10 report), and switching
      // back to Build is the documented way to apply a plan. It is recorded at
      // once and the turn carries the plan, so every client shows it as the
      // work in progress and it never comes back as the plan to approve.
      // Implementing a different plan instead closes the waiting one. Plan mode
      // keeps refining. Only the person decides, typing or through the
      // orchestrator that relays them: housekeeping (agent-loop), resumes
      // ("pick up where you left off" is not an answer), delegated runs, and
      // another agent's question never settle a plan.
      // Rule: @t3tools/shared/proposedPlans.
      const sentByPerson =
        command.message.inputOrigin !== "agent-loop" &&
        expectedResume === undefined &&
        // Moving a working chat to another model is not an answer to its plan.
        command.expectedActiveTurnId === undefined &&
        !isResumePrompt(command.message.text) &&
        command.message.delegationId === undefined &&
        (command.message.senderThreadId === undefined ||
          isOrchestratorThreadId(command.message.senderThreadId));
      const waitingPlan =
        targetThread.interactionMode !== "plan" && sentByPerson
          ? waitingProposedPlan(targetThread.proposedPlans)
          : null;
      const implementsWaitingPlanImplicitly =
        waitingPlan !== null && sourceProposedPlan === undefined;
      const implementsAnotherPlan =
        waitingPlan !== null &&
        sourceProposedPlan !== undefined &&
        !(
          sourceProposedPlan.threadId === targetThread.id &&
          sourceProposedPlan.planId === waitingPlan.id
        );
      const turnSourceProposedPlan =
        sourceProposedPlan ??
        (implementsWaitingPlanImplicitly && waitingPlan !== null
          ? { threadId: targetThread.id, planId: waitingPlan.id }
          : undefined);
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          ...(command.message.senderThreadId !== undefined
            ? { senderThreadId: command.message.senderThreadId }
            : {}),
          ...(command.message.senderThreadTitle !== undefined
            ? { senderThreadTitle: command.message.senderThreadTitle }
            : {}),
          ...(command.message.inputOrigin !== undefined
            ? { inputOrigin: command.message.inputOrigin }
            : {}),
          ...(command.message.delegationId !== undefined
            ? { delegationId: command.message.delegationId }
            : {}),
          attachments: command.message.attachments,
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const turnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        causationEventId: userMessageEvent.eventId,
        type: "thread.turn-start-requested",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(command.titleSeed !== undefined ? { titleSeed: command.titleSeed } : {}),
          runtimeMode: targetThread.runtimeMode,
          interactionMode: targetThread.interactionMode,
          ...(turnSourceProposedPlan !== undefined
            ? { sourceProposedPlan: turnSourceProposedPlan }
            : {}),
          createdAt: command.createdAt,
        },
      };
      // Real activity resets ANY override: it wakes an explicitly settled
      // thread, and it clears a keep-active pin back to neutral so the
      // thread can auto-settle again after this burst of work goes stale.
      // A snooze clears the same way — sending a message to a snoozed
      // thread is the user re-engaging, so the return ticket is spent.
      const lifecycleResetEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      if (!storageCleanup && targetThread.settledOverride !== null) {
        lifecycleResetEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.unsettled",
          payload: {
            threadId: command.threadId,
            reason: "activity",
            updatedAt: command.createdAt,
          },
        });
      }
      if (!storageCleanup && targetThread.snoozedUntil != null) {
        lifecycleResetEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.unsnoozed",
          payload: {
            threadId: command.threadId,
            reason: "activity",
            updatedAt: command.createdAt,
          },
        });
      }
      const planDecisionEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      if (waitingPlan !== null && (implementsWaitingPlanImplicitly || implementsAnotherPlan)) {
        planDecisionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          causationEventId: turnStartRequestedEvent.eventId,
          type: "thread.proposed-plan-upserted",
          payload: {
            threadId: command.threadId,
            proposedPlan: implementsWaitingPlanImplicitly
              ? {
                  ...waitingPlan,
                  implementedAt: command.createdAt,
                  implementationThreadId: targetThread.id,
                  updatedAt: command.createdAt,
                }
              : { ...waitingPlan, closedAt: command.createdAt, updatedAt: command.createdAt },
          },
        });
      }
      return [
        ...lifecycleResetEvents,
        userMessageEvent,
        turnStartRequestedEvent,
        ...planDecisionEvents,
      ];
    }

    case "thread.turn.interrupt": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.turn-interrupt-requested",
        payload: {
          threadId: command.threadId,
          ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
          ...(command.keepQueuedMessages === true ? { keepQueuedMessages: true } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.queued-turn.promote": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.queued-turn-promote-requested",
        payload: {
          threadId: command.threadId,
          ...(command.messageIds !== undefined ? { messageIds: command.messageIds } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.capacity-queue.promote": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.capacity-queue-promote-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.task.stop": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Deliberately no check that the task is still known to the read model:
      // the task list is folded from an append-only activity stream on the
      // client, and refusing a stop for a task we cannot see would turn a
      // harmless no-op into a failed command exactly when the user is trying
      // to kill something that has gone off the rails.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            taskId: command.taskId,
          },
        })),
        type: "thread.task-stop-requested",
        payload: {
          threadId: command.threadId,
          taskId: command.taskId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.approval.respond": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        })),
        type: "thread.approval-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          decision: command.decision,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.user-input.respond": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        })),
        type: "thread.user-input-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          answers: command.answers,
          ...(command.changesAutomaticAnswer ? { changesAutomaticAnswer: true } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.checkpoint.revert": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.checkpoint-revert-requested",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.stop": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.session-stop-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.plan.refresh": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.plan-refresh-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.proposed-plan.close":
    case "thread.proposed-plan.reopen": {
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const plan = thread.proposedPlans.find((candidate) => candidate.id === command.planId);
      if (plan === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Plan '${command.planId}' does not exist on thread '${command.threadId}'.`,
        });
      }
      // An implemented plan is history either way: its work already started.
      if (plan.implementedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Plan '${command.planId}' was already implemented.`,
        });
      }
      const closing = command.type === "thread.proposed-plan.close";
      // Repeating either is harmless: a second tap must not fail or append.
      if ((plan.closedAt !== null) === closing) return [];
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: {
            ...plan,
            closedAt: closing ? command.createdAt : null,
            updatedAt: command.createdAt,
          },
        },
      };
    }

    case "thread.voice-transcript.record": {
      // Only the orchestrator thread has a voice conversation to mirror, and
      // keeping the surface this narrow means no other thread can ever grow
      // provider-less messages through this command.
      if (!isOrchestratorThreadId(command.threadId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Voice transcripts can only be recorded on the orchestrator thread, not '${command.threadId}'.`,
        });
      }
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Plain message-sent events with no turn: the spoken reply already
      // happened, so nothing here may start provider work. Turn-sensitive
      // consumers all guard on a non-null turnId.
      return yield* Effect.forEach(command.entries, (entry) =>
        Effect.map(
          withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          (eventBase): Omit<OrchestrationEvent, "sequence"> => ({
            ...eventBase,
            type: "thread.message-sent",
            payload: {
              threadId: command.threadId,
              messageId: entry.messageId,
              role: entry.role,
              text: entry.text,
              // The user rows carry the same origin dictation uses, so the
              // existing "Transcribed" badge renders without new UI.
              ...(entry.role === "user" ? { inputOrigin: "transcription" as const } : {}),
              voiceTranscript: true,
              turnId: null,
              streaming: false,
              createdAt: command.createdAt,
              updatedAt: command.createdAt,
            },
          }),
        ),
      );
    }
  }
});
