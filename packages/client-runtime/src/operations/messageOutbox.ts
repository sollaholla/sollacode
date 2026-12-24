import * as Schema from "effect/Schema";
import {
  CommandId,
  VmAgentBlockerResolveInput,
  type ClientOrchestrationCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  DeferredThreadCommandStore,
  type DeferredThreadCommandEntry,
} from "../platform/persistence.ts";
import type { StartThreadTurnInput } from "./commands.ts";
import { withDeliveryLock } from "./deferredThreadCommands.ts";
import {
  notifyDeferredThreadCommands,
  rememberedThreadShell,
} from "./deferredThreadCommandState.ts";

const decodeAfterReply = Schema.decodeUnknownSync(VmAgentBlockerResolveInput);

export type EnqueueThreadTurnInput = StartThreadTurnInput & {
  readonly afterReply?: VmAgentBlockerResolveInput;
  readonly metadata?: {
    readonly title?: string;
    readonly branch?: string;
    readonly worktreePath?: string | null;
  };
};

/** The composer may release its draft only after this durable write succeeds. */
export const enqueueThreadTurn = Effect.fn("MessageOutbox.enqueue")(function* (
  input: EnqueueThreadTurnInput,
) {
  const store = yield* DeferredThreadCommandStore;
  const { target } = yield* EnvironmentSupervisor;
  const { metadata, afterReply, ...turn } = input;
  const commandId = input.commandId ?? CommandId.make(`send:${input.message.messageId}`);
  const createdAt = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);
  const command = { ...turn, type: "thread.turn.start" as const, commandId, createdAt };
  const before: ClientOrchestrationCommand[] = [];
  // Creation carries these settings in its bootstrap. Existing threads need
  // the same updates the composer previously sent before its turn request.
  if (!input.bootstrap?.createThread) {
    if (input.modelSelection || metadata)
      before.push({
        type: "thread.meta.update",
        commandId: CommandId.make(`${commandId}:metadata`),
        threadId: input.threadId,
        ...metadata,
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      });
    before.push({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make(`${commandId}:runtime`),
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
      createdAt,
    });
    before.push({
      type: "thread.interaction-mode.set",
      commandId: CommandId.make(`${commandId}:interaction`),
      threadId: input.threadId,
      interactionMode: input.interactionMode,
      createdAt,
    });
  }
  const thread = rememberedThreadShell(target.environmentId, input.threadId);
  const existing = (yield* store.list(target.environmentId)).find(
    (entry) => entry.command.commandId === commandId,
  );
  if (!existing) {
    yield* store.enqueue(target.environmentId, {
      command,
      before,
      ...(afterReply ? { afterReply: decodeAfterReply(afterReply) } : {}),
      enqueuedAt: createdAt,
      ...(thread ? { thread } : {}),
    });
    notifyDeferredThreadCommands(target.environmentId);
  }
  return { commandId, messageId: input.message.messageId };
}, Effect.uninterruptible);

/** What became of a request to take a saved message back out of the outbox. */
export type OutboxMessageUpdate =
  | {
      readonly _tag: "Removed";
      /** The message as it was saved, for putting back in the composer. */
      readonly message: Extract<
        DeferredThreadCommandEntry["command"],
        { readonly type: "thread.turn.start" }
      >["message"];
    }
  /** It already went, or an unanswered attempt may have delivered it. */
  | { readonly _tag: "AlreadySent" | "MaybeSent" }
  | { readonly _tag: "Done" };

/**
 * Retries, removes, or acknowledges a saved message. Removing (cancelling a
 * waiting message, or discarding a refused one) waits for any delivery in
 * flight, and refuses once the server has or may have the message: a message
 * it might hold cannot honestly be called cancelled.
 */
export const updateOutboxMessage = Effect.fn("MessageOutbox.update")(function* (input: {
  readonly commandId: CommandId;
  readonly threadId: string;
  readonly action: "retry" | "remove" | "acknowledge";
}) {
  const store = yield* DeferredThreadCommandStore;
  const { target } = yield* EnvironmentSupervisor;
  const find = store
    .list(target.environmentId)
    .pipe(
      Effect.map((entries) =>
        entries.find(
          (entry) =>
            entry.command.commandId === input.commandId &&
            entry.command.threadId === input.threadId,
        ),
      ),
    );
  if (input.action === "remove") {
    return yield* withDeliveryLock(target.environmentId)(
      Effect.gen(function* () {
        const entry = yield* find;
        if (!entry || entry.command.type !== "thread.turn.start" || entry.accepted) {
          // Whoever asked was still showing it as waiting: have them look again.
          notifyDeferredThreadCommands(target.environmentId);
          return { _tag: "AlreadySent" } as const satisfies OutboxMessageUpdate;
        }
        if (entry.sent && !entry.error) {
          return { _tag: "MaybeSent" } as const satisfies OutboxMessageUpdate;
        }
        yield* store.remove(target.environmentId, input.commandId);
        notifyDeferredThreadCommands(target.environmentId);
        return {
          _tag: "Removed",
          message: entry.command.message,
        } as const satisfies OutboxMessageUpdate;
      }),
    );
  }
  const entry = yield* find;
  if (input.action === "acknowledge") {
    // The chat holds the message, so it arrived whether or not its answer did.
    // One that still has a waiting card to resolve stays until that is done.
    if (entry?.command.type === "thread.turn.start" && (entry.accepted || !entry.afterReply))
      yield* store.remove(target.environmentId, input.commandId);
    // Also when it is already gone: the caller still had it on screen.
    notifyDeferredThreadCommands(target.environmentId);
    return { _tag: "Done" } as const satisfies OutboxMessageUpdate;
  }
  // Only a refused message is retried by hand; a waiting one goes by itself.
  if (input.action === "retry" && entry?.command.type === "thread.turn.start" && entry.error) {
    const { error: _, ...pending } = entry;
    yield* store.enqueue(target.environmentId, pending);
    notifyDeferredThreadCommands(target.environmentId);
  }
  return { _tag: "Done" } as const satisfies OutboxMessageUpdate;
});
