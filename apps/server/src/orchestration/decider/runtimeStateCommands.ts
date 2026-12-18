import {
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import type * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";

import { OrchestrationCommandInvariantError } from "../Errors.ts";
import { requireThreadNotDeleted } from "../commandInvariants.ts";
import { trimActivityToolRawOutputForStorage } from "../toolRawOutputTrim.ts";
import {
  type DecideOrchestrationCommandFn,
  type DecideOrchestrationCommandResult,
  withEventBase,
} from "./shared.ts";

export type RuntimeStateOrchestrationCommand = Extract<
  OrchestrationCommand,
  {
    type:
      | "thread.session.set"
      | "thread.message.assistant.delta"
      | "thread.message.assistant.complete"
      | "thread.message.reply.post"
      | "thread.message.assistant.media.post"
      | "thread.proposed-plan.upsert"
      | "thread.turn.diff.complete"
      | "thread.revert.complete"
      | "thread.activity.append";
  }
>;

export const decideRuntimeStateCommand = Effect.fn("decideRuntimeStateCommand")(function* ({
  command,
  readModel,
  decide,
}: {
  readonly command: RuntimeStateOrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  readonly decide: DecideOrchestrationCommandFn;
}): Effect.fn.Return<
  DecideOrchestrationCommandResult,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  switch (command.type) {
    case "thread.session.set": {
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.expectedSession !== undefined &&
        (thread.session?.updatedAt !== command.expectedSession.updatedAt ||
          thread.session.activeTurnId !== command.expectedSession.activeTurnId)
      ) {
        return [];
      }
      if (
        command.atomicFollowupTurn !== undefined &&
        (command.session.status !== "ready" || command.session.activeTurnId !== null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "An atomic follow-up turn requires a ready session with no active turn.",
        });
      }
      const sessionSetEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        })),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          session: command.session,
        },
      };
      // Only a session coming alive is activity worth waking a settled thread
      // for — status writes like ready/stopped/error arrive after the fact and
      // must not fight a user's explicit settle. Snooze is deliberately NOT
      // cleared here: snooze never pauses the agent, so its session starting
      // or erroring is not the user re-engaging. Blocked/failed work still
      // surfaces immediately — effectiveSnoozed refuses to classify a thread
      // with a raised hand (approval / input / failure / fresh completion)
      // as snoozed, without spending the return ticket.
      const isSessionActivity =
        command.session.status === "starting" || command.session.status === "running";
      // The provider completion is observed before this command is decided.
      // Stop or a newer turn may win in that gap. Keep the lifecycle settlement,
      // but only enqueue housekeeping while its successful source turn is still
      // current; a late cleanup prompt must never resurrect interrupted work.
      const atomicFollowupIsCurrent =
        command.atomicFollowupTurn !== undefined &&
        thread.latestTurn?.turnId === command.atomicFollowupTurn.sourceTurnId &&
        (thread.latestTurn.state === "running" || thread.latestTurn.state === "completed");
      const followupEvents = atomicFollowupIsCurrent
        ? yield* decide({
            readModel,
            command: {
              type: "thread.turn.start",
              commandId: command.commandId,
              threadId: command.threadId,
              message: command.atomicFollowupTurn.message,
              ...(command.atomicFollowupTurn.modelSelection === undefined
                ? {}
                : { modelSelection: command.atomicFollowupTurn.modelSelection }),
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              createdAt: command.createdAt,
            },
          }).pipe(Effect.map((events) => (Array.isArray(events) ? events : [events])))
        : [];
      // Real activity resets ANY override (settled wakes, active unpins).
      if (thread.settledOverride === null || !isSessionActivity) {
        return followupEvents.length === 0 ? sessionSetEvent : [sessionSetEvent, ...followupEvents];
      }
      const unsettledEvent: Omit<OrchestrationEvent, "sequence"> = {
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
      };
      return [unsettledEvent, sessionSetEvent, ...followupEvents];
    }

    case "thread.message.assistant.delta": {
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
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.delta,
          ...(command.textMode === "replace" ? { textMode: "replace" as const } : {}),
          turnId: command.turnId ?? null,
          streaming: true,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.complete": {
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
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: "",
          turnId: command.turnId ?? null,
          streaming: false,
          ...(command.historicalReplay ? { historicalReplay: true as const } : {}),
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.reply.post": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      // No turn: a reply can land mid-turn or after one, and turn-sensitive
      // consumers (Agent mode, turn completion, Spark summaries) all guard on a
      // non-null turnId, so none of them reads it as a turn's final reply.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.text,
          replyTo: command.replyTo,
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.media.post": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Posted outside any turn (turnId: null) just like reply.post so mid-turn
      // inline images never trip turn-completion or Agent-mode signoff checks.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.text,
          attachments: command.attachments,
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.proposed-plan.upsert": {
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
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: command.proposedPlan,
        },
      };
    }

    case "thread.turn.diff.complete": {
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
        type: "thread.turn-diff-completed",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          checkpointTurnCount: command.checkpointTurnCount,
          checkpointRef: command.checkpointRef,
          status: command.status,
          files: command.files,
          assistantMessageId: command.assistantMessageId ?? null,
          completedAt: command.completedAt,
        },
      };
    }

    case "thread.revert.complete": {
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const revertedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.reverted",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
        },
      };
      // The turns after `turnCount` are gone, and so is any answer they gave
      // a plan: a plan they implemented here or closed is waiting again, so
      // the person decides it afresh instead of it reading as built. A plan
      // implemented in another thread was built there and stays that way.
      const retainedCheckpoints = thread.checkpoints.filter(
        (checkpoint) => checkpoint.checkpointTurnCount <= command.turnCount,
      );
      const retainedTurnIds = new Set<string>(
        retainedCheckpoints.map((checkpoint) => checkpoint.turnId),
      );
      const keptUntil = retainedCheckpoints.reduce(
        (latest, checkpoint) => (checkpoint.completedAt > latest ? checkpoint.completedAt : latest),
        "",
      );
      const reopenedPlans = thread.proposedPlans.flatMap((plan) => {
        if (plan.turnId !== null && !retainedTurnIds.has(plan.turnId)) return [];
        const undoImplemented =
          plan.implementedAt !== null &&
          plan.implementedAt > keptUntil &&
          plan.implementationThreadId === thread.id;
        const undoClosed = plan.closedAt !== null && plan.closedAt > keptUntil;
        if (!undoImplemented && !undoClosed) return [];
        return [
          {
            ...plan,
            ...(undoImplemented ? { implementedAt: null, implementationThreadId: null } : {}),
            ...(undoClosed ? { closedAt: null } : {}),
            updatedAt: command.createdAt,
          },
        ];
      });
      if (reopenedPlans.length === 0) return revertedEvent;
      const reopenEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      for (const proposedPlan of reopenedPlans) {
        reopenEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          causationEventId: revertedEvent.eventId,
          type: "thread.proposed-plan-upserted",
          payload: { threadId: command.threadId, proposedPlan },
        });
      }
      return [revertedEvent, ...reopenEvents];
    }

    case "thread.activity.append": {
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const requestId =
        typeof command.activity.payload === "object" &&
        command.activity.payload !== null &&
        "requestId" in command.activity.payload &&
        typeof (command.activity.payload as { requestId?: unknown }).requestId === "string"
          ? ((command.activity.payload as { requestId: string })
              .requestId as OrchestrationEvent["metadata"]["requestId"])
          : undefined;
      const activityAppendedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          ...(requestId !== undefined ? { metadata: { requestId } } : {}),
        })),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          // Cap oversized tool rawOutput before the payload is persisted —
          // every byte stored here lands in BOTH the event store and the
          // activity projection, forever.
          activity: trimActivityToolRawOutputForStorage(command.activity),
          ...(command.historicalReplay ? { historicalReplay: true as const } : {}),
        },
      };
      // An approval or user-input request is blocked-on-you work — it must
      // never stay hidden inside a settled slim row.
      const wakesSettledThread =
        command.activity.kind === "approval.requested" ||
        command.activity.kind === "user-input.requested";
      // Real activity resets ANY override (settled wakes, active unpins).
      if (thread.settledOverride === null || !wakesSettledThread) {
        return activityAppendedEvent;
      }
      const unsettledEvent: Omit<OrchestrationEvent, "sequence"> = {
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
      };
      return [unsettledEvent, activityAppendedEvent];
    }
  }
});
