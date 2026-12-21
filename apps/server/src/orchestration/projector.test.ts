import { it as effectIt } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  VmAgentDelegationId,
  type OrchestrationEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { createEmptyReadModel, projectEvent } from "./projector.ts";

function makeEvent(input: {
  sequence: number;
  type: OrchestrationEvent["type"];
  occurredAt: string;
  aggregateKind: OrchestrationEvent["aggregateKind"];
  aggregateId: string;
  commandId: string | null;
  payload: unknown;
}): OrchestrationEvent {
  return {
    sequence: input.sequence,
    eventId: EventId.make(`event-${input.sequence}`),
    type: input.type,
    aggregateKind: input.aggregateKind,
    aggregateId:
      input.aggregateKind === "project"
        ? ProjectId.make(input.aggregateId)
        : ThreadId.make(input.aggregateId),
    occurredAt: input.occurredAt,
    commandId: input.commandId === null ? null : CommandId.make(input.commandId),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: input.payload as never,
  } as OrchestrationEvent;
}

describe("orchestration projector", () => {
  effectIt.effect("preserves historical activity chronology in the in-memory projection", () =>
    Effect.gen(function* () {
      const now = "2026-09-13T18:00:00.000Z";
      let model = yield* projectEvent(
        createEmptyReadModel(now),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: now,
          commandId: null,
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "History",
            modelSelection: { provider: ProviderDriverKind.make("muse"), model: "muse" },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      );
      for (const [index, id] of ["old", "new", "old"].entries()) {
        model = yield* projectEvent(
          model,
          makeEvent({
            sequence: index + 2,
            type: "thread.activity-appended",
            aggregateKind: "thread",
            aggregateId: "thread-1",
            occurredAt: `2026-09-13T2${index}:00:00.000Z`,
            commandId: null,
            payload: {
              threadId: "thread-1",
              ...(index === 2 ? { historicalReplay: true } : {}),
              activity: {
                id,
                tone: "tool",
                kind: index === 2 ? "tool.completed" : "tool.started",
                summary: "Tool",
                payload: {},
                turnId: null,
                sequence: index + 10,
                createdAt: `2026-09-13T2${index}:00:00.000Z`,
              },
            },
          }),
        );
      }
      expect(model.threads[0]?.activities.map((activity) => activity.id)).toEqual(["old", "new"]);
      expect(model.threads[0]?.activities[0]).toMatchObject({
        createdAt: "2026-09-13T20:00:00.000Z",
        sequence: 10,
        kind: "tool.completed",
      });
    }),
  );

  effectIt.effect("orders appended activities exactly as a full stable sort", () =>
    Effect.gen(function* () {
      type Activity = {
        readonly id: string;
        readonly tone: "tool";
        readonly kind: string;
        readonly summary: string;
        readonly payload: unknown;
        readonly turnId: null;
        readonly sequence?: number;
        readonly createdAt: string;
      };
      // The ordering the projector has always used, applied with a full sort per append.
      const compare = (left: Activity, right: Activity) => {
        if (left.sequence !== undefined && right.sequence !== undefined) {
          if (left.sequence !== right.sequence) return left.sequence - right.sequence;
        } else if (left.sequence !== undefined) {
          return 1;
        } else if (right.sequence !== undefined) {
          return -1;
        }
        return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
      };
      let seed = 7;
      const random = () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed / 2_147_483_648;
      };
      const now = "2026-09-13T18:00:00.000Z";
      let model = yield* projectEvent(
        createEmptyReadModel(now),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: now,
          commandId: null,
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "Ordering",
            modelSelection: { provider: ProviderDriverKind.make("codex"), model: "gpt" },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      );
      let expected: Array<Activity> = [];
      // Few timestamps, ids differing only in case or in Unicode normalization (which
      // localeCompare ranks equal), optional sequences and replays: ties and replacements on
      // every path through the comparator.
      const prefixes = ["A", "a", "é", "é"];
      for (let index = 0; index < 1_500; index++) {
        const id = `${prefixes[Math.floor(random() * prefixes.length)]}-${Math.floor(random() * 700)}`;
        const historicalReplay = random() < 0.1;
        const activity: Activity = {
          id,
          tone: "tool",
          kind: "tool.updated",
          summary: "Tool",
          payload: { index },
          turnId: null,
          ...(random() < 0.3 ? { sequence: Math.floor(random() * 50) } : {}),
          createdAt: `2026-09-13T2${Math.floor(random() * 4)}:00:00.000Z`,
        };
        const existing = historicalReplay
          ? expected.find((entry) => entry.id === activity.id)
          : undefined;
        const { sequence: _sequence, ...replayed } = activity;
        const stored: Activity = existing
          ? {
              ...replayed,
              createdAt: existing.createdAt,
              ...(existing.sequence !== undefined ? { sequence: existing.sequence } : {}),
            }
          : activity;
        expected = [...expected.filter((entry) => entry.id !== activity.id), stored]
          .toSorted(compare)
          .slice(-500);
        model = yield* projectEvent(
          model,
          makeEvent({
            sequence: index + 2,
            type: "thread.activity-appended",
            aggregateKind: "thread",
            aggregateId: "thread-1",
            occurredAt: now,
            commandId: null,
            payload: {
              threadId: "thread-1",
              ...(historicalReplay ? { historicalReplay: true } : {}),
              activity,
            },
          }),
        );
        if (index % 100 === 99) expect(model.threads[0]?.activities).toEqual(expected);
      }
      expect(model.threads[0]?.activities).toEqual(expected);
    }),
  );

  effectIt.effect("appends streamed text to every message entry with the id", () =>
    Effect.gen(function* () {
      const now = "2026-09-13T18:00:00.000Z";
      const created = yield* projectEvent(
        createEmptyReadModel(now),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: now,
          commandId: null,
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "Streaming",
            modelSelection: { provider: ProviderDriverKind.make("codex"), model: "gpt" },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      );
      const message = (id: string, text: string) => ({
        id,
        role: "assistant" as const,
        text,
        turnId: null,
        streaming: true,
        createdAt: now,
        updatedAt: now,
      });
      // The read model never holds two entries with one id, but the update must still treat
      // every match the way the former map over all entries did.
      const thread = created.threads[0]!;
      const model = {
        ...created,
        threads: [
          {
            ...thread,
            messages: [
              message("m-1", "one"),
              message("m-2", "two"),
              message("m-1", "uno"),
            ] as unknown as typeof thread.messages,
          },
        ],
      };
      const next = yield* projectEvent(
        model,
        makeEvent({
          sequence: 2,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: "2026-09-13T18:00:01.000Z",
          commandId: null,
          payload: {
            threadId: "thread-1",
            messageId: "m-1",
            role: "assistant",
            text: " more",
            turnId: null,
            streaming: true,
            createdAt: "2026-09-13T18:00:01.000Z",
            updatedAt: "2026-09-13T18:00:01.000Z",
          },
        }),
      );
      expect(next.threads[0]?.messages.map((entry) => [entry.id, entry.text])).toEqual([
        ["m-1", "one more"],
        ["m-2", "two"],
        ["m-1", "uno more"],
      ]);
      expect(model.threads[0]?.messages.map((entry) => entry.text)).toEqual(["one", "two", "uno"]);
    }),
  );

  effectIt.effect("sorts an activity list it did not produce before inserting into it", () =>
    Effect.gen(function* () {
      const now = "2026-09-13T18:00:00.000Z";
      const created = yield* projectEvent(
        createEmptyReadModel(now),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: now,
          commandId: null,
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "Startup order",
            modelSelection: { provider: ProviderDriverKind.make("codex"), model: "gpt" },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      );
      const activity = (id: string) => ({
        id,
        tone: "tool" as const,
        kind: "tool.updated",
        summary: "Tool",
        payload: {},
        turnId: null,
        createdAt: now,
      });
      // Startup loads activities in SQLite's binary id order ("B" before "a"), which is not
      // the projector's localeCompare order ("a" before "B").
      const thread = created.threads[0]!;
      const model = {
        ...created,
        threads: [
          {
            ...thread,
            activities: [activity("B-1"), activity("a-1")] as unknown as typeof thread.activities,
          },
        ],
      };
      let next: typeof created = model;
      for (const [sequence, id] of [
        [2, "c-1"],
        [3, "b-1"],
      ] as const) {
        next = yield* projectEvent(
          next,
          makeEvent({
            sequence,
            type: "thread.activity-appended",
            aggregateKind: "thread",
            aggregateId: "thread-1",
            occurredAt: now,
            commandId: null,
            payload: { threadId: "thread-1", activity: activity(id) },
          }),
        );
      }
      const expected = ["B-1", "a-1", "c-1", "b-1"].toSorted((left, right) =>
        left.localeCompare(right),
      );
      expect(next.threads[0]?.activities.map((entry) => entry.id)).toEqual(expected);
    }),
  );

  it("applies thread.created events", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const model = createEmptyReadModel(now);

    const next = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: now,
          commandId: "cmd-thread-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            createdByThreadId: "agent-thread",
            browserProfileThreadId: "agent-thread",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      ),
    );

    expect(next.snapshotSequence).toBe(1);
    expect(next.threads).toEqual([
      {
        id: "thread-1",
        projectId: "project-1",
        title: "demo",
        createdByThreadId: "agent-thread",
        browserProfileThreadId: "agent-thread",
        isSideChat: false,
        sideChatParentThreadId: null,
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5-codex",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        latestTurn: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        pinnedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
        session: null,
      },
    ]);
  });

  it("copies conversation history and remaps attachment ownership when forking", async () => {
    const createdAt = "2026-01-01T00:00:00.000Z";
    const forkedAt = "2026-01-01T00:00:02.000Z";
    const attachmentId = "thread-source-11111111-2222-4333-8444-555555555555";
    const afterCreate = await Effect.runPromise(
      projectEvent(
        createEmptyReadModel(createdAt),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-source",
          occurredAt: createdAt,
          commandId: "cmd-create-source",
          payload: {
            threadId: "thread-source",
            projectId: "project-1",
            title: "Source",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );
    const afterMessage = await Effect.runPromise(
      projectEvent(
        afterCreate,
        makeEvent({
          sequence: 2,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-source",
          occurredAt: createdAt,
          commandId: "cmd-source-message",
          payload: {
            threadId: "thread-source",
            messageId: "message-source",
            role: "user",
            text: "Keep this context",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "reference.png",
                mimeType: "image/png",
                sizeBytes: 123,
              },
            ],
            turnId: null,
            streaming: false,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const afterRunning = await Effect.runPromise(
      projectEvent(
        afterMessage,
        makeEvent({
          sequence: 3,
          type: "thread.session-set",
          aggregateKind: "thread",
          aggregateId: "thread-source",
          occurredAt: createdAt,
          commandId: "cmd-running",
          payload: {
            threadId: "thread-source",
            session: {
              threadId: "thread-source",
              status: "running",
              providerName: "codex",
              providerInstanceId: "codex",
              runtimeMode: "full-access",
              activeTurnId: "turn-source-running",
              lastError: null,
              updatedAt: createdAt,
            },
          },
        }),
      ),
    );

    const forked = await Effect.runPromise(
      projectEvent(
        afterRunning,
        makeEvent({
          sequence: 4,
          type: "thread.forked",
          aggregateKind: "thread",
          aggregateId: "thread-fork",
          occurredAt: forkedAt,
          commandId: "cmd-fork",
          payload: {
            threadId: "thread-fork",
            sourceThreadId: "thread-source",
            projectId: "project-1",
            title: "Fork",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: forkedAt,
            updatedAt: forkedAt,
          },
        }),
      ),
    );

    const source = forked.threads.find((thread) => thread.id === "thread-source");
    const target = forked.threads.find((thread) => thread.id === "thread-fork");
    expect(source?.messages[0]?.id).toBe("message-source");
    expect(source?.session?.status).toBe("running");
    expect(source?.latestTurn?.state).toBe("running");
    expect(target?.isSideChat).toBe(false);
    expect(target?.sideChatParentThreadId).toBeNull();
    expect(target?.latestTurn?.state).toBe("incomplete");
    expect(target?.messages[0]).toMatchObject({
      id: "thread-fork:fork:message-source",
      text: "Keep this context",
      streaming: false,
    });
    expect(target?.messages[0]?.attachments?.[0]?.id).toBe(
      "thread-fork-11111111-2222-4333-8444-555555555555",
    );
    expect(target?.session).toBeNull();

    const withSideChat = await Effect.runPromise(
      projectEvent(
        forked,
        makeEvent({
          sequence: 5,
          type: "thread.forked",
          aggregateKind: "thread",
          aggregateId: "thread-side",
          occurredAt: forkedAt,
          commandId: "cmd-side-chat",
          payload: {
            threadId: "thread-side",
            sourceThreadId: "thread-source",
            projectId: "project-1",
            title: "Side chat",
            createdByThreadId: "thread-source",
            browserProfileThreadId: "thread-source",
            isSideChat: true,
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: forkedAt,
            updatedAt: forkedAt,
          },
        }),
      ),
    );
    const sideChat = withSideChat.threads.find((thread) => thread.id === "thread-side");
    expect(sideChat).toMatchObject({
      isSideChat: true,
      createdByThreadId: "thread-source",
      browserProfileThreadId: "thread-source",
      sideChatParentThreadId: "thread-source",
      latestTurn: null,
      messages: [],
      activities: [],
      checkpoints: [],
      proposedPlans: [],
      session: null,
    });

    const withSiblingSideChat = await Effect.runPromise(
      projectEvent(
        withSideChat,
        makeEvent({
          sequence: 6,
          type: "thread.forked",
          aggregateKind: "thread",
          aggregateId: "thread-side-sibling",
          occurredAt: forkedAt,
          commandId: "cmd-side-chat-sibling",
          payload: {
            threadId: "thread-side-sibling",
            sourceThreadId: "thread-side",
            projectId: "project-1",
            title: "Sibling side chat",
            createdByThreadId: "thread-side",
            browserProfileThreadId: "thread-source",
            isSideChat: true,
            sideChatParentThreadId: "thread-source",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            interactionMode: "agent",
            branch: null,
            worktreePath: null,
            createdAt: forkedAt,
            updatedAt: forkedAt,
          },
        }),
      ),
    );
    expect(
      withSiblingSideChat.threads.find((thread) => thread.id === "thread-side-sibling"),
    ).toMatchObject({
      isSideChat: true,
      createdByThreadId: "thread-side",
      browserProfileThreadId: "thread-source",
      sideChatParentThreadId: "thread-source",
      latestTurn: null,
      messages: [],
    });

    const deletedSideChat = await Effect.runPromise(
      projectEvent(
        withSiblingSideChat,
        makeEvent({
          sequence: 7,
          type: "thread.deleted",
          aggregateKind: "thread",
          aggregateId: "thread-side",
          occurredAt: "2026-01-01T00:00:02.000Z",
          commandId: "cmd-side-chat-delete",
          payload: {
            threadId: "thread-side",
            deletedAt: "2026-01-01T00:00:02.000Z",
          },
        }),
      ),
    );
    const promotedSideChat = await Effect.runPromise(
      projectEvent(
        deletedSideChat,
        makeEvent({
          sequence: 8,
          type: "thread.meta-updated",
          aggregateKind: "thread",
          aggregateId: "thread-side",
          occurredAt: "2026-01-01T00:00:03.000Z",
          commandId: "cmd-side-chat-promote",
          payload: {
            threadId: "thread-side",
            isSideChat: false,
            updatedAt: "2026-01-01T00:00:03.000Z",
          },
        }),
      ),
    );
    expect(promotedSideChat.threads.find((thread) => thread.id === "thread-side")).toMatchObject({
      isSideChat: false,
      sideChatParentThreadId: null,
      deletedAt: null,
    });
  });

  it("fails when event payload cannot be decoded by runtime schema", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const model = createEmptyReadModel(now);

    await expect(
      Effect.runPromise(
        projectEvent(
          model,
          makeEvent({
            sequence: 1,
            type: "thread.created",
            aggregateKind: "thread",
            aggregateId: "thread-1",
            occurredAt: now,
            commandId: "cmd-invalid",
            payload: {
              // missing required threadId
              projectId: "project-1",
              title: "demo",
              modelSelection: {
                provider: ProviderDriverKind.make("codex"),
                model: "gpt-5-codex",
              },
              branch: null,
              worktreePath: null,
              createdAt: now,
              updatedAt: now,
            },
          }),
        ),
      ),
    ).rejects.toBeDefined();
  });

  it("applies thread.archived and thread.unarchived events", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-01T00:00:01.000Z";
    const created = await Effect.runPromise(
      projectEvent(
        createEmptyReadModel(now),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: now,
          commandId: "cmd-thread-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      ),
    );

    const archived = await Effect.runPromise(
      projectEvent(
        created,
        makeEvent({
          sequence: 2,
          type: "thread.archived",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: later,
          commandId: "cmd-thread-archive",
          payload: {
            threadId: "thread-1",
            archivedAt: later,
            updatedAt: later,
          },
        }),
      ),
    );
    expect(archived.threads[0]?.archivedAt).toBe(later);

    const unarchived = await Effect.runPromise(
      projectEvent(
        archived,
        makeEvent({
          sequence: 3,
          type: "thread.unarchived",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: later,
          commandId: "cmd-thread-unarchive",
          payload: {
            threadId: "thread-1",
            updatedAt: later,
          },
        }),
      ),
    );
    expect(unarchived.threads[0]?.archivedAt).toBeNull();
  });

  it("keeps projector forward-compatible for unhandled event types", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const model = createEmptyReadModel(now);

    const next = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 7,
          type: "thread.turn-start-requested",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: "2026-01-01T00:00:00.000Z",
          commandId: "cmd-unhandled",
          payload: {
            threadId: "thread-1",
            messageId: "message-1",
            runtimeMode: "approval-required",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        }),
      ),
    );

    expect(next.snapshotSequence).toBe(7);
    expect(next.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(next.threads).toEqual([]);
  });

  it("tracks latest turn id from session lifecycle events", async () => {
    const createdAt = "2026-02-23T08:00:00.000Z";
    const startedAt = "2026-02-23T08:00:05.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: createdAt,
          commandId: "cmd-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const settledAt = "2026-02-23T08:01:00.000Z";
    const [afterRunning, afterReady] = await Effect.runPromise(
      Effect.flatMap(
        projectEvent(
          afterCreate,
          makeEvent({
            sequence: 2,
            type: "thread.session-set",
            aggregateKind: "thread",
            aggregateId: "thread-1",
            occurredAt: startedAt,
            commandId: "cmd-running",
            payload: {
              threadId: "thread-1",
              session: {
                threadId: "thread-1",
                status: "running",
                providerName: "codex",
                providerSessionId: "session-1",
                providerThreadId: "provider-thread-1",
                runtimeMode: "approval-required",
                activeTurnId: "turn-1",
                lastError: null,
                updatedAt: startedAt,
              },
            },
          }),
        ),
        (running) =>
          Effect.map(
            projectEvent(
              running,
              makeEvent({
                sequence: 3,
                type: "thread.session-set",
                aggregateKind: "thread",
                aggregateId: "thread-1",
                occurredAt: settledAt,
                commandId: "cmd-ready",
                payload: {
                  threadId: "thread-1",
                  session: {
                    threadId: "thread-1",
                    status: "ready",
                    providerName: "codex",
                    providerSessionId: "session-1",
                    providerThreadId: "provider-thread-1",
                    runtimeMode: "approval-required",
                    activeTurnId: null,
                    lastError: null,
                    updatedAt: settledAt,
                  },
                },
              }),
            ),
            (ready) => [running, ready] as const,
          ),
      ),
    );

    const thread = afterRunning.threads[0];
    expect(thread?.latestTurn?.turnId).toBe("turn-1");
    expect(thread?.session?.status).toBe("running");

    // Leaving the "running" session status settles the running turn with the
    // session timestamp as the turn end.
    const settledThread = afterReady.threads[0];
    expect(settledThread?.latestTurn?.turnId).toBe("turn-1");
    expect(settledThread?.latestTurn?.state).toBe("completed");
    expect(settledThread?.latestTurn?.completedAt).toBe(settledAt);

    const stoppedAt = "2026-02-23T08:01:30.000Z";
    const afterStopped = await Effect.runPromise(
      projectEvent(
        afterRunning,
        makeEvent({
          sequence: 3,
          type: "thread.session-set",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: stoppedAt,
          commandId: "cmd-stopped",
          payload: {
            threadId: "thread-1",
            session: {
              threadId: "thread-1",
              status: "stopped",
              providerName: "codex",
              providerSessionId: "session-1",
              providerThreadId: "provider-thread-1",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: stoppedAt,
            },
          },
        }),
      ),
    );
    expect(afterStopped.threads[0]?.latestTurn?.state).toBe("incomplete");
    expect(afterStopped.threads[0]?.latestTurn?.completedAt).toBe(stoppedAt);
  });

  it("clears a persisted session lastError when the session is stopped", async () => {
    const createdAt = "2026-02-23T08:00:00.000Z";
    const failedAt = "2026-02-23T08:00:10.000Z";
    const stoppedAt = "2026-02-24T06:00:00.000Z";
    const afterCreate = await Effect.runPromise(
      projectEvent(
        createEmptyReadModel(createdAt),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-error",
          occurredAt: createdAt,
          commandId: "cmd-error-create",
          payload: {
            threadId: "thread-error",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );
    const afterError = await Effect.runPromise(
      projectEvent(
        afterCreate,
        makeEvent({
          sequence: 2,
          type: "thread.session-set",
          aggregateKind: "thread",
          aggregateId: "thread-error",
          occurredAt: failedAt,
          commandId: "cmd-error-set",
          payload: {
            threadId: "thread-error",
            session: {
              threadId: "thread-error",
              status: "error",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Accessibility tree exposes no directly focusable chat composer",
              updatedAt: failedAt,
            },
          },
        }),
      ),
    );
    expect(afterError.threads[0]?.session?.lastError).toContain("Accessibility tree");

    const afterStop = await Effect.runPromise(
      projectEvent(
        afterError,
        makeEvent({
          sequence: 3,
          type: "thread.session-stop-requested",
          aggregateKind: "thread",
          aggregateId: "thread-error",
          occurredAt: stoppedAt,
          commandId: "cmd-error-stop",
          payload: {
            threadId: "thread-error",
            createdAt: stoppedAt,
          },
        }),
      ),
    );
    expect(afterStop.threads[0]?.session?.status).toBe("stopped");
    expect(afterStop.threads[0]?.session?.lastError).toBeNull();
  });

  it("does not regress the latest turn when an older checkpoint arrives late", async () => {
    const createdAt = "2026-02-23T08:00:00.000Z";
    const newerTurnStartedAt = "2026-02-23T08:02:00.000Z";
    const afterCreate = await Effect.runPromise(
      projectEvent(
        createEmptyReadModel(createdAt),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-late-checkpoint",
          occurredAt: createdAt,
          commandId: "cmd-late-create",
          payload: {
            threadId: "thread-late-checkpoint",
            projectId: "project-1",
            title: "Late checkpoint",
            modelSelection: { provider: "codex", model: "gpt-5.3-codex" },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );
    const afterNewerTurn = await Effect.runPromise(
      projectEvent(
        afterCreate,
        makeEvent({
          sequence: 2,
          type: "thread.session-set",
          aggregateKind: "thread",
          aggregateId: "thread-late-checkpoint",
          occurredAt: newerTurnStartedAt,
          commandId: "cmd-newer-running",
          payload: {
            threadId: "thread-late-checkpoint",
            session: {
              threadId: "thread-late-checkpoint",
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: "turn-newer",
              lastError: null,
              updatedAt: newerTurnStartedAt,
            },
          },
        }),
      ),
    );
    const afterLateCheckpoint = await Effect.runPromise(
      projectEvent(
        afterNewerTurn,
        makeEvent({
          sequence: 3,
          type: "thread.turn-diff-completed",
          aggregateKind: "thread",
          aggregateId: "thread-late-checkpoint",
          occurredAt: "2026-02-23T08:02:01.000Z",
          commandId: "cmd-older-checkpoint",
          payload: {
            threadId: "thread-late-checkpoint",
            turnId: "turn-older",
            checkpointTurnCount: 1,
            checkpointRef: "refs/t3/checkpoints/thread-late-checkpoint/turn/1",
            status: "ready",
            files: [],
            assistantMessageId: "assistant-older",
            completedAt: "2026-02-23T08:01:00.000Z",
          },
        }),
      ),
    );

    expect(afterLateCheckpoint.threads[0]?.checkpoints[0]?.turnId).toBe("turn-older");
    expect(afterLateCheckpoint.threads[0]?.latestTurn?.turnId).toBe("turn-newer");
    expect(afterLateCheckpoint.threads[0]?.latestTurn?.state).toBe("running");
  });

  it("updates canonical thread runtime mode from thread.runtime-mode-set", async () => {
    const createdAt = "2026-02-23T08:00:00.000Z";
    const updatedAt = "2026-02-23T08:00:05.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: createdAt,
          commandId: "cmd-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const afterUpdate = await Effect.runPromise(
      projectEvent(
        afterCreate,
        makeEvent({
          sequence: 2,
          type: "thread.runtime-mode-set",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: updatedAt,
          commandId: "cmd-runtime-mode-set",
          payload: {
            threadId: "thread-1",
            runtimeMode: "approval-required",
            updatedAt,
          },
        }),
      ),
    );

    expect(afterUpdate.threads[0]?.runtimeMode).toBe("approval-required");
    expect(afterUpdate.threads[0]?.updatedAt).toBe(updatedAt);
  });

  it("marks assistant messages completed with non-streaming updates", async () => {
    const createdAt = "2026-02-23T09:00:00.000Z";
    const deltaAt = "2026-02-23T09:00:01.000Z";
    const completeAt = "2026-02-23T09:00:03.500Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: createdAt,
          commandId: "cmd-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const afterDelta = await Effect.runPromise(
      projectEvent(
        afterCreate,
        makeEvent({
          sequence: 2,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: deltaAt,
          commandId: "cmd-delta",
          payload: {
            threadId: "thread-1",
            messageId: "assistant:msg-1",
            role: "assistant",
            text: "hello",
            delegationId: VmAgentDelegationId.make("delegation-projector"),
            turnId: "turn-1",
            streaming: true,
            createdAt: deltaAt,
            updatedAt: deltaAt,
          },
        }),
      ),
    );

    const afterComplete = await Effect.runPromise(
      projectEvent(
        afterDelta,
        makeEvent({
          sequence: 3,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: completeAt,
          commandId: "cmd-complete",
          payload: {
            threadId: "thread-1",
            messageId: "assistant:msg-1",
            role: "assistant",
            text: "",
            turnId: "turn-1",
            streaming: false,
            createdAt: completeAt,
            updatedAt: completeAt,
          },
        }),
      ),
    );

    const message = afterComplete.threads[0]?.messages[0];
    expect(message?.id).toBe("assistant:msg-1");
    expect(message?.text).toBe("hello");
    expect(message?.delegationId).toBe(VmAgentDelegationId.make("delegation-projector"));
    expect(message?.streaming).toBe(false);
    expect(message?.updatedAt).toBe(completeAt);
  });

  it.each([
    {
      textMode: undefined,
      expected:
        "Please test the garment.\n\nAGENT_STOP\n\nPinch is working, so I’ll inspect the doors next.",
    },
    { textMode: "replace" as const, expected: "Pinch is working, so I’ll inspect the doors next." },
  ])("applies assistant stream mode $textMode after AGENT_STOP", async ({ textMode, expected }) => {
    const createdAt = "2026-08-25T22:55:15.000Z";
    const afterCreate = await Effect.runPromise(
      projectEvent(
        createEmptyReadModel(createdAt),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: createdAt,
          commandId: "cmd-create-agent-boundary",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "Agent boundary",
            modelSelection: {
              provider: ProviderDriverKind.make("grok"),
              model: "grok-4.6",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );
    const messageId = "assistant:agent-boundary";
    const firstDelta = await Effect.runPromise(
      projectEvent(
        afterCreate,
        makeEvent({
          sequence: 2,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: "2026-08-25T22:55:23.000Z",
          commandId: "cmd-agent-boundary-stop",
          payload: {
            threadId: "thread-1",
            messageId,
            role: "assistant",
            text: "Please test the garment.\n\nAGENT_STOP",
            turnId: "turn-1",
            streaming: true,
            createdAt,
            updatedAt: "2026-08-25T22:55:23.000Z",
          },
        }),
      ),
    );
    const resumedDelta = await Effect.runPromise(
      projectEvent(
        firstDelta,
        makeEvent({
          sequence: 3,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: "2026-08-25T22:55:33.000Z",
          commandId: "cmd-agent-boundary-resume",
          payload: {
            threadId: "thread-1",
            messageId,
            role: "assistant",
            text: "Pinch is working, so I’ll inspect the doors next.",
            ...(textMode ? { textMode } : {}),
            turnId: "turn-1",
            streaming: true,
            createdAt,
            updatedAt: "2026-08-25T22:55:33.000Z",
          },
        }),
      ),
    );

    expect(resumedDelta.threads[0]?.messages[0]?.text).toBe(expected);
  });

  it("prunes reverted turn messages from in-memory thread snapshot", async () => {
    const createdAt = "2026-02-23T10:00:00.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: createdAt,
          commandId: "cmd-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const events: ReadonlyArray<OrchestrationEvent> = [
      makeEvent({
        sequence: 2,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:01.000Z",
        commandId: "cmd-user-1",
        payload: {
          threadId: "thread-1",
          messageId: "user-msg-1",
          role: "user",
          text: "First edit",
          turnId: null,
          streaming: false,
          createdAt: "2026-02-23T10:00:01.000Z",
          updatedAt: "2026-02-23T10:00:01.000Z",
        },
      }),
      makeEvent({
        sequence: 3,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:02.000Z",
        commandId: "cmd-assistant-1",
        payload: {
          threadId: "thread-1",
          messageId: "assistant-msg-1",
          role: "assistant",
          text: "Updated README to v2.\n",
          turnId: "turn-1",
          streaming: false,
          createdAt: "2026-02-23T10:00:02.000Z",
          updatedAt: "2026-02-23T10:00:02.000Z",
        },
      }),
      makeEvent({
        sequence: 4,
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:02.500Z",
        commandId: "cmd-turn-1-complete",
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          checkpointTurnCount: 1,
          checkpointRef: "refs/t3/checkpoints/thread-1/turn/1",
          status: "ready",
          files: [],
          assistantMessageId: "assistant-msg-1",
          completedAt: "2026-02-23T10:00:02.500Z",
        },
      }),
      makeEvent({
        sequence: 5,
        type: "thread.activity-appended",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:02.750Z",
        commandId: "cmd-activity-1",
        payload: {
          threadId: "thread-1",
          activity: {
            id: "activity-1",
            tone: "tool",
            kind: "tool.started",
            summary: "Edit file started",
            payload: { toolKind: "command" },
            turnId: "turn-1",
            createdAt: "2026-02-23T10:00:02.750Z",
          },
        },
      }),
      makeEvent({
        sequence: 6,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:03.000Z",
        commandId: "cmd-user-2",
        payload: {
          threadId: "thread-1",
          messageId: "user-msg-2",
          role: "user",
          text: "Second edit",
          turnId: null,
          streaming: false,
          createdAt: "2026-02-23T10:00:03.000Z",
          updatedAt: "2026-02-23T10:00:03.000Z",
        },
      }),
      makeEvent({
        sequence: 7,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:04.000Z",
        commandId: "cmd-assistant-2",
        payload: {
          threadId: "thread-1",
          messageId: "assistant-msg-2",
          role: "assistant",
          text: "Updated README to v3.\n",
          turnId: "turn-2",
          streaming: false,
          createdAt: "2026-02-23T10:00:04.000Z",
          updatedAt: "2026-02-23T10:00:04.000Z",
        },
      }),
      makeEvent({
        sequence: 8,
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:04.500Z",
        commandId: "cmd-turn-2-complete",
        payload: {
          threadId: "thread-1",
          turnId: "turn-2",
          checkpointTurnCount: 2,
          checkpointRef: "refs/t3/checkpoints/thread-1/turn/2",
          status: "ready",
          files: [],
          assistantMessageId: "assistant-msg-2",
          completedAt: "2026-02-23T10:00:04.500Z",
        },
      }),
      makeEvent({
        sequence: 9,
        type: "thread.activity-appended",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:04.750Z",
        commandId: "cmd-activity-2",
        payload: {
          threadId: "thread-1",
          activity: {
            id: "activity-2",
            tone: "tool",
            kind: "tool.completed",
            summary: "Edit file complete",
            payload: { toolKind: "command" },
            turnId: "turn-2",
            createdAt: "2026-02-23T10:00:04.750Z",
          },
        },
      }),
      makeEvent({
        sequence: 10,
        type: "thread.reverted",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:05.000Z",
        commandId: "cmd-revert",
        payload: {
          threadId: "thread-1",
          turnCount: 1,
        },
      }),
    ];

    const afterRevert = await events.reduce<Promise<ReturnType<typeof createEmptyReadModel>>>(
      (statePromise, event) =>
        statePromise.then((state) => Effect.runPromise(projectEvent(state, event))),
      Promise.resolve(afterCreate),
    );

    const thread = afterRevert.threads[0];
    expect(thread?.messages.map((message) => ({ role: message.role, text: message.text }))).toEqual(
      [
        { role: "user", text: "First edit" },
        { role: "assistant", text: "Updated README to v2.\n" },
      ],
    );
    expect(
      thread?.activities.map((activity) => ({ id: activity.id, turnId: activity.turnId })),
    ).toEqual([{ id: "activity-1", turnId: "turn-1" }]);
    expect(thread?.checkpoints.map((checkpoint) => checkpoint.checkpointTurnCount)).toEqual([1]);
    expect(thread?.latestTurn?.turnId).toBe("turn-1");
  });

  it("does not fallback-retain messages tied to removed turn IDs", async () => {
    const createdAt = "2026-02-26T12:00:00.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-revert",
          occurredAt: createdAt,
          commandId: "cmd-create-revert",
          payload: {
            threadId: "thread-revert",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const events: ReadonlyArray<OrchestrationEvent> = [
      makeEvent({
        sequence: 2,
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:01.000Z",
        commandId: "cmd-turn-1",
        payload: {
          threadId: "thread-revert",
          turnId: "turn-1",
          checkpointTurnCount: 1,
          checkpointRef: "refs/t3/checkpoints/thread-revert/turn/1",
          status: "ready",
          files: [],
          assistantMessageId: "assistant-keep",
          completedAt: "2026-02-26T12:00:01.000Z",
        },
      }),
      makeEvent({
        sequence: 3,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:01.100Z",
        commandId: "cmd-assistant-keep",
        payload: {
          threadId: "thread-revert",
          messageId: "assistant-keep",
          role: "assistant",
          text: "kept",
          turnId: "turn-1",
          streaming: false,
          createdAt: "2026-02-26T12:00:01.100Z",
          updatedAt: "2026-02-26T12:00:01.100Z",
        },
      }),
      makeEvent({
        sequence: 4,
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:02.000Z",
        commandId: "cmd-turn-2",
        payload: {
          threadId: "thread-revert",
          turnId: "turn-2",
          checkpointTurnCount: 2,
          checkpointRef: "refs/t3/checkpoints/thread-revert/turn/2",
          status: "ready",
          files: [],
          assistantMessageId: "assistant-remove",
          completedAt: "2026-02-26T12:00:02.000Z",
        },
      }),
      makeEvent({
        sequence: 5,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:02.050Z",
        commandId: "cmd-user-remove",
        payload: {
          threadId: "thread-revert",
          messageId: "user-remove",
          role: "user",
          text: "removed",
          turnId: "turn-2",
          streaming: false,
          createdAt: "2026-02-26T12:00:02.050Z",
          updatedAt: "2026-02-26T12:00:02.050Z",
        },
      }),
      makeEvent({
        sequence: 6,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:02.100Z",
        commandId: "cmd-assistant-remove",
        payload: {
          threadId: "thread-revert",
          messageId: "assistant-remove",
          role: "assistant",
          text: "removed",
          turnId: "turn-2",
          streaming: false,
          createdAt: "2026-02-26T12:00:02.100Z",
          updatedAt: "2026-02-26T12:00:02.100Z",
        },
      }),
      makeEvent({
        sequence: 7,
        type: "thread.reverted",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:03.000Z",
        commandId: "cmd-revert",
        payload: {
          threadId: "thread-revert",
          turnCount: 1,
        },
      }),
    ];

    const afterRevert = await events.reduce<Promise<ReturnType<typeof createEmptyReadModel>>>(
      (statePromise, event) =>
        statePromise.then((state) => Effect.runPromise(projectEvent(state, event))),
      Promise.resolve(afterCreate),
    );

    const thread = afterRevert.threads[0];
    expect(
      thread?.messages.map((message) => ({
        id: message.id,
        role: message.role,
        turnId: message.turnId,
      })),
    ).toEqual([{ id: "assistant-keep", role: "assistant", turnId: "turn-1" }]);
  });

  it("caps message and checkpoint retention for long-lived threads", async () => {
    const createdAt = "2026-03-01T10:00:00.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-capped",
          occurredAt: createdAt,
          commandId: "cmd-create-capped",
          payload: {
            threadId: "thread-capped",
            projectId: "project-1",
            title: "capped",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const messageEvents: ReadonlyArray<OrchestrationEvent> = Array.from(
      { length: 2_100 },
      (_, index) =>
        makeEvent({
          sequence: index + 2,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-capped",
          occurredAt: `2026-03-01T10:00:${String(index % 60).padStart(2, "0")}.000Z`,
          commandId: `cmd-message-${index}`,
          payload: {
            threadId: "thread-capped",
            messageId: `msg-${index}`,
            role: "assistant",
            text: `message-${index}`,
            turnId: `turn-${index}`,
            streaming: false,
            createdAt: `2026-03-01T10:00:${String(index % 60).padStart(2, "0")}.000Z`,
            updatedAt: `2026-03-01T10:00:${String(index % 60).padStart(2, "0")}.000Z`,
          },
        }),
    );
    const afterMessages = await messageEvents.reduce<
      Promise<ReturnType<typeof createEmptyReadModel>>
    >(
      (statePromise, event) =>
        statePromise.then((state) => Effect.runPromise(projectEvent(state, event))),
      Promise.resolve(afterCreate),
    );

    const checkpointEvents: ReadonlyArray<OrchestrationEvent> = Array.from(
      { length: 600 },
      (_, index) =>
        makeEvent({
          sequence: index + 2_102,
          type: "thread.turn-diff-completed",
          aggregateKind: "thread",
          aggregateId: "thread-capped",
          occurredAt: `2026-03-01T10:30:${String(index % 60).padStart(2, "0")}.000Z`,
          commandId: `cmd-checkpoint-${index}`,
          payload: {
            threadId: "thread-capped",
            turnId: `turn-${index}`,
            checkpointTurnCount: index + 1,
            checkpointRef: `refs/t3/checkpoints/thread-capped/turn/${index + 1}`,
            status: "ready",
            files: [],
            assistantMessageId: `msg-${index}`,
            completedAt: `2026-03-01T10:30:${String(index % 60).padStart(2, "0")}.000Z`,
          },
        }),
    );
    const finalState = await checkpointEvents.reduce<
      Promise<ReturnType<typeof createEmptyReadModel>>
    >(
      (statePromise, event) =>
        statePromise.then((state) => Effect.runPromise(projectEvent(state, event))),
      Promise.resolve(afterMessages),
    );

    const thread = finalState.threads[0];
    expect(thread?.messages).toHaveLength(2_000);
    expect(thread?.messages[0]?.id).toBe("msg-100");
    expect(thread?.messages.at(-1)?.id).toBe("msg-2099");
    expect(thread?.checkpoints).toHaveLength(500);
    expect(thread?.checkpoints[0]?.turnId).toBe("turn-100");
    expect(thread?.checkpoints.at(-1)?.turnId).toBe("turn-599");
  });
});
