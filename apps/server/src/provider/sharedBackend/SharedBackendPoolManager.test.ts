import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpBody, HttpClient, HttpRouter } from "effect/unstable/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ResourceAttribution from "../../resourceTelemetry/ResourceAttribution.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import * as ProviderEventLoggers from "../Layers/ProviderEventLoggers.ts";
import { ProviderServiceLive } from "../Layers/ProviderService.ts";
import { SharedBackendServiceLive } from "../Layers/SharedBackendService.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../Services/ProviderSessionDirectory.ts";
import { SharedBackendService } from "../Services/SharedBackendService.ts";
import { DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY } from "./eligibility.ts";
import { SharedBackendMuxBrokerLive } from "./SharedBackendMuxBroker.ts";
import {
  makeSharedBackendPoolManagerLive,
  SharedBackendPoolManager,
  type SharedBackendPoolManagerOptions,
} from "./SharedBackendPoolManager.ts";
import {
  SharedBackendHostError,
  type SharedBackendHostStartInput,
  type SharedBackendSessionHost,
  type SharedBackendSessionHostFactory,
} from "./types.ts";

const environmentId = EnvironmentId.make("env-shared-pool-test");
const agyInstance = ProviderInstanceId.make("antigravity");
const agyDriver = ProviderDriverKind.make("antigravity");
const projectAcme = ProjectId.make("project-acme");
const projectBeta = ProjectId.make("project-beta");

const defaultModel: ModelSelection = {
  instanceId: agyInstance,
  model: "gemini-4-neon",
  options: [{ id: "effort", value: "medium" }],
};

const decodeJsonSync = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);
const encodeJsonSync = Schema.encodeSync(Schema.UnknownFromJsonString);

const mcpSessionIdsByAuth = new Map<string, string>();

const ensureMcpSessionIdEffect = (mcpServer: {
  readonly url: string;
  readonly authorizationHeader: string;
}) =>
  Effect.gen(function* () {
    const key = `${mcpServer.url}|${mcpServer.authorizationHeader}`;
    const existing = mcpSessionIdsByAuth.get(key);
    if (existing) return existing;
    const httpClient = yield* HttpClient.HttpClient;
    const initRes = yield* httpClient.post(mcpServer.url, {
      headers: {
        authorization: mcpServer.authorizationHeader,
        accept: "application/json, text/event-stream",
      },
      body: HttpBody.text(
        encodeJsonSync({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "mock-shared-host", version: "1.0.0" },
          },
        }),
        "application/json",
      ),
    });
    const sid = initRes.headers["mcp-session-id"];
    if (!sid) {
      return yield* Effect.die(
        new Error(`Expected mcp-session-id from initialize (status=${initRes.status})`),
      );
    }
    mcpSessionIdsByAuth.set(key, sid);
    return sid;
  });

