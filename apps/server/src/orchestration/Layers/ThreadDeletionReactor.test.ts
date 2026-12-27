// @effect-diagnostics nodeBuiltinImport:off - Integration test verifies MCP shell bridge files in a temp stateDir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  VibeReleaseId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ThreadArtifactService } from "../../artifacts/ThreadArtifactService.ts";
import { ServerConfig } from "../../config.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { createMcpShellBridge, mcpShellBridgePathForThread } from "../../mcp/McpShellBridge.ts";
import * as ActionApprovalBroker from "../../mcp/toolkits/actionApproval/ActionApprovalBroker.ts";
import {
  listUnfinishedThreadDeletions,
  PURGE_BATCH_ROWS,
  purgeDeletedThreadPersistence,
} from "../../persistence/DeletedThreadPersistence.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ThreadWorkObligationRepositoryLive } from "../../persistence/Layers/ThreadWorkObligations.ts";
import { VibeStoreLive } from "../../persistence/Layers/VibeStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { RuntimeLeaseRegistryLive } from "../../provider/Layers/RuntimeLeaseRegistry.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../../provider/Services/ProviderSessionDirectory.ts";
import { makeProviderRegistryLayer } from "../../provider/testUtils/providerRegistryMock.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { makeOrchestrationCommandLifecycleDispatcher } from "../dispatchCommandWithLifecycle.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import { ThreadWorkScheduler } from "../Services/ThreadWorkScheduler.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { makeProviderCommandReactorLive } from "./ProviderCommandReactor.ts";
import { ThreadSubscriptionRegistryLive } from "./ThreadSubscriptionRegistry.ts";
import { makeThreadWorkSchedulerLive } from "./ThreadWorkScheduler.ts";

import {
  logCleanupCauseUnlessInterrupted,
  makeThreadDeletionWorker,
  ThreadDeletionReactorLive,
} from "./ThreadDeletionReactor.ts";

