import {
  enqueueThreadTurn,
  updateOutboxMessage,
  type EnqueueThreadTurnInput,
} from "../operations/messageOutbox.ts";
import {
  eraseMessage,
  removeQueuedMessage,
  type EraseMessageInput,
  type RemoveQueuedMessageInput,
} from "../operations/commands.ts";
import { sendQueuedMessageNow, type SendQueuedMessageNowInput } from "../operations/commands.ts";
import * as Crypto from "effect/Crypto";
import { Atom } from "effect/unstable/reactivity";
import { scopedThreadKey, scopeThreadRef } from "../environment/index.ts";
import { markThreadManuallyStopped, markThreadUserMessageSent } from "./taskCompletionSound.ts";

import {
  type AtomCommandConcurrency,
  createAtomCommandScheduler,
  createEnvironmentCommand,
} from "./runtime.ts";
import {
  type ArchiveThreadInput,
  type CreateThreadInput,
  type ForkThreadInput,
  type DeleteThreadInput,
  type InterruptThreadTurnInput,
  type PromoteQueuedThreadTurnsInput,
  type PromoteThreadCapacityQueueInput,
  type RespondToThreadApprovalInput,
  type RespondToThreadUserInputInput,
  type RevertThreadCheckpointInput,
  type SetThreadInteractionModeInput,
  type SetThreadRuntimeModeInput,
  type SettleThreadInput,
  type SnoozeThreadInput,
  type StartThreadTurnInput,
  type StopThreadSessionInput,
  type StopThreadTaskInput,
  type RefreshThreadPlanInput,
  type CloseProposedPlanInput,
  type ReopenProposedPlanInput,
  type RecordThreadVoiceTranscriptInput,
  type UnarchiveThreadInput,
  type UnsettleThreadInput,
  type UnsnoozeThreadInput,
  type UpdateThreadMetadataInput,
  archiveThread,
  createThread,
  forkThread,
  deleteThread,
  interruptThreadTurn,
  promoteQueuedThreadTurns,
  promoteThreadCapacityQueue,
  respondToThreadApproval,
  respondToThreadUserInput,
  revertThreadCheckpoint,
  setThreadInteractionMode,
  setThreadRuntimeMode,
  settleThread,
  snoozeThread,
  startThreadTurn,
  stopThreadSession,
  stopThreadTask,
  refreshThreadPlan,
  closeProposedPlan,
  reopenProposedPlan,
  recordThreadVoiceTranscript,
  unarchiveThread,
  unsettleThread,
  unsnoozeThread,
  updateThreadMetadata,
} from "../operations/commands.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { DeferredThreadCommandStore } from "../platform/persistence.ts";

export type {
  ArchiveThreadInput,
  CreateThreadInput,
  ForkThreadInput,
  DeleteThreadInput,
  InterruptThreadTurnInput,
  PromoteQueuedThreadTurnsInput,
  RecordThreadVoiceTranscriptInput,
  RefreshThreadPlanInput,
  CloseProposedPlanInput,
  ReopenProposedPlanInput,
  RespondToThreadApprovalInput,
  RespondToThreadUserInputInput,
  RevertThreadCheckpointInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  SettleThreadInput,
  SnoozeThreadInput,
  StartThreadTurnInput,
  StopThreadSessionInput,
  StopThreadTaskInput,
  UnarchiveThreadInput,
  UnsettleThreadInput,
  UnsnoozeThreadInput,
  UpdateThreadMetadataInput,
} from "../operations/commands.ts";

type ThreadCommandTarget = {
  readonly environmentId: string;
  readonly input: { readonly threadId: string };
};

/**
 * Stop commands must be able to overtake a hung command for the same thread.
 * Putting them in the normal serial lane can strand Stop behind the turn it is
 * supposed to release, so these control commands intentionally bypass it.
 */
export const threadControlCommandConcurrency = {
  mode: "parallel",
} as const satisfies AtomCommandConcurrency<ThreadCommandTarget>;