function callPoolMcpTool<T>(
  mcpServer: { readonly url: string; readonly authorizationHeader: string },
  name: string,
  args: Record<string, unknown>,
): Effect.Effect<T> {
  return Effect.gen(function* () {
    const sessionId = yield* ensureMcpSessionIdEffect(mcpServer);
    const httpClient = yield* HttpClient.HttpClient;
    const response = yield* httpClient.post(mcpServer.url, {
      headers: {
        authorization: mcpServer.authorizationHeader,
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
      },
      body: HttpBody.text(
        encodeJsonSync({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
        "application/json",
      ),
    });
    const responseText = yield* response.text;
    const payload = decodeJsonSync(responseText) as {
      result?: { content?: Array<{ text?: string }> };
      error?: { message?: string };
    };
    if (payload.error) {
      return yield* Effect.die(new Error(`MCP error for ${name}: ${payload.error.message}`));
    }
    const rawText = payload.result?.content?.[0]?.text ?? "{}";
    return decodeJsonSync(rawText) as T;
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie);
}

function makeIntegrationLayer(
  hostFactory: SharedBackendSessionHostFactory,
  options?: Omit<SharedBackendPoolManagerOptions, "hostFactories">,
) {
  const envLayer = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("unused"),
    }),
  );
  const configLayer = Layer.fresh(
    ServerConfig.layerTest("/Users/me/acme", {
      prefix: "t3-shared-pool-mgr-",
    }),
  );
  const settingsLayer = ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(configLayer),
  );
  const poolManagerLayer = makeSharedBackendPoolManagerLive({
    ...options,
    hostFactories: new Map([[agyDriver, hostFactory]]),
  }).pipe(Layer.provideMerge(SharedBackendMuxBrokerLive), Layer.provideMerge(settingsLayer));
  const sharedBackendServiceLayer = SharedBackendServiceLive.pipe(
    Layer.provideMerge(poolManagerLayer),
    Layer.provideMerge(settingsLayer),
  );
  const mcpRoutes = Layer.mergeAll(
    McpHttpServer.SharedBackendMuxToolkitRegistrationLive,
    McpHttpServer.McpTransportLive,
  );
  const httpServed = HttpRouter.serve(mcpRoutes, { disableLogger: true });

  return httpServed.pipe(
    Layer.provideMerge(McpSessionRegistry.layer),
    Layer.provideMerge(sharedBackendServiceLayer),
    Layer.provideMerge(poolManagerLayer),
    Layer.provideMerge(envLayer),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("SharedBackendPoolManager end-to-end lifecycle", () => {
  it.effect(
    "executes 2+ concurrent distinct-worktree threads on ONE shared session via real HTTP MCP without pool fragmentation or restarts",
    () =>
      Effect.gen(function* () {
        const startCountRef = yield* Ref.make(0);
        const closeCountRef = yield* Ref.make(0);
        const observedWorkdirsRef = yield* Ref.make<Record<string, string>>({});
        const observedBranchesRef = yield* Ref.make<Record<string, string | null>>({});
        const bothActiveGate = yield* Deferred.make<void>();
        const releaseGate = yield* Deferred.make<void>();

        const hostFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput: SharedBackendHostStartInput) =>
            Effect.gen(function* () {
              const idx = yield* Ref.updateAndGet(startCountRef, (n) => n + 1);
              expect(startInput.anchorCwd).toBe("/Users/me/acme");
              expect(startInput.disableSubagents).toBe(true);
              expect(startInput.systemPromptAppend).toContain("workingDirectory");

              return {
                driverKind: agyDriver,
                sessionId: `mock-host-session-${idx}`,
                pid: 10_000 + idx,
                sendPrompt: () =>
                  Effect.gen(function* () {
                    const listed = yield* callPoolMcpTool<{
                      activeThreads: Array<{
                        threadId: string;
                        workingDirectory: string;
                        worktreePath: string | null;
                        projectWorkspaceRoot: string | null;
                        branch: string | null;
                      }>;
                    }>(startInput.mcpServer, "mux_list_active_threads", {});

                    if (listed.activeThreads.length >= 2) {
                      yield* Deferred.succeed(bothActiveGate, undefined).pipe(Effect.ignore);
                      yield* Deferred.await(releaseGate);
                    }

                    let stepCount = 0;
                    for (const thread of listed.activeThreads) {
                      stepCount += 1;
                      const read = yield* callPoolMcpTool<{
                        ok: boolean;
                        thread: {
                          threadId: string;
                          workingDirectory: string;
                          worktreePath: string | null;
                          projectWorkspaceRoot: string | null;
                          branch: string | null;
                        };
                      }>(startInput.mcpServer, "mux_read_thread", {
                        threadId: thread.threadId,
                      });
                      expect(read.ok).toBe(true);
                      expect(read.thread.projectWorkspaceRoot).toBe("/Users/me/acme");

                      yield* Ref.update(observedWorkdirsRef, (prev) => ({
                        ...prev,
                        [thread.threadId]: read.thread.workingDirectory,
                      }));
                      yield* Ref.update(observedBranchesRef, (prev) => ({
                        ...prev,
                        [thread.threadId]: read.thread.branch,
                      }));

                      yield* callPoolMcpTool(startInput.mcpServer, "mux_post_update", {
                        threadId: thread.threadId,
                        progress: `Working in ${read.thread.workingDirectory}`,
                        status: "working",
                      });
                      // Stream per-step usage BEFORE mux_complete_thread (matching real AGY ACP)
                      yield* (
                        startInput.onUsage?.({
                          contextTokens: 18_500 + stepCount * 1_000,
                          contextLimitTokens: 1_048_576,
                          inputTokens: stepCount * 1_500,
                          outputTokens: stepCount * 300,
                          cachedReadTokens: stepCount * 4_500,
                          cachedWriteTokens: 0,
                          thoughtTokens: stepCount * 100,
                          cacheHitRate: 0.75,
                        }) ?? Effect.void
                      );
                      yield* callPoolMcpTool(startInput.mcpServer, "mux_complete_thread", {
                        threadId: thread.threadId,
                        response: `Completed ${thread.threadId} in ${read.thread.workingDirectory}`,
                      });
                    }

                    return { stopReason: "end_turn", assistantText: "ok" };
                  }),
                cancelTurn: Effect.void,
                close: Ref.update(closeCountRef, (n) => n + 1),
              } satisfies SharedBackendSessionHost;
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;
          const sharedBackend = yield* SharedBackendService;

          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 4 },
          });

          const collectedEventsRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
          const bothCompletedEvents = yield* Deferred.make<void>();
          const completedEventThreads = new Set<string>();
          yield* Stream.runForEach(poolManager.streamEvents, (event) =>
            Effect.gen(function* () {
              yield* Ref.update(collectedEventsRef, (prev) => [...prev, event]);
              if (event.type === "turn.completed") {
                completedEventThreads.add(event.threadId);
                if (completedEventThreads.size >= 2) {
                  yield* Deferred.succeed(bothCompletedEvents, undefined).pipe(Effect.ignore);
                }
              }
            }),
          ).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;

          // Submit 2 concurrent threads in the SAME project with DISTINCT Git worktrees!
          const tAlpha = ThreadId.make("thread-wt-alpha");
          const tBeta = ThreadId.make("thread-wt-beta");
          const wtAlpha = "/Users/me/.solla/worktrees/acme/wt-alpha";
          const wtBeta = "/Users/me/.solla/worktrees/acme/wt-beta";

          const subAlpha = yield* poolManager.submitTurn({
            threadId: tAlpha,
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: wtAlpha,
            branch: "feat/alpha",
            workingDirectory: wtAlpha,
            prompt: "Edit alpha worktree",
          });
          const subBeta = yield* poolManager.submitTurn({
            threadId: tBeta,
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: wtBeta,
            branch: "feat/beta",
            workingDirectory: wtBeta,
            prompt: "Edit beta worktree",
          });

          // Both distinct-worktree threads MUST share the exact same poolId!
          expect(subAlpha.poolId).toBe(subBeta.poolId);

          yield* Deferred.await(bothActiveGate);

          // Inspect live status while both distinct worktrees are active
          const liveStatus = yield* sharedBackend.getStatus;
          expect(liveStatus.pools).toHaveLength(1);
          expect(liveStatus.pools[0]?.anchorCwd).toBe("/Users/me/acme");
          expect(liveStatus.pools[0]?.activeWorktreeCount).toBe(2);
          expect(liveStatus.threads).toHaveLength(2);

          // Virtual sessions keep per-thread cwd === worktreePath (for CheckpointReactor)
          // and resumeCursor === undefined!
          const virtualSessions = yield* poolManager.listVirtualSessions();
          expect(virtualSessions.find((s) => s.threadId === tAlpha)?.cwd).toBe(wtAlpha);
          expect(virtualSessions.find((s) => s.threadId === tBeta)?.cwd).toBe(wtBeta);
          expect(virtualSessions.every((s) => s.resumeCursor === undefined)).toBe(true);

          yield* Deferred.succeed(releaseGate, undefined);

          const [outAlpha, outBeta] = yield* Effect.all([
            Deferred.await(subAlpha.completion),
            Deferred.await(subBeta.completion),
          ]);
          expect(outAlpha).toEqual({
            status: "completed",
            response: `Completed ${tAlpha} in ${wtAlpha}`,
          });
          expect(outBeta).toEqual({
            status: "completed",
            response: `Completed ${tBeta} in ${wtBeta}`,
          });

          // Strictly ONE shared backend session started across both distinct worktrees!
          expect(yield* Ref.get(startCountRef)).toBe(1);
          expect(yield* Ref.get(observedWorkdirsRef)).toEqual({
            [tAlpha]: wtAlpha,
            [tBeta]: wtBeta,
          });
          expect(yield* Ref.get(observedBranchesRef)).toEqual({
            [tAlpha]: "feat/alpha",
            [tBeta]: "feat/beta",
          });

          // Wait for both turn.completed events to be observed on the canonical runtime stream!
          yield* Deferred.await(bothCompletedEvents);
          const events = yield* Ref.get(collectedEventsRef);
          for (const tid of [tAlpha, tBeta]) {
            const threadEvents = events.filter((e) => e.threadId === tid);
            const types = threadEvents.map((e) => e.type);
            expect(types).toContain("turn.started");
            expect(types).toContain("task.progress");
            expect(types).toContain("task.completed");
            expect(types).toContain("content.delta");
            expect(types).toContain("item.completed");
            expect(types).toContain("thread.token-usage.updated");
            expect(types).toContain("turn.completed");
            const completedEvent = threadEvents.find((e) => e.type === "turn.completed");
            expect(
              completedEvent?.type === "turn.completed" && completedEvent.payload.turnUsage,
            ).toEqual({
              inputTokens: 1_500,
              cachedInputTokens: 4_500,
              cacheWriteTokens: 0,
              outputTokens: 300,
              reasoningTokens: 100,
              model: "gemini-4-neon",
            });
          }

          yield* poolManager.stopAll;
          expect(yield* Ref.get(closeCountRef)).toBe(1);
        }).pipe(Effect.scoped, Effect.provide(makeIntegrationLayer(hostFactory)));
      }),
  );

  it.effect(
    "handles dynamic concurrency scaling (up & down), per-thread interrupt, and trust-boundary separation",
    () =>
      Effect.gen(function* () {
        const promptQueue = yield* Queue.unbounded<{
          readonly mcpServer: SharedBackendHostStartInput["mcpServer"];
          readonly done: Deferred.Deferred<void>;
        }>();

        const hostFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.succeed({
              driverKind: agyDriver,
              sessionId: `host-${startInput.poolId}`,
              pid: 20_000,
              sendPrompt: () =>
                Effect.gen(function* () {
                  const done = yield* Deferred.make<void>();
                  yield* Queue.offer(promptQueue, { mcpServer: startInput.mcpServer, done });
                  yield* Deferred.await(done);
                  return { stopReason: "end_turn", assistantText: "ok" };
                }),
              cancelTurn: Effect.void,
              close: Effect.void,
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;
          const sharedBackend = yield* SharedBackendService;

          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 1 },
          });

          const mkTurn = (
            id: string,
            overrides: Partial<{
              runtimeMode: "full-access" | "auto";
              projectId: ProjectId;
            }> = {},
          ) =>
            poolManager.submitTurn({
              threadId: ThreadId.make(id),
              instanceId: agyInstance,
              driverKind: agyDriver,
              runtimeMode: overrides.runtimeMode ?? "full-access",
              interactionMode: "agent",
              modelSelection: defaultModel,
              projectId: overrides.projectId ?? projectAcme,
              projectWorkspaceRoot:
                overrides.projectId === projectBeta ? "/Users/me/beta" : "/Users/me/acme",
              worktreePath: null,
              branch: "main",
              workingDirectory:
                overrides.projectId === projectBeta ? "/Users/me/beta" : "/Users/me/acme",
              prompt: `Work for ${id}`,
            });

          // Submit 4 turns on Acme (maxActiveThreads=1 -> 1 active, 3 queued)
          const t1 = yield* mkTurn("thread-scale-1");
          const t2 = yield* mkTurn("thread-scale-2");
          const t3 = yield* mkTurn("thread-scale-3");
          const t4 = yield* mkTurn("thread-scale-4");

          expect(t1.phase).toBe("active");
          expect(t2.phase).toBe("queued");
          expect(t2.queuePosition).toBe(1);
          expect(t3.queuePosition).toBe(2);
          expect(t4.queuePosition).toBe(3);

          // Wait for host prompt 1
          const p1 = yield* Queue.take(promptQueue);

          // Scale UP 1 -> 3 live via SharedBackendService.setConcurrency
          const afterUp = yield* sharedBackend.setConcurrency({ maxActiveThreads: 3 });
          const acmePool = afterUp.pools.find((p) => p.poolId === t1.poolId);
          expect(acmePool?.maxActiveThreads).toBe(3);
          expect(acmePool?.activeThreadIds).toEqual([
            "thread-scale-1",
            "thread-scale-2",
            "thread-scale-3",
          ]);
          expect(acmePool?.queuedThreadIds).toEqual(["thread-scale-4"]);

          // Interrupt ONLY thread-scale-2 -> thread-scale-4 immediately admits, siblings unaffected!
          const interrupted = yield* poolManager.interruptTurn(ThreadId.make("thread-scale-2"));
          expect(interrupted).toBe(true);
          expect(yield* Deferred.await(t2.completion)).toEqual({
            status: "interrupted",
            reason: "Turn interrupted by user",
          });

          // Scale DOWN 3 -> 1 while 3 are active -> 0 dropped, graceful drain
          const afterDown = yield* sharedBackend.setConcurrency({ maxActiveThreads: 1 });
          expect(afterDown.pools[0]?.activeThreadIds).toHaveLength(3);

          // Complete remaining 3 active threads via MCP
          for (const tid of ["thread-scale-1", "thread-scale-3", "thread-scale-4"]) {
            yield* callPoolMcpTool(p1.mcpServer, "mux_complete_thread", {
              threadId: tid,
              response: `Done ${tid}`,
            });
          }
          yield* Deferred.succeed(p1.done, undefined);

          expect((yield* Deferred.await(t1.completion)).status).toBe("completed");
          expect((yield* Deferred.await(t3.completion)).status).toBe("completed");
          expect((yield* Deferred.await(t4.completion)).status).toBe("completed");

          // Trust-boundary separation: distinct runtimeMode, distinct project, and Vibe worker
          // each get their own isolated pool!
          const diffRuntime = yield* mkTurn("thread-diff-runtime", {
            runtimeMode: "auto",
          });
          const diffProject = yield* mkTurn("thread-diff-project", {
            projectId: projectBeta,
          });
          const vibeWorker = yield* mkTurn("vibe-item:item-42:1111");

          const poolIds = new Set([
            t1.poolId,
            diffRuntime.poolId,
            diffProject.poolId,
            vibeWorker.poolId,
          ]);
          expect(poolIds.size).toBe(4);

          yield* poolManager.stopAll;
        }).pipe(
          Effect.scoped,
          Effect.provide(
            makeIntegrationLayer(hostFactory, {
              policy: { ...DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY, allowVibeWorkers: true },
            }),
          ),
        );
      }),
  );

  it.effect(
    "performs rolling rotation (context threshold, model change, explicit rotatePool) and reversible chatMode -> standard draining with 0 orphans",
    () =>
      Effect.gen(function* () {
        const promptGateByPool = new Map<
          string,
          {
            readonly mcpServer: SharedBackendHostStartInput["mcpServer"];
            readonly onUsage: SharedBackendHostStartInput["onUsage"];
            readonly done: Deferred.Deferred<void>;
          }
        >();
        const poolPromptStarted = yield* Queue.unbounded<string>();
        const closedPoolIdsRef = yield* Ref.make<Array<string>>([]);

        const hostFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.succeed({
              driverKind: agyDriver,
              sessionId: `host-${startInput.poolId}`,
              pid: 30_000,
              sendPrompt: () =>
                Effect.gen(function* () {
                  const done = yield* Deferred.make<void>();
                  promptGateByPool.set(startInput.poolId, {
                    mcpServer: startInput.mcpServer,
                    onUsage: startInput.onUsage,
                    done,
                  });
                  yield* Queue.offer(poolPromptStarted, startInput.poolId);
                  yield* Deferred.await(done);
                  return { stopReason: "end_turn", assistantText: "ok" };
                }),
              cancelTurn: Effect.void,
              close: Ref.update(closedPoolIdsRef, (prev) => [...prev, startInput.poolId]),
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;
          const sharedBackend = yield* SharedBackendService;

          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: {
              maxActiveThreads: 1,
              contextRotationTokens: 50_000,
            },
          });

          // 1. Submit 2 turns (1 active on Pool 1, 1 queued on Pool 1)
          const r1 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-rot-1"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Active before rotation",
          });
          const r2 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-rot-2"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Queued before rotation",
          });

          const firstPoolId = yield* Queue.take(poolPromptStarted);
          expect(firstPoolId).toBe(r1.poolId);
          const gate1 = promptGateByPool.get(firstPoolId)!;

          // Trigger rolling rotation via context window watermark (55k >= 50k)
          yield* (
            gate1.onUsage?.({
              contextTokens: 55_000,
              contextLimitTokens: 1_048_576,
              inputTokens: 10_000,
              outputTokens: 1_000,
              cachedReadTokens: 45_000,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              cacheHitRate: 0.818,
            }) ?? Effect.void
          );

          // Queued thread-rot-2 migrates to a fresh successor Pool 2 immediately!
          const secondPoolId = yield* Queue.take(poolPromptStarted);
          expect(secondPoolId).not.toBe(firstPoolId);
          const gate2 = promptGateByPool.get(secondPoolId)!;

          // Complete active thread-rot-1 on aging Pool 1 -> Pool 1 drains and closes cleanly!
          yield* callPoolMcpTool(gate1.mcpServer, "mux_complete_thread", {
            threadId: "thread-rot-1",
            response: "Finished on aging pool",
          });
          yield* Deferred.succeed(gate1.done, undefined);
          expect((yield* Deferred.await(r1.completion)).status).toBe("completed");

          // Switch chatMode back to "standard" while thread-rot-2 is active on Pool 2!
          const statusSub = yield* sharedBackend.subscribe;
          const standardNoticeFiber = yield* statusSub.changes.pipe(
            Stream.filter((snap) => snap.chatMode === "standard"),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* settings.updateSettings({ chatMode: "standard" });
          yield* Fiber.join(standardNoticeFiber);

          // New routes immediately return ineligible (dedicated session path)
          const routeAfterStandard = yield* poolManager.evaluateRoute({
            threadId: ThreadId.make("thread-standard-new"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
          });
          expect(routeAfterStandard.decision.eligible).toBe(false);

          // Active thread-rot-2 finishes cleanly on draining Pool 2 (0 orphans!)
          const completeRot2 = yield* callPoolMcpTool<{ ok: boolean }>(
            gate2.mcpServer,
            "mux_complete_thread",
            {
              threadId: "thread-rot-2",
              response: "Finished on successor pool before standard drain",
            },
          );
          expect(completeRot2.ok).toBe(true);
          yield* Deferred.succeed(gate2.done, undefined);
          expect((yield* Deferred.await(r2.completion)).status).toBe("completed");

          // Wait for both draining pools to close completely
          yield* poolManager.awaitDrainingPools;
          const closedIds = yield* Ref.get(closedPoolIdsRef);
          expect(closedIds).toContain(firstPoolId);
          expect(closedIds).toContain(secondPoolId);

          const finalStatus: SharedBackendStatusSnapshot = yield* sharedBackend.getStatus;
          expect(finalStatus.chatMode).toBe("standard");
          expect(finalStatus.pools).toHaveLength(0);
          expect(finalStatus.threads).toHaveLength(0);
        }).pipe(Effect.scoped, Effect.provide(makeIntegrationLayer(hostFactory)));
      }),
  );

  it.effect(
    "recovers from transient backend crash / 429 by re-dispatching ONLY active uncompleted turns with 0 orphans",
    () =>
      Effect.gen(function* () {
        const hostAttemptRef = yield* Ref.make(0);
        const completionsByHostRef = yield* Ref.make<Array<string>>([]);

        const hostFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(hostAttemptRef, (n) => n + 1);
              return {
                driverKind: agyDriver,
                sessionId: `crash-test-host-${attempt}`,
                pid: 40_000 + attempt,
                sendPrompt: () =>
                  Effect.gen(function* () {
                    const listed = yield* callPoolMcpTool<{
                      activeThreads: Array<{ threadId: string }>;
                    }>(startInput.mcpServer, "mux_list_active_threads", {});

                    if (attempt === 1) {
                      // Complete ONLY the first thread, then crash with retryable 429 before finishing the second!
                      const first = listed.activeThreads[0];
                      if (first) {
                        yield* Ref.update(completionsByHostRef, (prev) => [
                          ...prev,
                          `host1:${first.threadId}`,
                        ]);
                        yield* callPoolMcpTool(startInput.mcpServer, "mux_complete_thread", {
                          threadId: first.threadId,
                          response: `Done on host 1: ${first.threadId}`,
                        });
                      }
                      return yield* new SharedBackendHostError({
                        driverKind: agyDriver,
                        message: "RESOURCE_EXHAUSTED (code 429)",
                        retryable: true,
                        code: "RATE_LIMITED_429",
                      });
                    }

                    // Host 2 (recovery): should see ONLY the remaining uncompleted thread(s)!
                    for (const thread of listed.activeThreads) {
                      yield* Ref.update(completionsByHostRef, (prev) => [
                        ...prev,
                        `host2:${thread.threadId}`,
                      ]);
                      yield* callPoolMcpTool(startInput.mcpServer, "mux_complete_thread", {
                        threadId: thread.threadId,
                        response: `Recovered on host 2: ${thread.threadId}`,
                      });
                    }
                    return { stopReason: "end_turn", assistantText: "recovered" };
                  }),
                cancelTurn: Effect.void,
                close: Effect.void,
              };
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;

          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 2 },
          });

          const c1 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-crash-1"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Task 1",
          });
          const c2 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-crash-2"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Task 2",
          });

          const [out1, out2] = yield* Effect.all([
            Deferred.await(c1.completion),
            Deferred.await(c2.completion),
          ]);
          expect(out1).toEqual({
            status: "completed",
            response: "Done on host 1: thread-crash-1",
          });
          expect(out2).toEqual({
            status: "completed",
            response: "Recovered on host 2: thread-crash-2",
          });
          expect(yield* Ref.get(hostAttemptRef)).toBe(2);
          // thread-crash-1 was NEVER re-dispatched or duplicated on host 2!
          expect(yield* Ref.get(completionsByHostRef)).toEqual([
            "host1:thread-crash-1",
            "host2:thread-crash-2",
          ]);

          yield* poolManager.stopAll;
        }).pipe(Effect.scoped, Effect.provide(makeIntegrationLayer(hostFactory)));
      }),
  );

  it.effect(
    "rotates on model/effort settings change & explicit rotatePool, and cleanly fails pending turns on retry exhaustion",
    () =>
      Effect.gen(function* () {
        const startedModelsRef = yield* Ref.make<Array<string>>([]);
        const poolPromptStarted = yield* Queue.unbounded<{
          readonly poolId: string;
          readonly model: string;
          readonly mcpServer: SharedBackendHostStartInput["mcpServer"];
          readonly done: Deferred.Deferred<void>;
        }>();

        const rotatingFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.gen(function* () {
              yield* Ref.update(startedModelsRef, (prev) => [
                ...prev,
                `${startInput.modelSelection.model}:${startInput.modelSelection.options?.[0]?.value ?? "default"}`,
              ]);
              return {
                driverKind: agyDriver,
                sessionId: `rot-host-${startInput.poolId}`,
                pid: 50_000,
                sendPrompt: () =>
                  Effect.gen(function* () {
                    const done = yield* Deferred.make<void>();
                    yield* Queue.offer(poolPromptStarted, {
                      poolId: startInput.poolId,
                      model: startInput.modelSelection.model,
                      mcpServer: startInput.mcpServer,
                      done,
                    });
                    yield* Deferred.await(done);
                    return { stopReason: "end_turn", assistantText: "ok" };
                  }),
                cancelTurn: Effect.void,
                close: Effect.void,
              };
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;
          const sharedBackend = yield* SharedBackendService;

          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 1 },
          });

          const m1 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-model-1"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Active on medium",
          });
          const m2 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-model-2"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Queued -> migrates to high",
          });

          const p1 = yield* Queue.take(poolPromptStarted);
          expect(p1.poolId).toBe(m1.poolId);

          // Change shared backend instance model effort medium -> high: triggers rolling rotation!
          yield* settings.updateSettings({
            sharedBackend: {
              instances: {
                [agyInstance]: {
                  modelSelection: {
                    instanceId: agyInstance,
                    model: "gemini-4-neon",
                    options: [{ id: "effort", value: "high" }],
                  },
                },
              },
            },
          });

          const p2 = yield* Queue.take(poolPromptStarted);
          expect(p2.poolId).not.toBe(p1.poolId);
          expect(yield* Ref.get(startedModelsRef)).toEqual([
            "gemini-4-neon:medium",
            "gemini-4-neon:high",
          ]);

          // Explicit rotatePool on Pool 2 while thread-model-3 is queued
          const m3 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-model-3"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Queued -> migrates on explicit rotatePool",
          });
          yield* sharedBackend.rotatePool({
            poolId: SharedBackendPoolId.make(p2.poolId),
            reason: "Operator rotate",
          });
          const p3 = yield* Queue.take(poolPromptStarted);
          expect(p3.poolId).not.toBe(p2.poolId);

          // Complete all 3 active turns across aging/successor pools -> 0 orphans!
          yield* callPoolMcpTool(p1.mcpServer, "mux_complete_thread", {
            threadId: "thread-model-1",
            response: "Done 1",
          });
          yield* Deferred.succeed(p1.done, undefined);
          yield* callPoolMcpTool(p2.mcpServer, "mux_complete_thread", {
            threadId: "thread-model-2",
            response: "Done 2",
          });
          yield* Deferred.succeed(p2.done, undefined);
          yield* callPoolMcpTool(p3.mcpServer, "mux_complete_thread", {
            threadId: "thread-model-3",
            response: "Done 3",
          });
          yield* Deferred.succeed(p3.done, undefined);

          expect((yield* Deferred.await(m1.completion)).status).toBe("completed");
          expect((yield* Deferred.await(m2.completion)).status).toBe("completed");
          expect((yield* Deferred.await(m3.completion)).status).toBe("completed");

          yield* poolManager.awaitDrainingPools;
          yield* poolManager.stopAll;
        }).pipe(Effect.scoped, Effect.provide(makeIntegrationLayer(rotatingFactory)));

        // Verify crash retry exhaustion cleanly fails remaining active & queued turns (0 hanging turns)
        const alwaysCrashFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.succeed({
              driverKind: agyDriver,
              sessionId: `always-crash-${startInput.poolId}`,
              pid: 51_000,
              sendPrompt: () =>
                Effect.fail(
                  new SharedBackendHostError({
                    driverKind: agyDriver,
                    message: "UNAUTHENTICATED (code 401)",
                    retryable: true,
                    code: "UNAUTHENTICATED_401",
                  }),
                ),
              cancelTurn: Effect.void,
              close: Effect.void,
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;
          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 1 },
          });
          const f1 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-exhaust-1"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Will fail after retries",
          });
          const f2 = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-exhaust-2"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Queued turn also fails cleanly",
          });

          const [out1, out2] = yield* Effect.all([
            Deferred.await(f1.completion),
            Deferred.await(f2.completion),
          ]);
          expect(out1.status).toBe("failed");
          expect(out2.status).toBe("failed");
          yield* poolManager.stopAll;
        }).pipe(
          Effect.scoped,
          Effect.provide(makeIntegrationLayer(alwaysCrashFactory, { maxCrashRetries: 1 })),
        );
      }),
  );

  it.effect(
    "routes ordinary Solla Code chats via ProviderService in shared-backend mode and preserves 100% dedicated-session behavior in standard mode",
    () =>
      Effect.gen(function* () {
        const dedicatedTurnsRef = yield* Ref.make<Array<string>>([]);
        const dedicatedSessionsRef = yield* Ref.make(new Map<ThreadId, ProviderSession>());
        const bindingsRef = yield* Ref.make(new Map<ThreadId, ProviderRuntimeBinding>());

        const fakeAdapter: ProviderAdapterShape<never> = {
          provider: agyDriver,
          capabilities: {
            sessionModelSwitch: "in-session",
          },
          startSession: (input) =>
            Effect.gen(function* () {
              const session: ProviderSession = {
                threadId: input.threadId,
                provider: agyDriver,
                providerInstanceId: agyInstance,
                status: "ready",
                runtimeMode: input.runtimeMode,
                ...(input.cwd ? { cwd: input.cwd } : {}),
                model: input.modelSelection?.model ?? "gemini-4-neon",
                resumeCursor: { sessionId: `dedicated-${input.threadId}` },
                createdAt: "2026-12-15T12:00:00.000Z",
                updatedAt: "2026-12-15T12:00:00.000Z",
              };
              yield* Ref.update(dedicatedSessionsRef, (prev) => {
                const next = new Map(prev);
                next.set(input.threadId, session);
                return next;
              });
              return session;
            }),
          sendTurn: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(dedicatedTurnsRef, (prev) => [
                ...prev,
                `${input.threadId}:${input.input ?? ""}`,
              ]);
              return {
                threadId: input.threadId,
                turnId: TurnId.make(`dedicated-turn-${input.threadId}`),
              };
            }),
          interruptTurn: () => Effect.void,
          respondToRequest: () => Effect.void,
          respondToUserInput: () => Effect.void,
          stopSession: (threadId) =>
            Ref.update(dedicatedSessionsRef, (prev) => {
              const next = new Map(prev);
              next.delete(threadId);
              return next;
            }),
          listSessions: () =>
            Ref.get(dedicatedSessionsRef).pipe(Effect.map((m) => [...m.values()])),
          hasSession: (threadId) =>
            Ref.get(dedicatedSessionsRef).pipe(Effect.map((m) => m.has(threadId))),
          readThread: () => Effect.succeed({ threadId: ThreadId.make("unused"), turns: [] }),
          rollbackThread: () => Effect.succeed({ threadId: ThreadId.make("unused"), turns: [] }),
          stopAll: () => Ref.set(dedicatedSessionsRef, new Map()),
          streamEvents: Stream.empty,
        };

        const registryLayer = Layer.succeed(
          ProviderAdapterRegistry,
          ProviderAdapterRegistry.of({
            getByInstance: () => Effect.succeed(fakeAdapter as never),
            getInstanceInfo: () =>
              Effect.succeed({
                instanceId: agyInstance,
                driverKind: agyDriver,
                displayName: "Antigravity",
                enabled: true,
                continuationIdentity: {
                  driverKind: agyDriver,
                  continuationKey: "antigravity",
                  resumesAcrossInstances: false,
                },
              }),
            listInstances: () => Effect.succeed([agyInstance]),
            listProviders: () => Effect.succeed([agyDriver]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.die("unused") as never,
          }),
        );

        const directoryLayer = Layer.succeed(
          ProviderSessionDirectory,
          ProviderSessionDirectory.of({
            upsert: (binding) =>
              Ref.update(bindingsRef, (prev) => {
                const next = new Map(prev);
                const existing = prev.get(binding.threadId);
                const resolvedInstanceId =
                  binding.providerInstanceId ?? existing?.providerInstanceId;
                next.set(binding.threadId, {
                  threadId: binding.threadId,
                  provider: binding.provider,
                  ...(resolvedInstanceId !== undefined
                    ? { providerInstanceId: resolvedInstanceId }
                    : {}),
                  runtimeMode: binding.runtimeMode ?? existing?.runtimeMode ?? "full-access",
                  status: binding.status ?? existing?.status ?? "running",
                  resumeCursor:
                    binding.resumeCursor !== undefined
                      ? binding.resumeCursor
                      : (existing?.resumeCursor ?? null),
                  runtimePayload: {
                    ...(existing?.runtimePayload && typeof existing.runtimePayload === "object"
                      ? (existing.runtimePayload as Record<string, unknown>)
                      : {}),
                    ...(binding.runtimePayload && typeof binding.runtimePayload === "object"
                      ? (binding.runtimePayload as Record<string, unknown>)
                      : {}),
                  },
                });
                return next;
              }),
            upsertIfCurrent: (binding) =>
              Ref.update(bindingsRef, (prev) => {
                const next = new Map(prev);
                next.set(binding.threadId, {
                  threadId: binding.threadId,
                  provider: binding.provider,
                  ...(binding.providerInstanceId !== undefined
                    ? { providerInstanceId: binding.providerInstanceId }
                    : {}),
                  runtimeMode: binding.runtimeMode ?? "full-access",
                  status: binding.status ?? "running",
                  resumeCursor: binding.resumeCursor ?? null,
                  runtimePayload: binding.runtimePayload ?? null,
                });
                return next;
              }).pipe(Effect.as(true)),
            getProvider: (threadId) =>
              Ref.get(bindingsRef).pipe(Effect.map((m) => m.get(threadId)?.provider ?? agyDriver)),
            getBinding: (threadId) =>
              Ref.get(bindingsRef).pipe(Effect.map((m) => Option.fromNullishOr(m.get(threadId)))),
            listThreadIds: () => Ref.get(bindingsRef).pipe(Effect.map((m) => [...m.keys()])),
            listBindings: () =>
              Ref.get(bindingsRef).pipe(
                Effect.map((m) =>
                  [...m.values()].map((b) => ({
                    ...b,
                    lastSeenAt: "2026-12-15T12:00:00.000Z",
                  })),
                ),
              ),
          }),
        );

        const observedHistoryByThreadRef = yield* Ref.make<
          Record<string, ReadonlyArray<{ readonly role: string; readonly text: string }>>
        >({});

        const sharedHostFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.succeed({
              driverKind: agyDriver,
              sessionId: `ps-shared-${startInput.poolId}`,
              pid: 60_000,
              sendPrompt: () =>
                Effect.gen(function* () {
                  const listed = yield* callPoolMcpTool<{
                    activeThreads: Array<{ threadId: string; prompt: string }>;
                  }>(startInput.mcpServer, "mux_list_active_threads", {});
                  for (const thread of listed.activeThreads) {
                    const read = yield* callPoolMcpTool<{
                      ok: boolean;
                      thread: {
                        previousMessages: ReadonlyArray<{
                          readonly role: string;
                          readonly text: string;
                        }>;
                      };
                    }>(startInput.mcpServer, "mux_read_thread", {
                      threadId: thread.threadId,
                    });
                    if (read.ok) {
                      yield* Ref.update(observedHistoryByThreadRef, (prev) => ({
                        ...prev,
                        [thread.threadId]: read.thread.previousMessages,
                      }));
                    }
                    yield* callPoolMcpTool(startInput.mcpServer, "mux_complete_thread", {
                      threadId: thread.threadId,
                      response: `Shared reply: ${thread.prompt}`,
                    });
                  }
                  return { stopReason: "end_turn", assistantText: "ok" };
                }),
              cancelTurn: Effect.void,
              close: Effect.void,
            }),
        };

        const mainThreadId = ThreadId.make("thread-ordinary-main");
        const currentFollowUpMessageId = MessageId.make("msg-current-followup");
        const projectionQueryLayer = Layer.succeed(ProjectionSnapshotQuery, {
          getThreadShellById: () => Effect.succeed(Option.none()),
          getProjectShellById: () => Effect.succeed(Option.none()),
          getThreadDetailById: (threadId: ThreadId) =>
            Effect.succeed(
              threadId === mainThreadId
                ? Option.some({
                    id: mainThreadId,
                    messages: [
                      {
                        id: MessageId.make("msg-prev-1"),
                        role: "user",
                        text: "Prior question before shared backend",
                        createdAt: "2026-12-15T11:50:00.000Z",
                      },
                      {
                        id: MessageId.make("msg-prev-2"),
                        role: "assistant",
                        text: "Prior assistant reply",
                        createdAt: "2026-12-15T11:51:00.000Z",
                      },
                      {
                        id: currentFollowUpMessageId,
                        role: "user",
                        text: "Main chat request",
                        createdAt: "2026-12-15T11:52:00.000Z",
                      },
                    ],
                  } as never)
                : Option.none(),
            ),
          getThreadIngestionContext: () => Effect.succeed(Option.none()),
        } as unknown as ProjectionSnapshotQuery["Service"]);

        // Patch subscribeChanges so ProviderServiceLive can subscribe cleanly without PubSub setup
        const safeRegistryLayer = Layer.effect(
          ProviderAdapterRegistry,
          Effect.gen(function* () {
            const pubsub = yield* Effect.acquireRelease(
              Effect.promise(() => import("effect/PubSub")).pipe(
                Effect.flatMap((PubSub) => PubSub.unbounded<void>()),
              ),
              (ps) =>
                Effect.promise(() => import("effect/PubSub")).pipe(
                  Effect.flatMap((PubSub) => PubSub.shutdown(ps)),
                ),
            );
            const base = yield* ProviderAdapterRegistry;
            return {
              ...base,
              subscribeChanges: Effect.promise(() => import("effect/PubSub")).pipe(
                Effect.flatMap((PubSub) => PubSub.subscribe(pubsub)),
              ),
            };
          }),
        ).pipe(Layer.provide(registryLayer));

        const fullLayer = ProviderServiceLive.pipe(
          Layer.provideMerge(safeRegistryLayer),
          Layer.provideMerge(directoryLayer),
          Layer.provideMerge(projectionQueryLayer),
          Layer.provideMerge(AnalyticsService.layerTest),
          Layer.provideMerge(ProviderEventLoggers.layer),
          Layer.provideMerge(ResourceAttribution.layer),
          Layer.provideMerge(makeIntegrationLayer(sharedHostFactory)),
        );

        yield* Effect.gen(function* () {
          const providerService = yield* ProviderService;
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const sharedBackend = yield* SharedBackendService;

          // 1. Standard mode: ordinary chat stays 100% on dedicated adapter!
          const stdThread = ThreadId.make("thread-ordinary-std");
          yield* providerService.startSession(stdThread, {
            threadId: stdThread,
            provider: agyDriver,
            providerInstanceId: agyInstance,
            runtimeMode: "full-access",
            cwd: "/Users/me/acme",
            modelSelection: defaultModel,
          });
          yield* providerService.sendTurn({
            threadId: stdThread,
            input: "Hello standard",
            interactionMode: "agent",
          });
          const stdTurns = yield* Ref.get(dedicatedTurnsRef);
          expect(stdTurns).toHaveLength(1);
          expect(stdTurns[0]?.startsWith(`${stdThread}:Hello standard`)).toBe(true);
          expect((yield* sharedBackend.getStatus).pools).toHaveLength(0);

          // 2. Switch to Shared Backend mode: ordinary main chat + side chat multiplex onto ONE pool!
          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 4 },
          });

          const completedStreamThreads = new Set<string>();
          const bothDone = yield* Deferred.make<void>();
          const observedEventsRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
          yield* Stream.runForEach(providerService.streamEvents, (event) =>
            Effect.gen(function* () {
              yield* Ref.update(observedEventsRef, (prev) => [...prev, event]);
              if (event.type === "turn.completed") {
                completedStreamThreads.add(event.threadId);
                if (completedStreamThreads.size >= 2) {
                  yield* Deferred.succeed(bothDone, undefined).pipe(Effect.ignore);
                }
              }
            }),
          ).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;

          const mainThread = ThreadId.make("thread-ordinary-main");
          const sideThread = ThreadId.make("thread-ordinary-side");
          yield* providerService.startSession(mainThread, {
            threadId: mainThread,
            provider: agyDriver,
            providerInstanceId: agyInstance,
            runtimeMode: "full-access",
            cwd: "/Users/me/acme",
            modelSelection: defaultModel,
          });
          yield* providerService.startSession(sideThread, {
            threadId: sideThread,
            provider: agyDriver,
            providerInstanceId: agyInstance,
            runtimeMode: "full-access",
            cwd: "/Users/me/acme",
            modelSelection: defaultModel,
          });

          yield* providerService.sendTurn({
            threadId: mainThread,
            messageId: currentFollowUpMessageId,
            input: "Main chat request",
            interactionMode: "agent",
          });
          yield* providerService.sendTurn({
            threadId: sideThread,
            input: "Side chat request",
            interactionMode: "agent",
            isSideChat: true,
          });

          yield* Deferred.await(bothDone);

          // Follow-up conversation continuity: mainThread MUST carry prior user/assistant
          // messages from ProjectionSnapshotQuery while excluding the current messageId!
          const observedHistory = yield* Ref.get(observedHistoryByThreadRef);
          expect(observedHistory[mainThread]).toEqual([
            {
              role: "user",
              text: "Prior question before shared backend",
            },
            {
              role: "assistant",
              text: "Prior assistant reply",
            },
          ]);

          // Dedicated adapter was NOT called for the shared-backend turns!
          expect(yield* Ref.get(dedicatedTurnsRef)).toHaveLength(1);

          // Persisted bindings for shared-backend threads MUST have resumeCursor === null!
          const mainBinding = (yield* Ref.get(bindingsRef)).get(mainThread);
          expect(mainBinding?.resumeCursor).toBeNull();

          // Switch back to "standard": next turn on mainThread routes cleanly back to dedicated adapter!
          const sub = yield* sharedBackend.subscribe;
          const switched = yield* sub.changes.pipe(
            Stream.filter((s) => s.chatMode === "standard"),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* settings.updateSettings({ chatMode: "standard" });
          yield* Fiber.join(switched);

          yield* providerService.startSession(mainThread, {
            threadId: mainThread,
            provider: agyDriver,
            providerInstanceId: agyInstance,
            runtimeMode: "full-access",
            cwd: "/Users/me/acme",
            modelSelection: defaultModel,
          });
          yield* providerService.sendTurn({
            threadId: mainThread,
            input: "Back on standard",
            interactionMode: "agent",
          });
          const allDedicatedTurns = yield* Ref.get(dedicatedTurnsRef);
          expect(allDedicatedTurns).toHaveLength(2);
          expect(allDedicatedTurns[1]?.startsWith(`${mainThread}:Back on standard`)).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "clears virtualSessionsRef.activeTurnId on stopPool, cancels host turn on sole-active cancel, closes host on in-flight close race, and reuses existing accepting pool on rotation",
    () =>
      Effect.gen(function* () {
        // 1. Concurrent close() while hostFactory.start() is in flight MUST close the started host (0 leaks)
        const startEntered = yield* Deferred.make<void>();
        const releaseStart = yield* Deferred.make<void>();
        const leakedHostClosedDone = yield* Deferred.make<void>();
        const leakedHostClosedRef = yield* Ref.make(0);

        const slowStartFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(startEntered, undefined).pipe(Effect.ignore);
              yield* Deferred.await(releaseStart);
              return {
                driverKind: agyDriver,
                sessionId: `slow-${startInput.poolId}`,
                pid: 70_001,
                sendPrompt: () => Effect.succeed({ stopReason: "end_turn", assistantText: "ok" }),
                cancelTurn: Effect.void,
                close: Ref.update(leakedHostClosedRef, (n) => n + 1).pipe(
                  Effect.andThen(
                    Deferred.succeed(leakedHostClosedDone, undefined).pipe(Effect.ignore),
                  ),
                ),
              };
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;
          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 2 },
          });
          const submitted = yield* poolManager.submitTurn({
            threadId: ThreadId.make("thread-race-close"),
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Starts host slowly",
          });
          yield* Deferred.await(startEntered);
          // Begin draining + cancel the active turn so finalizeClosed() runs while start() is in flight!
          yield* poolManager.stopPool({ poolId: submitted.poolId });
          yield* poolManager.interruptTurn(ThreadId.make("thread-race-close"));
          // Release hostFactory.start() AFTER finalizeClosed() ran -> ensureHostStarted MUST close it!
          yield* Deferred.succeed(releaseStart, undefined);
          yield* Deferred.await(leakedHostClosedDone);
          expect(yield* Ref.get(leakedHostClosedRef)).toBe(1);
          yield* poolManager.awaitDrainingPools;
          yield* poolManager.stopAll;
        }).pipe(Effect.scoped, Effect.provide(makeIntegrationLayer(slowStartFactory)));

        // 2. stopPool clears virtualSessionsRef.activeTurnId for cancelled queued turns,
        //    AND cancelling the sole remaining active turn invokes host.cancelTurn!
        const hostCancelCallsRef = yield* Ref.make(0);
        const promptStartedGate = yield* Deferred.make<void>();
        const promptHoldGate = yield* Deferred.make<void>();

        const stopAndCancelFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.succeed({
              driverKind: agyDriver,
              sessionId: `stop-cancel-${startInput.poolId}`,
              pid: 70_002,
              sendPrompt: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(promptStartedGate, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(promptHoldGate);
                  return { stopReason: "cancelled", assistantText: "" };
                }),
              cancelTurn: Ref.update(hostCancelCallsRef, (n) => n + 1),
              close: Effect.void,
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;
          const sharedBackend = yield* SharedBackendService;
          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 1 },
          });

          const tActive = ThreadId.make("thread-stop-active");
          const tQueued = ThreadId.make("thread-stop-queued");
          const s1 = yield* poolManager.submitTurn({
            threadId: tActive,
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Active turn",
          });
          const s2 = yield* poolManager.submitTurn({
            threadId: tQueued,
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: defaultModel,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "Queued turn",
          });
          yield* Deferred.await(promptStartedGate);

          // Interrupting sole active turn on non-draining pool (after stopping queued) triggers host.cancelTurn;
          // First test stopPool clearing activeTurnId on tQueued:
          yield* sharedBackend.stopPool({ poolId: s1.poolId, reason: "Operator stop" });
          expect((yield* Deferred.await(s2.completion)).status).toBe("interrupted");
          const sessionsAfterStop = yield* poolManager.listVirtualSessions();
          const queuedSession = sessionsAfterStop.find((s) => s.threadId === tQueued);
          expect(queuedSession?.activeTurnId).toBeUndefined();
          expect(queuedSession?.status).toBe("ready");

          yield* poolManager.interruptTurn(tActive);
          yield* Deferred.succeed(promptHoldGate, undefined);
          yield* poolManager.awaitDrainingPools;

          // Now verify cancelling sole remaining active turn on a NON-draining pool calls host.cancelTurn
          const soleStarted = yield* Deferred.make<void>();
          const soleRelease = yield* Deferred.make<void>();
          const soleCancelRef = yield* Ref.make(0);
          yield* Effect.gen(function* () {
            const innerSettings = yield* ServerSettingsModule.ServerSettingsService;
            const innerMgr = yield* SharedBackendPoolManager;
            yield* innerSettings.updateSettings({
              chatMode: "shared-backend",
              sharedBackend: { maxActiveThreads: 2 },
            });
            const soleThread = ThreadId.make("thread-sole-cancel");
            yield* innerMgr.submitTurn({
              threadId: soleThread,
              instanceId: agyInstance,
              driverKind: agyDriver,
              runtimeMode: "full-access",
              interactionMode: "agent",
              modelSelection: defaultModel,
              projectId: projectAcme,
              projectWorkspaceRoot: "/Users/me/acme",
              worktreePath: null,
              branch: "main",
              workingDirectory: "/Users/me/acme",
              prompt: "Sole active turn",
            });
            yield* Deferred.await(soleStarted);
            yield* innerMgr.interruptTurn(soleThread);
            expect(yield* Ref.get(soleCancelRef)).toBe(1);
            yield* Deferred.succeed(soleRelease, undefined);
            yield* innerMgr.stopAll;
          }).pipe(
            Effect.scoped,
            Effect.provide(
              makeIntegrationLayer({
                driverKind: agyDriver,
                start: (si) =>
                  Effect.succeed({
                    driverKind: agyDriver,
                    sessionId: `sole-${si.poolId}`,
                    pid: 70_003,
                    sendPrompt: () =>
                      Effect.gen(function* () {
                        yield* Deferred.succeed(soleStarted, undefined).pipe(Effect.ignore);
                        yield* Deferred.await(soleRelease);
                        return { stopReason: "cancelled", assistantText: "" };
                      }),
                    cancelTurn: Ref.update(soleCancelRef, (n) => n + 1),
                    close: Effect.void,
                  }),
              }),
            ),
          );
          yield* poolManager.stopAll;
        }).pipe(Effect.scoped, Effect.provide(makeIntegrationLayer(stopAndCancelFactory)));

        // 3. rotatePoolsUnlocked updates threadPoolRef BEFORE submitTurn (so fast completion leaves
        //    0 stale threadPoolRef entries) AND reuses an already-accepting pool for target model!
        const createdPoolIdsRef = yield* Ref.make<Array<string>>([]);
        const gateA = yield* Deferred.make<void>();

        const fastRotateFactory: SharedBackendSessionHostFactory = {
          driverKind: agyDriver,
          start: (startInput) =>
            Effect.gen(function* () {
              yield* Ref.update(createdPoolIdsRef, (prev) => [...prev, startInput.poolId]);
              const isModelA = startInput.modelSelection.options?.[0]?.value === "medium";
              return {
                driverKind: agyDriver,
                sessionId: `rot-reuse-${startInput.poolId}`,
                pid: 70_004,
                sendPrompt: () =>
                  Effect.gen(function* () {
                    if (isModelA) {
                      yield* Deferred.await(gateA);
                    }
                    const listed = yield* callPoolMcpTool<{
                      activeThreads: Array<{ threadId: string }>;
                    }>(startInput.mcpServer, "mux_list_active_threads", {});
                    for (const t of listed.activeThreads) {
                      yield* callPoolMcpTool(startInput.mcpServer, "mux_complete_thread", {
                        threadId: t.threadId,
                        response: `Fast done ${t.threadId}`,
                      });
                    }
                    return { stopReason: "end_turn", assistantText: "ok" };
                  }),
                cancelTurn: Effect.void,
                close: Effect.void,
              };
            }),
        };

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const poolManager = yield* SharedBackendPoolManager;
          yield* settings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { maxActiveThreads: 1 },
          });

          const modelA: ModelSelection = {
            instanceId: agyInstance,
            model: "gemini-4-neon",
            options: [{ id: "effort", value: "medium" }],
          };
          const modelB: ModelSelection = {
            instanceId: agyInstance,
            model: "gemini-4-neon",
            options: [{ id: "effort", value: "high" }],
          };

          // Create Pool A (modelA) with 1 held active turn + 1 queued turn,
          // AND an already-accepting Pool B (modelB)!
          const tA1 = ThreadId.make("thread-reuse-a1");
          const tA2 = ThreadId.make("thread-reuse-a2");
          const tB1 = ThreadId.make("thread-reuse-b1");

          const subA1 = yield* poolManager.submitTurn({
            threadId: tA1,
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: modelA,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "A1 active",
          });

          const subA2 = yield* poolManager.submitTurn({
            threadId: tA2,
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: modelA,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "A2 queued -> should migrate into EXISTING Pool B",
          });

          const subB1 = yield* poolManager.submitTurn({
            threadId: tB1,
            instanceId: agyInstance,
            driverKind: agyDriver,
            runtimeMode: "full-access",
            interactionMode: "agent",
            modelSelection: modelB,
            projectId: projectAcme,
            projectWorkspaceRoot: "/Users/me/acme",
            worktreePath: null,
            branch: "main",
            workingDirectory: "/Users/me/acme",
            prompt: "B1 completes immediately on Pool B",
          });
          expect(subB1.poolId).not.toBe(subA1.poolId);
          expect((yield* Deferred.await(subB1.completion)).status).toBe("completed");

          // Now switch instance model to modelB: Pool A rotates and migrates tA2 into the
          // ALREADY-EXISTING accepting Pool B (without creating a 3rd pool or clobbering Pool B)!
          yield* settings.updateSettings({
            sharedBackend: {
              instances: {
                [agyInstance]: { modelSelection: modelB },
              },
            },
          });

          // tA2 completes rapidly on reused Pool B
          expect((yield* Deferred.await(subA2.completion)).status).toBe("completed");
          // Because threadPoolRef updated BEFORE submitTurn, fast completion cleared threadPoolRef!
          expect(yield* poolManager.hasActiveOrQueuedTurn(tA2)).toBe(false);

          // Release Pool A so tA1 drains cleanly
          yield* Deferred.succeed(gateA, undefined);
          expect((yield* Deferred.await(subA1.completion)).status).toBe("completed");
          yield* poolManager.awaitDrainingPools;

          // Strictly ONLY 2 pools ever created (Pool A + reused Pool B — zero clobbered/orphaned pools)!
          expect(new Set(yield* Ref.get(createdPoolIdsRef)).size).toBe(2);
          yield* poolManager.stopAll;
        }).pipe(Effect.scoped, Effect.provide(makeIntegrationLayer(fastRotateFactory)));
      }),
  );
});
