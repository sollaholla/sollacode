// @effect-diagnostics nodeBuiltinImport:off
import { replayOrBootstrapTurn } from "../bootstrapReplay.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import {
  ApprovalRequestId,
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";

import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../../persistence/Services/OrchestrationEventStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ServerConfig } from "../../config.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);

async function createOrchestrationSystem(databasePath?: string) {
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orchestration-engine-test-",
  });
  const orchestrationLayer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provideMerge(
      databasePath === undefined
        ? SqlitePersistenceMemory
        : makeSqlitePersistenceLive(databasePath).pipe(Layer.provide(NodeServices.layer)),
    ),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(orchestrationLayer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  const receipts = await runtime.runPromise(
    Effect.service(OrchestrationCommandReceiptRepository).pipe(
      Effect.provide(OrchestrationCommandReceiptRepositoryLive),
    ),
  );
  return {
    engine,
    receipts,
    readModel: () => runtime.runPromise(snapshotQuery.getSnapshot()),
    archivedSnapshot: () => runtime.runPromise(snapshotQuery.getArchivedShellSnapshot()),
    run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
    executeSql: (query: string) =>
      runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(query))),
    dispose: () => runtime.dispose(),
  };
}

function now() {
  return "2026-01-01T00:00:00.000Z";
}

