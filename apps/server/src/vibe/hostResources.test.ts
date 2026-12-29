// @effect-diagnostics nodeBuiltinImport:off - Tests use temporary SQLite databases and git stubs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VibeHostResourceName,
  VibeReleaseId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type VibeItemId,
} from "@t3tools/contracts";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { vi } from "vite-plus/test";

import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { VibeToolkitHandlersLive } from "../mcp/toolkits/vibe/handlers.ts";
import { VibeToolkit } from "../mcp/toolkits/vibe/tools.ts";
import { VibeToolError, type VibeResourceLeaseResult } from "../mcp/toolkits/vibe/types.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeVibeStoreLayer } from "../persistence/Layers/VibeStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { currentSession, ownedCommand, type JobProcess } from "./processHost.ts";
import { planDeviceHandover, serverHeldLeases } from "./hostResources.ts";
import type { JobOwner } from "./posixJobs.ts";
import { clearCancelledVibeDeploy, VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { setCachedVibeDeviceHardwareForTest } from "./hostHardware.ts";
import { reviewRevision } from "./reviewEvidence.ts";
import { VIBE_SETTLE_STABLE_MS, VibeScheduler, VibeSchedulerLive } from "./VibeScheduler.ts";

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const decodeJson = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);
const isVibeToolError = Schema.is(VibeToolError);
const projectA = ProjectId.make("project-acme-a");
const projectB = ProjectId.make("project-acme-b");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

/**
 * Every drive reports plenty of room. On a drive short of space the scheduler starts one
 * new worktree per pass, so these tests would depend on the computer they run on.
 */
beforeAll(() => {
  vi.spyOn(NodeFS.promises, "statfs").mockImplementation((async () => ({
    bavail: 1024 ** 4,
    bsize: 1,
  })) as never);
  NodeModule.syncBuiltinESMExports();
});
afterAll(() => {
  vi.restoreAllMocks();
  NodeModule.syncBuiltinESMExports();
});

interface HarnessWorld {
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<string, OrchestrationThreadShell>;
  readonly liveProcesses: Map<string, Array<JobProcess>>;
  readonly stubbornTokens: Set<string>;
  readonly stopCalls: Array<string>;
  readonly projects: Map<ProjectId, OrchestrationProjectShell>;
}

const makeWorld = (rootA: string, rootB: string): HarnessWorld => {
  const now = "2026-12-14T12:00:00.000Z";
  return {
    commands: [],
    shells: new Map(),
    liveProcesses: new Map(),
    stubbornTokens: new Set(),
    stopCalls: [],
    projects: new Map([
      [
        projectA,
        {
          id: projectA,
          title: "Acme Game",
          workspaceRoot: rootA,
          defaultModelSelection: model,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        projectB,
        {
          id: projectB,
          title: "Acme Tools",
          workspaceRoot: rootB,
          defaultModelSelection: model,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      ],
    ]),
  };
};

const buildServerLayer = (options: {
  readonly world: HarnessWorld;
  readonly databasePath?: string;
  readonly runtimeEpoch: string;
}) => {
  const { world } = options;
  const database = options.databasePath
    ? NodeSqliteClient.layer({ filename: options.databasePath })
    : NodeSqliteClient.layerMemory();

  const processHost = {
    inspect: async (owners: readonly JobOwner[]) =>
      new Map(owners.map(({ token }) => [token, world.liveProcesses.get(token) ?? []])),
    stop: async ({ token }: JobOwner) => {
      world.stopCalls.push(token);
      if (!world.stubbornTokens.has(token)) {
        world.liveProcesses.delete(token);
      }
    },
  };

  const storeLayer = makeVibeStoreLayer({
    runtimeEpoch: options.runtimeEpoch,
    processHost,
  }).pipe(Layer.provideMerge(database));

  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getProjectShellById: (id) => Effect.succeed(Option.fromNullishOr(world.projects.get(id))),
    getThreadShellById: (id) => Effect.succeed(Option.fromNullishOr(world.shells.get(id))),
  });

  const engine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return {
        dispatch: (command: OrchestrationCommand) =>
          Effect.gen(function* () {
            world.commands.push(command);
            const now = DateTime.formatIso(yield* DateTime.now);
            if (command.type === "thread.create") {
              const shell: OrchestrationThreadShell = {
                id: command.threadId,
                projectId: command.projectId,
                title: command.title,
                modelSelection: command.modelSelection,
                runtimeMode: command.runtimeMode,
                interactionMode: command.interactionMode,
                branch: command.branch,
                worktreePath: command.worktreePath,
                latestTurn: null,
                createdAt: command.createdAt,
                updatedAt: command.createdAt,
                archivedAt: null,
                session: null,
                latestUserMessageAt: null,
                pendingWork: null,
                hasPendingApprovals: false,
                hasPendingUserInput: false,
                hasActionableProposedPlan: false,
                settledAt: null,
                settledOverride: null,
                isSideChat: command.isSideChat ?? false,
                sideChatParentThreadId: command.sideChatParentThreadId ?? null,
              };
              world.shells.set(command.threadId, shell);
              yield* sql`
                INSERT OR IGNORE INTO projection_threads (
                  thread_id, project_id, title, model_selection_json, runtime_mode,
                  interaction_mode, branch, worktree_path, created_at, updated_at, is_side_chat
                ) VALUES (
                  ${command.threadId}, ${command.projectId}, ${command.title},
                  ${encodeJson(command.modelSelection)}, ${command.runtimeMode},
                  ${command.interactionMode}, ${command.branch}, ${command.worktreePath},
                  ${command.createdAt}, ${command.createdAt}, ${command.isSideChat ? 1 : 0}
                )
              `.pipe(Effect.ignoreCause({ log: false }));
            } else if (command.type === "thread.turn.start") {
              const existing = world.shells.get(command.threadId);
              if (existing) {
                world.shells.set(command.threadId, {
                  ...existing,
                  session: {
                    threadId: command.threadId,
                    status: "running",
                    providerName: "codex",
                    providerInstanceId: ProviderInstanceId.make("mock-provider"),
                    runtimeMode: existing.runtimeMode,
                    activeTurnId: null,
                    lastError: null,
                    updatedAt: now,
                  },
                  updatedAt: now,
                });
              }
              yield* sql`
                INSERT OR IGNORE INTO projection_thread_messages
                  (message_id, thread_id, role, text, attachments_json, is_streaming, created_at, updated_at)
                VALUES (
                  ${command.message.messageId}, ${command.threadId}, 'user', ${command.message.text},
                  NULL, 0, ${command.createdAt}, ${command.createdAt}
                )
              `.pipe(Effect.ignoreCause({ log: false }));
            } else if (command.type === "thread.turn.interrupt") {
              const existing = world.shells.get(command.threadId);
              if (existing?.session) {
                world.shells.set(command.threadId, {
                  ...existing,
                  session: {
                    ...existing.session,
                    status: "ready",
                    activeTurnId: null,
                    updatedAt: now,
                  },
                  updatedAt: now,
                });
              }
            }
            return { sequence: world.commands.length };
          }),
      } as unknown as typeof OrchestrationEngineService.Service;
    }),
  );

  const runGit = (cwd: string, args: ReadonlyArray<string>) => {
    const out = NodeChildProcess.spawnSync("git", args, {
      cwd,
      encoding: "utf8",
    });
    return {
      exitCode: out.status ?? 1,
      stdout: out.stdout ?? "",
      stderr: out.stderr ?? "",
    };
  };

  // Real Git execution against throwaway temp repos so worktree detection & maxConcurrentAgents > 1 work end-to-end.
  const git = Layer.mock(GitVcsDriver)({
    execute: (input) =>
      Effect.sync(() => {
        const result = runGit(input.cwd, input.args);
        if (input.consumeStdout) {
          input.consumeStdout(Buffer.from(result.stdout));
          result.stdout = "";
        }
        return result as never;
      }),
    createWorktree: (input) =>
      Effect.sync(() => {
        const path = NodePath.join(
          NodePath.dirname(input.cwd),
          `wt-${String(input.newRefName).replace(/\//gu, "-")}`,
        );
        const result = runGit(input.cwd, [
          "worktree",
          "add",
          "-b",
          String(input.newRefName),
          "--",
          path,
          String(input.refName),
        ]);
        if (result.exitCode !== 0) throw new Error(result.stderr);
        return { worktree: { path } } as never;
      }),
  });

  const hostLayer = Layer.mergeAll(
    projections,
    engine,
    git,
    Layer.mock(ProviderService)({ listSessions: () => Effect.succeed([]) }),
    Layer.mock(ServerSettingsService)({
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    }),
  ).pipe(Layer.provideMerge(storeLayer));

  return VibeSchedulerLive.pipe(Layer.provideMerge(VibeBoardsLive), Layer.provideMerge(hostLayer));
};

const callResourceLease = (
  threadId: ThreadId,
  input: {
    readonly action: "request" | "release" | "status" | "revise";
    readonly resource?: string;
    readonly amount?: number;
    readonly unit?: "percent" | "count";
    readonly requiredResources?: ReadonlyArray<
      | string
      | {
          readonly resource: string;
          readonly amount: number;
          readonly unit: "percent" | "count";
        }
    >;
  },
): Effect.Effect<{ readonly result: VibeResourceLeaseResult }, VibeToolError, VibeBoards> =>
  Effect.gen(function* () {
    const toolkit = yield* VibeToolkit.pipe(Effect.provide(VibeToolkitHandlersLive));
    const outcome = yield* toolkit.handle("vibe_resource_lease", input).pipe(
      Stream.unwrap,
      Stream.runLast,
      Effect.catchCause((cause) =>
        Effect.fail(new VibeToolError({ threadId, detail: String(cause) })),
      ),
    );
    if (Option.isNone(outcome)) {
      return yield* Effect.die("Expected tool result from vibe_resource_lease");
    }
    if (outcome.value.isFailure) {
      const failure = outcome.value.result;
      return yield* isVibeToolError(failure)
        ? failure
        : new VibeToolError({ threadId, detail: String(failure) });
    }
    return { result: outcome.value.result as VibeResourceLeaseResult };
  }).pipe(
    Effect.provideService(McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      threadId,
      providerInstanceId: ProviderInstanceId.make("mock-provider"),
      providerSessionId: "test-session",
      capabilities: new Set(["vibe"] as const),
      issuedAt: 1,
    }),
  );

const drainTimes = (scheduler: typeof VibeScheduler.Service, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => scheduler.drain, { discard: true });

const finishWorkerTurn = (world: HarnessWorld, threadId: ThreadId) => {
  const existing = world.shells.get(threadId);
  if (!existing?.session) return;
  world.shells.set(threadId, {
    ...existing,
    session: {
      ...existing.session,
      status: "ready",
      activeTurnId: null,
    },
  });
};

const initRepo = (dir: string) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Acme Tester",
    GIT_AUTHOR_EMAIL: "work@example.com",
    GIT_COMMITTER_NAME: "Acme Tester",
    GIT_COMMITTER_EMAIL: "work@example.com",
  };
  NodeChildProcess.execFileSync("git", ["init", "-b", "main"], { cwd: dir, env });
  NodeChildProcess.execFileSync("git", ["commit", "--allow-empty", "-m", "init"], {
    cwd: dir,
    env,
  });
};

const makeTempDirs = () => {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-host-res-"));
  const rootA = NodePath.join(base, "acme-game");
  const rootB = NodePath.join(base, "acme-tools");
  initRepo(rootA);
  initRepo(rootB);
  return {
    base,
    rootA,
    rootB,
    cleanup: () => NodeFS.rmSync(base, { recursive: true, force: true }),
  };
};

