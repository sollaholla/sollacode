import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";
import { MESSAGE_ERASED_ACTIVITY_KIND } from "@t3tools/shared/messageErase";

const NOW = "2026-11-19T10:00:00.000Z";
const threadId = ThreadId.make("thread-1");

const readModel: OrchestrationReadModel = {
  snapshotSequence: 0,
  projects: [],
  threads: [
    {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "agent",
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
      messages: [
        {
          id: MessageId.make("person-1"),
          role: "user",
          text: "my secret reply",
          turnId: null,
          streaming: false,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
      session: null,
    },
  ],
  updatedAt: NOW,
};

const eraseCommand = {
  type: "thread.message.erase" as const,
  commandId: CommandId.make("command-erase"),
  threadId,
  messageId: MessageId.make("person-1"),
  createdAt: NOW,
};

const withSession = (
  status: "running" | "ready",
  options?: {
    readonly activeTurnId?: TurnId | null;
    readonly pendingWork?: OrchestrationReadModel["threads"][number]["pendingWork"];
  },
) => ({
  ...readModel,
  threads: readModel.threads.map((thread) => ({
    ...thread,
    ...(options?.pendingWork !== undefined ? { pendingWork: options.pendingWork } : {}),
    ...(options?.activeTurnId
      ? {
          latestTurn: {
            turnId: options.activeTurnId,
            state: status === "running" ? ("running" as const) : ("completed" as const),
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: status === "running" ? null : NOW,
            assistantMessageId: null,
          },
        }
      : {}),
    session: {
      threadId,
      status,
      providerName: "codex",
      runtimeMode: "full-access" as const,
      activeTurnId: options?.activeTurnId ?? null,
      lastError: null,
      updatedAt: NOW,
    },
  })),
});

it.layer(NodeServices.layer)("erasing a message", (it) => {
  it.effect("records the stop and erase, and the read model drops the message", () =>
    Effect.gen(function* () {
      const completedTurn = TurnId.make("turn-done");
      const base = withSession("ready", { activeTurnId: completedTurn });
      const decided = yield* decideOrchestrationCommand({
        command: eraseCommand,
        readModel: base,
      });
      const events = (Array.isArray(decided) ? decided : [decided]) as ReadonlyArray<
        Omit<OrchestrationEvent, "sequence">
      >;
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        type: "thread.turn-interrupt-requested",
        payload: { threadId },
      });
      expect("turnId" in (events[0]?.payload ?? {})).toBe(false);
      expect(events[1]).toMatchObject({
        type: "thread.activity-appended",
        payload: {
          activity: { kind: MESSAGE_ERASED_ACTIVITY_KIND, payload: { messageId: "person-1" } },
        },
      });
      let next: OrchestrationReadModel = base;
      for (const [index, event] of events.entries()) {
        next = yield* projectEvent(next, {
          ...event,
          sequence: index + 1,
          eventId: EventId.make(`event-${index + 1}`),
        } as OrchestrationEvent);
      }
      expect(next.threads[0]?.messages).toEqual([]);
      // Idle delete must leave a completed turn completed.
      expect(next.threads[0]?.latestTurn?.state).toBe("completed");
    }),
  );

  it.effect("automatically stops a running chat and deletes the message", () =>
    Effect.gen(function* () {
      const activeTurnId = TurnId.make("turn-running");
      const base = withSession("running", {
        activeTurnId,
        pendingWork: { kind: "active-turn-recovery", state: "executing", since: NOW },
      });
      const decided = yield* decideOrchestrationCommand({
        command: eraseCommand,
        readModel: base,
      });
      const events = (Array.isArray(decided) ? decided : [decided]) as ReadonlyArray<
        Omit<OrchestrationEvent, "sequence">
      >;
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        type: "thread.turn-interrupt-requested",
        payload: { threadId, turnId: activeTurnId },
      });
      expect(events[1]).toMatchObject({
        type: "thread.activity-appended",
        payload: {
          activity: { kind: MESSAGE_ERASED_ACTIVITY_KIND, payload: { messageId: "person-1" } },
        },
      });
      let next: OrchestrationReadModel = base;
      for (const [index, event] of events.entries()) {
        next = yield* projectEvent(next, {
          ...event,
          sequence: index + 1,
          eventId: EventId.make(`event-${index + 1}`),
        } as OrchestrationEvent);
      }
      expect(next.threads[0]?.latestTurn?.state).toBe("interrupted");
      expect(next.threads[0]?.messages).toEqual([]);
    }),
  );

  it.effect("stops pending work and deletes without asking the user to stop first", () =>
    Effect.gen(function* () {
      const base = withSession("ready", {
        pendingWork: { kind: "active-turn-recovery", state: "pending", since: NOW },
      });
      const decided = yield* decideOrchestrationCommand({
        command: eraseCommand,
        readModel: base,
      });
      const events = (Array.isArray(decided) ? decided : [decided]) as ReadonlyArray<
        Omit<OrchestrationEvent, "sequence">
      >;
      expect(events).toHaveLength(2);
      expect(events[0]?.type).toBe("thread.turn-interrupt-requested");
      expect(events[1]?.type).toBe("thread.activity-appended");
    }),
  );
});
