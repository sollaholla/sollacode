import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";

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
      messages: [],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
      session: null,
    },
  ],
  updatedAt: NOW,
};

it.layer(NodeServices.layer)("posting a reply to the person's message", (it) => {
  it.effect("adds one finished agent message, outside any turn, linked to the message", () =>
    Effect.gen(function* () {
      const replyTo = { messageId: MessageId.make("person-1"), excerpt: "Is the build green?" };
      const decided = yield* decideOrchestrationCommand({
        command: {
          type: "thread.message.reply.post",
          commandId: CommandId.make("command-1"),
          threadId,
          messageId: MessageId.make("agent-reply:1"),
          text: "Yes, all checks passed.",
          replyTo,
          createdAt: NOW,
        },
        readModel,
      });
      const events = (Array.isArray(decided) ? decided : [decided]) as ReadonlyArray<
        Omit<OrchestrationEvent, "sequence">
      >;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "thread.message-sent",
        payload: {
          role: "assistant",
          text: "Yes, all checks passed.",
          replyTo,
          turnId: null,
          streaming: false,
        },
      });

      const next = yield* projectEvent(readModel, {
        ...events[0]!,
        sequence: 1,
        eventId: EventId.make("event-1"),
      } as OrchestrationEvent);
      expect(next.threads[0]?.messages.at(-1)).toMatchObject({
        id: "agent-reply:1",
        role: "assistant",
        replyTo,
        turnId: null,
      });
    }),
  );
});
