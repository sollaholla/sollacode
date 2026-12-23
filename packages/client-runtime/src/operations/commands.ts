import {
  CommandId,
  ORCHESTRATION_WS_METHODS,
  type ClientOrchestrationCommand,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  type EnvironmentRpcFailure,
  type EnvironmentRpcSuccess,
  type EnvironmentRpcUnavailableError,
  request,
} from "../rpc/client.ts";
import { dispatchOrDeferThreadCommand } from "./deferredThreadCommands.ts";

type CommandType = ClientOrchestrationCommand["type"];
type CommandOf<T extends CommandType> = Extract<ClientOrchestrationCommand, { readonly type: T }>;
type CommandInput<T extends CommandType> = Omit<
  CommandOf<T>,
  "type" | "commandId" | "createdAt"
> & {
  readonly commandId?: CommandId;
} & ("createdAt" extends keyof CommandOf<T>
    ? {
        readonly createdAt?: CommandOf<T>["createdAt"];
      }
    : {});

export type CreateProjectInput = CommandInput<"project.create">;
export type UpdateProjectInput = CommandInput<"project.meta.update">;
export type DeleteProjectInput = CommandInput<"project.delete">;
export type CreateThreadInput = CommandInput<"thread.create">;
export type ForkThreadInput = CommandInput<"thread.fork">;
export type DeleteThreadInput = CommandInput<"thread.delete">;
export type ArchiveThreadInput = CommandInput<"thread.archive">;
export type UnarchiveThreadInput = CommandInput<"thread.unarchive">;
export type SettleThreadInput = CommandInput<"thread.settle">;
export type UnsettleThreadInput = CommandInput<"thread.unsettle">;
export type SnoozeThreadInput = CommandInput<"thread.snooze">;
export type UnsnoozeThreadInput = CommandInput<"thread.unsnooze">;
export type UpdateThreadMetadataInput = CommandInput<"thread.meta.update">;
export type SetThreadRuntimeModeInput = CommandInput<"thread.runtime-mode.set">;
export type SetThreadInteractionModeInput = CommandInput<"thread.interaction-mode.set">;
export type StartThreadTurnInput = CommandInput<"thread.turn.start">;
export type InterruptThreadTurnInput = CommandInput<"thread.turn.interrupt">;
export type PromoteQueuedThreadTurnsInput = CommandInput<"thread.queued-turn.promote">;
export type PromoteThreadCapacityQueueInput = CommandInput<"thread.capacity-queue.promote">;
export type StopThreadTaskInput = CommandInput<"thread.task.stop">;
export type RespondToThreadApprovalInput = CommandInput<"thread.approval.respond">;
export type RespondToThreadUserInputInput = CommandInput<"thread.user-input.respond">;
export type RevertThreadCheckpointInput = CommandInput<"thread.checkpoint.revert">;
export type StopThreadSessionInput = CommandInput<"thread.session.stop">;
export type RefreshThreadPlanInput = CommandInput<"thread.plan.refresh">;
export type CloseProposedPlanInput = CommandInput<"thread.proposed-plan.close">;
export type ReopenProposedPlanInput = CommandInput<"thread.proposed-plan.reopen">;
export type RecordThreadVoiceTranscriptInput = CommandInput<"thread.voice-transcript.record">;

type DispatchTag = typeof ORCHESTRATION_WS_METHODS.dispatchCommand;
type CommandEffect = Effect.Effect<
  EnvironmentRpcSuccess<DispatchTag>,
  EnvironmentRpcFailure<DispatchTag> | EnvironmentRpcUnavailableError,
  Crypto.Crypto | EnvironmentSupervisor
>;

function commandId(input: { readonly commandId?: CommandId }) {
  return Effect.gen(function* () {
    if (input.commandId !== undefined) {
      return input.commandId;
    }
    const crypto = yield* Crypto.Crypto;
    return yield* crypto.randomUUIDv4.pipe(Effect.orDie, Effect.map(CommandId.make));
  });
}

function timestampedCommandMetadata(input: {
  readonly commandId?: CommandId;
  readonly createdAt?: string;
}) {
  return Effect.all({
    commandId: commandId(input),
    createdAt:
      input.createdAt === undefined
        ? DateTime.now.pipe(Effect.map(DateTime.formatIso))
        : Effect.succeed(input.createdAt),
  });
}

function requestResponseCommandId(
  type: "thread.approval.respond" | "thread.user-input.respond",
  input: {
    readonly commandId?: CommandId;
    readonly threadId: string;
    readonly requestId: string;
  },
): CommandId {
  return (
    input.commandId ??
    CommandId.make(`${type}:${JSON.stringify([input.threadId, input.requestId])}`)
  );
}

function dispatch(command: ClientOrchestrationCommand) {
  return request(ORCHESTRATION_WS_METHODS.dispatchCommand, command);
}

export const createProject: (input: CreateProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.createProject",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "project.create",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const updateProject: (input: UpdateProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.updateProject",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "project.meta.update",
    commandId: yield* commandId(input),
  });
});

export const deleteProject: (input: DeleteProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.deleteProject",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "project.delete",
    commandId: yield* commandId(input),
  });
});