describe("Vibe host resource leases", () => {
  it.effect("restores held deployment reservations after restart and clears cancellation", () =>
    Effect.gen(function* () {
      const dirs = makeTempDirs();
      try {
        const world = makeWorld(dirs.rootA, dirs.rootB);
        const layer = (runtimeEpoch: string) =>
          buildServerLayer({
            world,
            databasePath: NodePath.join(dirs.base, "leases.sqlite"),
            runtimeEpoch,
          });
        const id = yield* Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const cpu = VibeHostResourceName.make("CPU");
          yield* boards.updateBoard({
            projectId: projectA,
            deployPrompt: "Install",
            hostResources: [{ name: cpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
            deployRequiredResources: [
              { resource: cpu, amount: NonNegativeInt.make(45), unit: "percent" },
            ],
          });
          const queued = yield* boards.deployRelease({
            projectId: projectA,
            workspaceRoot: NodeFS.realpathSync(dirs.rootA),
          });
          yield* (yield* VibeScheduler).drain;
          return queued.releaseId;
        }).pipe(Effect.provide(layer("before")));
        yield* Effect.gen(function* () {
          const store = yield* VibeStore;
          assert.equal((yield* store.listDeployReservations())[0]?.state, "held");
          const running = Option.getOrThrow(yield* store.getRelease(id));
          yield* store.saveRelease(clearCancelledVibeDeploy(running, "cancelled"));
          assert.isEmpty(yield* store.listDeployReservations());
          yield* store.saveRelease({ ...running, deployStatus: "queued", deployThreadId: null });
          assert.isEmpty(yield* store.listDeployReservations());
          yield* store.setDeployResourceQueue(id, "Acme");
          assert.equal((yield* store.listDeployReservations())[0]?.state, "waiting");
          yield* store.saveRelease(
            clearCancelledVibeDeploy(Option.getOrThrow(yield* store.getRelease(id)), "cancelled"),
          );
          assert.isEmpty(yield* store.listDeployReservations());
        }).pipe(Effect.provide(layer("after")));
      } finally {
        dirs.cleanup();
      }
    }),
  );

  for (const title of ["zULu", "aCME"]) {
    it.effect("reserves deploy resources ahead of blocker tickets in project order: " + title, () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          world.projects.set(projectA, { ...world.projects.get(projectA)!, title: "Acme" });
          world.projects.set(projectB, { ...world.projects.get(projectB)!, title });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            const cpu = VibeHostResourceName.make("CPU");
            const slot = VibeHostResourceName.make("Editor");
            const estimates = [
              { resource: cpu, amount: NonNegativeInt.make(80), unit: "percent" as const },
              { resource: slot, amount: NonNegativeInt.make(1), unit: "count" as const },
            ];
            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(3),
              hostResources: [
                { name: cpu, capacity: NonNegativeInt.make(90), mode: "percentage" },
                { name: slot, capacity: NonNegativeInt.make(1), mode: "count" },
                {
                  name: VibeHostResourceName.make("Printer"),
                  capacity: NonNegativeInt.make(1),
                  mode: "count",
                },
              ],
            });
            const workers: ThreadId[] = [];
            for (const name of ["Holder", "Blocker", "Small"]) {
              const item = yield* boards.createItem({
                projectId: projectA,
                title: name,
                description: "Work",
                priority: "blocker",
              });
              yield* scheduler.drain;
              workers.push(
                (yield* boards.snapshot(projectA)).items.find((row) => row.itemId === item.itemId)!
                  .workerThreadId!,
              );
            }
            const request = (index: number, resource: string, amount = 1) =>
              callResourceLease(workers[index]!, { action: "request", resource, amount });
            assert.equal((yield* request(0, slot)).result.status, "granted");
            assert.equal((yield* request(1, slot)).result.status, "waiting");
            for (const projectId of [projectB, projectA]) {
              yield* boards.updateBoard({
                projectId,
                deployPrompt: "Install the release",
                deployRequiredResources: estimates,
              });
              yield* boards.deployRelease({
                projectId,
                workspaceRoot: NodeFS.realpathSync(world.projects.get(projectId)!.workspaceRoot),
              });
              yield* boards.updateBoard({ projectId, deployRequiredResources: [] });
            }
            // No scheduler pass between enqueue and a competing live request.
            const revision = yield* Effect.result(
              callResourceLease(workers[2]!, {
                action: "revise",
                requiredResources: [{ resource: cpu, amount: 5, unit: "percent" }],
              }),
            );
            assert.equal(revision._tag, "Failure");
            if (revision._tag === "Failure") assert.include(revision.failure.detail, "deployment");
            assert.equal((yield* request(2, "Printer")).result.status, "granted");
            yield* callResourceLease(workers[2]!, { action: "release", resource: "Printer" });
            assert.equal((yield* request(2, cpu, 5)).result.status, "waiting");
            yield* scheduler.drain;
            const pool = (yield* boards.snapshot(projectA)).hostResources!.find(
              (r) => r.name === slot,
            )!;
            assert.deepEqual(
              pool.queue.map((r) => r.projectName),
              ["Acme", title, "Acme"],
            );
            assert.deepEqual(
              pool.queue.map((r) => r.position),
              [1, 2, 3],
            );
            assert.isNull(pool.queue[0]!.threadId);
            assert.equal(
              (yield* callResourceLease(workers[1]!, { action: "status", resource: slot })).result
                .resources?.[0]?.myPosition,
              3,
            );
            yield* callResourceLease(workers[0]!, { action: "release", resource: slot });
            for (const projectId of [projectA, projectB]) {
              yield* scheduler.drain;
              const running = (yield* store.listDeployReservations()).filter(
                (r) => r.state === "held",
              );
              assert.deepEqual(
                running.map((r) => r.projectId),
                [projectId],
              );
              const snap = yield* boards.snapshot(projectId);
              assert.equal(snap.hostResources!.find((r) => r.name === slot)!.used, 1);
              assert.equal(
                snap.hostResources!.find((r) => r.name === cpu)!.used,
                projectId === projectA ? 80 : 85,
              );
              yield* boards.submitDeployResult({
                threadId: running[0]!.threadId!,
                status: projectId === projectA ? "succeeded" : "failed",
                summary: "Finished",
                ...(projectId === projectB
                  ? { error: "Build failed", failureCategory: "build" as const }
                  : {}),
              });
            }
            assert.isEmpty(yield* store.listDeployReservations());
            yield* boards.reconcileResourceLeases();
            assert.equal(
              (yield* boards.snapshot(projectA)).hostResources!.find((r) => r.name === slot)!
                .holders[0]?.threadId,
              workers[1],
            );
          }).pipe(Effect.provide(buildServerLayer({ world, runtimeEpoch: "deploy" })));
        } finally {
          dirs.cleanup();
        }
      }),
    );
  }
  it.effect(
    "grants leases in FIFO order, frees waiting item concurrency slots so unrelated items start, and prioritizes granted waiters over queued items",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            // Default board without configured resources has no hostResources in snapshot.
            const initialSnap = yield* boards.snapshot(projectA);
            assert.strictEqual(initialSnap.hostResources, undefined);

            // Opt in to a single exclusive "game-engine" resource with 2 concurrent agents.
            const updatedSnap = yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                {
                  name: VibeHostResourceName.make("game-engine"),
                  capacity: NonNegativeInt.make(1),
                },
              ],
            });
            assert.strictEqual(updatedSnap.hostResources?.length, 1);
            assert.strictEqual(updatedSnap.hostResources?.[0]?.name, "game-engine");
            assert.strictEqual(updatedSnap.hostResources?.[0]?.capacity, 1);

            const item1 = yield* boards.createItem({
              projectId: projectA,
              title: "Bake lighting",
              description: "Needs editor",
            });
            const item2 = yield* boards.createItem({
              projectId: projectA,
              title: "Rebuild navmesh",
              description: "Needs editor too",
            });
            const item3 = yield* boards.createItem({
              projectId: projectA,
              title: "Fix HUD copy",
              description: "Unrelated text fix",
            });
            const item4 = yield* boards.createItem({
              projectId: projectA,
              title: "Lower-priority queued chore",
              description: "Queued behind waiter",
            });

            // Drain twice (tight host volumes admit 1 fresh worktree per pass) to fill 2/2 slots.
            yield* drainTimes(scheduler, 2);
            let snap = yield* boards.snapshot(projectA);
            const byId = () => new Map(snap.items.map((item) => [item.itemId, item]));
            assert.strictEqual(byId().get(item1.itemId)?.status, "working");
            assert.strictEqual(byId().get(item2.itemId)?.status, "working");
            assert.strictEqual(byId().get(item3.itemId)?.status, "queued");
            assert.strictEqual(byId().get(item4.itemId)?.status, "queued");

            const thread1 = byId().get(item1.itemId)!.workerThreadId!;
            const thread2 = byId().get(item2.itemId)!.workerThreadId!;

            // Unknown resource outside owner-configured list is refused.
            const badRes = yield* Effect.result(
              callResourceLease(thread1, {
                action: "request",
                resource: "unconfigured-tool",
              }),
            );
            assert.strictEqual(badRes._tag, "Failure");

            // Non-worker (reviewer) chat is refused.
            const reviewerRes = yield* Effect.result(
              callResourceLease(ThreadId.make(`vibe-review:${item1.itemId}:1`), {
                action: "request",
                resource: "game-engine",
              }),
            );
            assert.strictEqual(reviewerRes._tag, "Failure");

            // Item 1 requests "game-engine" -> granted immediately.
            const req1 = yield* callResourceLease(thread1, {
              action: "request",
              resource: "game-engine",
            });
            assert.strictEqual(req1.result.status, "granted");

            // Item 2 requests "game-engine" -> waiting at position 1, frees concurrency slot!
            const req2 = yield* callResourceLease(thread2, {
              action: "request",
              resource: "game-engine",
            });
            assert.strictEqual(req2.result.status, "waiting");
            assert.strictEqual(req2.result.position, 1);
            finishWorkerTurn(world, thread2);

            snap = yield* boards.snapshot(projectA);
            const waitingItem2 = byId().get(item2.itemId)!;
            assert.strictEqual(waitingItem2.status, "waiting-resource");
            assert.strictEqual(waitingItem2.resourceWait?.resource, "game-engine");
            assert.strictEqual(waitingItem2.resourceWait?.position, 1);
            assert.strictEqual(waitingItem2.resourceWait?.state, "waiting");
            assert.strictEqual(snap.hostResources?.[0]?.holders.length, 1);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item1.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.queue.length, 1);
            assert.strictEqual(snap.hostResources?.[0]?.queue[0]?.itemId, item2.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.queue[0]?.position, 1);

            // Next drain: item 2 does NOT hold a slot, so unrelated item 3 starts in slot 2!
            yield* scheduler.drain;
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(byId().get(item1.itemId)?.status, "working");
            assert.strictEqual(byId().get(item2.itemId)?.status, "waiting-resource");
            assert.strictEqual(byId().get(item3.itemId)?.status, "working");
            assert.strictEqual(byId().get(item4.itemId)?.status, "queued");

            // Item 3 also requests "game-engine" -> enters FIFO position 2 behind item 2!
            const thread3 = byId().get(item3.itemId)!.workerThreadId!;
            const req3 = yield* callResourceLease(thread3, {
              action: "request",
              resource: "game-engine",
            });
            assert.strictEqual(req3.result.status, "waiting");
            assert.strictEqual(req3.result.position, 2);
            finishWorkerTurn(world, thread3);

            // Now item 4 starts in the newly freed slot 2!
            yield* scheduler.drain;
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(byId().get(item4.itemId)?.status, "working");

            // Item 1 releases "game-engine" while slots are full (item1 + item4 = 2/2):
            // Item 2 (FIFO #1, NOT item 3 #2) is granted the lease and waits for the next free slot.
            const rel1 = yield* callResourceLease(thread1, {
              action: "release",
              resource: "game-engine",
            });
            assert.strictEqual(rel1.result.status, "released");

            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(byId().get(item2.itemId)?.resourceWait?.state, "granted");
            assert.strictEqual(byId().get(item3.itemId)?.resourceWait?.state, "waiting");
            assert.strictEqual(byId().get(item3.itemId)?.resourceWait?.position, 1);

            // Add another queued item 5, then free item 1's slot (return item 1 to queue).
            const item5 = yield* boards.createItem({
              projectId: projectA,
              title: "Queued newcomer",
              description: "Should wait behind granted item2",
            });
            yield* boards.moveItem({ itemId: item1.itemId, beforeItemId: null });

            // Next drain: item 2 takes the free slot AHEAD of queued item 5 and item 1!
            yield* scheduler.drain;
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(byId().get(item2.itemId)?.status, "working");
            assert.strictEqual(byId().get(item5.itemId)?.status, "queued");
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item2.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "held");
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "releases leases immediately when holder job exits, item is cancelled, or owner revokes — with no idle-gap heuristic",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                {
                  name: VibeHostResourceName.make("game-engine"),
                  capacity: NonNegativeInt.make(1),
                },
              ],
            });

            const item1 = yield* boards.createItem({
              projectId: projectA,
              title: "Job exit holder",
              description: "Runs engine",
            });
            const item2 = yield* boards.createItem({
              projectId: projectA,
              title: "Cancel holder",
              description: "Waits then holds",
            });
            const item3 = yield* boards.createItem({
              projectId: projectA,
              title: "Revoke waiter",
              description: "Waits third",
            });

            yield* drainTimes(scheduler, 2);
            let snap = yield* boards.snapshot(projectA);
            const thread1 = snap.items.find((i) => i.itemId === item1.itemId)!.workerThreadId!;
            const thread2 = snap.items.find((i) => i.itemId === item2.itemId)!.workerThreadId!;

            // Bind a live process session for thread1.
            yield* store.processes!.start(thread1, dirs.rootA);
            yield* store.processes!.finishLaunch(thread1);
            ownedCommand(
              { command: "editor", args: [], shell: false },
              { SOLLA_THREAD_ID: thread1 },
            );
            const token1 = currentSession(thread1)!;
            world.liveProcesses.set(token1, [
              { pid: 4101, group: 4101, session: 4101, started: "100", executable: "editor" },
            ]);

            // Item 1 acquires lease; Item 2 waits.
            assert.strictEqual(
              (yield* callResourceLease(thread1, { action: "request", resource: "game-engine" }))
                .result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(thread2, { action: "request", resource: "game-engine" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, thread2);

            // First sweep observes thread1's live process.
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item1.itemId);

            // Holder's job exits -> immediate release on next sweep + reconcile, no idle-gap delay!
            world.liveProcesses.delete(token1);
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();

            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item2.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "granted");

            // Free item1's slot (cancel/return to queue) so item2 resumes holding the lease, and item3 starts & waits.
            yield* boards.moveItem({ itemId: item1.itemId, beforeItemId: null });
            yield* scheduler.drain;
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(
              snap.items.find((i) => i.itemId === item2.itemId)?.status,
              "working",
            );
            const thread3 = snap.items.find((i) => i.itemId === item3.itemId)!.workerThreadId!;
            assert.strictEqual(
              (yield* callResourceLease(thread3, { action: "request", resource: "game-engine" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, thread3);

            // Cancel holder item2 (return to queue) -> immediately grants lease to item3!
            yield* boards.moveItem({ itemId: item2.itemId, beforeItemId: null });
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item3.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "granted");

            // Resume item3 into working, then test owner revoke!
            yield* scheduler.drain;
            snap = yield* boards.snapshot(projectA);
            const holder3 = snap.hostResources?.[0]?.holders[0]!;
            assert.strictEqual(holder3.itemId, item3.itemId);
            assert.strictEqual(holder3.state, "held");

            const afterRevoke = yield* boards.revokeResourceLease({
              projectId: projectA,
              leaseId: holder3.leaseId,
            });
            assert.strictEqual(afterRevoke.hostResources?.[0]?.holders.length, 0);
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "preserves a live holder's lease across a restart and releases dead or orphaned holders via the process registry",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        const dbPath = NodePath.join(dirs.base, "state.sqlite");
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          let tokenLive = "";
          let tokenDead = "";
          let liveItemId = "";
          let deadItemId = "";
          let waiterItemId = "";
          let orphanItemId = "";

          // --- Server Epoch 1 ---
          const layer1 = buildServerLayer({
            world,
            databasePath: dbPath,
            runtimeEpoch: "epoch-1",
          });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(4),
              hostResources: [
                {
                  name: VibeHostResourceName.make("engine-live"),
                  capacity: NonNegativeInt.make(1),
                },
                {
                  name: VibeHostResourceName.make("engine-dead"),
                  capacity: NonNegativeInt.make(1),
                },
                {
                  name: VibeHostResourceName.make("engine-orphan"),
                  capacity: NonNegativeInt.make(1),
                },
              ],
            });

            const itemLive = yield* boards.createItem({
              projectId: projectA,
              title: "Live surviving holder",
              description: "Survives restart",
            });
            const itemDead = yield* boards.createItem({
              projectId: projectA,
              title: "Dead holder",
              description: "Exits during restart",
            });
            const itemWaiter = yield* boards.createItem({
              projectId: projectA,
              title: "Waiter behind dead holder",
              description: "Should be granted after restart",
            });
            const itemOrphan = yield* boards.createItem({
              projectId: projectA,
              title: "Orphan holder without process",
              description: "Should be released after restart",
            });

            liveItemId = itemLive.itemId;
            deadItemId = itemDead.itemId;
            waiterItemId = itemWaiter.itemId;
            orphanItemId = itemOrphan.itemId;

            yield* drainTimes(scheduler, 4);
            const snap = yield* boards.snapshot(projectA);
            const threadLive = snap.items.find(
              (i) => i.itemId === itemLive.itemId,
            )!.workerThreadId!;
            const threadDead = snap.items.find(
              (i) => i.itemId === itemDead.itemId,
            )!.workerThreadId!;
            const threadWaiter = snap.items.find(
              (i) => i.itemId === itemWaiter.itemId,
            )!.workerThreadId!;
            const threadOrphan = snap.items.find(
              (i) => i.itemId === itemOrphan.itemId,
            )!.workerThreadId!;

            // Register OS processes for itemLive and itemDead (not itemOrphan).
            yield* store.processes!.start(threadLive, dirs.rootA);
            yield* store.processes!.finishLaunch(threadLive);
            ownedCommand(
              { command: "editor", args: [], shell: false },
              { SOLLA_THREAD_ID: threadLive },
            );
            tokenLive = currentSession(threadLive)!;
            world.liveProcesses.set(tokenLive, [
              { pid: 5001, group: 5001, session: 5001, started: "200", executable: "editor" },
            ]);

            yield* store.processes!.start(threadDead, dirs.rootA);
            yield* store.processes!.finishLaunch(threadDead);
            ownedCommand(
              { command: "editor", args: [], shell: false },
              { SOLLA_THREAD_ID: threadDead },
            );
            tokenDead = currentSession(threadDead)!;
            world.liveProcesses.set(tokenDead, [
              { pid: 5002, group: 5002, session: 5002, started: "200", executable: "editor" },
            ]);

            assert.strictEqual(
              (yield* callResourceLease(threadLive, { action: "request", resource: "engine-live" }))
                .result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(threadDead, { action: "request", resource: "engine-dead" }))
                .result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(threadWaiter, {
                action: "request",
                resource: "engine-dead",
              })).result.status,
              "waiting",
            );
            assert.strictEqual(
              (yield* callResourceLease(threadOrphan, {
                action: "request",
                resource: "engine-orphan",
              })).result.status,
              "granted",
            );
          }).pipe(Effect.provide(layer1));

          // Simulate restart: dead holder's OS process exited; live holder's OS process is still alive!
          world.liveProcesses.delete(tokenDead);
          assert.isTrue(world.liveProcesses.has(tokenLive));

          // --- Server Epoch 2 (fresh server instance on the same SQLite DB) ---
          const layer2 = buildServerLayer({
            world,
            databasePath: dbPath,
            runtimeEpoch: "epoch-2",
          });
          yield* Effect.gen(function* () {
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;

            yield* boards.reconcileResourceLeases();
            let snap = yield* boards.snapshot(projectA);

            const liveRes = snap.hostResources?.find((r) => r.name === "engine-live");
            const deadRes = snap.hostResources?.find((r) => r.name === "engine-dead");
            const orphanRes = snap.hostResources?.find((r) => r.name === "engine-orphan");

            // 1. Live holder KEEPS its lease across restart.
            assert.strictEqual(liveRes?.holders.length, 1);
            assert.strictEqual(liveRes?.holders[0]?.itemId, liveItemId);
            assert.strictEqual(liveRes?.holders[0]?.state, "held");

            // 2. Dead holder's lease is RELEASED and waiter is granted immediately.
            assert.strictEqual(deadRes?.holders.length, 1);
            assert.strictEqual(deadRes?.holders[0]?.itemId, waiterItemId);
            assert.strictEqual(deadRes?.holders[0]?.state, "granted");
            assert.strictEqual(
              deadRes?.holders.some((h) => h.itemId === deadItemId),
              false,
            );

            // 3. Orphan holder (no process session) is RELEASED with no orphaned holder.
            assert.strictEqual(orphanRes?.holders.length, 0);
            assert.strictEqual(
              orphanRes?.holders.some((h) => h.itemId === orphanItemId),
              false,
            );

            // 4. Once the surviving live process later exits, its lease releases immediately.
            world.liveProcesses.delete(tokenLive);
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(
              snap.hostResources?.find((r) => r.name === "engine-live")?.holders.length,
              0,
            );
          }).pipe(Effect.provide(layer2));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "enforces host-wide FIFO leasing across two separate projects opting into the same resource",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                { name: VibeHostResourceName.make("gpu-slot"), capacity: NonNegativeInt.make(1) },
              ],
            });
            yield* boards.updateBoard({
              projectId: projectB,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                { name: VibeHostResourceName.make("gpu-slot"), capacity: NonNegativeInt.make(1) },
              ],
            });

            const itemA = yield* boards.createItem({
              projectId: projectA,
              title: "Project A render",
              description: "Uses GPU",
            });
            const itemB = yield* boards.createItem({
              projectId: projectB,
              title: "Project B bake",
              description: "Uses GPU",
            });

            yield* drainTimes(scheduler, 2);
            const snapA1 = yield* boards.snapshot(projectA);
            const snapB1 = yield* boards.snapshot(projectB);
            const threadA = snapA1.items.find((i) => i.itemId === itemA.itemId)!.workerThreadId!;
            const threadB = snapB1.items.find((i) => i.itemId === itemB.itemId)!.workerThreadId!;

            assert.strictEqual(
              (yield* callResourceLease(threadA, { action: "request", resource: "gpu-slot" }))
                .result.status,
              "granted",
            );
            const reqB = yield* callResourceLease(threadB, {
              action: "request",
              resource: "gpu-slot",
            });
            assert.strictEqual(reqB.result.status, "waiting");
            assert.strictEqual(reqB.result.position, 1);

            // Both boards see the same host-wide holder (Project A) and queue (Project B).
            const snapB2 = yield* boards.snapshot(projectB);
            assert.strictEqual(snapB2.hostResources?.[0]?.holders[0]?.itemId, itemA.itemId);
            assert.strictEqual(snapB2.hostResources?.[0]?.holders[0]?.projectId, projectA);
            assert.strictEqual(snapB2.hostResources?.[0]?.queue[0]?.itemId, itemB.itemId);
            assert.strictEqual(snapB2.hostResources?.[0]?.queue[0]?.projectId, projectB);

            // Worker status tool stays narrow (counts only, no cross-project item titles).
            const statusB = yield* callResourceLease(threadB, { action: "status" });
            assert.strictEqual(statusB.result.status, "ok");
            assert.strictEqual(statusB.result.resources?.[0]?.heldCount, 1);
            assert.strictEqual(statusB.result.resources?.[0]?.queueLength, 1);
            assert.strictEqual(statusB.result.resources?.[0]?.myState, "waiting");
            assert.strictEqual(statusB.result.resources?.[0]?.myPosition, 1);

            // Increasing host-wide capacity from 1 -> 2 across both boards promotes waiter B immediately.
            yield* boards.updateBoard({
              projectId: projectA,
              hostResources: [
                { name: VibeHostResourceName.make("gpu-slot"), capacity: NonNegativeInt.make(2) },
              ],
            });
            const afterIncrease = yield* boards.updateBoard({
              projectId: projectB,
              hostResources: [
                { name: VibeHostResourceName.make("gpu-slot"), capacity: NonNegativeInt.make(2) },
              ],
            });
            assert.strictEqual(afterIncrease.hostResources?.[0]?.capacity, 2);
            assert.strictEqual(afterIncrease.hostResources?.[0]?.holders.length, 2);
            assert.strictEqual(afterIncrease.hostResources?.[0]?.queue.length, 0);
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "waits for turn-1 wind-down before resuming a granted waiter and does not prematurely release on stale pre-wait snapshots",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                {
                  name: VibeHostResourceName.make("game-engine"),
                  capacity: NonNegativeInt.make(1),
                },
              ],
            });

            const item1 = yield* boards.createItem({
              projectId: projectA,
              title: "Initial holder",
              description: "Holds engine",
            });
            const item2 = yield* boards.createItem({
              projectId: projectA,
              title: "Waiter with turn-1 process",
              description: "Waits for engine",
            });
            const item3 = yield* boards.createItem({
              projectId: projectA,
              title: "Queued bystander",
              description: "Must not steal reserved slot",
            });

            yield* drainTimes(scheduler, 3);
            let snap = yield* boards.snapshot(projectA);
            const thread1 = snap.items.find((i) => i.itemId === item1.itemId)!.workerThreadId!;
            const thread2 = snap.items.find((i) => i.itemId === item2.itemId)!.workerThreadId!;

            // Item 2 has a live turn-1 process session with a populated snapshot in SQLite.
            yield* store.processes!.start(thread2, dirs.rootA);
            yield* store.processes!.finishLaunch(thread2);
            ownedCommand(
              { command: "worker-cli", args: [], shell: false },
              { SOLLA_THREAD_ID: thread2 },
            );
            const turn1Token = currentSession(thread2)!;
            world.liveProcesses.set(turn1Token, [
              { pid: 6101, group: 6101, session: 6101, started: "300", executable: "worker-cli" },
            ]);
            // Populate snapshot on turn1Token via sweep.
            yield* store.processes!.sweep;

            // Item 1 acquires lease; Item 2 requests and enters waiting-resource while turn 1 is still active.
            assert.strictEqual(
              (yield* callResourceLease(thread1, { action: "request", resource: "game-engine" }))
                .result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(thread2, { action: "request", resource: "game-engine" }))
                .result.status,
              "waiting",
            );

            // Item 1 releases lease and leaves its slot (returns to queue); item 2 is granted.
            yield* callResourceLease(thread1, { action: "release", resource: "game-engine" });
            yield* boards.moveItem({ itemId: item1.itemId, beforeItemId: null });
            // Pause auto-unpause side-effect if moveItem paused board (item1 went to end behind item3, so still running).
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(snap.board.status, "running");
            assert.strictEqual(
              snap.items.find((i) => i.itemId === item2.itemId)?.resourceWait?.state,
              "granted",
            );

            // While item 2's turn 1 is STILL running, drain must NOT resume item 2 yet!
            yield* scheduler.drain;
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(
              snap.items.find((i) => i.itemId === item2.itemId)?.status,
              "waiting-resource",
            );
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item2.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "granted");

            // Now turn 1 finishes and its CLI process exits, while `turn1Token.snapshot` in SQLite
            // is STILL stale (non-empty) before the next periodic sample.
            finishWorkerTurn(world, thread2);
            world.liveProcesses.delete(turn1Token);

            // Drain claims item 2 cleanly into working with processToken=null, processObserved=false.
            yield* scheduler.drain;
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(
              snap.items.find((i) => i.itemId === item2.itemId)?.status,
              "working",
            );
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item2.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "held");

            // Before turn 2 spawns a new CLI process, the 2s sweep observes live=[] on turn1Token.
            // Because processObserved was NOT falsely set from the stale turn-1 snapshot, item 2
            // MUST keep its lease!
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(snap.hostResources?.[0]?.holders.length, 1);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item2.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "held");
            assert.notStrictEqual(
              snap.items.find((i) => i.itemId === item3.itemId)?.status,
              "waiting-resource",
            );

            // Once turn 2 actually spawns a process, sweep observes it (`process_observed=1`),
            // and when turn 2's process later exits, the lease releases immediately.
            world.liveProcesses.set(turn1Token, [
              { pid: 6102, group: 6102, session: 6102, started: "301", executable: "editor" },
            ]);
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).hostResources?.[0]?.holders[0]?.itemId,
              item2.itemId,
            );

            world.liveProcesses.delete(turn1Token);
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).hostResources?.[0]?.holders.length,
              0,
            );
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "rebinds a held lease when the holder rotates its provider session via processRegistry.start(..., false)",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                {
                  name: VibeHostResourceName.make("game-engine"),
                  capacity: NonNegativeInt.make(1),
                },
              ],
            });

            const item1 = yield* boards.createItem({
              projectId: projectA,
              title: "Rotating holder",
              description: "Rotates provider session mid-run",
            });
            const item2 = yield* boards.createItem({
              projectId: projectA,
              title: "Next waiter",
              description: "Must wait until rotated job exits",
            });

            yield* drainTimes(scheduler, 2);
            let snap = yield* boards.snapshot(projectA);
            const thread1 = snap.items.find((i) => i.itemId === item1.itemId)!.workerThreadId!;
            const thread2 = snap.items.find((i) => i.itemId === item2.itemId)!.workerThreadId!;

            // Start session token1 and observe a live process.
            yield* store.processes!.start(thread1, dirs.rootA);
            yield* store.processes!.finishLaunch(thread1);
            ownedCommand(
              { command: "editor", args: [], shell: false },
              { SOLLA_THREAD_ID: thread1 },
            );
            const token1 = currentSession(thread1)!;
            world.liveProcesses.set(token1, [
              { pid: 6201, group: 6201, session: 6201, started: "400", executable: "editor" },
            ]);

            assert.strictEqual(
              (yield* callResourceLease(thread1, { action: "request", resource: "game-engine" }))
                .result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(thread2, { action: "request", resource: "game-engine" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, thread2);

            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();

            // Provider rotates session (reusesSession=false): marks token1 stopping=1, inserts token2.
            yield* store.processes!.start(thread1, dirs.rootA, Effect.succeed(false));
            yield* store.processes!.finishLaunch(thread1);
            ownedCommand(
              { command: "editor", args: [], shell: false },
              { SOLLA_THREAD_ID: thread1 },
            );
            const token2 = currentSession(thread1)!;
            assert.notStrictEqual(token2, token1);
            world.liveProcesses.set(token2, [
              { pid: 6202, group: 6202, session: 6202, started: "401", executable: "editor" },
            ]);

            // Old session token1 exits and settles on sweep; lease MUST rebind to token2!
            world.liveProcesses.delete(token1);
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();

            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(snap.hostResources?.[0]?.holders.length, 1);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item1.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "held");
            assert.strictEqual(snap.hostResources?.[0]?.queue[0]?.itemId, item2.itemId);

            // Sweep observes token2 live (`process_observed=1`), then token2 exits -> releases cleanly!
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).hostResources?.[0]?.holders[0]?.itemId,
              item1.itemId,
            );

            world.liveProcesses.delete(token2);
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();
            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item2.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "granted");
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "does not let paused or blocker-held boards starve host-wide resource capacity for other running projects",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                { name: VibeHostResourceName.make("gpu-slot"), capacity: NonNegativeInt.make(1) },
              ],
            });
            yield* boards.updateBoard({
              projectId: projectB,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                { name: VibeHostResourceName.make("gpu-slot"), capacity: NonNegativeInt.make(1) },
              ],
            });

            const itemA1 = yield* boards.createItem({
              projectId: projectA,
              title: "Project A holder",
              description: "Holds GPU",
            });
            const itemA2 = yield* boards.createItem({
              projectId: projectA,
              title: "Project A waiter",
              description: "Waits #1",
            });
            const itemA3 = yield* boards.createItem({
              projectId: projectA,
              title: "Project A slot filler",
              description: "Fills A's 2nd concurrency slot",
            });
            const itemB1 = yield* boards.createItem({
              projectId: projectB,
              title: "Project B waiter",
              description: "Waits #2 on running board",
            });

            // Start A1, A2 on Project A and B1 on Project B.
            yield* drainTimes(scheduler, 3);
            let snapA = yield* boards.snapshot(projectA);
            let snapB = yield* boards.snapshot(projectB);
            const threadA1 = snapA.items.find((i) => i.itemId === itemA1.itemId)!.workerThreadId!;
            const threadA2 = snapA.items.find((i) => i.itemId === itemA2.itemId)!.workerThreadId!;
            const threadB1 = snapB.items.find((i) => i.itemId === itemB1.itemId)!.workerThreadId!;

            // A1 holds; A2 waits (#1); B1 waits (#2).
            assert.strictEqual(
              (yield* callResourceLease(threadA1, { action: "request", resource: "gpu-slot" }))
                .result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(threadA2, { action: "request", resource: "gpu-slot" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, threadA2);
            assert.strictEqual(
              (yield* callResourceLease(threadB1, { action: "request", resource: "gpu-slot" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, threadB1);

            // Let A3 fill A's second concurrency slot so when A1 releases, A2 is granted but not yet claimed.
            yield* scheduler.drain;
            snapA = yield* boards.snapshot(projectA);
            assert.strictEqual(
              snapA.items.find((i) => i.itemId === itemA3.itemId)?.status,
              "working",
            );

            // A1 releases gpu-slot -> A2 (FIFO #1 on running board A) is granted while A's slots are 2/2.
            yield* callResourceLease(threadA1, { action: "release", resource: "gpu-slot" });
            snapA = yield* boards.snapshot(projectA);
            assert.strictEqual(snapA.hostResources?.[0]?.holders[0]?.itemId, itemA2.itemId);
            assert.strictEqual(snapA.hostResources?.[0]?.holders[0]?.state, "granted");

            // Project A is now an already paused board -> A2's granted reservation MUST demote back to waiting (keeping FIFO seq)
            // and running Project B's waiter B1 MUST be granted immediately instead of starving!
            yield* store.saveBoard({
              ...(yield* boards.ensureBoard(projectA)),
              status: "paused",
            });
            yield* boards.reconcileResourceLeases();
            snapB = yield* boards.snapshot(projectB);
            assert.strictEqual(snapB.hostResources?.[0]?.holders.length, 1);
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.itemId, itemB1.itemId);
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.state, "granted");
            assert.strictEqual(snapB.hostResources?.[0]?.queue[0]?.itemId, itemA2.itemId);

            // Project B claims B1 into working and holds the lease.
            yield* scheduler.drain;
            snapB = yield* boards.snapshot(projectB);
            assert.strictEqual(
              snapB.items.find((i) => i.itemId === itemB1.itemId)?.status,
              "working",
            );
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.itemId, itemB1.itemId);
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.state, "held");

            // Unpause Project A, then B1 releases -> A2 (still holding its FIFO position) is granted!
            yield* boards.updateBoard({ projectId: projectA, status: "running" });
            yield* callResourceLease(threadB1, { action: "release", resource: "gpu-slot" });
            snapA = yield* boards.snapshot(projectA);
            assert.strictEqual(snapA.hostResources?.[0]?.holders[0]?.itemId, itemA2.itemId);
            assert.strictEqual(snapA.hostResources?.[0]?.holders[0]?.state, "granted");

            // Also verify a priority blocker on Project A demotes A2 so another waiter isn't starved.
            const itemB2 = yield* boards.createItem({
              projectId: projectB,
              title: "Project B second waiter",
              description: "Waits behind A2",
            });
            yield* scheduler.drain;
            const threadB2 = (yield* boards.snapshot(projectB)).items.find(
              (i) => i.itemId === itemB2.itemId,
            )!.workerThreadId!;
            assert.strictEqual(
              (yield* callResourceLease(threadB2, { action: "request", resource: "gpu-slot" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, threadB2);

            // Make A3 a priority merge/deploy blocker on Project A (activationBlocker != null).
            const storedA3 = Option.getOrThrow(yield* store.getItem(itemA3.itemId));
            yield* store.saveItem({ ...storedA3, mergePriority: true });
            yield* boards.reconcileResourceLeases();

            snapB = yield* boards.snapshot(projectB);
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.itemId, itemB2.itemId);
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.state, "granted");
            assert.strictEqual(snapB.hostResources?.[0]?.queue[0]?.itemId, itemA2.itemId);
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "pauses a working holder and stops its tracked OS job before promoting the next waiter on owner revoke, and enforces board scope",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            // Only Project A configures "game-engine"; Project B does NOT.
            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                {
                  name: VibeHostResourceName.make("game-engine"),
                  capacity: NonNegativeInt.make(1),
                },
              ],
            });
            yield* boards.snapshot(projectB);

            const item1 = yield* boards.createItem({
              projectId: projectA,
              title: "Active exclusive holder",
              description: "Runs engine",
            });
            const item2 = yield* boards.createItem({
              projectId: projectA,
              title: "Queued resource waiter",
              description: "Must not start while old process is still running",
            });

            yield* drainTimes(scheduler, 2);
            let snap = yield* boards.snapshot(projectA);
            const thread1 = snap.items.find((i) => i.itemId === item1.itemId)!.workerThreadId!;
            const thread2 = snap.items.find((i) => i.itemId === item2.itemId)!.workerThreadId!;

            // Start a tracked OS process for item1 and mark it stubborn for the first stop check.
            yield* store.processes!.start(thread1, dirs.rootA);
            yield* store.processes!.finishLaunch(thread1);
            ownedCommand(
              { command: "editor", args: [], shell: false },
              { SOLLA_THREAD_ID: thread1 },
            );
            const token1 = currentSession(thread1)!;
            world.liveProcesses.set(token1, [
              { pid: 7001, group: 7001, session: 7001, started: "500", executable: "editor" },
            ]);
            world.stubbornTokens.add(token1);

            assert.strictEqual(
              (yield* callResourceLease(thread1, { action: "request", resource: "game-engine" }))
                .result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(thread2, { action: "request", resource: "game-engine" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, thread2);

            snap = yield* boards.snapshot(projectA);
            const lease1 = snap.hostResources?.[0]?.holders[0]!;
            assert.strictEqual(lease1.itemId, item1.itemId);

            // Scope check: Project B does not own the lease or configure "game-engine" -> rejected!
            const outOfScope = yield* Effect.result(
              boards.revokeResourceLease({ projectId: projectB, leaseId: lease1.leaseId }),
            );
            assert.strictEqual(outOfScope._tag, "Failure");

            // Owner revokes on Project A while token1 is still stubbornly alive:
            // 1. Holder item1 is paused to needs-you (stopped) and its worker thread is interrupted.
            // 2. processHost.stop is invoked for token1.
            // 3. Because token1 has NOT exited yet (settled=0), waiter item2 is NOT promoted yet!
            const whileStopping = yield* boards.revokeResourceLease({
              projectId: projectA,
              leaseId: lease1.leaseId,
            });
            const pausedItem1 = whileStopping.items.find((i) => i.itemId === item1.itemId)!;
            assert.strictEqual(pausedItem1.status, "needs-you");
            assert.strictEqual(pausedItem1.attention?.kind, "stopped");
            assert.isTrue(
              world.commands.some(
                (cmd) => cmd.type === "thread.turn.interrupt" && cmd.threadId === thread1,
              ),
            );
            assert.isTrue(world.stopCalls.includes(token1));
            assert.strictEqual(whileStopping.hostResources?.[0]?.holders[0]?.itemId, item1.itemId);
            assert.strictEqual(whileStopping.hostResources?.[0]?.queue[0]?.itemId, item2.itemId);

            // Once the stubborn OS process exits, sweep settles token1 and immediately promotes item2!
            world.stubbornTokens.delete(token1);
            world.liveProcesses.delete(token1);
            yield* store.processes!.sweep;
            yield* boards.reconcileResourceLeases();

            snap = yield* boards.snapshot(projectA);
            assert.strictEqual(snap.hostResources?.[0]?.holders.length, 1);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.itemId, item2.itemId);
            assert.strictEqual(snap.hostResources?.[0]?.holders[0]?.state, "granted");
            assert.strictEqual(snap.hostResources?.[0]?.queue.length, 0);
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "demotes granted leases on usage-limited boards and skips them until quota recovers so other running projects are not starved",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                { name: VibeHostResourceName.make("gpu-slot"), capacity: NonNegativeInt.make(1) },
              ],
            });
            yield* boards.updateBoard({
              projectId: projectB,
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [
                { name: VibeHostResourceName.make("gpu-slot"), capacity: NonNegativeInt.make(1) },
              ],
            });

            const itemA1 = yield* boards.createItem({
              projectId: projectA,
              title: "Project A initial holder",
              description: "Holds GPU",
            });
            const itemA2 = yield* boards.createItem({
              projectId: projectA,
              title: "Project A waiter",
              description: "Waits #1",
            });
            const itemA3 = yield* boards.createItem({
              projectId: projectA,
              title: "Project A usage-limited item",
              description: "Hits provider usage limit",
            });
            const itemB1 = yield* boards.createItem({
              projectId: projectB,
              title: "Project B running waiter",
              description: "Waits #2 on healthy board",
            });

            yield* drainTimes(scheduler, 3);
            let snapA = yield* boards.snapshot(projectA);
            let snapB = yield* boards.snapshot(projectB);
            const threadA1 = snapA.items.find((i) => i.itemId === itemA1.itemId)!.workerThreadId!;
            const threadA2 = snapA.items.find((i) => i.itemId === itemA2.itemId)!.workerThreadId!;
            const threadB1 = snapB.items.find((i) => i.itemId === itemB1.itemId)!.workerThreadId!;

            assert.strictEqual(
              (yield* callResourceLease(threadA1, { action: "request", resource: "gpu-slot" }))
                .result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(threadA2, { action: "request", resource: "gpu-slot" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, threadA2);
            assert.strictEqual(
              (yield* callResourceLease(threadB1, { action: "request", resource: "gpu-slot" }))
                .result.status,
              "waiting",
            );
            finishWorkerTurn(world, threadB1);

            // Fill Project A's 2nd slot with itemA3 so itemA2 stays granted (not yet claimed) on release.
            yield* scheduler.drain;
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === itemA3.itemId)
                ?.status,
              "working",
            );

            // A1 releases -> A2 is granted while Project A is healthy.
            yield* callResourceLease(threadA1, { action: "release", resource: "gpu-slot" });
            snapA = yield* boards.snapshot(projectA);
            assert.strictEqual(snapA.hostResources?.[0]?.holders[0]?.itemId, itemA2.itemId);
            assert.strictEqual(snapA.hostResources?.[0]?.holders[0]?.state, "granted");

            // Now itemA3 hits a Builder provider usage limit on Project A.
            const storedA3 = Option.getOrThrow(yield* store.getItem(itemA3.itemId));
            yield* store.saveItem({
              ...storedA3,
              status: "needs-you",
              attention: {
                kind: "usage-limit",
                message: "Builder paused on a usage limit. Switch models or retry later.",
                at: "2026-12-14T18:00:00.000Z",
              },
              updatedAt: "2026-12-14T18:00:00.000Z",
            });
            yield* boards.reconcileResourceLeases();

            // A2 MUST demote back to waiting (preserving FIFO seq) and running Project B's B1 MUST be granted!
            snapB = yield* boards.snapshot(projectB);
            assert.strictEqual(snapB.hostResources?.[0]?.holders.length, 1);
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.itemId, itemB1.itemId);
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.state, "granted");
            assert.strictEqual(snapB.hostResources?.[0]?.queue[0]?.itemId, itemA2.itemId);

            // Project B claims B1 into working.
            yield* scheduler.drain;
            snapB = yield* boards.snapshot(projectB);
            assert.strictEqual(
              snapB.items.find((i) => i.itemId === itemB1.itemId)?.status,
              "working",
            );
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.itemId, itemB1.itemId);
            assert.strictEqual(snapB.hostResources?.[0]?.holders[0]?.state, "held");

            // While Project A is STILL usage-limited, B1 releasing must NOT promote A2 into an unclaimable granted state.
            yield* callResourceLease(threadB1, { action: "release", resource: "gpu-slot" });
            snapA = yield* boards.snapshot(projectA);
            assert.strictEqual(snapA.hostResources?.[0]?.holders.length, 0);
            assert.strictEqual(snapA.hostResources?.[0]?.queue[0]?.itemId, itemA2.itemId);

            // Clearing the usage-limited item via retry immediately makes Project A claimable again and promotes A2!
            yield* boards.retryItem(itemA3.itemId, "front");
            snapA = yield* boards.snapshot(projectA);
            assert.strictEqual(snapA.hostResources?.[0]?.holders.length, 1);
            assert.strictEqual(snapA.hostResources?.[0]?.holders[0]?.itemId, itemA2.itemId);
            assert.strictEqual(snapA.hostResources?.[0]?.holders[0]?.state, "granted");
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "shares one device pool across projects, enforces pre-start FIFO contention while freeing worker slots for routine unreserved work, and releases on completion/cancellation",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-device-pool" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            // Configure custom resource "Unity Editor" (1 slot) and preset "CPU" (2 slots) once on Project A.
            // Because the pool is device-wide, Project B automatically sees and shares the exact same pool.
            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(1),
              hostResources: [
                {
                  name: VibeHostResourceName.make("Unity Editor"),
                  capacity: NonNegativeInt.make(1),
                  kind: "custom",
                  presetId: null,
                },
                {
                  name: VibeHostResourceName.make("CPU"),
                  capacity: NonNegativeInt.make(2),
                  kind: "preset",
                  presetId: "cpu",
                },
              ],
            });
            yield* boards.updateBoard({
              projectId: projectB,
              maxConcurrentAgents: NonNegativeInt.make(1),
            });

            const snapBInitial = yield* boards.snapshot(projectB);
            assert.deepEqual(
              (snapBInitial.board.hostResources ?? []).map((r) => r.name),
              ["CPU", "Unity Editor"],
            );

            // Project A creates a heavy item requiring Unity Editor.
            const heavyA = yield* boards.createItem({
              projectId: projectA,
              title: "Bake lighting in Unity",
              description: "Heavy Unity scene bake",
              requiredResources: [VibeHostResourceName.make("Unity Editor")],
            });

            // Project B creates a heavy item requiring BOTH CPU + Unity Editor (atomic multi-resource check)
            // AND a routine light item requiring no device resources.
            const heavyB = yield* boards.createItem({
              projectId: projectB,
              title: "Rebuild shaders in Unity",
              description: "Needs both CPU and Unity Editor",
              requiredResources: [
                VibeHostResourceName.make("CPU"),
                VibeHostResourceName.make("Unity Editor"),
              ],
            });
            const routineB = yield* boards.createItem({
              projectId: projectB,
              title: "Fix docs typo",
              description: "Light task without device reservation",
            });
            const routineB2 = yield* boards.createItem({
              projectId: projectB,
              title: "Update changelog wording",
              description: "Queued light task that should yield to granted heavyB",
            });

            // Drain scheduler:
            // 1. heavyA starts on Project A and reserves Unity Editor (1/1).
            // 2. heavyB contends on Unity Editor -> enters waiting-resource (FIFO #1), holds NO CPU slot
            //    (atomic multi-resource!), AND frees Project B's worker slot.
            // 3. routineB starts IMMEDIATELY on Project B without waiting or reserving any resource!
            yield* drainTimes(scheduler, 3);

            const snapA = yield* boards.snapshot(projectA);
            const snapB = yield* boards.snapshot(projectB);

            assert.strictEqual(
              snapA.items.find((i) => i.itemId === heavyA.itemId)?.status,
              "working",
            );
            assert.strictEqual(
              snapB.items.find((i) => i.itemId === heavyB.itemId)?.status,
              "waiting-resource",
            );
            assert.strictEqual(
              snapB.items.find((i) => i.itemId === routineB.itemId)?.status,
              "working",
            );

            const unityState = (snapB.hostResources ?? []).find((r) => r.name === "Unity Editor");
            const cpuState = (snapB.hostResources ?? []).find((r) => r.name === "CPU");
            assert.isDefined(unityState);
            assert.isDefined(cpuState);
            assert.strictEqual(unityState.holders.length, 1);
            assert.strictEqual(unityState.holders[0]?.projectId, projectA);
            assert.strictEqual(unityState.holders[0]?.projectName, "Acme Game");
            assert.strictEqual(unityState.queue.length, 1);
            assert.strictEqual(unityState.queue[0]?.projectId, projectB);
            assert.strictEqual(unityState.queue[0]?.projectName, "Acme Tools");
            // Atomic multi-resource guarantee: heavyB must NOT hold CPU while waiting on Unity Editor.
            assert.strictEqual(cpuState.holders.length, 0);

            // Releasing/cancelling heavyA (returning it to queue) frees Unity Editor and promotes heavyB!
            yield* boards.moveItem({ itemId: heavyA.itemId, beforeItemId: null });
            const snapAfterRelease = yield* boards.snapshot(projectB);
            const unityAfter = (snapAfterRelease.hostResources ?? []).find(
              (r) => r.name === "Unity Editor",
            );
            assert.isDefined(unityAfter);
            assert.strictEqual(unityAfter.holders.length, 1);
            assert.strictEqual(unityAfter.holders[0]?.itemId, heavyB.itemId);
            assert.strictEqual(unityAfter.holders[0]?.state, "granted");
            assert.strictEqual(unityAfter.queue.length, 0);

            // Once routineB finishes/returns to queue, Project B's worker slot opens and heavyB resumes holding BOTH resources!
            yield* boards.moveItem({ itemId: routineB.itemId, beforeItemId: null });
            yield* drainTimes(scheduler, 2);
            const snapFinalB = yield* boards.snapshot(projectB);
            assert.strictEqual(
              snapFinalB.items.find((i) => i.itemId === heavyB.itemId)?.status,
              "working",
            );
            assert.strictEqual(
              snapFinalB.items.find((i) => i.itemId === routineB2.itemId)?.status,
              "queued",
            );
            assert.strictEqual(
              snapFinalB.hostResources?.find((r) => r.name === "Unity Editor")?.holders[0]?.itemId,
              heavyB.itemId,
            );
            assert.strictEqual(
              snapFinalB.hostResources?.find((r) => r.name === "CPU")?.holders[0]?.itemId,
              heavyB.itemId,
            );

            // Cancelling heavyB (returning it to queue) and deleting it releases BOTH device resources cleanly.
            yield* boards.moveItem({ itemId: heavyB.itemId, beforeItemId: null });
            const snapClean = yield* boards.snapshot(projectB);
            assert.strictEqual(
              snapClean.hostResources?.find((r) => r.name === "Unity Editor")?.holders.length,
              0,
            );
            assert.strictEqual(
              snapClean.hostResources?.find((r) => r.name === "CPU")?.holders.length,
              0,
            );
            yield* boards.deleteItem(heavyB.itemId);
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect("keeps resource pools completely independent across separate execution devices", () =>
    Effect.gen(function* () {
      const dirs1 = makeTempDirs();
      const dirs2 = makeTempDirs();
      try {
        const worldDevice1 = makeWorld(dirs1.rootA, dirs1.rootB);
        const worldDevice2 = makeWorld(dirs2.rootA, dirs2.rootB);
        const device1Layer = buildServerLayer({ world: worldDevice1, runtimeEpoch: "device-1" });
        const device2Layer = buildServerLayer({ world: worldDevice2, runtimeEpoch: "device-2" });

        // Device 1 holds Unity Editor (1/1).
        const device1HolderStatus = yield* Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(1),
            hostResources: [
              { name: VibeHostResourceName.make("Unity Editor"), capacity: NonNegativeInt.make(1) },
            ],
          });
          const item = yield* boards.createItem({
            projectId: projectA,
            title: "Device 1 Unity bake",
            description: "Holds Device 1 Unity Editor",
            requiredResources: [VibeHostResourceName.make("Unity Editor")],
          });
          yield* drainTimes(scheduler, 2);
          return (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === item.itemId)
            ?.status;
        }).pipe(Effect.provide(device1Layer));

        // Device 2 has its own independent Unity Editor pool and immediately runs without contention!
        const device2HolderStatus = yield* Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({
            projectId: projectB,
            maxConcurrentAgents: NonNegativeInt.make(1),
            hostResources: [
              { name: VibeHostResourceName.make("Unity Editor"), capacity: NonNegativeInt.make(1) },
            ],
          });
          const item = yield* boards.createItem({
            projectId: projectB,
            title: "Device 2 Unity bake",
            description: "Holds Device 2 Unity Editor independently",
            requiredResources: [VibeHostResourceName.make("Unity Editor")],
          });
          yield* drainTimes(scheduler, 2);
          return (yield* boards.snapshot(projectB)).items.find((i) => i.itemId === item.itemId)
            ?.status;
        }).pipe(Effect.provide(device2Layer));

        assert.strictEqual(device1HolderStatus, "working");
        assert.strictEqual(device2HolderStatus, "working");
      } finally {
        dirs1.cleanup();
        dirs2.cleanup();
      }
    }),
  );

  it.effect(
    "distinguishes saved reservations from on-demand runtime leases, releases stale ended-turn on-demand holds on refresh, and reconciles live leases when saved reservations are turned off",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-reconcile-1" });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;

            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(4),
              hostResources: [
                {
                  name: VibeHostResourceName.make("CPU"),
                  capacity: NonNegativeInt.make(1),
                  kind: "preset",
                  presetId: "cpu",
                },
                {
                  name: VibeHostResourceName.make("Memory"),
                  capacity: NonNegativeInt.make(1),
                  kind: "preset",
                  presetId: "memory",
                },
              ],
            });

            // 1. Reproduce with reservations OFF: routine task starts with zero leases.
            const routine = yield* boards.createItem({
              projectId: projectA,
              title: "City Flight · Diagnose intermittent pan reversals and walk spikes",
              description: "Routine task with all heavy device resource options off.",
            });
            yield* drainTimes(scheduler, 2);
            const snapStart = yield* boards.snapshot(projectA);
            const routineRunning = snapStart.items.find((i) => i.itemId === routine.itemId)!;
            assert.strictEqual(routineRunning.status, "working");
            assert.deepStrictEqual(routineRunning.requiredResources ?? [], []);
            assert.strictEqual(
              snapStart.hostResources?.find((r) => r.name === "CPU")?.holders.length,
              0,
            );

            // 2. Worker acquires CPU and Memory on-demand via vibe_resource_lease.
            const routineThread = routineRunning.workerThreadId!;
            const grantCpu = (yield* callResourceLease(routineThread, {
              action: "request",
              resource: "CPU",
            })).result;
            assert.strictEqual(grantCpu.status, "granted");
            const grantMem = (yield* callResourceLease(routineThread, {
              action: "request",
              resource: "Memory",
            })).result;
            assert.strictEqual(grantMem.status, "granted");

            // A second task with explicit saved CPU reservation waits at #1.
            const waiter = yield* boards.createItem({
              projectId: projectA,
              title: "City Flight · Restore the dark character preview",
              description: "Explicitly reserves CPU.",
              requiredResources: [VibeHostResourceName.make("CPU")],
            });
            yield* drainTimes(scheduler, 2);

            const snapOnDemand = yield* boards.snapshot(projectA);
            const cpuOnDemand = (snapOnDemand.hostResources ?? []).find((r) => r.name === "CPU")!;
            const memOnDemand = (snapOnDemand.hostResources ?? []).find(
              (r) => r.name === "Memory",
            )!;
            assert.strictEqual(cpuOnDemand.holders.length, 1);
            assert.strictEqual(cpuOnDemand.holders[0]?.itemId, routine.itemId);
            assert.strictEqual(cpuOnDemand.holders[0]?.origin, "on-demand");
            assert.strictEqual(memOnDemand.holders.length, 1);
            assert.strictEqual(memOnDemand.holders[0]?.origin, "on-demand");
            assert.strictEqual(cpuOnDemand.queue.length, 1);
            assert.strictEqual(cpuOnDemand.queue[0]?.itemId, waiter.itemId);
            assert.strictEqual(cpuOnDemand.queue[0]?.origin, "reserved");
            // Saved setting on routine stays empty while live leases clearly carry origin='on-demand'.
            assert.deepStrictEqual(
              snapOnDemand.items.find((i) => i.itemId === routine.itemId)?.requiredResources ?? [],
              [],
            );

            // 3. Simulate worker turn completing without releasing its unattached on-demand leases.
            // Refreshing the snapshot reconciles and releases the stale holds so waiter advances.
            const routineShell = world.shells.get(routineThread)!;
            world.shells.set(routineThread, {
              ...routineShell,
              session: routineShell.session
                ? {
                    ...routineShell.session,
                    status: "ready",
                    activeTurnId: null,
                    updatedAt: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
                  }
                : null,
              latestTurn: {
                turnId: "turn-done-1" as never,
                state: "completed",
                requestedAt: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
                startedAt: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
                completedAt: IsoDateTime.make("2099-01-01T00:00:01.000Z"),
                assistantMessageId: null,
              },
            });

            const snapAfterRefresh = yield* boards.snapshot(projectA);
            const cpuAfterRefresh = (snapAfterRefresh.hostResources ?? []).find(
              (r) => r.name === "CPU",
            )!;
            const memAfterRefresh = (snapAfterRefresh.hostResources ?? []).find(
              (r) => r.name === "Memory",
            )!;
            assert.strictEqual(memAfterRefresh.holders.length, 0);
            assert.strictEqual(cpuAfterRefresh.holders.length, 1);
            assert.strictEqual(cpuAfterRefresh.holders[0]?.itemId, waiter.itemId);
            assert.strictEqual(cpuAfterRefresh.holders[0]?.origin, "reserved");
            assert.strictEqual(cpuAfterRefresh.queue.length, 0);

            yield* drainTimes(scheduler, 2);
            const snapWaiterRunning = yield* boards.snapshot(projectA);
            assert.strictEqual(
              snapWaiterRunning.items.find((i) => i.itemId === waiter.itemId)?.status,
              "working",
            );

            // 4. Create a second explicit CPU waiter, then turn OFF saved reservations on the holder via updateItem.
            const waiter2 = yield* boards.createItem({
              projectId: projectA,
              title: "City Flight · Rebuild first-person hand acting",
              description: "Waits on CPU until holder drops its reservation.",
              requiredResources: [VibeHostResourceName.make("CPU")],
            });
            yield* drainTimes(scheduler, 2);
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === waiter2.itemId)
                ?.status,
              "waiting-resource",
            );

            // Owner unchecks CPU on `waiter` -> reserved CPU lease releases immediately and `waiter2` advances.
            yield* boards.updateItem({
              itemId: waiter.itemId,
              requiredResources: [],
            });
            const snapAfterToggleOff = yield* boards.snapshot(projectA);
            const cpuAfterToggleOff = (snapAfterToggleOff.hostResources ?? []).find(
              (r) => r.name === "CPU",
            )!;
            assert.strictEqual(cpuAfterToggleOff.holders.length, 1);
            assert.strictEqual(cpuAfterToggleOff.holders[0]?.itemId, waiter2.itemId);
            assert.strictEqual(cpuAfterToggleOff.holders[0]?.origin, "reserved");
            assert.strictEqual(cpuAfterToggleOff.queue.length, 0);

            yield* drainTimes(scheduler, 2);
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === waiter2.itemId)
                ?.status,
              "working",
            );

            // 5. Turning OFF saved reservations on a waiting-resource item clears its wait and returns it to queued.
            const waiter3 = yield* boards.createItem({
              projectId: projectA,
              title: "City Flight · Queue wait clear test",
              description: "Starts waiting on CPU then has reservations disabled.",
              requiredResources: [VibeHostResourceName.make("CPU")],
            });
            yield* drainTimes(scheduler, 2);
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === waiter3.itemId)
                ?.status,
              "waiting-resource",
            );

            yield* boards.updateItem({
              itemId: waiter3.itemId,
              requiredResources: [],
            });
            const snapWaitCleared = yield* boards.snapshot(projectA);
            assert.strictEqual(
              snapWaitCleared.items.find((i) => i.itemId === waiter3.itemId)?.status,
              "queued",
            );
            assert.strictEqual((yield* store.listItemResourceLeases(waiter3.itemId)).length, 0);
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "enforces 90% percentage budgets across projects (50+50 separate, 10+30+50 concurrent), simultaneous mixed-mode admission, priority tie-breaking, and legacy/missing-hardware handling",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        setCachedVibeDeviceHardwareForTest({
          cpuModel: null,
          cpuCores: null,
          memoryGiB: null,
          gpuSummary: null,
          platform: "darwin",
          arch: "arm64",
          unavailableReason: "Host probe unavailable in test.",
        });
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-pct-1" });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            // Default CPU/GPU/Memory to percentage (90% cap) while keeping discrete count mode for Unity Editor.
            yield* boards.updateBoard({
              projectId: projectA,
              status: "running",
              maxConcurrentAgents: NonNegativeInt.make(4),
              hostResources: [
                {
                  name: VibeHostResourceName.make("GPU"),
                  mode: "percentage",
                  capacity: NonNegativeInt.make(90),
                  kind: "preset",
                  presetId: "gpu",
                },
                {
                  name: VibeHostResourceName.make("Unity Editor"),
                  mode: "count",
                  capacity: NonNegativeInt.make(1),
                  kind: "custom",
                  presetId: null,
                },
              ],
            });
            yield* boards.updateBoard({
              projectId: projectB,
              status: "running",
              maxConcurrentAgents: NonNegativeInt.make(4),
            });

            // Snapshot exposes unavailable hardware reason explicitly.
            const initialSnap = yield* boards.snapshot(projectA);
            assert.strictEqual(
              initialSnap.deviceHardware?.unavailableReason,
              "Host probe unavailable in test.",
            );

            // 1) Two 50% requests across projects must run separately (50 + 50 = 100 > 90).
            const halfA = yield* boards.createItem({
              projectId: projectA,
              title: "Heavy shader pass A",
              description: "Needs 50% GPU.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(50),
                  unit: "percent",
                },
              ],
            });
            const halfB = yield* boards.createItem({
              projectId: projectB,
              title: "Heavy shader pass B",
              description: "Also needs 50% GPU on same device.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(50),
                  unit: "percent",
                },
              ],
            });
            yield* drainTimes(scheduler, 3);
            const snapHalf = yield* boards.snapshot(projectA);
            const snapHalfB = yield* boards.snapshot(projectB);
            assert.strictEqual(
              snapHalf.items.find((i) => i.itemId === halfA.itemId)?.status,
              "working",
            );
            assert.strictEqual(
              snapHalfB.items.find((i) => i.itemId === halfB.itemId)?.status,
              "waiting-resource",
            );
            const gpuHalfState = (snapHalf.hostResources ?? []).find((r) => r.name === "GPU")!;
            assert.strictEqual(gpuHalfState.mode, "percentage");
            assert.strictEqual(gpuHalfState.capacity, 90);
            assert.strictEqual(gpuHalfState.used, 50);
            assert.strictEqual(gpuHalfState.overBudget, false);

            const cancelAndRemove = (itemId: import("@t3tools/contracts").VibeItemId) =>
              Effect.gen(function* () {
                const latest =
                  (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === itemId) ??
                  (yield* boards.snapshot(projectB)).items.find((i) => i.itemId === itemId);
                if (latest && latest.status !== "queued") {
                  yield* boards.moveItem({
                    itemId,
                    beforeItemId: null,
                    pauseAutoDequeue: false,
                  });
                }
                yield* boards.deleteItem(itemId);
                if (latest) {
                  yield* boards.updateBoard({ projectId: latest.projectId, status: "running" });
                }
              });

            // 2) Cancel halfB and verify 10% + 30% + 50% run concurrently (= 90% <= 90%).
            yield* cancelAndRemove(halfB.itemId);
            const pct30 = yield* boards.createItem({
              projectId: projectB,
              title: "Medium bake 30%",
              description: "30% GPU.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(30),
                  unit: "percent",
                },
              ],
            });
            const pct10 = yield* boards.createItem({
              projectId: projectA,
              title: "Light check 10%",
              description: "10% GPU.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(10),
                  unit: "percent",
                },
              ],
            });
            yield* drainTimes(scheduler, 4);
            const snapFull90 = yield* boards.snapshot(projectA);
            const snapFull90B = yield* boards.snapshot(projectB);
            assert.strictEqual(
              snapFull90.items.find((i) => i.itemId === halfA.itemId)?.status,
              "working",
            );
            assert.strictEqual(
              snapFull90B.items.find((i) => i.itemId === pct30.itemId)?.status,
              "working",
            );
            assert.strictEqual(
              snapFull90.items.find((i) => i.itemId === pct10.itemId)?.status,
              "working",
            );
            const gpu90 = (snapFull90.hostResources ?? []).find((r) => r.name === "GPU")!;
            assert.strictEqual(gpu90.used, 90);
            assert.strictEqual(gpu90.excess, 0);
            assert.strictEqual(gpu90.overBudget, false);

            // 3) Simultaneous multi-resource atomic admission:
            // Cancel pct30 + pct10 (GPU used = 50%, 40% free; Unity Editor 0/1 free).
            // Occupy Unity Editor with a 1-slot job. Then queue a job needing BOTH GPU 30% + Unity Editor 1 slot.
            // It must wait WITHOUT holding GPU 30%, so another GPU 30% job can still run.
            yield* cancelAndRemove(pct30.itemId);
            yield* cancelAndRemove(pct10.itemId);
            const unityOnly = yield* boards.createItem({
              projectId: projectA,
              title: "Unity scene lock",
              description: "Holds discrete Unity Editor count slot.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("Unity Editor"),
                  amount: NonNegativeInt.make(1),
                  unit: "count",
                },
              ],
            });
            yield* drainTimes(scheduler, 2);
            const bothJob = yield* boards.createItem({
              projectId: projectB,
              title: "Atomic GPU + Unity job",
              description: "Needs GPU 30% and Unity Editor 1 slot together.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(30),
                  unit: "percent",
                },
                {
                  resource: VibeHostResourceName.make("Unity Editor"),
                  amount: NonNegativeInt.make(1),
                  unit: "count",
                },
              ],
            });
            yield* drainTimes(scheduler, 2);
            assert.strictEqual(
              (yield* boards.snapshot(projectB)).items.find((i) => i.itemId === bothJob.itemId)
                ?.status,
              "waiting-resource",
            );
            // GPU should still be at 50% (NOT 80%), proving atomic all-or-nothing admission.
            assert.strictEqual(
              ((yield* boards.snapshot(projectA)).hostResources ?? []).find((r) => r.name === "GPU")
                ?.used,
              50,
            );
            // Release Unity -> now bothJob fits on GPU (50+30=80) AND Unity (0+1=1) and starts immediately.
            yield* cancelAndRemove(unityOnly.itemId);
            yield* drainTimes(scheduler, 3);
            assert.strictEqual(
              (yield* boards.snapshot(projectB)).items.find((i) => i.itemId === bothJob.itemId)
                ?.status,
              "working",
            );

            // 4) Priority ordering (blocker > high > medium > low) with stable FIFO tie order.
            // Currently GPU is at 80% (halfA 50% + bothJob 30%). Queue low, medium1, medium2, high, blocker (each 50%).
            const lowItem = yield* boards.createItem({
              projectId: projectB,
              title: "Low priority GPU",
              description: "Low",
              priority: "low",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(50),
                  unit: "percent",
                },
              ],
            });
            const med1 = yield* boards.createItem({
              projectId: projectB,
              title: "Medium 1 GPU",
              description: "Med 1",
              priority: "medium",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(50),
                  unit: "percent",
                },
              ],
            });
            const med2 = yield* boards.createItem({
              projectId: projectB,
              title: "Medium 2 GPU",
              description: "Med 2",
              priority: "medium",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(50),
                  unit: "percent",
                },
              ],
            });
            const highItem = yield* boards.createItem({
              projectId: projectB,
              title: "High priority GPU",
              description: "High",
              priority: "high",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(50),
                  unit: "percent",
                },
              ],
            });
            const blockerItem = yield* boards.createItem({
              projectId: projectB,
              title: "Blocker priority GPU",
              description: "Blocker",
              priority: "blocker",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(50),
                  unit: "percent",
                },
              ],
            });
            yield* drainTimes(scheduler, 6);
            const gpuQueueSnap = ((yield* boards.snapshot(projectB)).hostResources ?? []).find(
              (r) => r.name === "GPU",
            )!;
            assert.deepStrictEqual(
              gpuQueueSnap.queue.map((q) => q.itemId),
              [blockerItem.itemId, highItem.itemId, med1.itemId, med2.itemId, lowItem.itemId],
            );

            // Free both active GPU holders -> blocker wins immediately, high/med1/med2/low remain in priority order.
            yield* cancelAndRemove(halfA.itemId);
            yield* cancelAndRemove(bothJob.itemId);
            yield* drainTimes(scheduler, 3);
            assert.strictEqual(
              (yield* boards.snapshot(projectB)).items.find((i) => i.itemId === blockerItem.itemId)
                ?.status,
              "working",
            );

            // 5) Legacy string ticket resolves cleanly with explicit legacyFallback marker.
            const legacyTicket = yield* boards.createItem({
              projectId: projectA,
              title: "Legacy GPU ticket",
              description: "Created with legacy string resource name.",
              requiredResources: [VibeHostResourceName.make("GPU")],
            });
            assert.strictEqual(legacyTicket.requiredResources?.[0]?.resource, "GPU");
            assert.strictEqual(legacyTicket.requiredResources?.[0]?.unit, "percent");
            assert.strictEqual(legacyTicket.requiredResources?.[0]?.legacyFallback, true);
          }).pipe(Effect.provide(layer));
        } finally {
          setCachedVibeDeviceHardwareForTest(null);
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "lets assigned Builder and Reviewer revise estimates live, recalculating admission immediately, displaying over-budget excess, and blocking conflicting starts until capacity returns",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-live-revise" });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;

            yield* boards.updateBoard({
              projectId: projectA,
              status: "running",
              maxConcurrentAgents: NonNegativeInt.make(4),
              hostResources: [
                {
                  name: VibeHostResourceName.make("GPU"),
                  mode: "percentage",
                  capacity: NonNegativeInt.make(90),
                  kind: "preset",
                  presetId: "gpu",
                },
              ],
            });

            // Start two running items at 50% + 30% = 80%, plus a waiting 30% item.
            const itemA = yield* boards.createItem({
              projectId: projectA,
              title: "Builder live revise A",
              description: "Starts at 50% GPU.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(50),
                  unit: "percent",
                },
              ],
            });
            const itemB = yield* boards.createItem({
              projectId: projectA,
              title: "Builder live revise B",
              description: "Starts at 30% GPU.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(30),
                  unit: "percent",
                },
              ],
            });
            const waiter = yield* boards.createItem({
              projectId: projectA,
              title: "Waiting 30% item",
              description: "Waits for 30% GPU.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(30),
                  unit: "percent",
                },
              ],
            });
            yield* drainTimes(scheduler, 4);
            const runningA = (yield* boards.snapshot(projectA)).items.find(
              (i) => i.itemId === itemA.itemId,
            )!;
            const runningB = (yield* boards.snapshot(projectA)).items.find(
              (i) => i.itemId === itemB.itemId,
            )!;
            assert.strictEqual(runningA.status, "working");
            assert.strictEqual(runningB.status, "working");
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === waiter.itemId)
                ?.status,
              "waiting-resource",
            );

            // 1) Assigned Builder on itemA raises its estimate live from 50% -> 75% via vibe_resource_lease.
            // Total running becomes 75% + 30% = 105% (> 90% cap -> overBudget=true, excess=15).
            const raiseResult = yield* callResourceLease(runningA.workerThreadId!, {
              action: "revise",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(75),
                  unit: "percent",
                },
              ],
            });
            assert.strictEqual(raiseResult.result.status, "updated");
            const overSnap = yield* boards.snapshot(projectA);
            const gpuOver = (overSnap.hostResources ?? []).find((r) => r.name === "GPU")!;
            assert.strictEqual(gpuOver.used, 105);
            assert.strictEqual(gpuOver.excess, 15);
            assert.strictEqual(gpuOver.overBudget, true);

            // A tiny 5% GPU request must still be BLOCKED while over budget!
            const tinyConflict = yield* boards.createItem({
              projectId: projectA,
              title: "Tiny 5% GPU task",
              description: "Blocked while GPU is over budget.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(5),
                  unit: "percent",
                },
              ],
            });
            yield* drainTimes(scheduler, 2);
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === tinyConflict.itemId)
                ?.status,
              "waiting-resource",
            );

            // 2) Assigned Builder on itemA lowers its estimate live from 75% -> 20% (total 20+30=50%).
            // Both waiter (30% -> 80%) and tinyConflict (5% -> 85%) fit and get promoted immediately!
            const lowerResult = yield* callResourceLease(runningA.workerThreadId!, {
              action: "revise",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(20),
                  unit: "percent",
                },
              ],
            });
            assert.strictEqual(lowerResult.result.status, "updated");
            const afterLower = yield* boards.snapshot(projectA);
            const gpuAfterLower = (afterLower.hostResources ?? []).find((r) => r.name === "GPU")!;
            assert.strictEqual(gpuAfterLower.overBudget, false);
            assert.strictEqual(gpuAfterLower.excess, 0);
            assert.strictEqual(gpuAfterLower.used, 85);
            yield* drainTimes(scheduler, 3);
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === waiter.itemId)
                ?.status,
              "working",
            );
            assert.strictEqual(
              (yield* boards.snapshot(projectA)).items.find((i) => i.itemId === tinyConflict.itemId)
                ?.status,
              "working",
            );

            // 3) Assigned Reviewer can also revise estimates live on the item they are reviewing.
            const reviewerThreadId = ThreadId.make(`vibe-review:${itemA.itemId}:run-1`);
            const reviewId = "rev-live-1" as never;
            const latestA = Option.getOrThrow(yield* store.getItem(itemA.itemId));
            yield* store.saveItem({
              ...latestA,
              status: "reviewing",
              activeReviewId: reviewId,
            });
            yield* store.insertReview({
              reviewId,
              itemId: itemA.itemId,
              round: NonNegativeInt.make(1),
              status: "running",
              reviewerThreadId,
              promptMessageId: "vibe:review:rev-live-1" as never,
              promptDispatchedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
              promptAttempts: NonNegativeInt.make(0),
              nudgedAt: null,
              grades: [],
              targetGrade: "A+",
              summary: null,
              reviewedCommit: null,
              workspaceFingerprint: null,
              createdAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
              completedAt: null,
            });
            const reviewerRevise = yield* callResourceLease(reviewerThreadId, {
              action: "revise",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(40),
                  unit: "percent",
                },
              ],
            });
            assert.strictEqual(reviewerRevise.result.status, "updated");
            const afterReviewerRevise = yield* boards.snapshot(projectA);
            assert.strictEqual(
              afterReviewerRevise.items.find((i) => i.itemId === itemA.itemId)
                ?.requiredResources?.[0]?.amount,
              40,
            );
            // Total is now 40 + 30 + 30 + 5 = 105% (over budget by +15%).
            const gpuAfterReviewer = (afterReviewerRevise.hostResources ?? []).find(
              (r) => r.name === "GPU",
            )!;
            assert.strictEqual(gpuAfterReviewer.used, 105);
            assert.strictEqual(gpuAfterReviewer.excess, 15);
            assert.strictEqual(gpuAfterReviewer.overBudget, true);

            // 4) Authorization tightening:
            //    a) Builder cannot revise while item is in "reviewing" or "done".
            const builderWhileReviewing = yield* Effect.exit(
              callResourceLease(runningA.workerThreadId!, {
                action: "revise",
                requiredResources: [
                  {
                    resource: VibeHostResourceName.make("GPU"),
                    amount: NonNegativeInt.make(25),
                    unit: "percent",
                  },
                ],
              }),
            );
            assert.strictEqual(builderWhileReviewing._tag, "Failure");

            //    b) Closed review thread cannot revise even if item is still "reviewing".
            yield* store.saveReview({
              reviewId,
              itemId: itemA.itemId,
              round: NonNegativeInt.make(1),
              status: "passed",
              reviewerThreadId,
              promptMessageId: "vibe:review:rev-live-1" as never,
              promptDispatchedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
              promptAttempts: NonNegativeInt.make(0),
              nudgedAt: null,
              grades: [],
              targetGrade: "A+",
              summary: "Passed",
              reviewedCommit: null,
              workspaceFingerprint: null,
              createdAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
              completedAt: IsoDateTime.make("2026-12-19T12:05:00.000Z"),
            });
            const closedReviewerRevise = yield* Effect.exit(
              callResourceLease(reviewerThreadId, {
                action: "revise",
                requiredResources: [
                  {
                    resource: VibeHostResourceName.make("GPU"),
                    amount: NonNegativeInt.make(15),
                    unit: "percent",
                  },
                ],
              }),
            );
            assert.strictEqual(closedReviewerRevise._tag, "Failure");

            //    c) Reviewer thread cannot revise once item is "done" (even via thread ID pattern).
            const doneA = Option.getOrThrow(yield* store.getItem(itemA.itemId));
            yield* store.saveItem({
              ...doneA,
              status: "done",
              activeReviewId: null,
            });
            const doneReviewerRevise = yield* Effect.exit(
              callResourceLease(ThreadId.make(`vibe-review:${itemA.itemId}:run-99`), {
                action: "revise",
                requiredResources: [
                  {
                    resource: VibeHostResourceName.make("GPU"),
                    amount: NonNegativeInt.make(10),
                    unit: "percent",
                  },
                ],
              }),
            );
            assert.strictEqual(doneReviewerRevise._tag, "Failure");
            const doneBuilderRevise = yield* Effect.exit(
              callResourceLease(runningA.workerThreadId!, {
                action: "revise",
                requiredResources: [
                  {
                    resource: VibeHostResourceName.make("GPU"),
                    amount: NonNegativeInt.make(10),
                    unit: "percent",
                  },
                ],
              }),
            );
            assert.strictEqual(doneBuilderRevise._tag, "Failure");
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "reports priority-ordered wait positions directly from requestResourceLease for both new and existing waiters",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-wait-pos" });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId: projectA,
              status: "running",
              maxConcurrentAgents: NonNegativeInt.make(4),
              hostResources: [
                {
                  name: VibeHostResourceName.make("GPU"),
                  mode: "percentage",
                  capacity: NonNegativeInt.make(90),
                  kind: "preset",
                  presetId: "gpu",
                },
              ],
            });

            // Holder consumes 70% GPU on demand; two other active workers request 50% GPU on demand.
            const holderItem = yield* boards.createItem({
              projectId: projectA,
              title: "GPU holder",
              description: "Holds 70% GPU",
              priority: "medium",
            });
            const lowItem = yield* boards.createItem({
              projectId: projectA,
              title: "Low waiter",
              description: "Requests 50% GPU first",
              priority: "low",
            });
            const blockerItem = yield* boards.createItem({
              projectId: projectA,
              title: "Blocker waiter",
              description: "Requests 50% GPU second but has higher priority",
              priority: "blocker",
            });
            yield* drainTimes(scheduler, 3);
            const snap = yield* boards.snapshot(projectA);
            const holderThread = snap.items.find(
              (i) => i.itemId === holderItem.itemId,
            )!.workerThreadId!;
            const lowThread = snap.items.find((i) => i.itemId === lowItem.itemId)!.workerThreadId!;
            const blockerThread = snap.items.find(
              (i) => i.itemId === blockerItem.itemId,
            )!.workerThreadId!;

            const held = yield* callResourceLease(holderThread, {
              action: "request",
              resource: "GPU",
              amount: 70,
              unit: "percent",
            });
            assert.strictEqual(held.result.status, "granted");

            // Low-priority item queues first -> position 1.
            const lowWait = yield* callResourceLease(lowThread, {
              action: "request",
              resource: "GPU",
              amount: 50,
              unit: "percent",
            });
            assert.strictEqual(lowWait.result.status, "waiting");
            assert.strictEqual(lowWait.result.position, 1);

            // Blocker-priority item queues second -> immediately receives priority position 1!
            const blockerWait = yield* callResourceLease(blockerThread, {
              action: "request",
              resource: "GPU",
              amount: 50,
              unit: "percent",
            });
            assert.strictEqual(blockerWait.result.status, "waiting");
            assert.strictEqual(blockerWait.result.position, 1);

            // Re-checking low-priority waiter's existing waiting lease reports updated priority position 2.
            const lowWaitAgain = yield* callResourceLease(lowThread, {
              action: "request",
              resource: "GPU",
              amount: 50,
              unit: "percent",
            });
            assert.strictEqual(lowWaitAgain.result.status, "waiting");
            assert.strictEqual(lowWaitAgain.result.position, 2);
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "executes Migration 159 cleanly from pre-159 schema and persists percentage-mode configs and estimates across restart",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        const dbPath = NodePath.join(dirs.rootA, "migration159.sqlite");
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const legacyItemId = "item-pre-159" as import("@t3tools/contracts").VibeItemId;
          const legacyThreadId = ThreadId.make(`vibe-item:${legacyItemId}:run-1`);
          const nowIso = "2026-12-19T12:00:00.000Z";

          // 1) Boot on real pre-159 schema (Migration 158) and seed authentic pre-159 rows
          //    before `mode`, `amount`, and `unit` columns exist.
          const layer1 = buildServerLayer({
            world,
            databasePath: dbPath,
            runtimeEpoch: "epoch-mig-1",
          });
          yield* Effect.gen(function* () {
            yield* runMigrations({ toMigrationInclusive: 158 });
            const sql = yield* SqlClient.SqlClient;

            const deviceCols = yield* sql<{ readonly name: string }>`
              PRAGMA table_info(vibe_device_resources)
            `;
            assert.isFalse(deviceCols.some((col) => col.name === "mode"));
            const leaseCols = yield* sql<{ readonly name: string }>`
              PRAGMA table_info(vibe_resource_leases)
            `;
            assert.isFalse(leaseCols.some((col) => col.name === "amount"));
            assert.isFalse(leaseCols.some((col) => col.name === "unit"));

            yield* sql`
              INSERT INTO vibe_boards (
                project_id, status, max_concurrent_agents, target_grade,
                max_review_rounds, host_resources_json, created_at, updated_at
              ) VALUES (
                ${projectA}, 'running', 2, 'A', 3,
                ${encodeJson([{ name: "GPU", capacity: 2, kind: "preset", presetId: "gpu" }])},
                ${nowIso}, ${nowIso}
              )
            `;
            yield* sql`
              INSERT INTO vibe_device_resources (
                resource_key, name, kind, preset_id, capacity, updated_at
              ) VALUES (
                'gpu', 'GPU', 'preset', 'gpu', 2, ${nowIso}
              )
            `;
            yield* sql`
              INSERT INTO vibe_items (
                item_id, project_id, title, description, status, position,
                worker_thread_id, review_round, review_round_limit,
                required_resources_json, created_at, updated_at
              ) VALUES (
                ${legacyItemId}, ${projectA}, 'Pre-migration count job',
                'Holds 1 count slot across Migration 159 upgrade.', 'working', 1,
                ${legacyThreadId}, 0, 3, ${encodeJson(["GPU"])}, ${nowIso}, ${nowIso}
              )
            `;
            yield* sql`
              INSERT INTO vibe_resource_leases (
                lease_id, resource_key, resource_name, project_id, item_id,
                thread_id, state, origin, process_token, holder_epoch,
                process_observed, requested_at, granted_at
              ) VALUES (
                'lease-pre-159', 'gpu', 'GPU', ${projectA}, ${legacyItemId},
                ${legacyThreadId}, 'held', 'reserved', NULL, 'epoch-mig-1',
                0, ${nowIso}, ${nowIso}
              )
            `;
          }).pipe(Effect.provide(layer1));

          // 2) Re-open DB and execute actual Migration 159: pre-159 count config and active lease survive intact!
          const layer2 = buildServerLayer({
            world,
            databasePath: dbPath,
            runtimeEpoch: "epoch-mig-1",
          });
          let percentItemId!: import("@t3tools/contracts").VibeItemId;
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const snap = yield* boards.snapshot(projectA);
            const gpuConfig = snap.board?.hostResources?.find((r) => r.name === "GPU");
            assert.strictEqual(gpuConfig?.mode, "count");
            assert.strictEqual(gpuConfig?.capacity, 2);
            const gpuState = (snap.hostResources ?? []).find((r) => r.name === "GPU")!;
            assert.strictEqual(gpuState.mode, "count");
            assert.strictEqual(gpuState.capacity, 2);
            assert.strictEqual(gpuState.holders.length, 1);
            assert.strictEqual(gpuState.holders[0]?.itemId, legacyItemId);
            assert.strictEqual(gpuState.holders[0]?.amount, 1);
            assert.strictEqual(gpuState.holders[0]?.unit, "count");

            // Now save percentage-mode configs + custom count resource + structured percentage estimate.
            yield* boards.updateBoard({
              projectId: projectA,
              status: "paused",
              hostResources: [
                {
                  name: VibeHostResourceName.make("GPU"),
                  mode: "percentage",
                  capacity: NonNegativeInt.make(90),
                  kind: "preset",
                  presetId: "gpu",
                },
                {
                  name: VibeHostResourceName.make("CPU"),
                  mode: "percentage",
                  capacity: NonNegativeInt.make(90),
                  kind: "preset",
                  presetId: "cpu",
                },
                {
                  name: VibeHostResourceName.make("Unity Editor"),
                  mode: "count",
                  capacity: NonNegativeInt.make(3),
                  kind: "custom",
                  presetId: null,
                },
              ],
            });
            const percentItem = yield* boards.createItem({
              projectId: projectA,
              title: "Post-upgrade percentage job",
              description: "Persists 55% GPU + 2 Unity slots across restart.",
              requiredResources: [
                {
                  resource: VibeHostResourceName.make("GPU"),
                  amount: NonNegativeInt.make(55),
                  unit: "percent",
                },
                {
                  resource: VibeHostResourceName.make("Unity Editor"),
                  amount: NonNegativeInt.make(2),
                  unit: "count",
                },
              ],
            });
            percentItemId = percentItem.itemId;
          }).pipe(Effect.provide(layer2));

          // 3) Restart on fresh runtime and verify percentage-mode settings + estimates reload cleanly.
          const layer3 = buildServerLayer({
            world,
            databasePath: dbPath,
            runtimeEpoch: "epoch-mig-2",
          });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const snap = yield* boards.snapshot(projectA);
            const gpu = snap.board?.hostResources?.find((r) => r.name === "GPU");
            const cpu = snap.board?.hostResources?.find((r) => r.name === "CPU");
            const unity = snap.board?.hostResources?.find((r) => r.name === "Unity Editor");
            assert.strictEqual(gpu?.mode, "percentage");
            assert.strictEqual(gpu?.capacity, 90);
            assert.strictEqual(cpu?.mode, "percentage");
            assert.strictEqual(cpu?.capacity, 90);
            assert.strictEqual(unity?.mode, "count");
            assert.strictEqual(unity?.capacity, 3);
            const reloaded = snap.items.find((i) => i.itemId === percentItemId)!;
            assert.deepStrictEqual(
              reloaded.requiredResources?.map((r) => ({
                resource: r.resource,
                amount: r.amount,
                unit: r.unit,
              })),
              [
                { resource: "GPU", amount: 55, unit: "percent" },
                { resource: "Unity Editor", amount: 2, unit: "count" },
              ],
            );
          }).pipe(Effect.provide(layer3));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it.effect(
    "hides disabled device pool resources immediately from all board snapshots without interrupting running workers and still counts that work on re-enable",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const layer = buildServerLayer({ world, runtimeEpoch: "epoch-disable-pool" });

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const store = yield* VibeStore;
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            const cpuConfig = {
              name: VibeHostResourceName.make("CPU"),
              mode: "percentage" as const,
              capacity: NonNegativeInt.make(90),
              kind: "preset" as const,
              presetId: "cpu" as const,
            };
            const gpuConfig = {
              name: VibeHostResourceName.make("GPU"),
              mode: "percentage" as const,
              capacity: NonNegativeInt.make(90),
              kind: "preset" as const,
              presetId: "gpu" as const,
            };

            yield* boards.updateBoard({
              projectId: projectA,
              status: "running",
              maxConcurrentAgents: NonNegativeInt.make(2),
              hostResources: [cpuConfig, gpuConfig],
            });
            yield* boards.updateBoard({
              projectId: projectB,
              status: "running",
              maxConcurrentAgents: NonNegativeInt.make(2),
            });

            const itemA = yield* boards.createItem({
              projectId: projectA,
              title: "Active shader job",
              description: "Holds CPU and GPU",
            });
            const itemB = yield* boards.createItem({
              projectId: projectB,
              title: "Queued GPU waiter",
              description: "Waits for GPU",
            });
            yield* drainTimes(scheduler, 2);

            const threadA = (yield* boards.snapshot(projectA)).items.find(
              (row) => row.itemId === itemA.itemId,
            )!.workerThreadId!;
            const threadB = (yield* boards.snapshot(projectB)).items.find(
              (row) => row.itemId === itemB.itemId,
            )!.workerThreadId!;

            assert.strictEqual(
              (yield* callResourceLease(threadA, {
                action: "request",
                resource: "CPU",
                amount: 40,
                unit: "percent",
              })).result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(threadA, {
                action: "request",
                resource: "GPU",
                amount: 55,
                unit: "percent",
              })).result.status,
              "granted",
            );
            assert.strictEqual(
              (yield* callResourceLease(threadB, {
                action: "request",
                resource: "GPU",
                amount: 55,
                unit: "percent",
              })).result.status,
              "waiting",
            );
            finishWorkerTurn(world, threadB);

            // Disable GPU while itemA holds it and itemB waits on it.
            yield* boards.updateBoard({
              projectId: projectA,
              hostResources: [cpuConfig],
            });

            const snapAAfterPartial = yield* boards.snapshot(projectA);
            const snapBAfterPartial = yield* boards.snapshot(projectB);
            assert.deepStrictEqual(
              (snapAAfterPartial.hostResources ?? []).map((r) => r.name),
              ["CPU"],
            );
            assert.deepStrictEqual(
              (snapBAfterPartial.hostResources ?? []).map((r) => r.name),
              ["CPU"],
            );
            assert.strictEqual(
              snapAAfterPartial.items.find((row) => row.itemId === itemA.itemId)?.status,
              "working",
            );
            // The running holder's lease stays on record, and the waiter is let through.
            assert.sameDeepMembers(
              (yield* store.listResourceLeases()).map((lease) => [
                lease.resourceKey,
                lease.threadId,
                lease.state,
              ]),
              [
                ["cpu", threadA, "held"],
                ["gpu", threadA, "held"],
                ["gpu", threadB, "granted"],
              ],
            );

            // Disable ALL device pool resources while itemA still holds CPU.
            yield* boards.updateBoard({
              projectId: projectA,
              hostResources: [],
            });
            yield* boards.reconcileResourceLeases();

            const snapAAfterAllOff = yield* boards.snapshot(projectA);
            const snapBAfterAllOff = yield* boards.snapshot(projectB);
            assert.strictEqual(snapAAfterAllOff.hostResources, undefined);
            assert.strictEqual(snapBAfterAllOff.hostResources, undefined);
            assert.deepStrictEqual(snapAAfterAllOff.board?.hostResources ?? [], []);
            assert.strictEqual(
              snapAAfterAllOff.items.find((row) => row.itemId === itemA.itemId)?.status,
              "working",
            );
            assert.lengthOf(yield* store.listResourceLeases(), 3);

            // Subsequent unrelated board updates must not resurrect disabled resources.
            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(3),
            });
            assert.strictEqual((yield* boards.snapshot(projectA)).hostResources, undefined);
            assert.strictEqual((yield* boards.snapshot(projectB)).hostResources, undefined);

            // Re-enabling CPU counts the worker that is still using it.
            yield* boards.updateBoard({
              projectId: projectA,
              hostResources: [cpuConfig],
            });
            const snapReenabled = yield* boards.snapshot(projectA);
            assert.deepStrictEqual(
              (snapReenabled.hostResources ?? []).map((r) => r.name),
              ["CPU"],
            );
            assert.deepStrictEqual(
              snapReenabled.hostResources?.[0]?.holders.map((holder) => holder.threadId),
              [threadA],
            );
            assert.strictEqual(snapReenabled.hostResources?.[0]?.queue.length, 0);
            assert.strictEqual(snapReenabled.hostResources?.[0]?.used, 40);

            // Ending the work leaves no ghost lease behind.
            yield* boards.moveItem({ itemId: itemA.itemId, beforeItemId: null });
            assert.strictEqual((yield* boards.snapshot(projectA)).hostResources?.[0]?.used, 0);
          }).pipe(Effect.provide(layer));
        } finally {
          dirs.cleanup();
        }
      }),
  );
});

