import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

function initialReadModel(
  title: string,
  previousTitles?: ReadonlyArray<string>,
): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
    projects: [
      {
        id: PROJECT_ID,
        title: "Acme",
        workspaceRoot: "/tmp/acme",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      },
    ],
    threads: [
      {
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title,
        ...(previousTitles ? { previousTitles } : {}),
        isSideChat: true,
        sideChatParentThreadId: ThreadId.make("parent-1"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        latestTurn: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
        session: null,
      },
    ],
  };
}

const rename = Effect.fn("rename")(function* (
  readModel: OrchestrationReadModel,
  title: string,
  step: number,
) {
  const result = yield* decideOrchestrationCommand({
    readModel,
    command: {
      type: "thread.meta.update",
      commandId: CommandId.make(`cmd-rename-${step}`),
      threadId: THREAD_ID,
      title,
    },
  }).pipe(Effect.provide(NodeServices.layer));
  const events = Array.isArray(result) ? result : [result];
  let next = readModel;
  for (const event of events) {
    const sequenced: OrchestrationEvent = {
      ...event,
      sequence: next.snapshotSequence + 1,
    };
    next = yield* projectEvent(next, sequenced);
  }
  return { events, readModel: next };
});

describe("decider & projector thread rename alias tracking", () => {
  it.effect("records at least the previous two aliases and original title across renames", () =>
    Effect.gen(function* () {
      let model = initialReadModel("Original Side Chat");
      model = (yield* rename(model, "First Rename", 1)).readModel;
      expect(model.threads[0]?.title).toBe("First Rename");
      expect(model.threads[0]?.previousTitles).toEqual(["Original Side Chat"]);

      model = (yield* rename(model, "Second Rename", 2)).readModel;
      expect(model.threads[0]?.title).toBe("Second Rename");
      expect(model.threads[0]?.previousTitles).toEqual(["First Rename", "Original Side Chat"]);

      model = (yield* rename(model, "Current Title", 3)).readModel;
      expect(model.threads[0]?.title).toBe("Current Title");
      expect(model.threads[0]?.previousTitles).toEqual([
        "Second Rename",
        "First Rename",
        "Original Side Chat",
      ]);
    }),
  );

  it.effect("does not record placeholder New thread as a previous alias", () =>
    Effect.gen(function* () {
      const model = initialReadModel("New thread");
      const { readModel } = yield* rename(model, "Real Topic", 1);
      expect(readModel.threads[0]?.title).toBe("Real Topic");
      expect(readModel.threads[0]?.previousTitles).toBeUndefined();
    }),
  );
});