const hasMetricSnapshot = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.some(
    (snapshot) =>
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

describe("OrchestrationEngine", () => {
  it("rechecks a history cleanup revision in the deletion transaction", async () => {
    const system = await createOrchestrationSystem();
    try {
      const projectId = ProjectId.make("history-cleanup-project");
      const threadId = ThreadId.make("history-cleanup-chat");
      const cutoff = "2040-01-01T00:00:00.000Z";
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("history-project"),
          projectId,
          title: "Example",
          workspaceRoot: "/tmp/history-example",
          createdAt: now(),
        }),
      );
      const preview = await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("history-create"),
          threadId,
          projectId,
          title: "Example chat",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        }),
      );
      const updated = await system.run(
        system.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("history-rename"),
          threadId,
          title: "Updated chat",
        }),
      );
      const remove = (label: string, snapshotSequence: number) =>
        system.run(
          system.engine.dispatch({
            type: "thread.delete",
            commandId: CommandId.make(label),
            threadId,
            historyCleanup: { cutoff, snapshotSequence },
          }),
        );
      await expect(remove("history-stale-delete", preview.sequence)).rejects.toThrow(
        "The chat changed or is no longer eligible for history cleanup.",
      );
      expect(
        (await system.readModel()).threads.find((thread) => thread.id === threadId)?.deletedAt,
      ).toBeNull();
      await remove("history-reviewed-delete", updated.sequence);
      const deleted = (await system.readModel()).threads.find((thread) => thread.id === threadId);
      expect(deleted == null || deleted.deletedAt !== null).toBe(true);
    } finally {
      await system.dispose();
    }
  });

  it("replays a first-message receipt before repeating bootstrap side effects", async () => {
    const system = await createOrchestrationSystem();
    try {
      const projectId = ProjectId.make("outbox-replay-project");
      const threadId = ThreadId.make("outbox-replay-thread");
      const commandId = CommandId.make("outbox-replay-send");
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("outbox-project-create"),
          projectId,
          title: "Outbox replay",
          workspaceRoot: "/tmp/outbox-replay",
          createdAt: now(),
        }),
      );
      let bootstraps = 0;
      const send = replayOrBootstrapTurn(
        commandId,
        Effect.gen(function* () {
          bootstraps += 1;
          yield* system.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`outbox-create-${bootstraps}`),
            threadId,
            projectId,
            title: "Saved first message",
            modelSelection: {
              instanceId: ProviderInstanceId.make("opencode"),
              model: "big-pickle",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: now(),
          });
          return yield* system.engine.dispatch({
            type: "thread.turn.start",
            commandId,
            threadId,
            message: {
              messageId: MessageId.make("outbox-message"),
              role: "user",
              text: "Preserve this first message",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: now(),
          });
        }),
      ).pipe(Effect.provideService(OrchestrationCommandReceiptRepository, system.receipts));
      const firstReceipt = await system.run(send);
      // The client lost that receipt, then retried after navigation/reconnection.
      expect(await system.run(send)).toEqual(firstReceipt);
      expect(bootstraps).toBe(1);
      const thread = (await system.readModel()).threads.find((row) => row.id === threadId);
      expect(thread?.messages.filter((row) => row.id === "outbox-message")).toHaveLength(1);
      const rejectedId = CommandId.make("outbox-rejected-send");
      await system.run(
        system.receipts.upsert({
          commandId: rejectedId,
          aggregateKind: "thread",
          aggregateId: threadId,
          acceptedAt: now(),
          resultSequence: firstReceipt.sequence,
          status: "rejected",
          error: "Model unavailable",
        }),
      );
      const rejected = await system.run(
        Effect.result(
          replayOrBootstrapTurn(
            rejectedId,
            Effect.sync(() => {
              bootstraps += 1;
              return { sequence: 99 };
            }),
          ).pipe(Effect.provideService(OrchestrationCommandReceiptRepository, system.receipts)),
        ),
      );
      expect(rejected._tag).toBe("Failure");
      expect(bootstraps).toBe(1);
    } finally {
      await system.dispose();
    }
  });

  it("acknowledges stale conditional session writes without changing the replacement", async () => {
    const system = await createOrchestrationSystem();
    try {
      const threadId = ThreadId.make("thread-conditional-session");
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("conditional-project"),
          projectId: asProjectId("conditional-project"),
          title: "Conditional session",
          workspaceRoot: "/tmp/conditional-session",
          createdAt: now(),
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("conditional-thread"),
          threadId,
          projectId: asProjectId("conditional-project"),
          title: "Conditional session",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        }),
      );
      const session = {
        threadId,
        status: "running" as const,
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access" as const,
        activeTurnId: asTurnId("replacement-turn"),
        lastError: null,
        updatedAt: "2026-01-01T00:00:01.000Z",
      };
      const before = await system.run(
        system.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("conditional-replacement"),
          threadId,
          session,
          createdAt: session.updatedAt,
        }),
      );
      const stale = {
        type: "thread.session.set" as const,
        commandId: CommandId.make("conditional-stale-stop"),
        threadId,
        session: { ...session, status: "stopped" as const, activeTurnId: null },
        expectedSession: { updatedAt: now(), activeTurnId: asTurnId("outgoing-turn") },
        createdAt: "2026-01-01T00:00:02.000Z",
      };
      expect(await system.run(system.engine.dispatch(stale))).toEqual(before);
      expect(await system.run(system.engine.dispatch(stale))).toEqual(before);
      expect(
        (await system.readModel()).threads.find((thread) => thread.id === threadId)?.session,
      ).toEqual(session);
    } finally {
      await system.dispose();
    }
  });

  it("bootstraps command handling from persisted projections without reading the full snapshot", async () => {
    let nextSequence = 8;
    const eventStore: OrchestrationEventStoreShape = {
      append: (event) =>
        Effect.sync(() => {
          const savedEvent = {
            ...event,
            sequence: nextSequence,
          } as OrchestrationEvent;
          nextSequence += 1;
          return savedEvent;
        }),
      readFromSequence: () => Stream.empty,
      readThreadEventsFromSequence: () => Stream.empty,
      readAll: () =>
        Stream.fail(
          new PersistenceSqlError({
            operation: "test.readAll",
            detail: "historical replay should not be used during bootstrap",
          }),
        ),
    };

    const projectionSnapshot = {
      snapshotSequence: 7,
      updatedAt: "2026-03-03T00:00:04.000Z",
      projects: [
        {
          id: asProjectId("project-bootstrap"),
          title: "Bootstrap Project",
          workspaceRoot: "/tmp/project-bootstrap",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [],
          createdAt: "2026-03-03T00:00:00.000Z",
          updatedAt: "2026-03-03T00:00:01.000Z",
          deletedAt: null,
        },
      ],
      threads: [
        {
          id: ThreadId.make("thread-bootstrap"),
          projectId: asProjectId("project-bootstrap"),
          title: "Bootstrap Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access" as const,
          branch: null,
          worktreePath: null,
          latestTurn: null,
          createdAt: "2026-03-03T00:00:02.000Z",
          updatedAt: "2026-03-03T00:00:03.000Z",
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
    const commandReadModel = {
      ...projectionSnapshot,
      threads: projectionSnapshot.threads.map((thread) => ({
        ...thread,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
      })),
    };
    let fullSnapshotReadCount = 0;

    const layer = OrchestrationEngineLive.pipe(
      Layer.provide(
        Layer.succeed(ProjectionSnapshotQuery, {
          getCommandReadModel: () => Effect.succeed(commandReadModel),
          getSnapshot: () =>
            Effect.sync(() => {
              fullSnapshotReadCount += 1;
              return projectionSnapshot;
            }),
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getArchivedShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getSnapshotSequence: () =>
            Effect.succeed({ snapshotSequence: projectionSnapshot.snapshotSequence }),
          getCounts: () => Effect.succeed({ projectCount: 1, threadCount: 1 }),
          getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
          getProjectShellById: () => Effect.succeed(Option.none()),
          getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
          getThreadCheckpointContext: () => Effect.succeed(Option.none()),
          getFullThreadDiffContext: () => Effect.succeed(Option.none()),
          getThreadShellById: () => Effect.succeed(Option.none()),
          getThreadIngestionContext: () => Effect.succeed(Option.none()),
          getThreadDetailById: () => Effect.succeed(Option.none()),
          getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
          searchThreads: () => Effect.succeed({ matches: [] }),
        }),
      ),
      Layer.provide(
        Layer.succeed(OrchestrationProjectionPipeline, {
          bootstrap: Effect.void,
          reconcileOrphanedInFlightWork: Effect.void,
          projectEvent: () => Effect.void,
        } satisfies OrchestrationProjectionPipelineShape),
      ),
      Layer.provide(Layer.succeed(OrchestrationEventStore, eventStore)),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
      Layer.provideMerge(NodeServices.layer),
    );

    const runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    expect(await runtime.runPromise(engine.latestSequence)).toBe(7);
    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-bootstrap-thread-update"),
        threadId: ThreadId.make("thread-bootstrap"),
        title: "Updated Bootstrap Thread",
      }),
    );

    expect(result.sequence).toBe(8);
    expect(await runtime.runPromise(engine.latestSequence)).toBe(8);
    expect(fullSnapshotReadCount).toBe(0);

    await runtime.dispose();
  });

  it("accepts a raced deterministic turn-start command only once", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const projectId = asProjectId("project-raced-resume");
    const threadId = ThreadId.make("thread-raced-resume");
    const commandId = CommandId.make(
      "startup-auto-resume-command:thread-raced-resume:turn-incomplete",
    );

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-raced-resume-create"),
        projectId,
        title: "Raced Resume Project",
        workspaceRoot: "/tmp/project-raced-resume",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-raced-resume-create"),
        threadId,
        projectId,
        title: "Raced Resume Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const command = (messageId: MessageId) => ({
      type: "thread.turn.start" as const,
      commandId,
      threadId,
      message: {
        messageId,
        role: "user" as const,
        text: "Please resume your current task using the context provided.",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access" as const,
      createdAt,
    });

    const [macResult, windowsResult, remoteResult] = await Promise.all([
      system.run(engine.dispatch(command(asMessageId("message-raced-resume-mac")))),
      system.run(engine.dispatch(command(asMessageId("message-raced-resume-windows")))),
      system.run(engine.dispatch(command(asMessageId("message-raced-resume-remote")))),
    ]);

    expect(macResult.sequence).toBe(windowsResult.sequence);
    expect(remoteResult.sequence).toBe(macResult.sequence);
    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.filter((event) => event.commandId === commandId)).toHaveLength(2);
    expect(
      events.filter(
        (event) => event.type === "thread.message-sent" && event.payload.threadId === threadId,
      ),
    ).toHaveLength(1);
    expect(
      events.filter(
        (event) =>
          event.type === "thread.turn-start-requested" && event.payload.threadId === threadId,
      ),
    ).toHaveLength(1);

    await system.dispose();
  });

  it("persists deterministic read models for repeated snapshot reads", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-1-create"),
        projectId: asProjectId("project-1"),
        title: "Project 1",
        workspaceRoot: "/tmp/project-1",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-1-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("msg-1"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    const readModelA = await system.readModel();
    const readModelB = await system.readModel();
    expect(readModelB).toEqual(readModelA);
    await system.dispose();
  });

  it("forks a conversation into a distinct thread with copied settings", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-fork-create"),
        projectId: asProjectId("project-fork"),
        title: "Fork Project",
        workspaceRoot: "/tmp/project-fork",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-source-create"),
        threadId: ThreadId.make("thread-source"),
        projectId: asProjectId("project-fork"),
        title: "Source thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "full-access",
        branch: "main",
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-thread-source-running"),
        threadId: ThreadId.make("thread-source"),
        session: {
          threadId: ThreadId.make("thread-source"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: asTurnId("turn-source-running"),
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("cmd-thread-fork"),
        threadId: ThreadId.make("thread-fork"),
        sourceThreadId: ThreadId.make("thread-source"),
        title: "Independent fork",
        isSideChat: true,
        createdAt,
      }),
    );

    const snapshot = await system.readModel();
    const source = snapshot.threads.find((thread) => thread.id === "thread-source");
    const fork = snapshot.threads.find((thread) => thread.id === "thread-fork");
    expect(fork).toMatchObject({
      id: "thread-fork",
      projectId: "project-fork",
      title: "Independent fork",
      isSideChat: true,
      sideChatParentThreadId: "thread-source",
      interactionMode: "plan",
      runtimeMode: "full-access",
      branch: "main",
      latestTurn: null,
      messages: [],
      session: null,
    });
    expect(source).toMatchObject({
      title: "Source thread",
      latestTurn: {
        state: "running",
      },
      session: {
        status: "running",
      },
    });

    await system.dispose();
  });

  it("rolls back a failed archive receipt, then retries and unarchives without losing the thread", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-archive-create"),
        projectId: asProjectId("project-archive"),
        title: "Project Archive",
        workspaceRoot: "/tmp/project-archive",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-archive-create"),
        threadId: ThreadId.make("thread-archive"),
        projectId: asProjectId("project-archive"),
        title: "Archive me",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const archive = {
      type: "thread.archive" as const,
      commandId: CommandId.make("cmd-thread-archive"),
      threadId: ThreadId.make("thread-archive"),
    };
    await system.executeSql(`
      CREATE TEMP TRIGGER fail_archive_receipt
      BEFORE INSERT ON orchestration_command_receipts
      WHEN NEW.command_id = 'cmd-thread-archive'
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END
    `);
    await expect(system.run(engine.dispatch(archive))).rejects.toThrow("database or disk is full");
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive"),
    ).toMatchObject({ archivedAt: null, title: "Archive me" });
    expect(
      await system.executeSql(
        "SELECT * FROM orchestration_command_receipts WHERE command_id = 'cmd-thread-archive'",
      ),
    ).toHaveLength(0);
    expect(await system.run(Stream.runCollect(engine.readEvents(0)))).toHaveLength(2);

    await system.executeSql("DROP TRIGGER fail_archive_receipt");
    const accepted = await system.run(engine.dispatch(archive));
    expect(await system.run(engine.dispatch(archive))).toEqual(accepted);
    expect(await system.run(Stream.runCollect(engine.readEvents(0)))).toHaveLength(3);
    expect(
      await system.executeSql(
        "SELECT * FROM orchestration_command_receipts WHERE command_id = 'cmd-thread-archive'",
      ),
    ).toHaveLength(1);
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).not.toBeNull();

    await system.run(
      engine.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("cmd-thread-unarchive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).toBeNull();

    await system.dispose();
  });

  it("archives idle side chats when their parent is archived or deleted", async () => {
    const system = await createOrchestrationSystem();
    const dispatch = (command: Parameters<typeof system.engine.dispatch>[0]) =>
      system.run(system.engine.dispatch(command));
    const projectId = asProjectId("archive-project");
    const parentId = ThreadId.make("archive-parent");
    const childId = ThreadId.make("archive-child");
    const closedId = ThreadId.make("archive-already-closed");
    const independentId = ThreadId.make("archive-independent-fork");
    const createdAt = await system.run(Effect.map(DateTime.now, DateTime.formatIso));

    try {
      await dispatch({
        type: "project.create",
        commandId: CommandId.make("archive-create-project"),
        projectId,
        title: "Archive Project",
        workspaceRoot: "/tmp/archive-project",
        createdAt,
      });
      await dispatch({
        type: "thread.create",
        commandId: CommandId.make("archive-create-parent"),
        projectId,
        threadId: parentId,
        title: "Main chat",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      for (const threadId of [childId, closedId, independentId]) {
        await dispatch({
          type: "thread.fork",
          commandId: CommandId.make(`archive-fork:${threadId}`),
          sourceThreadId: parentId,
          threadId,
          title: "Forked chat",
          isSideChat: threadId !== independentId,
          createdAt,
        });
      }
      await dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-close-other-child"),
        threadId: closedId,
      });

      const setSession = (status: "running" | "ready", revision = "archive") =>
        dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`${revision}-side-session:${status}`),
          threadId: childId,
          session: {
            threadId: childId,
            status,
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: status === "running" ? TurnId.make("archive-side-turn") : null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        });
      const archive = {
        type: "thread.archive" as const,
        commandId: CommandId.make("archive-parent-and-side-chats"),
        threadId: parentId,
      };
      const archiveDates = async () =>
        new Map((await system.readModel()).threads.map((thread) => [thread.id, thread.archivedAt]));
      await setSession("running");
      await expect(
        dispatch({ ...archive, commandId: CommandId.make("archive-while-child-working") }),
      ).rejects.toThrow("A side chat is still working");
      const before = await archiveDates();
      expect(before.get(parentId)).toBeNull();
      expect(before.get(childId)).toBeNull();

      await setSession("ready");
      const reportTask = (kind: "task.started" | "task.completed", taskId = "archive-side-task") =>
        dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`${taskId}:${kind}`),
          threadId: childId,
          activity: {
            id: EventId.make(`${taskId}:${kind}`),
            tone: "info",
            kind,
            summary: kind === "task.started" ? "Task started" : "Task completed",
            payload: {
              taskId,
              taskType: "local_bash",
              ...(kind === "task.completed" ? { status: "completed" } : {}),
            },
            turnId: null,
            createdAt,
          },
          createdAt,
        });
      await reportTask("task.started");
      await expect(
        dispatch({ ...archive, commandId: CommandId.make("archive-while-background-task-runs") }),
      ).rejects.toThrow("A side chat is still working");
      await reportTask("task.completed");
      const result = await dispatch(archive);
      expect(await dispatch(archive)).toEqual(result);
      const events = Array.from(await system.run(Stream.runCollect(system.engine.readEvents(0))));
      const archivedTogether = events.filter(
        (event) => event.commandId === archive.commandId && event.type === "thread.archived",
      );
      expect(archivedTogether.map((event) => event.payload)).toEqual([
        expect.objectContaining({ threadId: childId, archivedWithParentThreadId: parentId }),
        expect.objectContaining({ threadId: parentId }),
      ]);
      const after = await archiveDates();
      expect(after.get(parentId)).not.toBeNull();
      expect(after.get(childId)).toEqual(after.get(parentId));
      expect(after.get(independentId)).toBeNull();
      expect(after.get(closedId)).toEqual(before.get(closedId));
      expect(
        (await system.readModel()).threads.find((thread) => thread.id === childId)?.session,
      ).toMatchObject({ status: "stopped" });

      const restore = (threadId: ThreadId, commandSuffix: string) =>
        dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make(`archive-restore:${commandSuffix}`),
          threadId,
        });
      await expect(restore(childId, "early")).rejects.toThrow("Unarchive the parent chat");
      await restore(parentId, "parent");
      await restore(childId, "child");
      const restored = await archiveDates();
      expect(restored.get(childId)).toBeNull();
      expect(restored.get(closedId)).toEqual(before.get(closedId));

      const deletion = {
        type: "thread.delete" as const,
        commandId: CommandId.make("delete-parent-and-archive-side-chats"),
        threadId: parentId,
      };
      await setSession("ready", "delete");
      await reportTask("task.started", "delete-side-task");
      await expect(
        dispatch({ ...deletion, commandId: CommandId.make("delete-while-side-chat-working") }),
      ).rejects.toThrow("before deleting the parent chat");
      expect(await archiveDates()).toEqual(restored);
      await reportTask("task.completed", "delete-side-task");
      const deleteResult = await dispatch(deletion);
      expect(await dispatch(deletion)).toEqual(deleteResult);
      const deletionEvents = Array.from(
        await system.run(Stream.runCollect(system.engine.readEvents(result.sequence))),
      ).filter((event) => event.commandId === deletion.commandId);
      expect(deletionEvents.map((event) => [event.type, event.aggregateId])).toEqual([
        ["thread.session-stop-requested", childId],
        ["thread.archived", childId],
        ["thread.deleted", parentId],
      ]);
      const postDeletion = await archiveDates();
      expect(postDeletion.get(childId)).not.toBeNull();
      expect(postDeletion.get(closedId)).toEqual(before.get(closedId));
      expect(postDeletion.get(independentId)).toBeNull();
    } finally {
      await system.dispose();
    }
  });

  it("skips an archive created after bulk cleanup took its snapshot", async () => {
    const system = await createOrchestrationSystem();
    const projectId = ProjectId.make("archive-cleanup-project");
    const ready = ThreadId.make("ready-to-delete");
    const restored = ThreadId.make("restored-during-cleanup");
    const dispatch = (command: Parameters<typeof system.engine.dispatch>[0]) =>
      system.run(system.engine.dispatch(command));
    const archive = (threadId: ThreadId, revision: string) =>
      dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`archive:${threadId}:${revision}`),
        threadId,
      });

    try {
      await dispatch({
        type: "project.create",
        commandId: CommandId.make("archive-cleanup-create-project"),
        projectId,
        title: "Archive Cleanup",
        workspaceRoot: "/tmp/archive-cleanup",
        createdAt: now(),
      });
      for (const threadId of [ready, restored]) {
        await dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId,
          title: threadId,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        });
        await archive(threadId, "original");
      }
      const snapshot = await system.archivedSnapshot();
      const deleteConfirmed = (threadId: ThreadId) =>
        dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`cleanup:${threadId}`),
          threadId,
          archiveSnapshotSequence: snapshot.snapshotSequence,
        });

      await deleteConfirmed(ready);
      await dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("restore-during-cleanup"),
        threadId: restored,
      });
      await archive(restored, "new");
      await expect(deleteConfirmed(restored)).rejects.toThrow(
        "The chat was archived after this cleanup was prepared.",
      );
      expect((await system.archivedSnapshot()).threads.map((thread) => thread.id)).toEqual([
        restored,
      ]);
    } finally {
      await system.dispose();
    }
  });

  it("replays append-only events from sequence", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-replay-create"),
        projectId: asProjectId("project-replay"),
        title: "Replay Project",
        workspaceRoot: "/tmp/project-replay",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-replay-create"),
        threadId: ThreadId.make("thread-replay"),
        projectId: asProjectId("project-replay"),
        title: "replay",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-thread-replay-delete"),
        threadId: ThreadId.make("thread-replay"),
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.deleted",
    ]);
    await system.dispose();
  });

  it("streams persisted domain events in order", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-stream-create"),
        projectId: asProjectId("project-stream"),
        title: "Stream Project",
        workspaceRoot: "/tmp/project-stream",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    const eventTypes: string[] = [];
    await system.run(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<OrchestrationEvent>();
        yield* Effect.forkScoped(
          Stream.take(engine.streamDomainEvents, 2).pipe(
            Stream.runForEach((event) => Queue.offer(eventQueue, event).pipe(Effect.asVoid)),
          ),
          { startImmediately: true },
        );
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-stream-thread-create"),
          threadId: ThreadId.make("thread-stream"),
          projectId: asProjectId("project-stream"),
          title: "domain-stream",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-stream-thread-update"),
          threadId: ThreadId.make("thread-stream"),
          title: "domain-stream-updated",
        });
        eventTypes.push((yield* Queue.take(eventQueue)).type);
        eventTypes.push((yield* Queue.take(eventQueue)).type);
      }).pipe(Effect.scoped),
    );

    expect(eventTypes).toEqual(["thread.created", "thread.meta-updated"]);
    await system.dispose();
  });

  it("does not regress a generated branch to a stale temporary worktree branch", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-branch-race-project-create"),
        projectId: asProjectId("project-branch-race"),
        title: "Branch Race Project",
        workspaceRoot: "/tmp/project-branch-race",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-branch-race-thread-create"),
        threadId: ThreadId.make("thread-branch-race"),
        projectId: asProjectId("project-branch-race"),
        title: "Branch Race Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: "t3code/generated-branch-name",
        worktreePath: "/tmp/project-branch-race-worktree",
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-stale-temporary-branch-sync"),
        threadId: ThreadId.make("thread-branch-race"),
        branch: "t3code/1234abcd",
        expectedBranch: "t3code/1234abcd",
      }),
    );

    const snapshot = await system.readModel();
    expect(snapshot.threads[0]?.branch).toBe("t3code/generated-branch-name");
    await system.dispose();
  });

  it("allows authoritative worktree bootstrap to assign a temporary branch", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-worktree-bootstrap-project-create"),
        projectId: asProjectId("project-worktree-bootstrap"),
        title: "Worktree Bootstrap Project",
        workspaceRoot: "/tmp/project-worktree-bootstrap",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-worktree-bootstrap-thread-create"),
        threadId: ThreadId.make("thread-worktree-bootstrap"),
        projectId: asProjectId("project-worktree-bootstrap"),
        title: "Worktree Bootstrap Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: "main",
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-authoritative-worktree-bootstrap"),
        threadId: ThreadId.make("thread-worktree-bootstrap"),
        branch: "t3code/1234abcd",
        worktreePath: "/tmp/project-worktree-bootstrap-worktree",
      }),
    );

    const snapshot = await system.readModel();
    expect(snapshot.threads[0]?.branch).toBe("t3code/1234abcd");
    expect(snapshot.threads[0]?.worktreePath).toBe("/tmp/project-worktree-bootstrap-worktree");
    await system.dispose();
  });

  it("records command ack duration using the first committed event type", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-ack-create"),
        projectId: asProjectId("project-ack"),
        title: "Ack Project",
        workspaceRoot: "/tmp/project-ack",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-ack-create"),
        threadId: ThreadId.make("thread-ack"),
        projectId: asProjectId("project-ack"),
        title: "Ack Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "t3_orchestration_command_ack_duration", {
        commandType: "thread.create",
        aggregateKind: "thread",
        ackEventType: "thread.created",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("records failed command dispatches as metric failures", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-missing-project"),
          threadId: ThreadId.make("thread-missing-project"),
          projectId: asProjectId("project-missing"),
          title: "Missing Project Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("does not exist");

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "t3_orchestration_commands_total", {
        commandType: "thread.create",
        aggregateKind: "thread",
        outcome: "failure",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("stores completed checkpoint summaries even when no files changed", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-turn-diff-create"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn Diff Project",
        workspaceRoot: "/tmp/project-turn-diff",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-turn-diff-create"),
        threadId: ThreadId.make("thread-turn-diff"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn diff thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-turn-diff-complete"),
        threadId: ThreadId.make("thread-turn-diff"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );

    const thread = (await system.readModel()).threads.find(
      (entry) => entry.id === "thread-turn-diff",
    );
    expect(thread?.checkpoints).toEqual([
      {
        turnId: asTurnId("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: createdAt,
      },
    ]);
    await system.dispose();
  });

  it("keeps processing queued commands after a storage failure", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;
    let shouldFailFirstAppend = true;

    const flakyStore: OrchestrationEventStoreShape = {
      append(event) {
        if (shouldFailFirstAppend && event.commandId === CommandId.make("cmd-flaky-1")) {
          shouldFailFirstAppend = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.append",
              detail: "append failed",
            }),
          );
        }
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readThreadEventsFromSequence(threadId, sequenceExclusive, limit) {
        const matches = events.filter(
          (event) =>
            event.aggregateKind === "thread" &&
            event.aggregateId === threadId &&
            event.sequence > sequenceExclusive,
        );
        return Stream.fromIterable(
          limit === undefined ? matches : matches.slice(0, Math.max(0, Math.floor(limit))),
        );
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };

    const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-orchestration-engine-test-",
    });

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(Layer.succeed(OrchestrationEventStore, flakyStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provideMerge(ServerConfigLayer),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-flaky-create"),
        projectId: asProjectId("project-flaky"),
        title: "Flaky Project",
        workspaceRoot: "/tmp/project-flaky",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-flaky-1"),
          threadId: ThreadId.make("thread-flaky-fail"),
          projectId: asProjectId("project-flaky"),
          title: "flaky-fail",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("append failed");

    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-flaky-2"),
        threadId: ThreadId.make("thread-flaky-ok"),
        projectId: asProjectId("project-flaky"),
        title: "flaky-ok",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    expect(result.sequence).toBe(2);
    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);
    await runtime.dispose();
  });

  it("rolls back all events for a multi-event command when projection fails mid-dispatch", async () => {
    let shouldFailRequestedProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      reconcileOrphanedInFlightWork: Effect.void,
      projectEvent: (event) => {
        if (
          shouldFailRequestedProjection &&
          event.commandId === CommandId.make("cmd-turn-start-atomic") &&
          event.type === "thread.turn-start-requested"
        ) {
          shouldFailRequestedProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.void;
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-atomic-create"),
        projectId: asProjectId("project-atomic"),
        title: "Atomic Project",
        workspaceRoot: "/tmp/project-atomic",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-atomic-create"),
        threadId: ThreadId.make("thread-atomic"),
        projectId: asProjectId("project-atomic"),
        title: "atomic",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const turnStartCommand = {
      type: "thread.turn.start" as const,
      commandId: CommandId.make("cmd-turn-start-atomic"),
      threadId: ThreadId.make("thread-atomic"),
      message: {
        messageId: asMessageId("msg-atomic-1"),
        role: "user" as const,
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required" as const,
      createdAt,
    };

    await expect(runtime.runPromise(engine.dispatch(turnStartCommand))).rejects.toThrow(
      "projection failed",
    );

    const eventsAfterFailure = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterFailure.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);

    const retryResult = await runtime.runPromise(engine.dispatch(turnStartCommand));
    expect(retryResult.sequence).toBe(4);

    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.message-sent",
      "thread.turn-start-requested",
    ]);
    expect(
      eventsAfterRetry.filter((event) => event.commandId === turnStartCommand.commandId),
    ).toHaveLength(2);

    await runtime.dispose();
  });

  it("reconciles command state when append persists but projection fails", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;

    const nonTransactionalStore: OrchestrationEventStoreShape = {
      append(event) {
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readThreadEventsFromSequence(threadId, sequenceExclusive, limit) {
        const matches = events.filter(
          (event) =>
            event.aggregateKind === "thread" &&
            event.aggregateId === threadId &&
            event.sequence > sequenceExclusive,
        );
        return Stream.fromIterable(
          limit === undefined ? matches : matches.slice(0, Math.max(0, Math.floor(limit))),
        );
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };

    let shouldFailProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      reconcileOrphanedInFlightWork: Effect.void,
      projectEvent: (event) => {
        if (
          shouldFailProjection &&
          event.commandId === CommandId.make("cmd-thread-archive-sync-fail")
        ) {
          shouldFailProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.void;
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(Layer.succeed(OrchestrationEventStore, nonTransactionalStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-sync-create"),
        projectId: asProjectId("project-sync"),
        title: "Sync Project",
        workspaceRoot: "/tmp/project-sync",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-sync-create"),
        threadId: ThreadId.make("thread-sync"),
        projectId: asProjectId("project-sync"),
        title: "sync-before",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-fail"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("projection failed");

    // The engine knows the archive landed: the retry is a no-op rather than a
    // second archive.
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-thread-archive-sync-retry"),
        threadId: ThreadId.make("thread-sync"),
      }),
    );
    expect(events.filter((event) => event.type === "thread.archived")).toHaveLength(1);

    await runtime.dispose();
  });

  it("does not republish another server's turn when a local dispatch fails", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-shared-db-"));
    const databasePath = NodePath.join(directory, "state.sqlite");
    const serverA = await createOrchestrationSystem(databasePath);
    const serverB = await createOrchestrationSystem(databasePath);
    const threadId = ThreadId.make("thread-shared");
    const createdAt = now();
    const sentinelCommandId = CommandId.make("cmd-shared-rename");
    try {
      await serverA.run(
        serverA.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-shared-project-create"),
          projectId: asProjectId("project-shared"),
          title: "Shared Project",
          workspaceRoot: "/tmp/project-shared",
          createdAt,
        }),
      );
      await serverA.run(
        serverA.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-shared-thread-create"),
          threadId,
          projectId: asProjectId("project-shared"),
          title: "shared",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      await serverA.run(
        serverA.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-shared-turn-start"),
          threadId,
          message: {
            messageId: asMessageId("msg-shared"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );

      const published = await serverB.run(
        Effect.gen(function* () {
          const collected = yield* Stream.runCollect(
            Stream.takeUntil(
              serverB.engine.streamDomainEvents,
              (event) => event.commandId === sentinelCommandId,
            ),
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          // B's command model is still empty, so this fails and reconciles.
          yield* serverB.engine
            .dispatch({
              type: "thread.meta.update",
              commandId: CommandId.make("cmd-shared-stale-rename"),
              threadId,
              title: "stale",
            })
            .pipe(Effect.flip);
          yield* serverB.engine.dispatch({
            type: "thread.meta.update",
            commandId: sentinelCommandId,
            threadId,
            title: "renamed on B",
          });
          return yield* Fiber.join(collected);
        }).pipe(Effect.scoped),
      );

      expect(Array.from(published).map((event) => event.type)).toEqual(["thread.meta-updated"]);
    } finally {
      await serverA.dispose();
      await serverB.dispose();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("fails command dispatch when command invariants are violated", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-invariant-missing-thread"),
          threadId: ThreadId.make("thread-missing"),
          message: {
            messageId: asMessageId("msg-missing"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now(),
        }),
      ),
    ).rejects.toThrow("Thread 'thread-missing' does not exist");

    await system.dispose();
  });

  it("rejects duplicate thread creation", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-duplicate-create"),
        projectId: asProjectId("project-duplicate"),
        title: "Duplicate Project",
        workspaceRoot: "/tmp/project-duplicate",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-duplicate-1"),
        threadId: ThreadId.make("thread-duplicate"),
        projectId: asProjectId("project-duplicate"),
        title: "duplicate",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-duplicate-2"),
          threadId: ThreadId.make("thread-duplicate"),
          projectId: asProjectId("project-duplicate"),
          title: "duplicate",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("already exists");

    await system.dispose();
  });

  it("replays the accepted receipt for a genuine retry of the same command", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-retry-project-create"),
        projectId: asProjectId("project-retry"),
        title: "Retry Project",
        workspaceRoot: "/tmp/project-retry",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-retry-thread-create"),
        threadId: ThreadId.make("thread-retry"),
        projectId: asProjectId("project-retry"),
        title: "retry",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const turnStart = {
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-retry-turn-start"),
      threadId: ThreadId.make("thread-retry"),
      message: {
        messageId: asMessageId("msg-retry"),
        role: "user",
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt,
    } as const;

    const first = await system.run(engine.dispatch(turnStart));
    const second = await system.run(engine.dispatch(turnStart));
    expect(second.sequence).toBe(first.sequence);

    const readModel = await system.readModel();
    const thread = readModel.threads.find((candidate) => candidate.id === "thread-retry");
    expect(thread?.messages.filter((message) => message.role === "user")).toHaveLength(1);

    await system.dispose();
  });

  it("rejects reusing an accepted command id for a different aggregate", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-conflict-project-create"),
        projectId: asProjectId("project-conflict"),
        title: "Conflict Project",
        workspaceRoot: "/tmp/project-conflict",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    for (const threadId of ["thread-conflict-a", "thread-conflict-b"]) {
      await system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`cmd-${threadId}-create`),
          threadId: ThreadId.make(threadId),
          projectId: asProjectId("project-conflict"),
          title: threadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
    }

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-conflict-turn-start"),
        threadId: ThreadId.make("thread-conflict-a"),
        message: {
          messageId: asMessageId("msg-conflict-a"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-conflict-turn-start"),
          threadId: ThreadId.make("thread-conflict-b"),
          message: {
            messageId: asMessageId("msg-conflict-b"),
            role: "user",
            text: "hello again",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      ),
    ).rejects.toThrow("already used for thread 'thread-conflict-a'");

    const readModel = await system.readModel();
    const targetThread = readModel.threads.find(
      (candidate) => candidate.id === "thread-conflict-b",
    );
    expect(targetThread?.messages.filter((message) => message.role === "user")).toHaveLength(0);

    await system.dispose();
  });

  it("replays an accepted user-input response receipt once per process after restart", async () => {
    const directory = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "t3-orch-user-input-replay-"),
    );
    const dbPath = NodePath.join(directory, "state.sqlite");
    const createdAt = now();
    const projectId = asProjectId("project-replay");
    const threadId = ThreadId.make("thread-replay");
    const requestId = ApprovalRequestId.make("async-question:call_stranded");
    const responseCommandId = CommandId.make(
      `thread.user-input.respond:${JSON.stringify([threadId, requestId])}`,
    );

    const serverA = await createOrchestrationSystem(dbPath);
    try {
      await serverA.run(
        serverA.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-replay-project"),
          projectId,
          title: "Replay Project",
          workspaceRoot: "/tmp/replay-project",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          createdAt,
        }),
      );
      await serverA.run(
        serverA.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-replay-thread"),
          threadId,
          projectId,
          title: "Replay Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      await serverA.run(
        serverA.engine.dispatch({
          type: "thread.user-input.respond",
          commandId: responseCommandId,
          threadId,
          requestId,
          answers: { choice: "Option A" },
          createdAt,
        }),
      );
    } finally {
      await serverA.dispose();
    }

    // Fresh server process against the same SQLite DB: retrying the same
    // deterministic command ID replays the persisted event once, while a
    // second retry in the same process deduplicates without publishing again.
    const serverB = await createOrchestrationSystem(dbPath);
    try {
      const sentinelCommandId = CommandId.make("cmd-replay-sentinel");
      const published = await serverB.run(
        Effect.gen(function* () {
          const collected = yield* Stream.runCollect(
            Stream.takeUntil(
              serverB.engine.streamDomainEvents,
              (event) => event.commandId === sentinelCommandId,
            ),
          ).pipe(Effect.forkScoped({ startImmediately: true }));

          yield* serverB.engine.dispatch({
            type: "thread.user-input.respond",
            commandId: responseCommandId,
            threadId,
            requestId,
            answers: { choice: "Option A" },
            createdAt,
          });
          yield* serverB.engine.dispatch({
            type: "thread.user-input.respond",
            commandId: responseCommandId,
            threadId,
            requestId,
            answers: { choice: "Option A" },
            createdAt,
          });
          yield* serverB.engine.dispatch({
            type: "thread.meta.update",
            commandId: sentinelCommandId,
            threadId,
            title: "Sentinel",
          });

          return yield* Fiber.join(collected);
        }).pipe(Effect.scoped),
      );

      expect(Array.from(published).map((event) => event.type)).toEqual([
        "thread.user-input-response-requested",
        "thread.meta-updated",
      ]);
    } finally {
      await serverB.dispose();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