export const createThread: (input: CreateThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.createThread",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.create",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const forkThread: (input: ForkThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.forkThread",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.fork",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const deleteThread = Effect.fn("EnvironmentCommands.deleteThread")(function* (
  input: DeleteThreadInput,
) {
  return yield* dispatchOrDeferThreadCommand({
    ...input,
    type: "thread.delete",
    commandId: yield* commandId(input),
  });
});

export const archiveThread = Effect.fn("EnvironmentCommands.archiveThread")(function* (
  input: ArchiveThreadInput,
) {
  return yield* dispatchOrDeferThreadCommand({
    ...input,
    type: "thread.archive",
    commandId: yield* commandId(input),
  });
});

export const unarchiveThread = Effect.fn("EnvironmentCommands.unarchiveThread")(function* (
  input: UnarchiveThreadInput,
) {
  return yield* dispatchOrDeferThreadCommand({
    ...input,
    type: "thread.unarchive",
    commandId: yield* commandId(input),
  });
});

export const settleThread = Effect.fn("EnvironmentCommands.settleThread")(function* (
  input: SettleThreadInput,
) {
  return yield* dispatchOrDeferThreadCommand({
    ...input,
    type: "thread.settle",
    commandId: yield* commandId(input),
  });
});

export const unsettleThread = Effect.fn("EnvironmentCommands.unsettleThread")(function* (
  input: UnsettleThreadInput,
) {
  return yield* dispatchOrDeferThreadCommand({
    ...input,
    type: "thread.unsettle",
    commandId: yield* commandId(input),
  });
});

export const snoozeThread: (input: SnoozeThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.snoozeThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.snooze",
    commandId: yield* commandId(input),
  });
});

export const unsnoozeThread: (input: UnsnoozeThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unsnoozeThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unsnooze",
    commandId: yield* commandId(input),
  });
});

export const updateThreadMetadata: (input: UpdateThreadMetadataInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.updateThreadMetadata",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.meta.update",
    commandId: yield* commandId(input),
  });
});

export const setThreadRuntimeMode: (input: SetThreadRuntimeModeInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.setThreadRuntimeMode",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.runtime-mode.set",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const setThreadInteractionMode: (input: SetThreadInteractionModeInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.setThreadInteractionMode")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.interaction-mode.set",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export type EraseMessageInput = CommandInput<"thread.message.erase">;
/** Deletes one message for good; the server refuses while the chat is working. */
export const eraseMessage: (input: EraseMessageInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.eraseMessage",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, ...metadata, type: "thread.message.erase" });
});

export type RemoveQueuedMessageInput = CommandInput<"thread.queued-message.remove">;
export const removeQueuedMessage: (input: RemoveQueuedMessageInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.removeQueuedMessage",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, ...metadata, type: "thread.queued-message.remove" });
});

export type SendQueuedMessageNowInput = CommandInput<"thread.queued-message.send-now">;
export const sendQueuedMessageNow: (input: SendQueuedMessageNowInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.sendQueuedMessageNow",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, ...metadata, type: "thread.queued-message.send-now" });
});

export const startThreadTurn: (input: StartThreadTurnInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.startThreadTurn",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.turn.start",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const interruptThreadTurn: (input: InterruptThreadTurnInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.interruptThreadTurn",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.turn.interrupt",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const promoteQueuedThreadTurns: (input: PromoteQueuedThreadTurnsInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.promoteQueuedThreadTurns")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.queued-turn.promote",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const promoteThreadCapacityQueue: (input: PromoteThreadCapacityQueueInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.promoteThreadCapacityQueue")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.capacity-queue.promote",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const stopThreadTask: (input: StopThreadTaskInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.stopThreadTask",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.task.stop",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const respondToThreadApproval: (input: RespondToThreadApprovalInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.respondToThreadApproval")(function* (input) {
    const metadata = yield* timestampedCommandMetadata({
      ...input,
      commandId: requestResponseCommandId("thread.approval.respond", input),
    });
    return yield* dispatch({
      ...input,
      type: "thread.approval.respond",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

/**
 * Answers a question card. An open card takes one answer, so its command id is
 * fixed and a second send is ignored. With `changesAutomaticAnswer` the card is
 * closed already and each send is a new answer, with an id of its own.
 */
export const respondToThreadUserInput: (input: RespondToThreadUserInputInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.respondToThreadUserInput")(function* (input) {
    const metadata = yield* timestampedCommandMetadata({
      ...input,
      commandId: input.changesAutomaticAnswer
        ? CommandId.make(`thread.user-input.respond:change:${yield* commandId(input)}`)
        : requestResponseCommandId("thread.user-input.respond", input),
    });
    return yield* dispatch({
      ...input,
      type: "thread.user-input.respond",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const revertThreadCheckpoint: (input: RevertThreadCheckpointInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.revertThreadCheckpoint")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.checkpoint.revert",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const stopThreadSession: (input: StopThreadSessionInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.stopThreadSession",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.session.stop",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

/**
 * Ask the server to re-derive the thread's task list from the conversation.
 *
 * Sends no message and starts no turn — the plan panel updates on its own when
 * the refresh lands, so this is safe to trigger mid-turn.
 */
export const refreshThreadPlan: (input: RefreshThreadPlanInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.refreshThreadPlan",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.plan.refresh",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

/**
 * Close a plan without implementing it, so its thread stops waiting on it.
 * Sends nothing to the agent; Reopen undoes it.
 */
export const closeProposedPlan: (input: CloseProposedPlanInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.closeProposedPlan",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.proposed-plan.close",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const reopenProposedPlan: (input: ReopenProposedPlanInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.reopenProposedPlan",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.proposed-plan.reopen",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const recordThreadVoiceTranscript: (
  input: RecordThreadVoiceTranscriptInput,
) => CommandEffect = Effect.fn("EnvironmentCommands.recordThreadVoiceTranscript")(
  function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.voice-transcript.record",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  },
);
