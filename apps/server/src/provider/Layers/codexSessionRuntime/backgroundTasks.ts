import { type ProviderEvent, ProviderItemId, type ThreadId } from "@t3tools/contracts";
import { isRasterImagePath } from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";

import {
  codexBackgroundStopTarget,
  codexBackgroundTaskId,
  updateCodexBackgroundTaskMetadata,
  type CodexBackgroundTask,
} from "../CodexSubagentRouting.ts";
import {
  CodexBackgroundTaskNotRunningError,
  type CodexServerNotification,
  type CodexTaskThread,
} from "./types.ts";

/** Read only child identity once; failures never stall the provider event stream. */
export function hydrateCodexBackgroundTaskMetadata<E>(input: {
  readonly providerThreadId: string;
  readonly tasks: Map<string, CodexBackgroundTask>;
  readonly readThread: (threadId: string) => Effect.Effect<unknown, E>;
}) {
  return input.readThread(input.providerThreadId).pipe(
    Effect.timeout("5 seconds"),
    Effect.map((response) =>
      updateCodexBackgroundTaskMetadata(input.tasks, input.providerThreadId, response),
    ),
    Effect.catch(() => Effect.succeed(null)),
  );
}

/** Resolve a retained task after its owner runtime was replaced, without interrupting foreign work. */
export const stopCodexBackgroundTask = Effect.fn("stopCodexBackgroundTask")(function* <E>(input: {
  readonly taskId: string;
  readonly rootProviderThreadId: string;
  readonly tasks: ReadonlyMap<string, CodexBackgroundTask>;
  readonly readThread: (
    threadId: string,
    includeTurns: boolean,
  ) => Effect.Effect<{ readonly thread: CodexTaskThread }, E>;
  readonly interrupt: (target: {
    readonly threadId: string;
    readonly turnId: string;
  }) => Effect.Effect<unknown, E>;
}) {
  const observedTarget = codexBackgroundStopTarget(
    input.tasks,
    input.taskId,
    input.rootProviderThreadId,
  );
  if (observedTarget) {
    yield* input.interrupt(observedTarget);
    return;
  }

  const prefix = codexBackgroundTaskId("");
  const childId = input.taskId.startsWith(prefix) ? input.taskId.slice(prefix.length) : "";
  if (!childId || childId === input.rootProviderThreadId) {
    return yield* new CodexBackgroundTaskNotRunningError({ taskId: input.taskId });
  }
  const { thread: child } = yield* input.readThread(childId, true);
  if (child.id !== childId) {
    return yield* new CodexBackgroundTaskNotRunningError({ taskId: input.taskId });
  }

  // Nested subagents have their immediate parent's ID, so follow only native
  // subagent ancestry. A fork or an unrelated thread is not owned by this root.
  let ancestor = child;
  const seen = new Set([childId]);
  let owned = false;
  for (let depth = 0; depth < 32; depth += 1) {
    const source = ancestor.source;
    if (typeof source !== "object" || !("subAgent" in source)) break;
    const subAgent = source.subAgent;
    if (typeof subAgent !== "object" || !("thread_spawn" in subAgent)) break;
    const parentId = subAgent.thread_spawn.parent_thread_id;
    if (parentId === input.rootProviderThreadId) {
      owned = true;
      break;
    }
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId);
    const parent = yield* input.readThread(parentId, false);
    if (parent.thread.id !== parentId) break;
    ancestor = parent.thread;
  }
  if (!owned) return yield* new CodexBackgroundTaskNotRunningError({ taskId: input.taskId });

  // Native history ordering is not part of the read contract. Accept only an
  // unambiguous active turn or a history whose turns are all terminal.
  const activeTurns = child.turns.filter((turn) => turn.status === "inProgress");
  const activeTurn = activeTurns[0];
  if (child.status.type === "active" && activeTurns.length === 1 && activeTurn) {
    yield* input.interrupt({ threadId: child.id, turnId: activeTurn.id });
    return;
  }
  if (
    child.turns.length > 0 &&
    activeTurns.length === 0 &&
    (child.status.type === "idle" || child.status.type === "notLoaded")
  ) {
    // The caller records a durable task completion. This also handles children
    // whose terminal notification was lost when the old owner process closed.
    return;
  }
  // An unloaded in-progress turn may simply be an incomplete persisted tail;
  // neither that nor a missing turn proves this child stopped.
  return yield* new CodexBackgroundTaskNotRunningError({ taskId: input.taskId });
});

/** Route a completed child image view or generation through the same work log as a root item. */
export function codexBackgroundImageViewEvent(
  notification: CodexServerNotification,
  threadId: ThreadId,
  tasks: ReadonlyMap<string, CodexBackgroundTask>,
): Omit<ProviderEvent, "id" | "provider" | "createdAt"> | undefined {
  if (notification.method !== "item/completed") return;
  const { threadId: childId, item } = notification.params;
  const isImageView = item.type === "imageView" && isRasterImagePath(item.path);
  const isImageGeneration =
    item.type === "imageGeneration" &&
    ((typeof item.savedPath === "string" && isRasterImagePath(item.savedPath)) ||
      (typeof item.result === "string" && item.result.trim().length > 0));
  if (!isImageView && !isImageGeneration) return;
  const parentTurnId = tasks.get(childId)?.parentTurnId;
  if (!parentTurnId) return;

  return {
    kind: "notification",
    threadId,
    turnId: parentTurnId,
    itemId: ProviderItemId.make(`${codexBackgroundTaskId(childId)}:${item.id}`),
    method: notification.method,
    payload: notification.params,
  };
}
