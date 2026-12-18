import type {
  OrchestrationEvent,
  OrchestrationSession,
  OrchestrationThread,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { toProjectorDecodeError, type OrchestrationProjectorDecodeError } from "../Errors.ts";

export type ThreadPatch = Partial<Omit<OrchestrationThread, "id" | "projectId">>;
export const MAX_THREAD_MESSAGES = 2_000;
export const MAX_THREAD_CHECKPOINTS = 500;
export const MAX_THREAD_ACTIVITIES = 500;

export function checkpointStatusToLatestTurnState(status: "ready" | "missing" | "error") {
  if (status === "error") return "error" as const;
  if (status === "missing") return "interrupted" as const;
  return "completed" as const;
}

/**
 * Turn state to settle a still-running latest turn with when its session
 * leaves the "running" status, or null while the session is (re)starting or
 * running and the turn must stay unsettled.
 */
export function settledTurnStateForSessionStatus(
  status: OrchestrationSession["status"],
): "completed" | "interrupted" | "incomplete" | "error" | null {
  switch (status) {
    case "idle":
    case "ready":
      return "completed";
    case "error":
      return "error";
    case "interrupted":
      return "interrupted";
    case "stopped":
      return "incomplete";
    case "starting":
    case "running":
      return null;
  }
}

// Runs for every thread event (including streaming deltas) against every
// thread the server has ever seen, so copy the array rather than map it.
export function updateThread(
  threads: ReadonlyArray<OrchestrationThread>,
  threadId: ThreadId,
  patch: ThreadPatch,
): ReadonlyArray<OrchestrationThread> {
  const index = threads.findIndex((thread) => thread.id === threadId);
  return index === -1 ? threads : patchThreadAt(threads, index, patch);
}

/** For callers that already located the thread and must not scan again. */
export function patchThreadAt(
  threads: ReadonlyArray<OrchestrationThread>,
  index: number,
  patch: ThreadPatch,
): ReadonlyArray<OrchestrationThread> {
  const next = threads.slice();
  next[index] = { ...threads[index]!, ...patch };
  return next;
}

export function decodeForEvent<A>(
  schema: Schema.Decoder<A, never>,
  value: unknown,
  eventType: OrchestrationEvent["type"],
  field: string,
): Effect.Effect<A, OrchestrationProjectorDecodeError> {
  return Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(toProjectorDecodeError(`${eventType}:${field}`)),
  );
}