describe("logCleanupCauseUnlessInterrupted", () => {
  const threadId = ThreadId.make("thread-deletion-reactor-test");

  it("swallows ordinary cleanup failures", async () => {
    const exit = await Effect.runPromiseExit(
      logCleanupCauseUnlessInterrupted({
        effect: Effect.fail("cleanup failed"),
        message: "thread deletion cleanup skipped provider session stop",
        threadId,
      }),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it("preserves interrupt causes", async () => {
    const exit = await Effect.runPromiseExit(
      logCleanupCauseUnlessInterrupted({
        effect: Effect.interrupt,
        message: "thread deletion cleanup skipped provider session stop",
        threadId,
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
  });

  it.effect("drains queued deleted-thread cleanup without sleeps", () =>
    Effect.gen(function* () {
      const processed: string[] = [];
      const worker = yield* makeThreadDeletionWorker((deletedThreadId) =>
        Effect.sync(() => {
          processed.push(deletedThreadId);
        }),
      );

      yield* worker.enqueue(threadId);
      yield* worker.drain;
      expect(processed).toEqual([threadId]);
    }),
  );
});

it.layer(SqlitePersistenceMemory)("purgeDeletedThreadPersistence", (it) => {
  it.effect("removes deleted conversation data but retains its synchronization tombstone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-persisted-delete");
      const deleteCommandId = CommandId.make("command-delete-thread-persisted");
      const createdCommandId = CommandId.make("command-create-thread-persisted");
      const now = "2026-08-25T12:00:00.000Z";

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES ('project-persisted-delete', 'Project', '/tmp/project', '[]', ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, created_at, updated_at, deleted_at
        ) VALUES (
          ${threadId}, 'project-persisted-delete', 'Deleted thread', ${now}, ${now}, ${now}
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, role, text, is_streaming, created_at, updated_at
        ) VALUES ('message-persisted-delete', ${threadId}, 'user', 'large private payload', 0, ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          'activity-persisted-delete', ${threadId}, 'tool', 'tool-result', 'result',
          '{"large":"payload"}', ${now}
        )
      `;
      yield* sql`
        INSERT INTO preview_sessions (thread_id, tab_id, snapshot_json, updated_at)
        VALUES (${threadId}, 'tab-persisted-delete', '{"_tag":"Idle","url":""}', ${now})
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, actor_kind, payload_json, metadata_json
        ) VALUES
          (
            'event-thread-created-persisted', 'thread', ${threadId}, 0, 'thread.created',
            ${now}, ${createdCommandId}, 'client', '{"private":"history"}', '{}'
          ),
          (
            'event-thread-deleted-persisted', 'thread', ${threadId}, 1, 'thread.deleted',
            ${now}, ${deleteCommandId}, 'client',
            '{"threadId":"thread-persisted-delete","deletedAt":"2026-08-25T12:00:00.000Z"}', '{}'
          )
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status
        )
        SELECT ${createdCommandId}, 'thread', ${threadId}, ${now}, sequence, 'accepted'
        FROM orchestration_events WHERE event_id = 'event-thread-created-persisted'
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status
        )
        SELECT ${deleteCommandId}, 'thread', ${threadId}, ${now}, sequence, 'accepted'
        FROM orchestration_events WHERE event_id = 'event-thread-deleted-persisted'
      `;

      yield* purgeDeletedThreadPersistence(threadId);

      const counts = yield* sql<{
        readonly threads: number;
        readonly messages: number;
        readonly activities: number;
        readonly previews: number;
        readonly events: number;
        readonly receipts: number;
      }>`
        SELECT
          (SELECT COUNT(*) FROM projection_threads WHERE thread_id = ${threadId}) AS threads,
          (SELECT COUNT(*) FROM projection_thread_messages WHERE thread_id = ${threadId}) AS messages,
          (SELECT COUNT(*) FROM projection_thread_activities WHERE thread_id = ${threadId}) AS activities,
          (SELECT COUNT(*) FROM preview_sessions WHERE thread_id = ${threadId}) AS previews,
          (
            SELECT COUNT(*) FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
          ) AS events,
          (
            SELECT COUNT(*) FROM orchestration_command_receipts
            WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId}
          ) AS receipts
      `;
      expect(counts).toEqual([
        { threads: 0, messages: 0, activities: 0, previews: 0, events: 1, receipts: 1 },
      ]);

      const tombstones = yield* sql<{ readonly eventType: string; readonly commandId: string }>`
        SELECT event_type AS "eventType", command_id AS "commandId"
        FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
      `;
      expect(tombstones).toEqual([{ eventType: "thread.deleted", commandId: deleteCommandId }]);
    }),
  );
  it.effect("finishes a long deletion a batch at a time, counters included", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-long-delete");
      const now = "2026-10-11T03:00:00.000Z";
      const rows = PURGE_BATCH_ROWS * 2 + 500;

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES ('project-long-delete', 'Project', '/tmp/long', '[]', ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, created_at, updated_at, deleted_at
        ) VALUES (${threadId}, 'project-long-delete', 'Long thread', ${now}, ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, created_at
        )
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows})
        SELECT 'activity-long-' || i, ${threadId}, 'tool', 'tool-result', 'result',
          '{"n":' || i || '}', ${now}
        FROM n
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, actor_kind, payload_json, metadata_json
        )
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows})
        SELECT 'event-long-' || i, 'thread', ${threadId}, i,
          CASE WHEN i = ${rows} THEN 'thread.deleted' ELSE 'thread.activity-appended' END,
          ${now}, 'command-long-' || i, 'client', '{}', '{}'
        FROM n
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status
        )
        SELECT command_id, 'thread', ${threadId}, ${now}, sequence, 'accepted'
        FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      const counters = sql<{ readonly rows: number }>`
        SELECT COUNT(*) AS "rows" FROM projection_thread_storage WHERE thread_id = ${threadId}
      `;
      expect(yield* counters).toEqual([{ rows: 1 }]);
      expect(yield* listUnfinishedThreadDeletions()).toEqual([threadId]);

      yield* purgeDeletedThreadPersistence(threadId);

      const left = yield* sql<{
        readonly activities: number;
        readonly events: number;
        readonly receipts: number;
      }>`
        SELECT
          (SELECT COUNT(*) FROM projection_thread_activities WHERE thread_id = ${threadId})
            AS activities,
          (SELECT COUNT(*) FROM orchestration_events WHERE stream_id = ${threadId}) AS events,
          (
            SELECT COUNT(*) FROM orchestration_command_receipts WHERE aggregate_id = ${threadId}
          ) AS receipts
      `;
      // Only the tombstone and its receipt survive, and the counters go with the row.
      expect(left).toEqual([{ activities: 0, events: 1, receipts: 1 }]);
      expect(yield* counters).toEqual([{ rows: 0 }]);
      expect(yield* listUnfinishedThreadDeletions()).toEqual([]);
    }),
  );
});

describe("unified thread.archive teardown across engine and reactors", () => {
  const makeArchiveTestHarness = Effect.fn("makeArchiveTestHarness")(function* () {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-archive-teardown-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }),
    );

    const stopSessionCalls: Array<ThreadId> = [];
    const startSessionCalls: Array<ThreadId> = [];
    const sendTurnCalls: Array<ThreadId> = [];
    const turnDispatched = yield* Deferred.make<ThreadId>();
    const closedTerminalThreads: Array<ThreadId> = [];
    let terminalCloseGate:
      | {
          readonly threadId: ThreadId;
          readonly entered: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        }
      | undefined;
    const activeTokens = new Map<
      string,
      { readonly threadId: ThreadId; readonly sessionId: string }
    >();
    let tokenSeq = 0;

    const mcpRegistry = McpSessionRegistry.McpSessionRegistry.of({
      issue: (request) =>
        Effect.sync(() => {
          tokenSeq += 1;
          const rawToken = `tok-${tokenSeq}`;
          const providerSessionId = `mcp-session-${tokenSeq}`;
          activeTokens.set(rawToken, { threadId: request.threadId, sessionId: providerSessionId });
          return {
            config: {
              environmentId: EnvironmentId.make("env-archive-test"),
              threadId: request.threadId,
              providerSessionId,
              providerInstanceId: request.providerInstanceId,
              endpoint: "http://127.0.0.1/mcp",
              authorizationHeader: `Bearer ${rawToken}`,
              capabilities: new Set(
                request.capabilities ?? McpSessionRegistry.DEFAULT_MCP_CAPABILITIES,
              ),
            },
          };
        }),
      resolve: (rawToken) =>
        Effect.sync(() => {
          const entry = activeTokens.get(rawToken);
          if (!entry) return undefined;
          return {
            environmentId: EnvironmentId.make("env-archive-test"),
            threadId: entry.threadId,
            providerSessionId: entry.sessionId,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            capabilities: new Set(McpSessionRegistry.DEFAULT_MCP_CAPABILITIES),
            issuedAt: 1,
          };
        }),
      touch: () => Effect.void,
      touchProviderSession: () => Effect.void,
      setChatCapabilities: () => Effect.void,
      noteToolsListed: () => Effect.void,
      hasListedTools: () => Effect.succeed(false),
      revokeProviderSession: (providerSessionId) =>
        Effect.sync(() => {
          for (const [token, entry] of activeTokens) {
            if (entry.sessionId === providerSessionId) activeTokens.delete(token);
          }
        }),
      revokeThread: (threadId) =>
        Effect.sync(() => {
          for (const [token, entry] of activeTokens) {
            if (entry.threadId === threadId) activeTokens.delete(token);
          }
        }),
      revokeAll: Effect.sync(() => activeTokens.clear()),
    });

    const liveSessions = new Map<ThreadId, { readonly createdAt: string }>();
    const issueSessionCredential = Effect.fn("issueSessionCredential")(function* (
      threadId: ThreadId,
      targetStateDir: string,
    ) {
      const issued = yield* mcpRegistry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      });
      yield* Effect.promise(() => createMcpShellBridge(issued.config, targetStateDir, "darwin"));
      McpProviderSession.setMcpProviderSession(issued.config);
      return {
        rawToken: issued.config.authorizationHeader.slice("Bearer ".length),
        bridgePath: mcpShellBridgePathForThread(threadId, targetStateDir),
      };
    });

    const providerServiceLayer = Layer.effect(
      ProviderService,
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        return ProviderService.of({
          startSession: ((threadId, input) =>
            Effect.gen(function* () {
              startSessionCalls.push(threadId);
              const createdAt = "2026-12-27T10:00:00.000Z";
              liveSessions.set(threadId, { createdAt });
              yield* issueSessionCredential(threadId, config.stateDir);
              return {
                provider: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId:
                  input.modelSelection?.instanceId ?? ProviderInstanceId.make("claudeAgent"),
                status: "ready" as const,
                runtimeMode: input.runtimeMode,
                threadId,
                createdAt,
                updatedAt: createdAt,
              };
            })) as ProviderServiceShape["startSession"],
          sendTurn: ((input) =>
            Effect.gen(function* () {
              sendTurnCalls.push(input.threadId);
              yield* Deferred.succeed(turnDispatched, input.threadId).pipe(Effect.ignore);
              return {
                threadId: input.threadId,
                turnId: "turn-fresh-1" as never,
              };
            })) as ProviderServiceShape["sendTurn"],
          interruptTurn: () => Effect.void,
          stopTask: () => Effect.void,
          respondToRequest: () => Effect.void,
          respondToUserInput: () => Effect.void,
          stopSession: ((input) =>
            Effect.sync(() => {
              stopSessionCalls.push(input.threadId);
              liveSessions.delete(input.threadId);
            })) as ProviderServiceShape["stopSession"],
          listSessions: () =>
            Effect.sync(() =>
              Array.from(liveSessions.entries(), ([threadId, meta]) => ({
                provider: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                status: "ready" as const,
                runtimeMode: "full-access" as const,
                threadId,
                createdAt: meta.createdAt,
                updatedAt: meta.createdAt,
              })),
            ),
          getCapabilities: () =>
            Effect.succeed({ sessionModelSwitch: "in-session", supportsThinking: false }),
          getInstanceInfo: (instanceId: ProviderInstanceId) =>
            Effect.succeed({
              instanceId,
              driverKind: ProviderDriverKind.make("claudeAgent"),
              displayName: undefined,
              enabled: true,
              continuationIdentity: {
                driverKind: ProviderDriverKind.make("claudeAgent"),
                continuationKey: `claudeAgent:instance:${instanceId}`,
              },
            }),
          rollbackConversation: () => Effect.void,
          streamEvents: Stream.empty,
        } as never);
      }),
    );

    const terminalManagerLayer = Layer.mock(TerminalManager.TerminalManager)({
      close: (input) =>
        Effect.gen(function* () {
          const gate = terminalCloseGate;
          if (gate && gate.threadId === input.threadId) {
            yield* Deferred.succeed(gate.entered, undefined).pipe(Effect.ignore);
            yield* Deferred.await(gate.release);
          }
          closedTerminalThreads.push(ThreadId.make(input.threadId));
        }),
    });

    const baseLayer = Layer.mergeAll(
      SqlitePersistenceMemory,
      NodeServices.layer,
      ServerConfig.layerTest(stateDir, { prefix: "t3-archive-teardown-cfg-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
      ServerSettingsService.layerTest(),
      RepositoryIdentityResolver.layer.pipe(Layer.provideMerge(NodeServices.layer)),
    );

    const corePersistenceLayer = Layer.mergeAll(
      OrchestrationEventStoreLive,
      OrchestrationCommandReceiptRepositoryLive,
      ProjectionTurnRepositoryLive,
      ThreadWorkObligationRepositoryLive,
      VibeStoreLive,
      OrchestrationProjectionSnapshotQueryLive,
      ThreadSubscriptionRegistryLive,
      RuntimeLeaseRegistryLive,
      makeProviderRegistryLayer(),
      Layer.mock(ProviderSessionDirectory)({
        getBinding: () => Effect.succeed(Option.none()),
        listBindings: () => Effect.succeed([]),
      }),
      Layer.mock(TextGeneration)({}),
      Layer.mock(VcsStatusBroadcaster)({}),
      Layer.mock(GitWorkflowService.GitWorkflowService)({}),
      Layer.mock(ActionApprovalBroker.ActionApprovalBroker)({}),
      Layer.mock(ThreadArtifactService)({
        cleanupDeletedThread: () => Effect.succeed({} as never),
      }),
      Layer.succeed(McpSessionRegistry.McpSessionRegistry, mcpRegistry),
      providerServiceLayer,
      terminalManagerLayer,
    ).pipe(Layer.provideMerge(baseLayer));

    const persistenceLayer = OrchestrationProjectionPipelineLive.pipe(
      Layer.provideMerge(corePersistenceLayer),
    );

    const engineLayer = OrchestrationEngineLive.pipe(Layer.provideMerge(persistenceLayer));
    const schedulerLayer = makeThreadWorkSchedulerLive().pipe(Layer.provideMerge(engineLayer));
    const fullLayer = Layer.mergeAll(
      makeProviderCommandReactorLive(),
      ThreadDeletionReactorLive,
    ).pipe(Layer.provideMerge(schedulerLayer));

    return {
      fullLayer,
      mcpRegistry,
      issueSessionCredential,
      stopSessionCalls,
      startSessionCalls,
      sendTurnCalls,
      turnDispatched,
      closedTerminalThreads,
      setTerminalCloseGate: (gate: typeof terminalCloseGate) => {
        terminalCloseGate = gate;
      },
      liveSessions,
      stateDir,
    };
  });

  it.effect(
    "stops live session, closes terminals, revokes MCP credentials, and preserves deploy-rotation + unarchive semantics",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeArchiveTestHarness();
          yield* Effect.gen(function* () {
            const engine = yield* OrchestrationEngineService;
            const projection = yield* ProjectionSnapshotQuery;
            const providerReactor = yield* ProviderCommandReactor;
            const deletionReactor = yield* ThreadDeletionReactor;
            const workScheduler = yield* ThreadWorkScheduler;
            const sql = yield* SqlClient.SqlClient;
            const serverConfig = yield* ServerConfig;

            yield* providerReactor.start();
            yield* deletionReactor.start();
            yield* workScheduler.start();

            const projectId = ProjectId.make("project-acme");
            const now = IsoDateTime.make("2026-12-27T10:00:00.000Z");
            const modelSelection = {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            };

            yield* engine.dispatch({
              type: "project.create",
              commandId: CommandId.make("cmd-proj-create"),
              projectId,
              title: "Acme",
              workspaceRoot: "/tmp/acme",
              createdAt: now,
            });

            const createReadyThread = (threadId: ThreadId, title: string) =>
              Effect.gen(function* () {
                yield* engine.dispatch({
                  type: "thread.create",
                  commandId: CommandId.make(`cmd-create-${threadId}`),
                  threadId,
                  projectId,
                  title,
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                  branch: null,
                  worktreePath: null,
                  createdAt: now,
                });
                yield* engine.dispatch({
                  type: "thread.session.set",
                  commandId: CommandId.make(`cmd-session-ready-${threadId}`),
                  threadId,
                  session: {
                    threadId,
                    status: "ready",
                    providerName: "claudeAgent",
                    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                    runtimeMode: "full-access",
                    activeTurnId: null,
                    lastError: null,
                    updatedAt: now,
                  },
                  createdAt: now,
                });
                harness.liveSessions.set(threadId, { createdAt: now });
                return yield* harness.issueSessionCredential(threadId, serverConfig.stateDir);
              });

            // 1. Direct OrchestrationEngine archive (e.g. steering rollover): stops session, closes terminals, revokes MCP.
            const steerId = ThreadId.make(`vibe-steer:${projectId}`);
            const steerCred = yield* createReadyThread(steerId, "Steering");
            expect(yield* projection.getThreadLifecycleState!(steerId)).toBe("active");
            expect(NodeFS.existsSync(steerCred.bridgePath)).toBe(true);

            yield* engine.dispatch({
              type: "thread.archive",
              commandId: CommandId.make(`server:vibe-rotate-steer:${steerId}:abcd`),
              threadId: steerId,
            });
            yield* providerReactor.drain;
            yield* deletionReactor.drain;

            expect(yield* projection.getThreadLifecycleState!(steerId)).toBe("archived");
            expect(harness.stopSessionCalls).toContain(steerId);
            expect(harness.closedTerminalThreads).toContain(steerId);
            expect(yield* harness.mcpRegistry.resolve(steerCred.rawToken)).toBeUndefined();
            expect(McpProviderSession.readMcpProviderSession(steerId)).toBeUndefined();
            expect(NodeFS.existsSync(steerCred.bridgePath)).toBe(false);

            const [steerSessionRow] = yield* sql<{ readonly status: string }>`
              SELECT status FROM projection_thread_sessions WHERE thread_id = ${steerId}
            `;
            expect(steerSessionRow?.status).toBe("stopped");
            const [steerStopEvent] = yield* sql<{ readonly actorKind: string }>`
              SELECT actor_kind AS "actorKind"
              FROM orchestration_events
              WHERE stream_id = ${steerId} AND event_type = 'thread.session-stop-requested'
            `;
            expect(steerStopEvent?.actorKind).toBe("server");

            // 2. HTTP/WS lifecycle dispatcher dispatches thread.archive once and emits one session-stop-requested.
            const httpThreadId = ThreadId.make("thread-http-parity");
            const httpCred = yield* createReadyThread(httpThreadId, "HTTP Chat");
            const dispatcher = makeOrchestrationCommandLifecycleDispatcher({
              projectionSnapshotQuery: projection,
              orchestrationEngine: engine,
            });
            yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
              type: "thread.archive",
              commandId: CommandId.make("cmd-http-archive-1"),
              threadId: httpThreadId,
            });
            yield* providerReactor.drain;
            yield* deletionReactor.drain;

            const httpStopEvents = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM orchestration_events
              WHERE stream_id = ${httpThreadId} AND event_type = 'thread.session-stop-requested'
            `;
            expect(httpStopEvents[0]?.count).toBe(1);
            expect(harness.stopSessionCalls.filter((id) => id === httpThreadId)).toHaveLength(1);
            expect(harness.closedTerminalThreads.filter((id) => id === httpThreadId)).toHaveLength(
              1,
            );
            expect(yield* harness.mcpRegistry.resolve(httpCred.rawToken)).toBeUndefined();

            // 3. Deploy epoch rotation (`server:vibe-rotate-deploy:*`) stops session without cancelling releases.
            const deployId = ThreadId.make(`vibe-deploy:${projectId}`);
            yield* createReadyThread(deployId, "Deploy");
            const queuedReleaseId = VibeReleaseId.make("rel-queued-1");
            const succeededReleaseId = VibeReleaseId.make("rel-done-1");
            yield* sql`
              INSERT INTO vibe_releases (
                release_id, project_id, base_branch, status, item_ids_json, item_titles_json,
                deploy_status, deploy_thread_id, created_at
              ) VALUES
                (${queuedReleaseId}, ${projectId}, 'main', 'shipped', '[]', '[]', 'queued', ${deployId}, ${now}),
                (${succeededReleaseId}, ${projectId}, 'main', 'shipped', '[]', '[]', 'succeeded', ${deployId}, ${now})
            `;

            yield* engine.dispatch({
              type: "thread.archive",
              commandId: CommandId.make(`server:vibe-rotate-deploy:${deployId}:ef01`),
              threadId: deployId,
            });
            yield* providerReactor.drain;
            yield* deletionReactor.drain;

            expect(harness.stopSessionCalls).toContain(deployId);
            const intentsAfterRotate = yield* sql<{
              readonly releaseId: string;
              readonly intent: string | null;
            }>`
              SELECT release_id AS "releaseId", deploy_stop_intent AS "intent"
              FROM vibe_releases
              WHERE release_id IN (${queuedReleaseId}, ${succeededReleaseId})
              ORDER BY release_id
            `;
            expect(intentsAfterRotate).toEqual([
              { releaseId: succeededReleaseId, intent: null },
              { releaseId: queuedReleaseId, intent: null },
            ]);

            // 4. Unarchive + next turn starts a fresh session with a new valid MCP credential.
            yield* engine.dispatch({
              type: "thread.unarchive",
              commandId: CommandId.make("server:vibe-revive:steer"),
              threadId: steerId,
            });
            expect(yield* projection.getThreadLifecycleState!(steerId)).toBe("active");

            yield* engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("cmd-turn-after-unarchive"),
              threadId: steerId,
              message: {
                messageId: MessageId.make("msg-after-unarchive"),
                role: "user",
                text: "Resume work",
                attachments: [],
              },
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt: IsoDateTime.make("2026-12-27T10:05:00.000Z"),
            });
            yield* workScheduler.wake();
            yield* Deferred.await(harness.turnDispatched);
            yield* providerReactor.drain;
            yield* deletionReactor.drain;

            expect(harness.startSessionCalls).toContain(steerId);
            expect(harness.sendTurnCalls).toContain(steerId);
            const revivedMcp = McpProviderSession.readMcpProviderSession(steerId);
            expect(revivedMcp).toBeDefined();
            const revivedToken = revivedMcp!.authorizationHeader.slice("Bearer ".length);
            expect(revivedToken).not.toBe(steerCred.rawToken);
            expect(yield* harness.mcpRegistry.resolve(revivedToken)).toBeDefined();
            expect(yield* harness.mcpRegistry.resolve(steerCred.rawToken)).toBeUndefined();

            // 5. Fast archive followed by unarchive while archiveWorker is queued behind another archive
            // does not clobber the revived thread's new credentials, shell bridge, or terminals.
            const gateBlockerId = ThreadId.make("thread-archive-gate-blocker");
            yield* createReadyThread(gateBlockerId, "Blocker");
            const reviveRaceId = ThreadId.make(`vibe-intake:${projectId}`);
            yield* createReadyThread(reviveRaceId, "Auto-route");

            const gateEntered = yield* Deferred.make<void>();
            const gateRelease = yield* Deferred.make<void>();
            harness.setTerminalCloseGate({
              threadId: gateBlockerId,
              entered: gateEntered,
              release: gateRelease,
            });

            yield* engine.dispatch({
              type: "thread.archive",
              commandId: CommandId.make("cmd-archive-gate-blocker"),
              threadId: gateBlockerId,
            });
            yield* Deferred.await(gateEntered);

            // Queue reviveRaceId into archiveWorker behind the blocked item, then immediately unarchive it.
            yield* engine.dispatch({
              type: "thread.archive",
              commandId: CommandId.make("server:vibe-archive-intake:race"),
              threadId: reviveRaceId,
            });
            yield* engine.dispatch({
              type: "thread.unarchive",
              commandId: CommandId.make("server:vibe-revive:race"),
              threadId: reviveRaceId,
            });
            const revivedRaceCred = yield* harness.issueSessionCredential(
              reviveRaceId,
              serverConfig.stateDir,
            );
            const terminalsBeforeRelease = harness.closedTerminalThreads.length;
            yield* Deferred.succeed(gateRelease, undefined);
            harness.setTerminalCloseGate(undefined);
            yield* providerReactor.drain;
            yield* deletionReactor.drain;

            expect(yield* projection.getThreadLifecycleState!(reviveRaceId)).toBe("active");
            expect(yield* harness.mcpRegistry.resolve(revivedRaceCred.rawToken)).toBeDefined();
            expect(NodeFS.existsSync(revivedRaceCred.bridgePath)).toBe(true);
            expect(
              harness.closedTerminalThreads
                .slice(terminalsBeforeRelease)
                .filter((id) => id === reviveRaceId),
            ).toEqual([]);

            // 6. Deleting a thread reports "deleted" before and after persistence purge.
            yield* engine.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("cmd-delete-http-thread"),
              threadId: httpThreadId,
            });
            yield* deletionReactor.drain;
            expect(yield* projection.getThreadLifecycleState!(httpThreadId)).toBe("deleted");
            expect(
              yield* projection.getThreadLifecycleState!(ThreadId.make("thread-never-existed")),
            ).toBe("absent");
          }).pipe(Effect.provide(harness.fullLayer));
        }),
      ),
  );
});