describe("Turning device resources on and off", () => {
  const pool = (...names: ReadonlyArray<string>) =>
    names.map((name) => ({
      name: VibeHostResourceName.make(name),
      mode: name === "Editor" ? ("count" as const) : ("percentage" as const),
      capacity: NonNegativeInt.make(name === "Editor" ? 1 : 90),
    }));
  const needs = (...entries: ReadonlyArray<readonly [name: string, amount: number]>) =>
    entries.map(([name, amount]) => ({
      resource: VibeHostResourceName.make(name),
      amount: NonNegativeInt.make(amount),
      unit: name === "Editor" ? ("count" as const) : ("percent" as const),
    }));

  /** Two running boards sharing one device, with the lookups these tests repeat. */
  const setup = (world: HarnessWorld, initial: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* VibeStore;
      const boards = yield* VibeBoards;
      const scheduler = yield* VibeScheduler;
      for (const projectId of [projectA, projectB]) {
        yield* boards.updateBoard({
          projectId,
          status: "running",
          maxConcurrentAgents: NonNegativeInt.make(4),
        });
      }
      const setPool = (...names: ReadonlyArray<string>) =>
        boards.updateBoard({ projectId: projectA, hostResources: pool(...names) });
      yield* setPool(...initial);
      const row = (item: { readonly itemId: VibeItemId }) =>
        store.getItem(item.itemId).pipe(Effect.map(Option.getOrThrow));
      const status = (item: { readonly itemId: VibeItemId }) =>
        row(item).pipe(Effect.map((entry) => entry.status));
      return {
        store,
        boards,
        scheduler,
        setPool,
        row,
        status,
        drain: drainTimes(scheduler, 3),
        add: (
          projectId: ProjectId,
          title: string,
          requiredResources: ReturnType<typeof needs> = [],
          fastMode = false,
        ) =>
          boards.createItem({
            projectId,
            title,
            description: "Acme work",
            requiredResources,
            fastMode,
          }),
        thread: (item: { readonly itemId: VibeItemId }) =>
          row(item).pipe(Effect.map((entry) => entry.workerThreadId!)),
        used: (name: string) =>
          boards
            .snapshot(projectB)
            .pipe(
              Effect.map((snap) => snap.hostResources?.find((entry) => entry.name === name)?.used),
            ),
        leases: (item: { readonly itemId: VibeItemId }) =>
          store
            .listItemResourceLeases(item.itemId)
            .pipe(
              Effect.map((rows) =>
                rows.map((lease) => `${lease.resourceName} ${lease.amount} ${lease.state}`),
              ),
            ),
        /** Turn starts and interrupts sent to a chat, in order. */
        turns: (threadId: ThreadId) =>
          world.commands.flatMap((command) =>
            (command.type === "thread.turn.start" || command.type === "thread.turn.interrupt") &&
            command.threadId === threadId
              ? [command.type]
              : [],
          ),
      };
    });
  type Device = Effect.Success<ReturnType<typeof setup>>;

  const onDevice = <E>(
    title: string,
    initial: ReadonlyArray<string>,
    body: (
      device: Device,
      world: HarnessWorld,
      dirs: ReturnType<typeof makeTempDirs>,
    ) => Effect.Effect<void, E, VibeBoards>,
  ) =>
    it.effect(title, () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          yield* setup(world, initial).pipe(
            Effect.flatMap((device) => body(device, world, dirs)),
            Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-toggle" })),
          );
        } finally {
          dirs.cleanup();
        }
      }),
    );

  onDevice(
    "keeps the same turn running through off and on, and counts it across boards until it ends",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        const holder = yield* device.add(projectA, "Compile", needs(["CPU", 60]), true);
        yield* drain;
        const threadId = yield* device.thread(holder);
        assert.deepEqual(device.turns(threadId), ["thread.turn.start"]);

        yield* device.setPool();
        yield* drain;
        assert.equal(yield* status(holder), "working");
        assert.isNull((yield* device.row(holder)).attention);
        yield* device.setPool("CPU");
        yield* drain;

        assert.equal(yield* status(holder), "working");
        assert.equal(yield* device.thread(holder), threadId);
        assert.equal(world.shells.get(threadId)?.session?.status, "running");
        assert.deepEqual(device.turns(threadId), ["thread.turn.start"]);
        assert.equal(yield* device.used("CPU"), 60);

        // The other board shares the device, so its 60% job has to wait.
        const second = yield* device.add(projectB, "Test sweep", needs(["CPU", 60]));
        yield* drain;
        assert.equal(yield* status(second), "waiting-resource");

        // Saving the same settings again changes nothing.
        const before = yield* store.listResourceLeases();
        yield* device.setPool("CPU");
        assert.deepEqual(yield* store.listResourceLeases(), before);

        // The original turn hands its work in normally.
        yield* boards.submitWork({ threadId, summary: "Compiled and checked." });
        const submitted = yield* device.row(holder);
        assert.isNull(submitted.attention);
        assert.isNotNull(submitted.submittedAt);
        assert.deepEqual(device.turns(threadId), ["thread.turn.start"]);
        finishWorkerTurn(world, threadId);
        yield* store.saveItem({ ...submitted, status: "done" });
        yield* drain;

        assert.isEmpty(yield* device.leases(holder));
        assert.equal(yield* status(second), "working");
        assert.equal(yield* device.used("CPU"), 60);
      }),
  );

  onDevice(
    "counts work that started while the resource was off, without a new turn",
    [],
    (device) =>
      Effect.gen(function* () {
        yield* device.setPool("CPU", "GPU");
        const item = yield* device.add(projectA, "Render", needs(["CPU", 60], ["GPU", 50]));
        yield* device.setPool("CPU");
        yield* device.drain;
        const threadId = yield* device.thread(item);
        // GPU being off must not drop the CPU reservation too.
        assert.deepEqual(yield* device.leases(item), ["CPU 60 held"]);
        const second = yield* device.add(projectB, "Compile", needs(["CPU", 60]));
        yield* device.drain;
        assert.equal(yield* device.status(second), "waiting-resource");

        yield* device.setPool("CPU", "GPU");
        yield* device.drain;
        assert.equal(yield* device.used("GPU"), 50);
        assert.equal(yield* device.used("CPU"), 60);
        assert.equal(yield* device.status(item), "working");
        assert.deepEqual(device.turns(threadId), ["thread.turn.start"]);
      }),
  );

  onDevice(
    "lets every kind of waiter continue once when the resource is turned off",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { boards, drain, status } = device;
        const holder = yield* device.add(projectA, "Compile", needs(["CPU", 60]));
        const idle = yield* device.add(projectA, "Turn ended");
        const live = yield* device.add(projectB, "Turn still open");
        yield* drain;
        const idleThread = yield* device.thread(idle);
        const liveThread = yield* device.thread(live);
        for (const threadId of [idleThread, liveThread]) {
          assert.deepEqual(device.turns(threadId), ["thread.turn.start"]);
          const asked = yield* callResourceLease(threadId, {
            action: "request",
            resource: "CPU",
            amount: 50,
          });
          assert.equal(asked.result.status, "waiting");
        }
        finishWorkerTurn(world, idleThread);
        const unstarted = yield* device.add(projectB, "Never started", needs(["CPU", 70]));
        yield* drain;
        assert.equal(yield* status(unstarted), "waiting-resource");
        assert.deepEqual(device.turns(idleThread), ["thread.turn.start"]);

        yield* device.setPool();
        yield* drain;
        for (const item of [holder, idle, unstarted]) {
          assert.equal(yield* status(item), "working");
          assert.isNull((yield* device.row(item)).attention);
        }
        assert.deepEqual(device.turns(idleThread), ["thread.turn.start", "thread.turn.start"]);
        assert.deepEqual(device.turns(yield* device.thread(unstarted)), ["thread.turn.start"]);
        // Nothing is sent over a live turn, and the card never lands in Needs you.
        assert.equal(yield* status(live), "waiting-resource");
        assert.deepEqual(device.turns(liveThread), ["thread.turn.start"]);

        finishWorkerTurn(world, liveThread);
        yield* drain;
        assert.equal(yield* status(live), "working");
        assert.deepEqual(device.turns(liveThread), ["thread.turn.start", "thread.turn.start"]);

        const resume = world.commands.findLast(
          (command) => command.type === "thread.turn.start" && command.threadId === liveThread,
        );
        assert.equal(resume?.type, "thread.turn.start");
        if (resume?.type === "thread.turn.start") {
          assert.include(resume.message.text, "turned off");
          assert.notInclude(resume.message.text, "You now hold the lease");
        }
        const notes = (yield* boards.itemDetail(live.itemId)).notes.map((note) => note.text);
        assert.isTrue(notes.some((text) => text.startsWith("No longer waiting for CPU (50%)")));
      }),
  );

  onDevice(
    "sends freed waiters back in order when the resource returns before a slot frees",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { drain, status } = device;
        const holder = yield* device.add(projectA, "Compile", needs(["CPU", 60]));
        yield* drain;
        const first = yield* device.add(projectB, "First", needs(["CPU", 50]));
        const second = yield* device.add(projectB, "Second", needs(["CPU", 50]));
        yield* drain;
        assert.equal(yield* status(first), "waiting-resource");
        assert.equal(yield* status(second), "waiting-resource");

        // No scheduler pass between the toggles, so nobody has taken a slot yet.
        yield* device.setPool();
        assert.deepEqual(yield* device.leases(first), ["CPU 50 granted"]);
        assert.deepEqual(yield* device.leases(second), ["CPU 50 granted"]);
        yield* device.setPool("CPU");
        assert.deepEqual(yield* device.leases(first), ["CPU 50 waiting"]);
        assert.deepEqual(yield* device.leases(second), ["CPU 50 waiting"]);
        yield* drain;
        assert.equal(yield* device.used("CPU"), 60);

        finishWorkerTurn(world, yield* device.thread(holder));
        yield* device.store.saveItem({ ...(yield* device.row(holder)), status: "done" });
        yield* drain;
        assert.equal(yield* status(first), "working");
        assert.equal(yield* status(second), "waiting-resource");
        assert.equal(yield* device.used("CPU"), 50);
      }),
  );

  onDevice("answers lease calls while resources are off", ["CPU", "Editor"], (device) =>
    Effect.gen(function* () {
      const item = yield* device.add(projectA, "Bake", needs(["CPU", 60]));
      const other = yield* device.add(projectB, "Export");
      yield* device.drain;
      const threadId = yield* device.thread(item);
      const otherThread = yield* device.thread(other);
      const call = (action: "request" | "release" | "status", resource: string, amount?: number) =>
        callResourceLease(threadId, {
          action,
          resource,
          ...(amount === undefined ? {} : { amount }),
        }).pipe(Effect.map(({ result }) => result));
      assert.equal((yield* call("request", "Editor")).status, "granted");

      // Editor stays on: one resource off.
      yield* device.setPool("Editor");
      assert.include((yield* call("status", "CPU")).detail, "turned off");
      assert.equal((yield* call("request", "CPU")).status, "granted");
      // A hidden lease must not stop the agent waiting for a resource that is on.
      const waiting = yield* callResourceLease(otherThread, {
        action: "request",
        resource: "CPU",
        amount: 80,
      }).pipe(
        Effect.andThen(callResourceLease(otherThread, { action: "request", resource: "Editor" })),
      );
      assert.equal(waiting.result.status, "waiting");
      assert.deepEqual(yield* device.leases(other), ["CPU 80 waiting", "Editor 1 waiting"]);

      // Estimates saved before the toggle survive a revise.
      const revised = yield* callResourceLease(threadId, {
        action: "revise",
        requiredResources: needs(["CPU", 40], ["Editor", 1]),
      });
      assert.equal(revised.result.status, "updated");
      assert.sameMembers(yield* device.leases(item), ["CPU 40 held", "Editor 1 held"]);

      // Everything off.
      yield* device.setPool();
      assert.equal((yield* call("status", "CPU")).status, "ok");
      assert.equal((yield* call("release", "Editor")).status, "released");
      assert.equal((yield* call("release", "Editor")).status, "idle");
      assert.equal((yield* call("request", "GPU", 70)).status, "granted");
      assert.equal((yield* call("release", "CPU")).status, "released");
      const unknown = yield* Effect.flip(call("request", "Kiln"));
      assert.include(unknown.detail, "continue without a lease");

      yield* device.setPool("GPU");
      assert.equal(yield* device.used("GPU"), 70);
    }),
  );

  onDevice("does not let another name for a preset skip its limit", ["Memory"], (device) =>
    Effect.gen(function* () {
      const item = yield* device.add(projectA, "Index");
      yield* device.drain;
      const refused = yield* Effect.flip(
        callResourceLease(yield* device.thread(item), { action: "request", resource: "RAM" }),
      );
      assert.include(refused.detail, "Memory");
    }),
  );

  onDevice(
    "adapts leases to a new unit when a resource comes back in another mode",
    ["CPU"],
    (device) =>
      Effect.gen(function* () {
        const holder = yield* device.add(projectA, "Compile", needs(["CPU", 60]));
        yield* device.drain;
        const waiter = yield* device.add(projectB, "Sweep", needs(["CPU", 60]));
        yield* device.drain;
        yield* device.setPool();
        yield* device.boards.updateBoard({
          projectId: projectA,
          hostResources: [
            {
              name: VibeHostResourceName.make("CPU"),
              mode: "count",
              capacity: NonNegativeInt.make(1),
            },
          ],
        });
        yield* device.drain;
        assert.deepEqual(yield* device.leases(holder), ["CPU 1 held"]);
        assert.deepEqual(yield* device.leases(waiter), ["CPU 1 waiting"]);
        assert.equal(yield* device.used("CPU"), 1);
      }),
  );

  onDevice(
    "runs a queued deploy once when its resource is turned off and counts it afterwards",
    ["CPU"],
    (device, world, dirs) =>
      Effect.gen(function* () {
        const { boards, store, drain } = device;
        yield* device.add(projectB, "Compile", needs(["CPU", 60]));
        yield* drain;
        yield* boards.updateBoard({
          projectId: projectA,
          deployPrompt: "Install the release",
          deployRequiredResources: needs(["CPU", 60]),
        });
        const deploy = yield* boards.deployRelease({
          projectId: projectA,
          workspaceRoot: NodeFS.realpathSync(dirs.rootA),
        });
        const release = store.getRelease(deploy.releaseId).pipe(Effect.map(Option.getOrThrow));
        yield* drain;
        assert.equal((yield* release).deployStatus, "queued");

        yield* device.setPool();
        yield* drain;
        const running = yield* release;
        assert.equal(running.deployStatus, "running");
        assert.isNull(running.deployError);
        yield* device.setPool("CPU");
        yield* drain;
        assert.equal((yield* release).deployThreadId, running.deployThreadId);
        assert.deepEqual(device.turns(running.deployThreadId!), ["thread.turn.start"]);
        assert.equal(yield* device.used("CPU"), 120);
      }),
  );

  onDevice(
    "pausing a board hands its device resources to another board straight away",
    ["CPU"],
    (device) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        const holder = yield* device.add(projectA, "Holds the CPU", needs(["CPU", 60]));
        yield* drain;
        const inLine = yield* device.add(projectA, "First in line", needs(["CPU", 60]));
        const other = yield* device.add(projectB, "On another board", needs(["CPU", 60]));
        yield* drain;
        assert.equal(yield* status(holder), "working");
        assert.equal(yield* status(inLine), "waiting-resource");
        assert.equal(yield* status(other), "waiting-resource");

        yield* boards.updateBoard({ projectId: projectA, status: "paused" });
        for (const item of [holder, inLine]) {
          assert.equal(yield* status(item), "queued");
          assert.isNull((yield* device.row(item)).attention);
          assert.isEmpty(yield* store.listItemResourceLeases(item.itemId));
        }
        assert.deepEqual(yield* device.leases(other), ["CPU 60 granted"]);
        yield* drain;
        assert.equal(yield* status(other), "working");
        assert.equal(yield* status(holder), "queued");
      }),
  );

  onDevice(
    "leaves owner stops, paused boards and pending approvals alone",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        const approving = yield* device.add(projectA, "Asks first", needs(["CPU", 60]));
        yield* drain;
        const approvingThread = yield* device.thread(approving);
        world.shells.set(approvingThread, {
          ...world.shells.get(approvingThread)!,
          hasPendingApprovals: true,
        });
        const stopped = yield* device.add(projectA, "Owner stopped", needs(["CPU", 60]));
        const held = yield* device.add(projectB, "On a paused board", needs(["CPU", 60]));
        yield* drain;
        const [lease] = yield* store.listItemResourceLeases(stopped.itemId);
        yield* boards.revokeResourceLease({ projectId: projectA, leaseId: lease!.leaseId });
        const stop = (yield* device.row(stopped)).attention;
        assert.equal(stop?.kind, "stopped");
        yield* store.saveBoard({ ...(yield* boards.ensureBoard(projectB)), status: "paused" });

        for (const names of [[], ["CPU"], []]) {
          yield* device.setPool(...names);
          yield* drain;
          assert.equal(yield* status(stopped), "needs-you");
          assert.deepEqual((yield* device.row(stopped)).attention, stop);
          assert.equal(yield* status(held), "waiting-resource");
          assert.isNull((yield* device.row(held)).workerThreadId);
          assert.equal(yield* status(approving), "working");
          assert.isTrue(world.shells.get(approvingThread)?.hasPendingApprovals);
          assert.deepEqual(device.turns(approvingThread), ["thread.turn.start"]);
        }
        // The card must not claim to be queued behind a resource that is off.
        const card = (yield* boards.snapshot(projectB)).items.find(
          (entry) => entry.itemId === held.itemId,
        );
        assert.equal(card?.resourceWait?.state, "granted");

        yield* boards.updateBoard({ projectId: projectB, status: "running" });
        yield* drain;
        assert.equal(yield* status(held), "working");
      }),
  );

  /** Marks a ticket so it goes first, as the owner's switch does. */
  const allocate = (
    device: Device,
    item: { readonly itemId: VibeItemId },
    priority: "low" | "high" | "blocker" | null = null,
  ) =>
    device.boards.updateItem({ itemId: item.itemId, priorityResourceAllocation: true, priority });
  const interrupts = (world: HarnessWorld) =>
    world.commands.filter((command) => command.type === "thread.turn.interrupt").length;
  const notesOf = (device: Device, item: { readonly itemId: VibeItemId }) =>
    device.store
      .listItemNotes(item.itemId, 50)
      .pipe(Effect.map((notes) => notes.map((note) => note.text)));

  onDevice(
    "hands a busy device to an allocated ticket only once the paused holder's job has exited",
    ["Editor"],
    (device, world, dirs) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        yield* boards.updateBoard({
          projectId: projectB,
          maxConcurrentAgents: NonNegativeInt.make(1),
        });
        const holder = yield* device.add(projectA, "Builds the level");
        yield* drain;
        const thread = yield* device.thread(holder);
        yield* store.processes!.start(thread, dirs.rootA);
        yield* store.processes!.finishLaunch(thread);
        ownedCommand({ command: "editor", args: [], shell: false }, { SOLLA_THREAD_ID: thread });
        const token = currentSession(thread)!;
        world.liveProcesses.set(token, [
          { pid: 7101, group: 7101, session: 7101, started: "500", executable: "editor" },
        ]);
        world.stubbornTokens.add(token);
        const asked = yield* callResourceLease(thread, { action: "request", resource: "Editor" });
        assert.equal(asked.result.status, "granted");

        const urgent = yield* device.add(projectB, "Urgent build", needs(["Editor", 1]));
        yield* allocate(device, urgent);
        const routine = yield* device.add(projectB, "Routine work");
        yield* drain;
        yield* drain;

        // Paused once, but its job still runs, so the device stays counted as in use.
        assert.equal(yield* status(holder), "queued");
        assert.equal(interrupts(world), 1);
        assert.isTrue(world.stopCalls.includes(token));
        assert.deepEqual(yield* device.leases(holder), ["Editor 1 held"]);
        assert.deepEqual(yield* device.leases(urgent), ["Editor 1 waiting"]);
        assert.equal(yield* device.used("Editor"), 1);
        // The slot it is about to need is not given away in the meantime.
        assert.equal(yield* status(urgent), "waiting-resource");
        assert.equal(yield* status(routine), "queued");

        world.stubbornTokens.delete(token);
        world.liveProcesses.delete(token);
        yield* store.processes!.sweep;
        yield* drain;
        assert.equal(yield* status(urgent), "working");
        assert.deepEqual(yield* device.leases(urgent), ["Editor 1 held"]);
        assert.equal(yield* status(routine), "queued");
        assert.isTrue(
          (yield* notesOf(device, holder)).some(
            (text) =>
              text.startsWith("Paused") &&
              text.includes('"Urgent build"') &&
              text.includes('"Editor"'),
          ),
        );
        assert.isTrue(
          (yield* notesOf(device, urgent)).some(
            (text) => text.startsWith("Priority allocation") && text.includes('"Builds the level"'),
          ),
        );

        // The paused ticket goes on in its own chat, and is told that the device is gone.
        assert.equal(yield* status(holder), "working");
        assert.equal(yield* device.thread(holder), thread);
        const last = world.commands.findLast(
          (command) => command.type === "thread.turn.start" && command.threadId === thread,
        );
        assert.ok(last?.type === "thread.turn.start");
        assert.include(last.message.text, 'You no longer hold "Editor"');
        assert.isEmpty(yield* device.leases(holder));
      }),
  );

  onDevice(
    "pauses only as many holders as an allocated ticket needs, ordinary ones first",
    ["CPU", "Memory"],
    (device, world) =>
      Effect.gen(function* () {
        const { drain, status } = device;
        const small = yield* device.add(projectA, "Small", needs(["CPU", 20]));
        const large = yield* device.add(projectB, "Large", needs(["CPU", 60]));
        const other = yield* device.add(projectB, "Other device", needs(["Memory", 60]));
        yield* device.boards.updateItem({ itemId: small.itemId, priority: "low" });
        yield* device.boards.updateItem({ itemId: other.itemId, priority: "low" });
        yield* drain;
        const urgent = yield* device.add(projectA, "Urgent", needs(["CPU", 60]));
        yield* allocate(device, urgent, "low");
        yield* drain;
        assert.equal(yield* status(urgent), "working");
        assert.equal(yield* status(large), "waiting-resource");
        assert.equal(yield* status(small), "working");
        assert.equal(yield* status(other), "working");
        assert.equal(interrupts(world), 1);

        // Only a higher ticket priority takes the device from another allocated ticket.
        const equal = yield* device.add(projectA, "Equal", needs(["CPU", 70]));
        yield* allocate(device, equal, "low");
        yield* drain;
        yield* drain;
        assert.equal(yield* status(urgent), "working");
        assert.equal(yield* status(equal), "waiting-resource");
        assert.equal(yield* status(small), "working");
        assert.equal(interrupts(world), 1);
        yield* device.boards.updateItem({ itemId: equal.itemId, priority: "high" });
        yield* drain;
        assert.equal(yield* status(equal), "working");
        assert.equal(yield* status(urgent), "waiting-resource");
        assert.equal(yield* status(small), "working");
        assert.equal(interrupts(world), 2);
      }),
  );

  onDevice(
    "pauses nobody when that could not free enough, and keeps the allocated ticket first in line",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        // Its release already touched this one, so it may not be paused.
        const fixed = yield* device.add(projectA, "Cannot pause", needs(["CPU", 50]));
        const pausable = yield* device.add(projectB, "Could pause", needs(["CPU", 30]));
        yield* drain;
        yield* store.saveItem({
          ...(yield* device.row(fixed)),
          releaseThreadId: ThreadId.make("vibe-release:kept"),
        });
        const blocker = yield* device.add(projectA, "Ordinary blocker", needs(["CPU", 60]));
        yield* boards.updateItem({ itemId: blocker.itemId, priority: "blocker" });
        yield* drain;
        const low = yield* device.add(projectB, "Allocated low", needs(["CPU", 60]));
        yield* allocate(device, low, "low");
        yield* drain;
        const high = yield* device.add(projectA, "Allocated high", needs(["CPU", 60]));
        yield* allocate(device, high, "high");
        yield* drain;
        yield* drain;
        assert.equal(interrupts(world), 0);
        assert.equal(yield* status(pausable), "working");
        const line = (yield* boards.snapshot(projectA)).hostResources![0]!.queue;
        assert.deepEqual(
          line.map((entry) => [entry.itemTitle, entry.priorityAllocated ?? false]),
          [
            ["Allocated high", true],
            ["Allocated low", true],
            ["Ordinary blocker", false],
          ],
        );
        const cards = (yield* boards.snapshot(projectA)).items;
        assert.isTrue(
          cards.find((item) => item.itemId === high.itemId)?.resourceWait?.priorityAllocated,
        );

        // Small requests that would fit may not keep the first in line waiting for ever.
        const tiny = yield* device.add(projectB, "Tiny", needs(["CPU", 5]));
        yield* drain;
        assert.equal(yield* status(tiny), "waiting-resource");

        // Switching it off gives up the place at once, without waiting for the scheduler.
        yield* boards.updateItem({ itemId: high.itemId, priorityResourceAllocation: false });
        const after = (yield* boards.snapshot(projectA)).hostResources![0]!.queue;
        assert.deepEqual(
          after.map((entry) => entry.itemTitle),
          ["Allocated low", "Ordinary blocker", "Allocated high", "Tiny"],
        );
        yield* boards.updateItem({ itemId: low.itemId, priorityResourceAllocation: false });
        assert.deepEqual(yield* device.leases(tiny), ["CPU 5 granted"]);
      }),
  );

  onDevice(
    "leaves a deployment's reservation alone, and pauses nobody it would not help",
    ["CPU"],
    (device, world, dirs) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        const holder = yield* device.add(projectB, "Compile", needs(["CPU", 30]));
        yield* drain;
        yield* boards.updateBoard({
          projectId: projectA,
          deployPrompt: "Install the release",
          deployRequiredResources: needs(["CPU", 50]),
        });
        yield* boards.deployRelease({
          projectId: projectA,
          workspaceRoot: NodeFS.realpathSync(dirs.rootA),
        });
        yield* drain;
        const reserved = yield* store.listDeployReservations();
        assert.equal(reserved[0]?.state, "held");

        const urgent = yield* device.add(projectB, "Urgent", needs(["CPU", 60]));
        yield* allocate(device, urgent, "blocker");
        yield* drain;
        assert.equal(yield* status(urgent), "waiting-resource");
        assert.equal(yield* status(holder), "working");
        assert.equal(interrupts(world), 0);
        assert.deepEqual(yield* store.listDeployReservations(), reserved);

        // What the deployment leaves over is enough for a smaller need.
        const modest = yield* device.add(projectB, "Modest", needs(["CPU", 40]));
        yield* boards.updateItem({ itemId: urgent.itemId, priorityResourceAllocation: false });
        yield* allocate(device, modest, "blocker");
        yield* drain;
        assert.equal(yield* status(modest), "working");
        assert.equal(yield* status(holder), "waiting-resource");
        assert.deepEqual(yield* store.listDeployReservations(), reserved);
      }),
  );

  onDevice(
    "takes back a device nobody uses yet before it pauses anyone",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        const first = yield* device.add(projectA, "First", needs(["CPU", 60]));
        yield* drain;
        const second = yield* device.add(projectB, "Second", needs(["CPU", 50]));
        const running = yield* device.add(projectB, "Running", needs(["CPU", 30]));
        yield* drain;
        assert.equal(yield* status(second), "waiting-resource");
        // Granted while its board has no free slot, so it has not started.
        yield* boards.updateBoard({
          projectId: projectB,
          maxConcurrentAgents: NonNegativeInt.make(1),
        });
        yield* store.saveItem({ ...(yield* device.row(first)), status: "done" });
        yield* drain;
        assert.deepEqual(yield* device.leases(second), ["CPU 50 granted"]);

        const urgent = yield* device.add(projectA, "Urgent", needs(["CPU", 60]));
        yield* allocate(device, urgent);
        yield* drain;
        assert.equal(yield* status(urgent), "working");
        assert.equal(yield* status(running), "working");
        assert.deepEqual(yield* device.leases(second), ["CPU 50 waiting"]);
        assert.equal(interrupts(world), 0);
        assert.isTrue(
          (yield* notesOf(device, second)).some((text) => text.includes('"Urgent" goes first')),
        );
      }),
  );

  onDevice(
    "preempts an ordinary GPU holder on a Manual dequeue board for a Goes first Blocker on-demand lease, waits for shutdown, and auto-resumes only the displaced holder",
    ["GPU"],
    (device, world, dirs) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        yield* boards.updateBoard({
          projectId: projectA,
          autoDequeue: false,
          maxConcurrentAgents: NonNegativeInt.make(4),
        });

        // Ticket A (Goes first, High) holds GPU 40%.
        const ticketA = yield* device.add(projectA, "Priority High holder");
        yield* allocate(device, ticketA, "high");
        yield* boards.startItem(ticketA.itemId);
        yield* drain;
        const threadA = yield* device.thread(ticketA);
        const leaseA = yield* callResourceLease(threadA, {
          action: "request",
          resource: "GPU",
          amount: 40,
        });
        assert.equal(leaseA.result.status, "granted");

        // Ticket B (ordinary, High) holds GPU 45% with a stubborn tracked process (total 85% <= 90%).
        const ticketB = yield* device.add(projectA, "Ordinary GPU holder", needs(["GPU", 45]));
        yield* boards.updateItem({ itemId: ticketB.itemId, priority: "high" });
        yield* boards.startItem(ticketB.itemId);
        yield* drain;
        const threadB = yield* device.thread(ticketB);
        yield* store.processes!.start(threadB, dirs.rootA);
        yield* store.processes!.finishLaunch(threadB);
        ownedCommand({ command: "gpu-job", args: [], shell: false }, { SOLLA_THREAD_ID: threadB });
        const tokenB = currentSession(threadB)!;
        world.liveProcesses.set(tokenB, [
          { pid: 7201, group: 7201, session: 7201, started: "500", executable: "gpu-job" },
        ]);
        world.stubbornTokens.add(tokenB);
        const leaseB = yield* callResourceLease(threadB, {
          action: "request",
          resource: "GPU",
          amount: 45,
        });
        assert.equal(leaseB.result.status, "granted");

        // Ticket C (Goes first, Blocker) requests GPU 50% on-demand and enters waiting-resource.
        const ticketC = yield* device.add(projectA, "Blocker GPU waiter");
        yield* allocate(device, ticketC, "blocker");
        yield* boards.startItem(ticketC.itemId);
        yield* drain;
        const threadC = yield* device.thread(ticketC);
        const leaseC = yield* callResourceLease(threadC, {
          action: "request",
          resource: "GPU",
          amount: 50,
        });
        assert.equal(leaseC.result.status, "waiting");
        finishWorkerTurn(world, threadC);

        // Unrelated untouched tickets in Queue (both ordinary and Goes first) must stay queued.
        const untouchedOrdinary = yield* device.add(projectA, "Untouched queued ordinary");
        const untouchedPriority = yield* device.add(projectA, "Untouched queued goes first");
        yield* allocate(device, untouchedPriority, "blocker");

        // Pausing ONLY ordinary Ticket B frees 45% (40% + 50% = 90% <= 90%), leaving Ticket A running.
        yield* drain;
        yield* drain;
        assert.equal(yield* status(ticketA), "working");
        assert.equal(yield* status(ticketB), "queued");
        assert.ok((yield* device.row(ticketB)).preemptedAt);
        assert.equal(interrupts(world), 1);
        assert.isTrue(world.stopCalls.includes(tokenB));
        // While Ticket B's tracked process is still shutting down, GPU is never double-booked.
        assert.deepEqual(yield* device.leases(ticketB), ["GPU 45 held"]);
        assert.deepEqual(yield* device.leases(ticketC), ["GPU 50 waiting"]);
        assert.equal(yield* device.used("GPU"), 85);
        assert.equal(yield* status(ticketC), "waiting-resource");
        assert.equal(yield* status(untouchedOrdinary), "queued");
        assert.equal(yield* status(untouchedPriority), "queued");

        // Once Ticket B's process exits, Ticket C acquires GPU 50% and resumes.
        world.stubbornTokens.delete(tokenB);
        world.liveProcesses.delete(tokenB);
        yield* store.processes!.sweep;
        yield* drain;
        assert.equal(yield* status(ticketA), "working");
        assert.equal(yield* status(ticketC), "working");
        assert.deepEqual(yield* device.leases(ticketC), ["GPU 50 held"]);
        assert.equal(yield* device.used("GPU"), 90);
        // Ticket B automatically tries to resume and queues for its GPU 45% without touching unrelated items.
        assert.equal(yield* status(ticketB), "waiting-resource");
        assert.equal(yield* status(untouchedOrdinary), "queued");
        assert.equal(yield* status(untouchedPriority), "queued");
        assert.isTrue(
          (yield* notesOf(device, ticketB)).some(
            (text) =>
              text.startsWith("Paused and returned to the front of the queue") &&
              text.includes('"Blocker GPU waiter"') &&
              text.includes('"GPU"') &&
              text.includes("resumes when a slot and its device resource(s) are free"),
          ),
        );
        assert.isTrue(
          (yield* notesOf(device, ticketC)).some(
            (text) =>
              text.startsWith("Priority allocation") && text.includes('"Ordinary GPU holder"'),
          ),
        );

        // Once Ticket C finishes and frees GPU 50%, displaced Ticket B resumes automatically.
        finishWorkerTurn(world, threadC);
        yield* store.saveItem({ ...(yield* device.row(ticketC)), status: "done" });
        yield* drain;
        assert.equal(yield* status(ticketB), "working");
        assert.deepEqual(yield* device.leases(ticketB), ["GPU 45 held"]);
        assert.isUndefined((yield* device.row(ticketB)).preemptedAt);
        assert.equal(yield* status(untouchedOrdinary), "queued");
        assert.equal(yield* status(untouchedPriority), "queued");
      }),
  );

  onDevice(
    "preempts device resources across Manual and Auto boards in both directions without auto-starting untouched Manual items",
    ["GPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        // Board A is Manual dequeue; Board B is Auto-dequeue.
        yield* boards.updateBoard({
          projectId: projectA,
          autoDequeue: false,
          maxConcurrentAgents: NonNegativeInt.make(4),
        });
        yield* boards.updateBoard({
          projectId: projectB,
          autoDequeue: true,
          maxConcurrentAgents: NonNegativeInt.make(4),
        });

        const manualUntouched = yield* device.add(projectA, "Manual untouched");

        // Direction 1: Manual board Goes first waiter preempts Auto board ordinary holder.
        const autoHolder = yield* device.add(projectB, "Auto GPU holder", needs(["GPU", 60]));
        yield* drain;
        assert.equal(yield* status(autoHolder), "working");
        assert.deepEqual(yield* device.leases(autoHolder), ["GPU 60 held"]);

        const manualUrgent = yield* device.add(projectA, "Manual goes first");
        yield* allocate(device, manualUrgent, "blocker");
        yield* boards.startItem(manualUrgent.itemId);
        yield* drain;
        const manualUrgentThread = yield* device.thread(manualUrgent);
        const askedManual = yield* callResourceLease(manualUrgentThread, {
          action: "request",
          resource: "GPU",
          amount: 60,
        });
        assert.equal(askedManual.result.status, "waiting");
        finishWorkerTurn(world, manualUrgentThread);

        yield* drain;
        assert.equal(yield* status(manualUrgent), "working");
        assert.deepEqual(yield* device.leases(manualUrgent), ["GPU 60 held"]);
        assert.equal(yield* status(autoHolder), "waiting-resource");
        assert.equal(yield* status(manualUntouched), "queued");

        finishWorkerTurn(world, manualUrgentThread);
        yield* store.saveItem({ ...(yield* device.row(manualUrgent)), status: "done" });
        yield* drain;
        assert.equal(yield* status(autoHolder), "working");
        assert.deepEqual(yield* device.leases(autoHolder), ["GPU 60 held"]);
        assert.equal(yield* status(manualUntouched), "queued");

        // Clear Board B before testing the reverse direction.
        yield* store.saveItem({ ...(yield* device.row(autoHolder)), status: "done" });
        yield* drain;

        // Direction 2: Auto board Goes first waiter preempts Manual board ordinary holder.
        const manualHolder = yield* device.add(projectA, "Manual GPU holder", needs(["GPU", 60]));
        yield* boards.startItem(manualHolder.itemId);
        yield* drain;
        const manualHolderThread = yield* device.thread(manualHolder);
        const heldManual = yield* callResourceLease(manualHolderThread, {
          action: "request",
          resource: "GPU",
          amount: 60,
        });
        assert.equal(heldManual.result.status, "granted");

        const autoUrgent = yield* device.add(projectB, "Auto goes first", needs(["GPU", 60]));
        yield* allocate(device, autoUrgent, "blocker");
        yield* drain;
        assert.equal(yield* status(autoUrgent), "working");
        assert.deepEqual(yield* device.leases(autoUrgent), ["GPU 60 held"]);
        assert.equal(yield* status(manualHolder), "waiting-resource");
        assert.equal(yield* status(manualUntouched), "queued");

        // Once the Auto Goes first ticket finishes, the displaced Manual holder resumes automatically.
        finishWorkerTurn(world, yield* device.thread(autoUrgent));
        yield* store.saveItem({ ...(yield* device.row(autoUrgent)), status: "done" });
        yield* drain;
        assert.equal(yield* status(manualHolder), "working");
        assert.deepEqual(yield* device.leases(manualHolder), ["GPU 60 held"]);
        assert.equal(yield* status(manualUntouched), "queued");
      }),
  );

  const HELD_SINCE = "2026-12-14T12:00:00.000Z";
  /** Has a ticket hold its board, as a merge that needs work or a failed deploy does. */
  const block = (
    device: Device,
    item: { readonly itemId: VibeItemId },
    kind: "merge" | "deploy" = "merge",
  ) =>
    Effect.gen(function* () {
      yield* device.store.saveItem({
        ...(yield* device.row(item)),
        mergePriority: true,
        ...(kind === "merge"
          ? {
              mergeResolution: {
                source: "release-kickback" as const,
                targetBranch: "main",
                conflictFiles: [],
                reviewedCommit: null,
                detail: "Fix the check.",
                since: HELD_SINCE,
              },
            }
          : {
              deployRecovery: {
                releaseId: VibeReleaseId.make("release-acme-1"),
                targetBranch: "main",
                deployThreadId: null,
                failedAt: HELD_SINCE,
                manual: false,
              },
            }),
      });
    });
  /** A ticket whose merge has a Release Agent, which nothing may pause. */
  const releasing = (device: Device, item: { readonly itemId: VibeItemId }) =>
    Effect.gen(function* () {
      yield* device.store.saveItem({
        ...(yield* device.row(item)),
        releaseThreadId: ThreadId.make("vibe-release:kept"),
      });
    });
  const line = (device: Device) =>
    device.boards
      .snapshot(projectB)
      .pipe(
        Effect.map((snap) =>
          snap.hostResources![0]!.queue.map((entry) => [entry.itemTitle, entry.blocker ?? null]),
        ),
      );
  const blockerWaitOn = (device: Device, projectId: ProjectId) =>
    device.boards.snapshot(projectId).pipe(Effect.map((snap) => snap.blockerWait?.cause));

  for (const kind of ["merge", "deploy"] as const) {
    onDevice(
      `puts a ${kind} blocker first in the device line, ahead of a Goes first Blocker that asked earlier, until the owner stops it`,
      ["CPU"],
      (device, world) =>
        Effect.gen(function* () {
          const { boards, drain, status } = device;
          const fixed = yield* device.add(projectB, "Merging", needs(["CPU", 60]));
          const fix = yield* device.add(projectB, "Fix");
          yield* drain;
          yield* releasing(device, fixed);
          const goesFirst = yield* device.add(projectA, "Goes first", needs(["CPU", 60]));
          yield* allocate(device, goesFirst, "blocker");
          yield* device.add(projectA, "Ordinary", needs(["CPU", 60]));
          yield* drain;
          assert.equal(yield* status(goesFirst), "waiting-resource");

          yield* block(device, fix, kind);
          const thread = yield* device.thread(fix);
          const lease = (action: "request" | "status") =>
            callResourceLease(
              thread,
              action === "request" ? { action, resource: "CPU", amount: 50 } : { action },
            ).pipe(Effect.map(({ result }) => result));
          assert.equal((yield* lease("request")).status, "waiting");
          finishWorkerTurn(world, thread);
          yield* drain;

          assert.deepEqual(yield* line(device), [
            ["Fix", kind],
            ["Goes first", null],
            ["Ordinary", null],
          ]);
          const card = (yield* boards.snapshot(projectB)).items.find(
            ({ itemId }) => itemId === fix.itemId,
          )?.resourceWait;
          assert.equal(card?.position, 1);
          assert.equal(card?.blocker, kind);
          assert.equal((yield* lease("status")).resources?.[0]?.myPosition, 1);
          // Its own flag stays off: the place comes from the hold alone.
          assert.isUndefined((yield* device.row(fix)).priorityResourceAllocation);

          // Moved back to Queue it leaves the line at once, and does not come back by itself.
          yield* boards.moveItem({ itemId: fix.itemId, beforeItemId: null });
          const without = [
            ["Goes first", null],
            ["Ordinary", null],
          ];
          assert.deepEqual(yield* line(device), without);
          yield* drain;
          assert.equal(yield* status(fix), "queued");
          assert.deepEqual(yield* line(device), without);
        }),
    );
  }

  onDevice(
    "pauses ordinary holders first, then Goes first ones of any priority, for a blocker",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { store, drain, status } = device;
        const urgent = yield* device.add(projectA, "Urgent", needs(["CPU", 40]));
        yield* allocate(device, urgent, "blocker");
        const ordinary = yield* device.add(projectB, "Ordinary", needs(["CPU", 45]));
        yield* drain;

        const fix = yield* device.add(projectB, "Fix", needs(["CPU", 35]));
        yield* block(device, fix);
        yield* drain;
        assert.equal(yield* status(fix), "working");
        assert.notEqual(yield* status(ordinary), "working");
        assert.equal(yield* status(urgent), "working");
        assert.equal(interrupts(world), 1);
        assert.isTrue(
          (yield* notesOf(device, ordinary)).some((text) =>
            text.includes('merge-priority blocker "Fix" needed "CPU"'),
          ),
        );
        assert.isTrue(
          (yield* notesOf(device, fix)).some(
            (text) => text.startsWith("Merge blocker: paused") && text.includes('"Ordinary"'),
          ),
        );

        // The next one needs more than ordinary work holds, so the Goes first ticket steps aside.
        yield* store.saveItem({ ...(yield* device.row(fix)), status: "done" });
        yield* drain;
        const deployFix = yield* device.add(projectB, "Deploy fix", needs(["CPU", 90]));
        yield* block(device, deployFix, "deploy");
        yield* drain;
        yield* drain;
        assert.equal(yield* status(deployFix), "working");
        assert.notEqual(yield* status(urgent), "working");

        // Both go on by themselves once it is done.
        yield* store.saveItem({ ...(yield* device.row(deployFix)), status: "done" });
        yield* drain;
        yield* drain;
        assert.equal(yield* status(urgent), "working");
        assert.equal(yield* status(ordinary), "working");
      }),
  );

  onDevice(
    "hands a blocker on a Manual board the device of another ticket there, which goes on by itself afterwards",
    ["CPU"],
    (device) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        yield* boards.updateBoard({ projectId: projectB, autoDequeue: false });
        const holder = yield* device.add(projectB, "Render", needs(["CPU", 60]));
        const untouched = yield* device.add(projectB, "Untouched");
        yield* boards.startItem(holder.itemId);
        yield* drain;
        // Pressing Start reserves nothing by itself, so its Builder asks.
        const asked = yield* callResourceLease(yield* device.thread(holder), {
          action: "request",
          resource: "CPU",
          amount: 60,
        });
        assert.equal(asked.result.status, "granted");

        // Nobody presses anything from here on.
        const fix = yield* device.add(projectB, "Fix", needs(["CPU", 60]));
        yield* block(device, fix);
        yield* drain;
        yield* drain;
        assert.equal(yield* status(fix), "working");
        assert.deepEqual(yield* device.leases(fix), ["CPU 60 held"]);
        assert.equal(yield* status(holder), "queued");
        assert.ok((yield* device.row(holder)).preemptedAt);

        yield* store.saveItem({ ...(yield* device.row(fix)), status: "done" });
        yield* drain;
        yield* drain;
        assert.equal(yield* status(holder), "working");
        assert.equal(yield* status(untouched), "queued");
      }),
  );

  onDevice(
    "pauses nobody for a blocker it could not free enough for, and says what is in the way",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { drain, status } = device;
        const fixed = yield* device.add(projectA, "Landing", needs(["CPU", 50]));
        const pausable = yield* device.add(projectB, "Could pause", needs(["CPU", 30]));
        yield* drain;
        yield* releasing(device, fixed);
        const fix = yield* device.add(projectB, "Fix", needs(["CPU", 60]));
        yield* block(device, fix);
        yield* drain;
        assert.equal(yield* status(fix), "waiting-resource");
        assert.equal(yield* status(pausable), "working");
        assert.equal(interrupts(world), 0);
        assert.deepEqual(yield* blockerWaitOn(device, projectB), {
          kind: "resource",
          resources: ["CPU"],
          pausing: 0,
          inTheWay: { kind: "busy", title: "Landing" },
        });
      }),
  );

  onDevice(
    "says what a blocker waits for while the paused ticket's job stops",
    ["CPU"],
    (device, world, dirs) =>
      Effect.gen(function* () {
        const { store, drain, status } = device;
        const holder = yield* device.add(projectA, "Render", needs(["CPU", 60]));
        yield* drain;
        const thread = yield* device.thread(holder);
        yield* store.processes!.start(thread, dirs.rootA);
        yield* store.processes!.finishLaunch(thread);
        ownedCommand({ command: "render", args: [], shell: false }, { SOLLA_THREAD_ID: thread });
        const token = currentSession(thread)!;
        world.liveProcesses.set(token, [
          { pid: 7301, group: 7301, session: 7301, started: "500", executable: "render" },
        ]);
        world.stubbornTokens.add(token);

        const fix = yield* device.add(projectB, "Fix", needs(["CPU", 60]));
        yield* block(device, fix);
        yield* drain;
        yield* drain;
        assert.notEqual(yield* status(holder), "working");
        assert.equal(yield* status(fix), "waiting-resource");
        assert.equal(interrupts(world), 1);
        assert.deepEqual(yield* blockerWaitOn(device, projectB), {
          kind: "resource",
          resources: ["CPU"],
          pausing: 1,
        });

        world.stubbornTokens.delete(token);
        world.liveProcesses.delete(token);
        yield* store.processes!.sweep;
        yield* drain;
        assert.equal(yield* status(fix), "working");
        assert.isUndefined(yield* blockerWaitOn(device, projectB));
      }),
  );

  for (const [reason, stall] of [
    ["a hold of its own that cannot run", "hold"],
    ["a ticket paused on a usage limit", "usage"],
  ] as const) {
    onDevice(
      `takes a device from ordinary work on another board that has ${reason}`,
      ["CPU"],
      (device) =>
        Effect.gen(function* () {
          const { store, drain, status } = device;
          const holder = yield* device.add(projectA, "Render", needs(["CPU", 60]));
          yield* drain;
          const stalled = yield* device.add(projectA, "Stalls the board");
          if (stall === "hold") {
            yield* block(device, stalled, "deploy");
            const row = yield* device.row(stalled);
            yield* store.saveItem({
              ...row,
              deployRecovery: { ...row.deployRecovery!, targetBranch: null },
            });
          } else {
            yield* store.saveItem({
              ...(yield* device.row(stalled)),
              status: "needs-you",
              attention: {
                kind: "usage-limit",
                message: "Builder paused on a usage limit.",
                at: HELD_SINCE,
              },
            });
          }
          // A Goes first ticket still leaves such a board alone.
          const goesFirst = yield* device.add(projectB, "Goes first", needs(["CPU", 60]));
          yield* allocate(device, goesFirst, "blocker");
          yield* drain;
          assert.equal(yield* status(holder), "working");

          const fix = yield* device.add(projectB, "Fix", needs(["CPU", 60]));
          yield* block(device, fix);
          yield* drain;
          assert.equal(yield* status(fix), "working");
          assert.ok((yield* device.row(holder)).preemptedAt);
        }),
    );
  }

  onDevice(
    "never has two blockers take a device from each other: the one that asked first keeps it",
    ["CPU"],
    (device, world) =>
      Effect.gen(function* () {
        const { store, drain, status } = device;
        const first = yield* device.add(projectA, "First fix", needs(["CPU", 60]));
        yield* block(device, first);
        yield* drain;
        const second = yield* device.add(projectB, "Second fix", needs(["CPU", 60]));
        yield* block(device, second, "deploy");
        yield* drain;
        yield* drain;
        assert.equal(yield* status(first), "working");
        assert.equal(yield* status(second), "waiting-resource");
        assert.equal(interrupts(world), 0);
        assert.deepEqual(yield* blockerWaitOn(device, projectB), {
          kind: "resource",
          resources: ["CPU"],
          pausing: 0,
          inTheWay: { kind: "blocker", title: "First fix" },
        });
        yield* store.saveItem({ ...(yield* device.row(first)), status: "done" });
        yield* drain;
        assert.equal(yield* status(second), "working");
      }),
  );

  onDevice(
    "lets a running deploy finish, then goes ahead of a deploy that still waits for the device",
    ["CPU"],
    (device, world, dirs) =>
      Effect.gen(function* () {
        const { boards, store, drain, status } = device;
        const deploy = (projectId: ProjectId, workspaceRoot: string) =>
          Effect.gen(function* () {
            yield* boards.updateBoard({
              projectId,
              deployPrompt: "Install the release",
              deployRequiredResources: needs(["CPU", 60]),
            });
            const { releaseId } = yield* boards.deployRelease({
              projectId,
              workspaceRoot: NodeFS.realpathSync(workspaceRoot),
            });
            yield* drain;
            return releaseId;
          });
        const running = yield* deploy(projectA, dirs.rootA);
        const waiting = yield* deploy(projectB, dirs.rootB);
        const reservations = store
          .listDeployReservations()
          .pipe(Effect.map((rows) => new Map(rows.map((row) => [row.releaseId, row.state]))));
        assert.equal((yield* reservations).get(running), "held");
        assert.equal((yield* reservations).get(waiting), "waiting");

        const fix = yield* device.add(projectA, "Fix", needs(["CPU", 60]));
        yield* block(device, fix);
        yield* drain;
        assert.equal(yield* status(fix), "waiting-resource");
        assert.equal((yield* reservations).get(running), "held");
        assert.equal((yield* line(device))[0]?.[0], "Fix");
        assert.equal((yield* blockerWaitOn(device, projectA))?.kind, "resource");

        const release = Option.getOrThrow(yield* store.getRelease(running));
        yield* boards.submitDeployResult({
          threadId: release.deployThreadId!,
          status: "succeeded",
          summary: "Installed.",
        });
        finishWorkerTurn(world, release.deployThreadId!);
        yield* drain;
        yield* drain;
        assert.equal(yield* status(fix), "working");
        assert.deepEqual(yield* device.leases(fix), ["CPU 60 held"]);
        assert.equal((yield* reservations).get(waiting), "waiting");

        yield* store.saveItem({ ...(yield* device.row(fix)), status: "done" });
        yield* drain;
        assert.equal((yield* reservations).get(waiting), "held");
      }),
  );

  it.effect(
    "lets a waiting Goes first ticket on a folder-mode board preempt a worktree board holder while never pausing a folder-mode holder, not even for a blocker",
    () =>
      Effect.gen(function* () {
        const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-folder-preempt-"));
        const folderRoot = NodePath.join(base, "acme-folder");
        const repoRoot = NodePath.join(base, "acme-worktree");
        initRepo(folderRoot);
        // Detached HEAD keeps the board in folder mode without auto-bootstrapping worktrees.
        NodeChildProcess.execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: folderRoot });
        initRepo(repoRoot);
        try {
          const world = makeWorld(folderRoot, repoRoot);
          yield* setup(world, ["GPU"]).pipe(
            Effect.flatMap((device) =>
              Effect.gen(function* () {
                const { boards, store, drain, status } = device;
                yield* boards.updateBoard({
                  projectId: projectA,
                  autoDequeue: false,
                  maxConcurrentAgents: NonNegativeInt.make(1),
                });
                yield* boards.updateBoard({
                  projectId: projectB,
                  autoDequeue: false,
                  maxConcurrentAgents: NonNegativeInt.make(2),
                });

                // Worktree board (Manual) holds GPU 60%; folder-mode Goes first ticket requests GPU 60%.
                const worktreeHolder = yield* device.add(
                  projectB,
                  "Worktree GPU holder",
                  needs(["GPU", 60]),
                );
                const worktreeUntouched = yield* device.add(projectB, "Worktree untouched");
                yield* boards.startItem(worktreeHolder.itemId);
                yield* drain;
                const worktreeHolderThread = yield* device.thread(worktreeHolder);
                assert.equal(
                  (yield* callResourceLease(worktreeHolderThread, {
                    action: "request",
                    resource: "GPU",
                    amount: 60,
                  })).result.status,
                  "granted",
                );

                const folderUrgent = yield* device.add(projectA, "Folder goes first");
                yield* allocate(device, folderUrgent, "blocker");
                yield* boards.startItem(folderUrgent.itemId);
                yield* drain;
                const folderUrgentThread = yield* device.thread(folderUrgent);
                assert.equal(
                  (yield* callResourceLease(folderUrgentThread, {
                    action: "request",
                    resource: "GPU",
                    amount: 60,
                  })).result.status,
                  "waiting",
                );
                finishWorkerTurn(world, folderUrgentThread);

                // Folder board has a free slot now, so it preempts the worktree holder on projectB.
                yield* drain;
                assert.equal(yield* status(folderUrgent), "working");
                assert.equal((yield* device.row(folderUrgent)).workspaceKind, "folder");
                assert.deepEqual(yield* device.leases(folderUrgent), ["GPU 60 held"]);
                assert.equal(yield* status(worktreeHolder), "waiting-resource");
                assert.equal(yield* status(worktreeUntouched), "queued");

                // Finish folderUrgent -> displaced Manual worktree holder auto-resumes.
                finishWorkerTurn(world, folderUrgentThread);
                yield* store.saveItem({ ...(yield* device.row(folderUrgent)), status: "done" });
                yield* drain;
                assert.equal(yield* status(worktreeHolder), "working");
                assert.equal(yield* status(worktreeUntouched), "queued");
                yield* store.saveItem({ ...(yield* device.row(worktreeHolder)), status: "done" });
                yield* drain;

                // Safety boundary: a folder-mode holder is NEVER paused for a worktree Goes first ticket.
                const folderHolder = yield* device.add(projectA, "Folder ordinary holder");
                yield* boards.startItem(folderHolder.itemId);
                yield* drain;
                const folderHolderThread = yield* device.thread(folderHolder);
                assert.equal(
                  (yield* callResourceLease(folderHolderThread, {
                    action: "request",
                    resource: "GPU",
                    amount: 60,
                  })).result.status,
                  "granted",
                );

                const worktreeUrgent = yield* device.add(
                  projectB,
                  "Worktree goes first",
                  needs(["GPU", 60]),
                );
                yield* allocate(device, worktreeUrgent, "blocker");
                yield* boards.updateBoard({ projectId: projectB, autoDequeue: true });
                const interruptsBefore = interrupts(world);
                yield* drain;
                yield* drain;
                assert.equal(yield* status(folderHolder), "working");
                assert.equal((yield* device.row(folderHolder)).workspaceKind, "folder");
                assert.equal(yield* status(worktreeUrgent), "waiting-resource");
                assert.equal(interrupts(world), interruptsBefore);

                // Nor for a board's blocker, which says who has it.
                const fix = yield* device.add(projectB, "Fix", needs(["GPU", 60]));
                yield* block(device, fix);
                yield* drain;
                yield* drain;
                assert.equal(yield* status(folderHolder), "working");
                assert.equal(yield* status(fix), "waiting-resource");
                assert.equal(interrupts(world), interruptsBefore);
                assert.deepEqual(yield* blockerWaitOn(device, projectB), {
                  kind: "resource",
                  resources: ["GPU"],
                  pausing: 0,
                  inTheWay: { kind: "busy", title: "Folder ordinary holder" },
                });
              }),
            ),
            Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-folder" })),
          );
        } finally {
          NodeFS.rmSync(base, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "persists a displaced Manual-board holder's auto-resume across a scheduler restart and clears it on explicit owner move or stop",
    () =>
      Effect.gen(function* () {
        const dirs = makeTempDirs();
        try {
          const world = makeWorld(dirs.rootA, dirs.rootB);
          const databasePath = NodePath.join(dirs.base, "manual-preempt-restart.sqlite");
          const layer = (runtimeEpoch: string) =>
            buildServerLayer({ world, databasePath, runtimeEpoch });

          // Phase 1: preempt an ordinary holder on a 1-slot Manual board so it waits in Queue.
          const { holderId, urgentId, untouchedId } = yield* Effect.gen(function* () {
            const device = yield* setup(world, ["GPU"]);
            const { boards, drain, status } = device;
            yield* boards.updateBoard({
              projectId: projectA,
              autoDequeue: false,
              maxConcurrentAgents: NonNegativeInt.make(2),
            });

            const holder = yield* device.add(projectA, "Displaced across restart");
            const untouched = yield* device.add(projectA, "Untouched across restart");
            yield* boards.startItem(holder.itemId);
            yield* drain;
            const holderThread = yield* device.thread(holder);
            assert.equal(
              (yield* callResourceLease(holderThread, {
                action: "request",
                resource: "GPU",
                amount: 60,
              })).result.status,
              "granted",
            );

            const urgent = yield* device.add(projectA, "Restart blocker");
            yield* allocate(device, urgent, "blocker");
            yield* boards.startItem(urgent.itemId);
            yield* drain;
            const urgentThread = yield* device.thread(urgent);
            assert.equal(
              (yield* callResourceLease(urgentThread, {
                action: "request",
                resource: "GPU",
                amount: 60,
              })).result.status,
              "waiting",
            );
            finishWorkerTurn(world, urgentThread);

            // Narrow to 1 slot so holder stays queued with durable preemptedAt while urgent runs.
            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(1),
            });
            yield* drain;
            assert.equal(yield* status(urgent), "working");
            assert.equal(yield* status(holder), "queued");
            assert.ok((yield* device.row(holder)).preemptedAt);
            assert.equal(yield* status(untouched), "queued");
            assert.isUndefined((yield* device.row(untouched)).preemptedAt);

            return {
              holderId: holder.itemId,
              urgentId: urgent.itemId,
              untouchedId: untouched.itemId,
            };
          }).pipe(Effect.provide(layer("epoch-before")));

          // Phase 2: restart scheduler & boards against the same SQLite DB; holder must auto-resume.
          yield* Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const store = yield* VibeStore;
            const scheduler = yield* VibeScheduler;
            const row = (itemId: VibeItemId) =>
              store.getItem(itemId).pipe(Effect.map(Option.getOrThrow));

            assert.ok((yield* row(holderId)).preemptedAt);
            yield* store.saveItem({ ...(yield* row(urgentId)), status: "done" });
            yield* drainTimes(scheduler, 3);
            assert.equal((yield* row(holderId)).status, "working");
            assert.isUndefined((yield* row(holderId)).preemptedAt);
            assert.equal((yield* row(untouchedId)).status, "queued");

            // Phase 3a: explicit owner move clears preemptedAt so the holder stays queued.
            const holderThread = (yield* row(holderId)).workerThreadId!;
            assert.equal(
              (yield* callResourceLease(holderThread, {
                action: "request",
                resource: "GPU",
                amount: 60,
              })).result.status,
              "granted",
            );
            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(2),
            });
            const urgent2 = yield* boards.createItem({
              projectId: projectA,
              title: "Second blocker",
              description: "Acme work",
              priority: "blocker",
              priorityResourceAllocation: true,
            });
            yield* boards.startItem(urgent2.itemId);
            yield* drainTimes(scheduler, 3);
            const urgent2Thread = (yield* row(urgent2.itemId)).workerThreadId!;
            assert.equal(
              (yield* callResourceLease(urgent2Thread, {
                action: "request",
                resource: "GPU",
                amount: 60,
              })).result.status,
              "waiting",
            );
            finishWorkerTurn(world, urgent2Thread);
            yield* boards.updateBoard({
              projectId: projectA,
              maxConcurrentAgents: NonNegativeInt.make(1),
            });
            yield* drainTimes(scheduler, 3);
            assert.equal((yield* row(urgent2.itemId)).status, "working");
            assert.equal((yield* row(holderId)).status, "queued");
            assert.ok((yield* row(holderId)).preemptedAt);

            // Owner explicitly moves holder to the bottom of Queue -> clears auto-resume.
            yield* boards.moveItem({ itemId: holderId, beforeItemId: null });
            assert.isUndefined((yield* row(holderId)).preemptedAt);
            yield* store.saveItem({ ...(yield* row(urgent2.itemId)), status: "done" });
            yield* drainTimes(scheduler, 3);
            assert.equal((yield* row(holderId)).status, "queued");
            assert.equal((yield* row(untouchedId)).status, "queued");

            // Phase 3b: explicit owner stop on a working item clears auto-resume and stays queued.
            yield* boards.startItem(holderId);
            yield* drainTimes(scheduler, 2);
            assert.equal((yield* row(holderId)).status, "working");
            yield* boards.moveItem({
              itemId: holderId,
              beforeItemId: null,
              pauseAutoDequeue: true,
            });
            assert.equal((yield* row(holderId)).status, "queued");
            assert.isUndefined((yield* row(holderId)).preemptedAt);
            yield* drainTimes(scheduler, 2);
            assert.equal((yield* row(holderId)).status, "queued");
          }).pipe(Effect.provide(layer("epoch-after")));
        } finally {
          dirs.cleanup();
        }
      }),
  );

  it("plans the fewest pauses, and none when they would not be enough", () => {
    const id = (value: string) => value as VibeItemId;
    const need = (resourceKey: string, amount: number) => ({
      resourceKey,
      resourceName: VibeHostResourceName.make(resourceKey),
      amount,
    });
    const uses = (itemId: string, amounts: Record<string, number>) => ({
      itemId: id(itemId),
      amounts: new Map(Object.entries(amounts)),
    });
    const left = new Map([
      ["cpu", 10],
      ["gpu", 0],
    ]);
    const low = uses("low", { cpu: 30 });
    const both = uses("both", { cpu: 40, gpu: 50 });
    const high = uses("high", { cpu: 50 });
    const plan = (needsNow: ReadonlyArray<ReturnType<typeof need>>) =>
      planDeviceHandover(needsNow, left, [low, both, high])?.map(String) ?? null;
    assert.deepEqual(plan([need("cpu", 10)]), []);
    assert.deepEqual(plan([need("cpu", 40)]), ["low"]);
    // One that frees enough alone, rather than two.
    assert.deepEqual(plan([need("cpu", 50)]), ["both"]);
    assert.deepEqual(plan([need("cpu", 80)]), ["low", "both"]);
    // Everything it needs has to fit together.
    assert.deepEqual(plan([need("cpu", 40), need("gpu", 40)]), ["both"]);
    assert.isNull(plan([need("cpu", 40), need("gpu", 60)]));
    // Nothing can be freed on a resource that a deployment is waiting for.
    assert.isNull(plan([need("memory", 1)]));
  });
});

