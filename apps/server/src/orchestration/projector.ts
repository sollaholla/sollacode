import type { OrchestrationEvent, OrchestrationReadModel } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { type OrchestrationProjectorDecodeError } from "./Errors.ts";
import { projectLifecycleEvent } from "./projector/lifecycleEvents.ts";
import { projectRuntimeEvent } from "./projector/runtimeEvents.ts";

export function createEmptyReadModel(nowIso: string): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    projects: [],
    threads: [],
    updatedAt: nowIso,
  };
}

export function projectEvent(
  model: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  const nextBase: OrchestrationReadModel = {
    ...model,
    snapshotSequence: event.sequence,
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "project.created":
    case "project.meta-updated":
    case "project.deleted":
    case "thread.created":
    case "thread.forked":
    case "thread.deleted":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.meta-updated":
    case "thread.runtime-mode-set":
    case "thread.interaction-mode-set":
      return projectLifecycleEvent(nextBase, event);

    case "thread.message-sent":
    case "thread.session-stop-requested":
    case "thread.turn-interrupt-requested":
    case "thread.queued-turn-promote-requested":
    case "thread.capacity-queue-promote-requested":
    case "thread.queued-message-send-now-requested":
    case "thread.session-set":
    case "thread.proposed-plan-upserted":
    case "thread.turn-diff-completed":
    case "thread.reverted":
    case "thread.activity-appended":
      return projectRuntimeEvent(nextBase, event);

    default:
      return Effect.succeed(nextBase);
  }
}