export function createThreadEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry | Crypto.Crypto | DeferredThreadCommandStore | R,
    E
  >,
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
      JSON.stringify([environmentId, input.threadId]),
  };
  return {
    create: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:create",
      execute: (input: CreateThreadInput) => createThread(input),
      scheduler,
      concurrency,
    }),
    fork: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:fork",
      execute: (input: ForkThreadInput) => forkThread(input),
      scheduler,
      concurrency,
    }),
    delete: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:delete",
      execute: (input: DeleteThreadInput) => deleteThread(input),
      scheduler,
      concurrency,
    }),
    archive: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:archive",
      execute: (input: ArchiveThreadInput) => archiveThread(input),
      scheduler,
      concurrency,
    }),
    unarchive: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unarchive",
      execute: (input: UnarchiveThreadInput) => unarchiveThread(input),
      scheduler,
      concurrency,
    }),
    settle: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:settle",
      execute: (input: SettleThreadInput) => settleThread(input),
      scheduler,
      concurrency,
    }),
    unsettle: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unsettle",
      execute: (input: UnsettleThreadInput) => unsettleThread(input),
      scheduler,
      concurrency,
    }),
    snooze: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:snooze",
      execute: (input: SnoozeThreadInput) => snoozeThread(input),
      scheduler,
      concurrency,
    }),
    unsnooze: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unsnooze",
      execute: (input: UnsnoozeThreadInput) => unsnoozeThread(input),
      scheduler,
      concurrency,
    }),
    updateMetadata: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:update-metadata",
      execute: (input: UpdateThreadMetadataInput) => updateThreadMetadata(input),
      scheduler,
      concurrency,
    }),
    setRuntimeMode: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-runtime-mode",
      execute: (input: SetThreadRuntimeModeInput) => setThreadRuntimeMode(input),
      scheduler,
      concurrency,
    }),
    setInteractionMode: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-interaction-mode",
      execute: (input: SetThreadInteractionModeInput) => setThreadInteractionMode(input),
      scheduler,
      concurrency,
    }),
    eraseMessage: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:erase-message",
      execute: (input: EraseMessageInput) => eraseMessage(input),
      scheduler,
      concurrency,
    }),
    removeQueuedMessage: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:remove-queued-message",
      execute: (input: RemoveQueuedMessageInput) => removeQueuedMessage(input),
      scheduler,
      concurrency,
    }),
    sendQueuedMessageNow: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:send-queued-message-now",
      execute: (input: SendQueuedMessageNowInput, _registry, environmentId) => {
        markThreadUserMessageSent(scopedThreadKey(scopeThreadRef(environmentId, input.threadId)));
        return sendQueuedMessageNow(input);
      },
      scheduler,
      // Shares the control-command lane with Stop: a force-send is a stop, and
      // running it at ordinary command concurrency would let it queue behind
      // whatever it is trying to interrupt.
      concurrency: threadControlCommandConcurrency,
    }),
    enqueueTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:enqueue-turn",
      execute: (input: EnqueueThreadTurnInput, _registry, environmentId) => {
        markThreadUserMessageSent(scopedThreadKey(scopeThreadRef(environmentId, input.threadId)));
        return enqueueThreadTurn(input);
      },
      // A local durable write must not wait behind a stalled network request.
      concurrency: { mode: "parallel" },
    }),
    updateOutboxMessage: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:update-outbox-message",
      execute: (input: Parameters<typeof updateOutboxMessage>[0]) => updateOutboxMessage(input),
      concurrency: { mode: "parallel" },
    }),
    startTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:start-turn",
      execute: (input: StartThreadTurnInput, _registry, environmentId) => {
        markThreadUserMessageSent(scopedThreadKey(scopeThreadRef(environmentId, input.threadId)));
        return startThreadTurn(input);
      },
      scheduler,
      concurrency,
    }),
    recordVoiceTranscript: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:record-voice-transcript",
      execute: (input: RecordThreadVoiceTranscriptInput) => recordThreadVoiceTranscript(input),
      scheduler,
      concurrency,
    }),
    interruptTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:interrupt-turn",
      execute: (input: InterruptThreadTurnInput, _registry, environmentId) => {
        markThreadManuallyStopped(
          scopedThreadKey(scopeThreadRef(environmentId, input.threadId)),
          input.turnId,
        );
        return interruptThreadTurn(input);
      },
      scheduler,
      concurrency: threadControlCommandConcurrency,
    }),
    promoteQueuedTurns: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:promote-queued-turns",
      execute: (input: PromoteQueuedThreadTurnsInput) => promoteQueuedThreadTurns(input),
      scheduler,
      concurrency: threadControlCommandConcurrency,
    }),
    promoteCapacityQueue: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:promote-capacity-queue",
      execute: (input: PromoteThreadCapacityQueueInput) => promoteThreadCapacityQueue(input),
      scheduler,
      concurrency: threadControlCommandConcurrency,
    }),
    stopTask: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:stop-task",
      execute: (input: StopThreadTaskInput) => stopThreadTask(input),
      scheduler,
      concurrency: threadControlCommandConcurrency,
    }),
    respondToApproval: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:respond-to-approval",
      execute: (input: RespondToThreadApprovalInput) => respondToThreadApproval(input),
      scheduler,
      concurrency,
    }),
    respondToUserInput: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:respond-to-user-input",
      execute: (input: RespondToThreadUserInputInput) => respondToThreadUserInput(input),
      scheduler,
      concurrency,
    }),
    revertCheckpoint: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:revert-checkpoint",
      execute: (input: RevertThreadCheckpointInput) => revertThreadCheckpoint(input),
      scheduler,
      concurrency,
    }),
    stopSession: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:stop-session",
      execute: (input: StopThreadSessionInput, _registry, environmentId) => {
        markThreadManuallyStopped(scopedThreadKey(scopeThreadRef(environmentId, input.threadId)));
        return stopThreadSession(input);
      },
      scheduler,
      concurrency: threadControlCommandConcurrency,
    }),
    refreshPlan: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:refresh-plan",
      execute: (input: RefreshThreadPlanInput) => refreshThreadPlan(input),
      scheduler,
      concurrency,
    }),
    closeProposedPlan: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:close-proposed-plan",
      execute: (input: CloseProposedPlanInput) => closeProposedPlan(input),
      scheduler,
      concurrency,
    }),
    reopenProposedPlan: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:reopen-proposed-plan",
      execute: (input: ReopenProposedPlanInput) => reopenProposedPlan(input),
      scheduler,
      concurrency,
    }),
  };
}