describe("Memory for Solla's typecheck at hand-in", () => {
  const memoryBoard = Effect.fn("test.memoryBoard")(function* (capacity: number) {
    yield* runMigrations();
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    yield* boards.updateBoard({
      projectId: projectA,
      maxConcurrentAgents: NonNegativeInt.make(2),
      hostResources: [
        {
          name: VibeHostResourceName.make("Memory"),
          mode: "count",
          capacity: NonNegativeInt.make(capacity),
        },
      ],
    });
    const items = [];
    for (const title of ["Tidy imports", "Rename a type"])
      items.push(yield* boards.createItem({ projectId: projectA, title, description: "Small." }));
    yield* drainTimes(scheduler, 4);
    const threads: ThreadId[] = [];
    const store = yield* VibeStore;
    for (const { itemId } of items) {
      const item = Option.getOrThrow(yield* store.getItem(itemId));
      assert.strictEqual(item.status, "working");
      threads.push(item.workerThreadId!);
    }
    const held = store
      .listResourceLeases()
      .pipe(Effect.map((leases) => leases.map((lease) => [lease.threadId, lease.state])));
    return { boards, threads: threads as [ThreadId, ThreadId], held };
  });
  const withWorld = <A, E>(
    test: (
      world: HarnessWorld,
    ) => Effect.Effect<A, E, VibeBoards | VibeScheduler | VibeStore | SqlClient.SqlClient>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(makeTempDirs),
      (dirs) => {
        const world = makeWorld(dirs.rootA, dirs.rootB);
        return test(world).pipe(
          Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-1" })),
        );
      },
      (dirs) => Effect.sync(dirs.cleanup),
    );

  it.effect("refuses at once when memory is taken, without queueing the item for it", () =>
    withWorld(() =>
      Effect.gen(function* () {
        const { boards, threads, held } = yield* memoryBoard(1);
        const [busy, handingIn] = threads;
        yield* callResourceLease(busy, { action: "request", resource: "Memory" });
        assert.deepStrictEqual(yield* boards.reserveHandInMemory(handingIn), {
          ok: false,
          reason: "other work has reserved this computer's memory",
        });
        assert.deepStrictEqual(yield* held, [[busy, "held"]]);
        const item = Option.getOrThrow(yield* boards.store.getItemByWorkerThread(handingIn));
        assert.strictEqual(item.status, "working");
      }),
    ),
  );

  it.effect("keeps the reservation when the Builder's turn ends, until the check is done", () =>
    withWorld((world) =>
      Effect.gen(function* () {
        const { boards, threads, held } = yield* memoryBoard(1);
        const [handingIn] = threads;
        const reserved = yield* boards.reserveHandInMemory(handingIn);
        assert.ok(reserved.ok);
        const shell = world.shells.get(handingIn)!;
        world.shells.set(handingIn, {
          ...shell,
          session: { ...shell.session!, status: "stopped", activeTurnId: null },
        });
        yield* boards.reconcileResourceLeases();
        assert.deepStrictEqual(yield* held, [[handingIn, "held"]]);
        yield* reserved.release;
        assert.deepStrictEqual(yield* held, []);
      }),
    ),
  );

  it.effect("frees a reservation that outlived a restart once the Builder's turn is over", () =>
    withWorld((world) =>
      Effect.gen(function* () {
        const { boards, threads, held } = yield* memoryBoard(1);
        const [handingIn] = threads;
        assert.ok((yield* boards.reserveHandInMemory(handingIn)).ok);
        // A new server knows nothing of the check the old one was running.
        serverHeldLeases.clear();
        const shell = world.shells.get(handingIn)!;
        world.shells.set(handingIn, {
          ...shell,
          session: { ...shell.session!, status: "stopped", activeTurnId: null },
        });
        yield* boards.reconcileResourceLeases();
        assert.deepStrictEqual(yield* held, []);
      }),
    ),
  );

  it.effect("uses what the Builder holds already, and leaves it alone afterwards", () =>
    withWorld(() =>
      Effect.gen(function* () {
        const { boards, threads, held } = yield* memoryBoard(1);
        const [handingIn] = threads;
        yield* callResourceLease(handingIn, { action: "request", resource: "Memory" });
        const own = yield* boards.reserveHandInMemory(handingIn);
        assert.ok(own.ok);
        yield* own.release;
        assert.deepStrictEqual(yield* held, [[handingIn, "held"]]);
        yield* callResourceLease(handingIn, { action: "release", resource: "Memory" });

        // Asked for by the chat while the check runs, it becomes the chat's.
        const taken = yield* boards.reserveHandInMemory(handingIn);
        assert.ok(taken.ok);
        yield* callResourceLease(handingIn, { action: "request", resource: "Memory" });
        yield* taken.release;
        assert.deepStrictEqual(yield* held, [[handingIn, "held"]]);
      }),
    ),
  );

  it.effect("reserves nothing on a computer whose owner does not budget memory", () =>
    withWorld(() =>
      Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const reserved = yield* boards.reserveHandInMemory(ThreadId.make("vibe-item:none:1"));
        assert.strictEqual(reserved.ok, true);
      }),
    ),
  );
});

describe("Vibe Reviewer host resource leases", () => {
  const withWorld = <A, E>(
    test: (
      world: HarnessWorld,
      dirs: ReturnType<typeof makeTempDirs>,
    ) => Effect.Effect<A, E, VibeBoards | VibeScheduler | VibeStore | SqlClient.SqlClient>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(makeTempDirs),
      (dirs) => {
        const world = makeWorld(dirs.rootA, dirs.rootB);
        return test(world, dirs).pipe(
          Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-rev-1" })),
        );
      },
      (dirs) => Effect.sync(dirs.cleanup),
    );

  const settleTurnCompleted = (
    world: HarnessWorld,
    threadId: ThreadId,
    completedAt: string,
    turnId = "turn-1",
  ) => {
    const existing = world.shells.get(threadId);
    if (!existing) return;
    world.shells.set(threadId, {
      ...existing,
      session: existing.session
        ? { ...existing.session, status: "ready", activeTurnId: null, updatedAt: completedAt }
        : null,
      latestTurn: {
        turnId: turnId as never,
        state: "completed",
        requestedAt: completedAt,
        startedAt: completedAt,
        completedAt,
        assistantMessageId: null,
      },
      updatedAt: completedAt,
    });
  };

  const submitWorkWithInspection = Effect.fn("test.submitWorkWithInspection")(function* (
    boards: typeof VibeBoards.Service,
    workerThreadId: ThreadId,
    summary: string,
    fast = false,
  ) {
    if (fast) {
      yield* boards.submitWork({ threadId: workerThreadId, summary });
      return;
    }
    const statusText = yield* boards.reportProgress({
      threadId: workerThreadId,
      text: "Check inspection status.",
      inspection: { action: "status" },
    });
    const parsed = decodeJson(statusText ?? "{}") as {
      readonly revision?: string;
      readonly criteria?: ReadonlyArray<{ readonly id: string }>;
    };
    const revision = parsed.revision;
    if (revision) {
      const checks = (parsed.criteria ?? [{ id: "C1" }]).map((c) => ({
        criterion: c.id as `C${number}`,
        kind: "behavior" as const,
        status: "passed" as const,
        expected: "Shader lighting pass outputs non-zero specular intensity without clipping.",
        risk: "Shader lighting pass could drop specular highlights or clip to black under load.",
        steps:
          "Rendered lighting test scene in headless harness and read back shader lighting output.",
        observed: "Shader lighting pass rendered specular intensity 0.72 with zero clipped pixels.",
        artifact: "src/lighting.ts:42",
      }));
      if (checks.length > 0) {
        yield* boards.reportProgress({
          threadId: workerThreadId,
          text: "Recorded inspection checks.",
          inspection: { action: "record", revision, checks },
        });
      }
      yield* boards.submitWork({
        threadId: workerThreadId,
        summary,
        inspectionRevision: revision,
      });
      return revision;
    }
    yield* boards.submitWork({ threadId: workerThreadId, summary });
    return null;
  });

  const handInAndStartReview = Effect.fn("test.handInAndStartReview")(function* (
    world: HarnessWorld,
    boards: typeof VibeBoards.Service,
    scheduler: typeof VibeScheduler.Service,
    store: typeof VibeStore.Service,
    itemId: VibeItemId,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const working = Option.getOrThrow(yield* store.getItem(itemId));
    assert.strictEqual(working.status, "working");
    const workerThreadId = working.workerThreadId!;
    const inspectionRevision = yield* submitWorkWithInspection(
      boards,
      workerThreadId,
      "Implemented and verified.",
      working.fastMode === true,
    );
    const completedAt = DateTime.formatIso(yield* DateTime.now);
    const turnId = `turn-builder-${itemId}-${working.promptSeq}`;
    if (working.promptMessageId) {
      yield* sql`
        INSERT OR REPLACE INTO projection_turns
          (thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at, checkpoint_files_json)
        VALUES (
          ${workerThreadId}, ${turnId}, ${working.promptMessageId}, 'completed',
          ${completedAt}, ${completedAt}, ${completedAt}, '[]'
        )
      `;
    }
    settleTurnCompleted(world, workerThreadId, completedAt, turnId);
    yield* scheduler.drain;
    yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1));
    yield* drainTimes(scheduler, 5);
    const updated = Option.getOrThrow(yield* store.getItem(itemId));
    const review =
      updated.activeReviewId !== null
        ? Option.getOrNull(yield* store.getReview(updated.activeReviewId as never))
        : null;
    return { item: updated, review, inspectionRevision };
  });

  it.effect(
    "allows active assigned Reviewer on-demand request, status, revise, and release via vibe_resource_lease, rejects closed/stale/unrelated review threads, and releases idle ended-turn holds",
    () =>
      withWorld((world) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const gpu = VibeHostResourceName.make("GPU");
          const editor = VibeHostResourceName.make("Unity Editor");
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(2),
            hostResources: [
              { name: gpu, mode: "percentage", capacity: NonNegativeInt.make(90) },
              { name: editor, mode: "count", capacity: NonNegativeInt.make(1) },
            ],
          });

          const created = yield* boards.createItem({
            projectId: projectA,
            title: "Verify shader lighting",
            description: "Small.",
          });
          yield* drainTimes(scheduler, 4);
          const { item, review } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            created.itemId,
          );
          assert.strictEqual(item.status, "reviewing");
          assert.isNotNull(review);
          const reviewerThreadId = review!.reviewerThreadId;
          assert.isNotNull(review!.promptDispatchedAt);

          // 1. Active Reviewer requests an on-demand lease -> granted & bound to reviewerThreadId.
          const req = yield* callResourceLease(reviewerThreadId, {
            action: "request",
            resource: "Unity Editor",
          });
          assert.strictEqual(req.result.status, "granted");
          const heldLeases = yield* store.listItemResourceLeases(created.itemId);
          assert.strictEqual(heldLeases.length, 1);
          assert.strictEqual(heldLeases[0]?.threadId, reviewerThreadId);
          assert.strictEqual(heldLeases[0]?.origin, "on-demand");
          assert.strictEqual(heldLeases[0]?.state, "held");

          // 2. Reconciling while the Reviewer turn is active keeps on-demand Reviewer lease valid.
          yield* boards.reconcileResourceLeases();
          assert.strictEqual((yield* store.listItemResourceLeases(created.itemId)).length, 1);

          // 3. Reviewer inspects live status.
          const statusRes = yield* callResourceLease(reviewerThreadId, { action: "status" });
          assert.strictEqual(statusRes.result.status, "ok");
          const editorEntry = statusRes.result.resources?.find((r) => r.name === "Unity Editor");
          assert.strictEqual(editorEntry?.myState, "held");
          assert.strictEqual(editorEntry?.used, 1);

          // 4. Reviewer revises requiredResources live -> creates reserved lease bound to reviewerThreadId.
          const reviseRes = yield* callResourceLease(reviewerThreadId, {
            action: "revise",
            requiredResources: [{ resource: "GPU", amount: 40, unit: "percent" }],
          });
          assert.strictEqual(reviseRes.result.status, "updated");
          const bothLeases = yield* store.listItemResourceLeases(created.itemId);
          assert.strictEqual(bothLeases.length, 2);
          assert.isTrue(bothLeases.every((lease) => lease.threadId === reviewerThreadId));

          // 5. Unrelated review thread is rejected for request, release, status, and revise.
          const unrelatedReviewer = ThreadId.make("vibe-review:unrelated-item:1");
          for (const action of ["request", "release", "status", "revise"] as const) {
            const rejected = yield* Effect.result(
              callResourceLease(unrelatedReviewer, {
                action,
                ...(action === "request" ? { resource: "GPU", amount: 20, unit: "percent" } : {}),
                ...(action === "revise" ? { requiredResources: [] } : {}),
              }),
            );
            assert.strictEqual(
              rejected._tag,
              "Failure",
              `Expected ${action} to reject unrelated review thread`,
            );
          }

          // 6. Builder cannot release the Reviewer's leases during active review.
          const builderRelease = yield* Effect.result(
            callResourceLease(item.workerThreadId!, {
              action: "release",
              resource: "Unity Editor",
            }),
          );
          assert.strictEqual(builderRelease._tag, "Failure");

          // 7. Reviewer releases GPU via revise=[] and tests idle ended-turn on-demand release on Unity Editor.
          yield* callResourceLease(reviewerThreadId, { action: "revise", requiredResources: [] });
          assert.strictEqual((yield* store.listItemResourceLeases(created.itemId)).length, 1);
          settleTurnCompleted(world, reviewerThreadId, "2099-01-01T00:00:00.000Z");
          yield* boards.reconcileResourceLeases();
          assert.deepStrictEqual(yield* store.listItemResourceLeases(created.itemId), []);

          // 8. Re-acquire and explicitly release via action='release'.
          world.shells.set(reviewerThreadId, {
            ...world.shells.get(reviewerThreadId)!,
            session: {
              ...world.shells.get(reviewerThreadId)!.session!,
              status: "running",
            },
          });
          yield* callResourceLease(reviewerThreadId, {
            action: "request",
            resource: "Unity Editor",
          });
          const rel = yield* callResourceLease(reviewerThreadId, {
            action: "release",
            resource: "Unity Editor",
          });
          assert.strictEqual(rel.result.status, "released");
          assert.deepStrictEqual(yield* store.listItemResourceLeases(created.itemId), []);

          // 9. Closed review thread is rejected for all actions.
          yield* store.saveReview({
            ...review!,
            status: "passed",
            completedAt: IsoDateTime.make("2026-12-28T12:10:00.000Z"),
          });
          for (const action of ["request", "release", "status", "revise"] as const) {
            const rejected = yield* Effect.result(
              callResourceLease(reviewerThreadId, {
                action,
                ...(action === "request" ? { resource: "GPU", amount: 20, unit: "percent" } : {}),
                ...(action === "revise" ? { requiredResources: [] } : {}),
              }),
            );
            assert.strictEqual(
              rejected._tag,
              "Failure",
              `Expected ${action} to reject closed review thread`,
            );
          }
        }),
      ),
  );

  it.effect(
    "parks contended Reviewer request in waiting-resource, frees the concurrency slot, waits for reviewer wind-down without review-not-submitted, and resumes reviewerThreadId in reviewing",
    () =>
      withWorld((world) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const gpu = VibeHostResourceName.make("GPU");
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(1),
            hostResources: [{ name: gpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
          });
          yield* boards.updateBoard({
            projectId: projectB,
            maxConcurrentAgents: NonNegativeInt.make(1),
          });

          // Project B Builder holds GPU 50%.
          const holderB = yield* boards.createItem({
            projectId: projectB,
            title: "Project B GPU worker",
            description: "Small.",
          });
          const item1 = yield* boards.createItem({
            projectId: projectA,
            title: "Item under review",
            description: "Small.",
          });
          yield* drainTimes(scheduler, 4);
          const holderBThread = Option.getOrThrow(
            yield* store.getItem(holderB.itemId),
          ).workerThreadId!;
          const grantB = yield* callResourceLease(holderBThread, {
            action: "request",
            resource: "GPU",
            amount: 50,
            unit: "percent",
          });
          assert.strictEqual(grantB.result.status, "granted");

          // Item 1 hands in and starts reviewing on project A (using its 1 slot).
          const { review: review1 } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            item1.itemId,
          );
          assert.isNotNull(review1);
          const reviewerThreadId = review1!.reviewerThreadId;
          const initialPromptMsgId = review1!.promptMessageId;
          const initialDispatchedAt = review1!.promptDispatchedAt;
          assert.isNotNull(initialDispatchedAt);

          // Queue routine item 2 on project A (cannot start while slot is held by review 1).
          const item2 = yield* boards.createItem({
            projectId: projectA,
            title: "Routine queued item",
            description: "Small.",
          });
          yield* drainTimes(scheduler, 2);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(item2.itemId)).status,
            "queued",
          );

          // Reviewer 1 requests GPU 50% (50 + 50 > 90) -> enters waiting-resource, frees slot!
          const waitRes = yield* callResourceLease(reviewerThreadId, {
            action: "request",
            resource: "GPU",
            amount: 50,
            unit: "percent",
          });
          assert.strictEqual(waitRes.result.status, "waiting");
          assert.strictEqual(waitRes.result.position, 1);

          const snapWhileWaiting = yield* boards.snapshot(projectA);
          const waitingCard = snapWhileWaiting.items.find((i) => i.itemId === item1.itemId);
          assert.strictEqual(waitingCard?.status, "waiting-resource");
          assert.strictEqual(waitingCard?.resourceWait?.role, "reviewer");
          assert.strictEqual(waitingCard?.resourceWait?.state, "waiting");
          assert.strictEqual(waitingCard?.resourceWait?.position, 1);

          // Routine item 2 claims the freed concurrency slot immediately while Reviewer 1 waits!
          yield* drainTimes(scheduler, 3);
          const workingItem2 = Option.getOrThrow(yield* store.getItem(item2.itemId));
          assert.strictEqual(workingItem2.status, "working");

          // Project B releases GPU -> Reviewer 1's lease becomes granted, but turn 1 is still active.
          yield* callResourceLease(holderBThread, { action: "release", resource: "GPU" });
          assert.strictEqual(
            (yield* store.listItemResourceLeases(item1.itemId))[0]?.state,
            "granted",
          );
          // Move item 2 out of the slot so slot is free, while Reviewer 1's turn 1 is STILL running.
          yield* boards.moveItem({ itemId: item2.itemId, beforeItemId: null });
          yield* boards.updateBoard({ projectId: projectA, status: "running", autoDequeue: true });
          const turnStartsBeforeWindDown = world.commands.filter(
            (c) => c.type === "thread.turn.start" && c.threadId === reviewerThreadId,
          ).length;
          yield* drainTimes(scheduler, 2);
          // turnWindingDown saw reviewerThreadId still running -> stays waiting-resource, no premature dispatch!
          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(item1.itemId)).status,
            "waiting-resource",
          );
          assert.strictEqual(
            world.commands.filter(
              (c) => c.type === "thread.turn.start" && c.threadId === reviewerThreadId,
            ).length,
            turnStartsBeforeWindDown,
          );

          // Reviewer 1 finishes turn 1 with AGENT_STOP -> settled without grading (no review-not-submitted!).
          settleTurnCompleted(world, reviewerThreadId, "2026-12-28T12:00:05.000Z");

          // Next drain runs grantedLead -> resumes Reviewer 1 into `reviewing` and dispatches to reviewerThreadId!
          yield* drainTimes(scheduler, 2);
          const resumedItem = Option.getOrThrow(yield* store.getItem(item1.itemId));
          const resumedReview = Option.getOrThrow(yield* store.getReview(review1!.reviewId));
          assert.strictEqual(resumedItem.status, "reviewing");
          assert.strictEqual(resumedItem.attention, null);
          assert.strictEqual(resumedItem.activeReviewId, review1!.reviewId);
          assert.strictEqual(resumedReview.status, "running");
          assert.notStrictEqual(resumedReview.promptMessageId, initialPromptMsgId);
          assert.isNotNull(resumedReview.promptDispatchedAt);

          const reviewerTurnStarts = world.commands.filter(
            (c): c is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
              c.type === "thread.turn.start" && c.threadId === reviewerThreadId,
          );
          assert.strictEqual(reviewerTurnStarts.length, turnStartsBeforeWindDown + 1);
          const resumeTurn = reviewerTurnStarts.at(-1)!;
          assert.strictEqual(resumeTurn.message.messageId, resumedReview.promptMessageId);
          assert.include(resumeTurn.message.text, 'Device resource lease granted for "GPU (50%)"');

          // Held lease is bound to reviewerThreadId and survives reconciliation.
          yield* boards.reconcileResourceLeases();
          const leasesAfterResume = yield* store.listItemResourceLeases(item1.itemId);
          assert.strictEqual(leasesAfterResume.length, 1);
          assert.strictEqual(leasesAfterResume[0]?.state, "held");
          assert.strictEqual(leasesAfterResume[0]?.threadId, reviewerThreadId);
        }),
      ),
  );

  it.effect(
    "applies Goes first priority preemption for a contended Reviewer and resumes the Reviewer in reviewing",
    () =>
      withWorld((world) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const gpu = VibeHostResourceName.make("GPU");
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(2),
            hostResources: [{ name: gpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
          });

          const ordinary = yield* boards.createItem({
            projectId: projectA,
            title: "Ordinary GPU build",
            description: "Small.",
            requiredResources: [
              { resource: gpu, amount: NonNegativeInt.make(50), unit: "percent" },
            ],
          });
          const priorityTicket = yield* boards.createItem({
            projectId: projectA,
            title: "Urgent review ticket",
            description: "Small.",
            priorityResourceAllocation: true,
          });
          yield* drainTimes(scheduler, 4);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(ordinary.itemId)).status,
            "working",
          );

          // Urgent ticket hands in and enters reviewing.
          const { review: urgentReview } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            priorityTicket.itemId,
          );
          assert.isNotNull(urgentReview);
          const reviewerThreadId = urgentReview!.reviewerThreadId;

          // Urgent Reviewer requests GPU 50% -> enters waiting-resource, ends its turn.
          const req = yield* callResourceLease(reviewerThreadId, {
            action: "request",
            resource: "GPU",
            amount: 50,
            unit: "percent",
          });
          assert.strictEqual(req.result.status, "waiting");
          settleTurnCompleted(world, reviewerThreadId, "2026-12-28T12:00:05.000Z");

          // Scheduler freeDevices preempts the ordinary GPU holder and grants GPU to the urgent Reviewer!
          const ordinaryThreadId = Option.getOrThrow(
            yield* store.getItem(ordinary.itemId),
          ).workerThreadId!;
          yield* drainTimes(scheduler, 4);
          const afterOrdinary = Option.getOrThrow(yield* store.getItem(ordinary.itemId));
          const afterUrgent = Option.getOrThrow(yield* store.getItem(priorityTicket.itemId));
          assert.isTrue(
            world.commands.some(
              (c) => c.type === "thread.turn.interrupt" && c.threadId === ordinaryThreadId,
            ),
          );
          // Ordinary holder was paused and now waits behind the urgent Reviewer for GPU.
          assert.strictEqual(afterOrdinary.status, "waiting-resource");
          assert.strictEqual(afterUrgent.status, "reviewing");
          const urgentLeases = yield* store.listItemResourceLeases(priorityTicket.itemId);
          assert.strictEqual(urgentLeases.length, 1);
          assert.strictEqual(urgentLeases[0]?.state, "held");
          assert.strictEqual(urgentLeases[0]?.threadId, reviewerThreadId);
        }),
      ),
  );

  it.effect(
    "pauses only the ordinary review on the blocker's own board when that frees enough CPU",
    () =>
      withWorld((world) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const cpu = VibeHostResourceName.make("CPU");
          const needsCpu = (amount: number) => [
            { resource: cpu, amount: NonNegativeInt.make(amount), unit: "percent" as const },
          ];
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(4),
            hostResources: [{ name: cpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
          });
          const statusOf = (item: { readonly itemId: VibeItemId }) =>
            store.getItem(item.itemId).pipe(Effect.map((row) => Option.getOrThrow(row).status));
          const reviewed = yield* boards.createItem({
            projectId: projectA,
            title: "Ordinary work in review",
            description: "Small.",
            requiredResources: needsCpu(45),
          });
          yield* drainTimes(scheduler, 4);
          yield* handInAndStartReview(world, boards, scheduler, store, reviewed.itemId);
          assert.strictEqual(yield* statusOf(reviewed), "reviewing");
          const goesFirst = yield* boards.createItem({
            projectId: projectA,
            title: "Goes first work",
            description: "Small.",
            priorityResourceAllocation: true,
            requiredResources: needsCpu(40),
          });
          yield* drainTimes(scheduler, 4);
          assert.strictEqual(yield* statusOf(goesFirst), "working");

          const fix = yield* boards.createItem({
            projectId: projectA,
            title: "Merge fix",
            description: "Small.",
            requiredResources: needsCpu(35),
          });
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(fix.itemId)),
            mergePriority: true,
          });
          // Nobody hands in, releases or presses anything.
          yield* drainTimes(scheduler, 4);
          assert.strictEqual(yield* statusOf(fix), "working");
          assert.strictEqual(yield* statusOf(goesFirst), "working");
          const paused = Option.getOrThrow(yield* store.getItem(reviewed.itemId));
          assert.strictEqual(paused.status, "queued");
          assert.ok(paused.preemptedAt);
        }),
      ),
  );

  it.effect(
    "gives a blocker's Reviewer the device of a Goes first ticket on another, Manual board",
    () =>
      withWorld((world) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const gpu = VibeHostResourceName.make("GPU");
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(2),
            hostResources: [{ name: gpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
          });
          yield* boards.updateBoard({ projectId: projectB, autoDequeue: false });
          const statusOf = (item: { readonly itemId: VibeItemId }) =>
            store.getItem(item.itemId).pipe(Effect.map((row) => Option.getOrThrow(row).status));
          const goesFirst = yield* boards.createItem({
            projectId: projectB,
            title: "Goes first render",
            description: "Small.",
            priority: "blocker",
            priorityResourceAllocation: true,
            requiredResources: [
              { resource: gpu, amount: NonNegativeInt.make(50), unit: "percent" },
            ],
          });
          yield* boards.startItem(goesFirst.itemId);
          const fix = yield* boards.createItem({
            projectId: projectA,
            title: "Merge fix",
            description: "Small.",
          });
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(fix.itemId)),
            mergePriority: true,
          });
          yield* drainTimes(scheduler, 4);
          const holderThread = Option.getOrThrow(
            yield* store.getItem(goesFirst.itemId),
          ).workerThreadId!;
          const held = yield* callResourceLease(holderThread, {
            action: "request",
            resource: "GPU",
            amount: 50,
          });
          assert.strictEqual(held.result.status, "granted");

          const { review } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            fix.itemId,
          );
          const reviewerThreadId = review!.reviewerThreadId;
          const asked = yield* callResourceLease(reviewerThreadId, {
            action: "request",
            resource: "GPU",
            amount: 50,
          });
          assert.strictEqual(asked.result.status, "waiting");
          settleTurnCompleted(world, reviewerThreadId, "2026-12-28T12:00:05.000Z");
          yield* drainTimes(scheduler, 4);
          assert.strictEqual(yield* statusOf(fix), "reviewing");
          const [lease] = yield* store.listItemResourceLeases(fix.itemId);
          assert.strictEqual(lease?.state, "held");
          assert.strictEqual(lease?.threadId, reviewerThreadId);
          assert.notStrictEqual(yield* statusOf(goesFirst), "working");

          // The paused ticket goes on by itself, on its Manual board too.
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(fix.itemId)),
            status: "done",
          });
          yield* drainTimes(scheduler, 4);
          assert.strictEqual(yield* statusOf(goesFirst), "working");
        }),
      ),
  );

  it.effect(
    "returns a waiting-resource Reviewer cleanly to reviewing when releasing its wait or turning off saved reservations",
    () =>
      withWorld((world) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const gpu = VibeHostResourceName.make("GPU");
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(2),
            hostResources: [{ name: gpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
          });
          yield* boards.updateBoard({
            projectId: projectB,
            maxConcurrentAgents: NonNegativeInt.make(1),
          });

          // Project B holds GPU 50%.
          const holderB = yield* boards.createItem({
            projectId: projectB,
            title: "Project B holder",
            description: "Small.",
            requiredResources: [
              { resource: gpu, amount: NonNegativeInt.make(50), unit: "percent" },
            ],
          });
          const itemA = yield* boards.createItem({
            projectId: projectA,
            title: "Reviewer release-wait test",
            description: "Small.",
          });
          yield* drainTimes(scheduler, 4);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(holderB.itemId)).status,
            "working",
          );

          // 1. Mid-review on-demand wait cleared by Reviewer calling release -> returns to reviewing (not queued).
          const { review } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            itemA.itemId,
          );
          assert.isNotNull(review);
          const reviewerThreadId = review!.reviewerThreadId;
          const waited = yield* callResourceLease(reviewerThreadId, {
            action: "request",
            resource: "GPU",
            amount: 50,
            unit: "percent",
          });
          assert.strictEqual(waited.result.status, "waiting");
          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(itemA.itemId)).status,
            "waiting-resource",
          );
          yield* callResourceLease(reviewerThreadId, { action: "release", resource: "GPU" });
          const afterRelease = Option.getOrThrow(yield* store.getItem(itemA.itemId));
          assert.strictEqual(afterRelease.status, "reviewing");
          assert.strictEqual(afterRelease.activeReviewId, review!.reviewId);

          // 2. Pre-start Reviewer wait cleared when owner turns off saved reservations -> resumes reviewing (not queued).
          const itemC = yield* boards.createItem({
            projectId: projectA,
            title: "Pre-start review wait cleared",
            description: "Small.",
            requiredResources: [
              { resource: gpu, amount: NonNegativeInt.make(50), unit: "percent" },
            ],
          });
          // Temporarily release B so itemC's Builder can run and submit, then B re-acquires before startReview.
          const holderBThread = Option.getOrThrow(
            yield* store.getItem(holderB.itemId),
          ).workerThreadId!;
          yield* callResourceLease(holderBThread, { action: "release", resource: "GPU" });
          yield* drainTimes(scheduler, 4);
          const workingC = Option.getOrThrow(yield* store.getItem(itemC.itemId));
          assert.strictEqual(workingC.status, "working");
          yield* submitWorkWithInspection(boards, workingC.workerThreadId!, "Done.");
          const sql = yield* SqlClient.SqlClient;
          const doneAtC = DateTime.formatIso(yield* DateTime.now);
          if (workingC.promptMessageId) {
            yield* sql`
              INSERT OR REPLACE INTO projection_turns
                (thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at, checkpoint_files_json)
              VALUES (
                ${workingC.workerThreadId!}, ${`turn-c-${workingC.promptSeq}`}, ${workingC.promptMessageId}, 'completed',
                ${doneAtC}, ${doneAtC}, ${doneAtC}, '[]'
              )
            `;
          }
          settleTurnCompleted(
            world,
            workingC.workerThreadId!,
            doneAtC,
            `turn-c-${workingC.promptSeq}`,
          );
          // Project B re-takes GPU 50% before startReview runs.
          yield* callResourceLease(holderBThread, {
            action: "request",
            resource: "GPU",
            amount: 50,
            unit: "percent",
          });
          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1));
          yield* drainTimes(scheduler, 4);
          const waitingC = Option.getOrThrow(yield* store.getItem(itemC.itemId));
          assert.strictEqual(waitingC.status, "waiting-resource");
          assert.isNotNull(waitingC.activeReviewId);

          // Owner turns off saved reservations on itemC -> returns straight to reviewing!
          yield* boards.updateItem({ itemId: itemC.itemId, requiredResources: [] });
          const resumedC = Option.getOrThrow(yield* store.getItem(itemC.itemId));
          assert.strictEqual(resumedC.status, "reviewing");
          assert.strictEqual(resumedC.activeReviewId, waitingC.activeReviewId);
        }),
      ),
  );

  it.effect(
    "pre-reserves saved requiredResources on non-fast review start and skips pre-reservation on fastMode reviews while allowing on-demand requests",
    () =>
      withWorld((world) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const gpu = VibeHostResourceName.make("GPU");
          const cpu = VibeHostResourceName.make("CPU");
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(2),
            hostResources: [
              { name: gpu, mode: "percentage", capacity: NonNegativeInt.make(90) },
              { name: cpu, mode: "percentage", capacity: NonNegativeInt.make(90) },
            ],
          });
          yield* boards.updateBoard({
            projectId: projectB,
            maxConcurrentAgents: NonNegativeInt.make(1),
          });

          // 1. Non-fast ticket with saved GPU 50%: when GPU is free on review start, Reviewer reserves it immediately.
          const standardItem = yield* boards.createItem({
            projectId: projectA,
            title: "Standard heavy review",
            description: "Small.",
            requiredResources: [
              { resource: gpu, amount: NonNegativeInt.make(50), unit: "percent" },
            ],
          });
          yield* drainTimes(scheduler, 4);
          const { item: stdReviewing, review: stdReview } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            standardItem.itemId,
          );
          assert.strictEqual(stdReviewing.status, "reviewing");
          assert.isNotNull(stdReview);
          const stdLeases = yield* store.listItemResourceLeases(standardItem.itemId);
          assert.strictEqual(stdLeases.length, 1);
          assert.strictEqual(stdLeases[0]?.origin, "reserved");
          assert.strictEqual(stdLeases[0]?.state, "held");
          assert.strictEqual(stdLeases[0]?.threadId, stdReview!.reviewerThreadId);

          // 2. Fast-mode ticket with saved GPU 50%: even while GPU 50% is ALREADY held by standardItem's Reviewer,
          //    fast-mode review skips pre-reservation and starts reviewing immediately, yet still allows on-demand request!
          const fastItem = yield* boards.createItem({
            projectId: projectB,
            title: "Fast static review",
            description: "Small.",
            fastMode: true,
            requiredResources: [
              { resource: gpu, amount: NonNegativeInt.make(50), unit: "percent" },
            ],
          });
          // Release standardItem briefly so fastItem's Builder can start, submit, and release GPU.
          yield* callResourceLease(stdReview!.reviewerThreadId, {
            action: "release",
            resource: "GPU",
          });
          yield* drainTimes(scheduler, 4);
          const fastWorking = Option.getOrThrow(yield* store.getItem(fastItem.itemId));
          assert.strictEqual(fastWorking.status, "working");
          yield* submitWorkWithInspection(boards, fastWorking.workerThreadId!, "Quick fix.", true);
          const sql = yield* SqlClient.SqlClient;
          const doneAtFast = DateTime.formatIso(yield* DateTime.now);
          if (fastWorking.promptMessageId) {
            yield* sql`
              INSERT OR REPLACE INTO projection_turns
                (thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at, checkpoint_files_json)
              VALUES (
                ${fastWorking.workerThreadId!}, ${`turn-fast-${fastWorking.promptSeq}`}, ${fastWorking.promptMessageId}, 'completed',
                ${doneAtFast}, ${doneAtFast}, ${doneAtFast}, '[]'
              )
            `;
          }
          settleTurnCompleted(
            world,
            fastWorking.workerThreadId!,
            doneAtFast,
            `turn-fast-${fastWorking.promptSeq}`,
          );

          // Standard Reviewer re-acquires GPU 50% so GPU is busy when fastItem starts review.
          const stdReacquire = yield* callResourceLease(stdReview!.reviewerThreadId, {
            action: "request",
            resource: "GPU",
            amount: 50,
            unit: "percent",
          });
          assert.strictEqual(stdReacquire.result.status, "granted");

          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1));
          yield* drainTimes(scheduler, 5);
          const fastReviewing = Option.getOrThrow(yield* store.getItem(fastItem.itemId));
          const fastReview = Option.getOrThrow(
            yield* store.getReview(fastReviewing.activeReviewId as never),
          );
          assert.strictEqual(fastReviewing.status, "reviewing");
          assert.strictEqual(fastReview.fastMode, true);
          assert.deepStrictEqual(yield* store.listItemResourceLeases(fastItem.itemId), []);

          // Fast Reviewer can still request an on-demand lease (e.g. CPU 20%) if needed.
          const fastOnDemand = yield* callResourceLease(fastReview.reviewerThreadId, {
            action: "request",
            resource: "CPU",
            amount: 20,
            unit: "percent",
          });
          assert.strictEqual(fastOnDemand.result.status, "granted");
          assert.strictEqual(
            (yield* store.listItemResourceLeases(fastItem.itemId))[0]?.threadId,
            fastReview.reviewerThreadId,
          );
        }),
      ),
  );

  it.effect(
    "releases Reviewer leases on submitReview and review cancel, and revoking a Reviewer lease interrupts reviewerThreadId while respecting unsettled tracked processes",
    () =>
      withWorld((world, dirs) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const editor = VibeHostResourceName.make("Unity Editor");
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(3),
            hostResources: [{ name: editor, mode: "count", capacity: NonNegativeInt.make(1) }],
          });
          yield* boards.updateBoard({
            projectId: projectB,
            maxConcurrentAgents: NonNegativeInt.make(2),
          });

          // 1. Automatic release on submitReview promotes a waiting Builder immediately.
          const reviewed = yield* boards.createItem({
            projectId: projectA,
            title: "Reviewed item holding Unity",
            description: "Acceptance:\n- Shader lighting pass runs without clipping.",
          });
          const waiter = yield* boards.createItem({
            projectId: projectB,
            title: "Waiting builder",
            description: "Small.",
          });
          yield* drainTimes(scheduler, 4);
          const { item: revItem1, review: rev1 } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            reviewed.itemId,
          );
          assert.isNotNull(rev1);
          const revRevision = reviewRevision(revItem1, rev1!);
          const revThread1 = rev1!.reviewerThreadId;
          yield* callResourceLease(revThread1, { action: "request", resource: "Unity Editor" });
          const waiterThread = Option.getOrThrow(
            yield* store.getItem(waiter.itemId),
          ).workerThreadId!;
          const waiterReq = yield* callResourceLease(waiterThread, {
            action: "request",
            resource: "Unity Editor",
          });
          assert.strictEqual(waiterReq.result.status, "waiting");

          yield* boards.reportProgress({
            threadId: revThread1,
            text: "Independently checked C1.",
            inspection: {
              action: "review",
              criterion: "C1",
              revision: revRevision!,
              expected:
                "Shader lighting pass outputs non-zero specular intensity without clipping.",
              observation:
                "Verified shader lighting output in review worktree: specular intensity measured 0.72 without clipping.",
              artifact: "src/lighting.ts:42",
              discrepancy: false,
            },
          });
          yield* boards.submitReview({
            threadId: revThread1,
            grades: [{ discipline: "Correctness", grade: "A+", findings: "" }],
            summary: "Looks great.",
            evidence: {
              revision: revRevision!,
              reconciliation: "Independent reviewer observation matched builder check on C1.",
              checks: [
                {
                  criterion: "C1",
                  kind: "inspection",
                  source: "reviewer",
                  status: "passed",
                  steps:
                    "Inspected src/lighting.ts:42 and verified shader lighting output in review worktree.",
                  result: "Shader lighting pass produced 0.72 specular intensity with no clipping.",
                  artifact: "src/lighting.ts:42",
                },
              ],
            },
          });
          assert.deepStrictEqual(yield* store.listItemResourceLeases(reviewed.itemId), []);
          assert.strictEqual(
            (yield* store.listItemResourceLeases(waiter.itemId))[0]?.state,
            "granted",
          );
          // Clean up waiter's grant for next sub-test.
          yield* boards.moveItem({ itemId: waiter.itemId, beforeItemId: null });
          yield* boards.updateBoard({ projectId: projectB, status: "running", autoDequeue: true });

          // 2. Owner revoke on active Reviewer with a live stubborn tracked process:
          //    interrupts reviewerThreadId, pauses cleanly without stranding Reviewer chat,
          //    keeps lease held until process settles, then promotes waiter.
          const revokedItem = yield* boards.createItem({
            projectId: projectA,
            title: "Revoked reviewer item",
            description: "Small.",
          });
          yield* drainTimes(scheduler, 4);
          const { item: revItem2, review: rev2 } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            revokedItem.itemId,
          );
          assert.strictEqual(revItem2.status, "reviewing");
          assert.isNotNull(rev2);
          const revThread2 = rev2!.reviewerThreadId;

          const lease2 = yield* callResourceLease(revThread2, {
            action: "request",
            resource: "Unity Editor",
          });
          assert.strictEqual(lease2.result.status, "granted");

          // Attach a live stubborn process session to the Reviewer thread.
          yield* store.processes!.start(revThread2, revItem2.worktreePath ?? dirs.rootA);
          yield* store.processes!.finishLaunch(revThread2);
          ownedCommand(
            { command: "unity-verify", args: [], shell: false },
            { SOLLA_THREAD_ID: revThread2 },
          );
          const token2 = currentSession(revThread2)!;
          world.liveProcesses.set(token2, [
            { pid: 4242, group: 4242, session: 4242, started: "500", executable: "unity-verify" },
          ]);
          world.stubbornTokens.add(token2);
          yield* store.processes!.sweep;

          // Waiter on project B queues behind revThread2.
          const waiter2 = yield* boards.createItem({
            projectId: projectB,
            title: "Waiter after revoke",
            description: "Small.",
          });
          yield* drainTimes(scheduler, 4);
          const waiter2Thread = Option.getOrThrow(
            yield* store.getItem(waiter2.itemId),
          ).workerThreadId!;
          const waiter2Req = yield* callResourceLease(waiter2Thread, {
            action: "request",
            resource: "Unity Editor",
          });
          assert.strictEqual(waiter2Req.result.status, "waiting");

          // Owner revokes Reviewer's lease.
          yield* boards.revokeResourceLease({
            projectId: projectA,
            leaseId: lease2.result.leaseId!,
          });

          // Reviewer thread was interrupted, review was invalidated, and item paused cleanly.
          assert.isTrue(
            world.commands.some(
              (c) => c.type === "thread.turn.interrupt" && c.threadId === revThread2,
            ),
          );
          const pausedAfterRevoke = Option.getOrThrow(yield* store.getItem(revokedItem.itemId));
          const invalidatedReview = Option.getOrThrow(yield* store.getReview(rev2!.reviewId));
          assert.strictEqual(pausedAfterRevoke.status, "needs-you");
          assert.strictEqual(pausedAfterRevoke.attention?.kind, "stopped");
          assert.strictEqual(pausedAfterRevoke.activeReviewId, null);
          assert.strictEqual(invalidatedReview.status, "invalid");

          // While stubborn tracked process is still alive, lease stays held and waiter2 stays waiting!
          assert.strictEqual(
            (yield* store.listItemResourceLeases(revokedItem.itemId))[0]?.state,
            "held",
          );
          assert.strictEqual(
            (yield* store.listItemResourceLeases(waiter2.itemId))[0]?.state,
            "waiting",
          );

          // Once stubborn process exits and sweeps, lease is deleted and waiter2 promotes to granted!
          world.stubbornTokens.delete(token2);
          world.liveProcesses.delete(token2);
          finishWorkerTurn(world, revThread2);
          yield* store.processes!.sweep;
          yield* boards.reconcileResourceLeases();
          assert.deepStrictEqual(yield* store.listItemResourceLeases(revokedItem.itemId), []);
          assert.strictEqual(
            (yield* store.listItemResourceLeases(waiter2.itemId))[0]?.state,
            "granted",
          );

          // 3. Cancelling a review via moveItem back to queue also releases Reviewer leases immediately.
          const cancelItem = yield* boards.createItem({
            projectId: projectA,
            title: "Cancelled review item",
            description: "Small.",
          });
          yield* boards.moveItem({ itemId: waiter2.itemId, beforeItemId: null });
          yield* drainTimes(scheduler, 4);
          const { review: rev3 } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            cancelItem.itemId,
          );
          assert.isNotNull(rev3);
          yield* callResourceLease(rev3!.reviewerThreadId, {
            action: "request",
            resource: "Unity Editor",
          });
          assert.strictEqual((yield* store.listItemResourceLeases(cancelItem.itemId)).length, 1);
          yield* boards.moveItem({ itemId: cancelItem.itemId, beforeItemId: null });
          assert.deepStrictEqual(yield* store.listItemResourceLeases(cancelItem.itemId), []);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getReview(rev3!.reviewId)).status,
            "invalid",
          );
        }),
      ),
  );

  it.effect(
    "preempting a reviewing holder with a live stubborn tracked process whose lease processToken starts null keeps the lease held until the process settles",
    () =>
      withWorld((world, dirs) =>
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const gpu = VibeHostResourceName.make("GPU");
          yield* boards.updateBoard({
            projectId: projectA,
            maxConcurrentAgents: NonNegativeInt.make(1),
            hostResources: [{ name: gpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
          });
          yield* boards.updateBoard({
            projectId: projectB,
            maxConcurrentAgents: NonNegativeInt.make(1),
          });

          // Ordinary item enters reviewing and acquires GPU 60% BEFORE any tracked process starts,
          // so its held lease row initially has processToken === null.
          const reviewed = yield* boards.createItem({
            projectId: projectA,
            title: "Ordinary reviewing GPU holder",
            description: "Small.",
          });
          yield* drainTimes(scheduler, 4);
          const { item: revItem, review } = yield* handInAndStartReview(
            world,
            boards,
            scheduler,
            store,
            reviewed.itemId,
          );
          assert.strictEqual(revItem.status, "reviewing");
          assert.isNotNull(review);
          const revThread = review!.reviewerThreadId;

          const leaseRes = yield* callResourceLease(revThread, {
            action: "request",
            resource: "GPU",
            amount: 60,
            unit: "percent",
          });
          assert.strictEqual(leaseRes.result.status, "granted");
          assert.strictEqual(
            (yield* store.listItemResourceLeases(reviewed.itemId))[0]?.processToken,
            null,
          );

          // Start a live stubborn tracked subprocess on the Reviewer thread AFTER lease acquisition,
          // without reconciling first so the lease row still has processToken === null.
          yield* store.processes!.start(revThread, revItem.worktreePath ?? dirs.rootA);
          yield* store.processes!.finishLaunch(revThread);
          ownedCommand(
            { command: "gpu-bench-verify", args: [], shell: false },
            { SOLLA_THREAD_ID: revThread },
          );
          const token = currentSession(revThread)!;
          world.liveProcesses.set(token, [
            {
              pid: 5151,
              group: 5151,
              session: 5151,
              started: "600",
              executable: "gpu-bench-verify",
            },
          ]);
          world.stubbornTokens.add(token);
          yield* store.processes!.sweep;
          assert.strictEqual(
            (yield* store.listItemResourceLeases(reviewed.itemId))[0]?.processToken,
            null,
          );

          // A Goes first priority ticket on project B needs GPU 60% -> preempts the reviewing holder.
          const urgent = yield* boards.createItem({
            projectId: projectB,
            title: "Goes first GPU ticket",
            description: "Small.",
            priorityResourceAllocation: true,
            requiredResources: [
              { resource: gpu, amount: NonNegativeInt.make(60), unit: "percent" },
            ],
          });
          yield* drainTimes(scheduler, 4);

          // Reviewer was interrupted and returned to the queue with resumeReviewId preserved.
          assert.isTrue(
            world.commands.some(
              (c) => c.type === "thread.turn.interrupt" && c.threadId === revThread,
            ),
          );
          const preemptedItem = Option.getOrThrow(yield* store.getItem(reviewed.itemId));
          const invalidatedReview = Option.getOrThrow(yield* store.getReview(review!.reviewId));
          assert.strictEqual(preemptedItem.status, "queued");
          assert.strictEqual(preemptedItem.activeReviewId, null);
          assert.strictEqual(preemptedItem.resumeReviewId, review!.reviewId);
          assert.strictEqual(invalidatedReview.status, "invalid");

          // Crucially, returnSwappedItem stamped processToken BEFORE abandonActiveReview invalidated
          // the review, so Migration 184's trigger kept the held lease alive while the stubborn
          // subprocess is still running — and the incoming priority ticket stays waiting!
          const heldAfterPreempt = yield* store.listItemResourceLeases(reviewed.itemId);
          assert.strictEqual(heldAfterPreempt.length, 1);
          assert.strictEqual(heldAfterPreempt[0]?.state, "held");
          assert.strictEqual(heldAfterPreempt[0]?.processToken, token);
          const urgentWhileRunning = Option.getOrThrow(yield* store.getItem(urgent.itemId));
          assert.strictEqual(urgentWhileRunning.status, "waiting-resource");
          assert.strictEqual(
            (yield* store.listItemResourceLeases(urgent.itemId))[0]?.state,
            "waiting",
          );

          // Once the stubborn Reviewer process exits and sweeps, the lease releases and urgent starts.
          world.stubbornTokens.delete(token);
          world.liveProcesses.delete(token);
          finishWorkerTurn(world, revThread);
          yield* store.processes!.sweep;
          yield* boards.reconcileResourceLeases();
          yield* drainTimes(scheduler, 4);

          assert.deepStrictEqual(yield* store.listItemResourceLeases(reviewed.itemId), []);
          const urgentStarted = Option.getOrThrow(yield* store.getItem(urgent.itemId));
          assert.strictEqual(urgentStarted.status, "working");
          assert.strictEqual(
            (yield* store.listItemResourceLeases(urgent.itemId))[0]?.state,
            "held",
          );
        }),
      ),
  );
});
