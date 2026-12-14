// @effect-diagnostics nodeBuiltinImport:off - Tests use temporary SQLite databases and git stubs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VibeHostResourceName,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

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
import type { JobOwner } from "./posixJobs.ts";
import { VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { VibeScheduler, VibeSchedulerLive } from "./VibeScheduler.ts";

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const isVibeToolError = Schema.is(VibeToolError);
const projectA = ProjectId.make("project-acme-a");
const projectB = ProjectId.make("project-acme-b");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

interface HarnessWorld {
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<string, OrchestrationThreadShell>;
  readonly liveProcesses: Map<string, Array<JobProcess>>;
  readonly projects: Map<ProjectId, OrchestrationProjectShell>;
}

const makeWorld = (rootA: string, rootB: string): HarnessWorld => {
  const now = "2026-12-14T12:00:00.000Z";
  return {
    commands: [],
    shells: new Map(),
    liveProcesses: new Map(),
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
      world.liveProcesses.delete(token);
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
  input: { readonly action: "request" | "release" | "status"; readonly resource?: string },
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
      return yield* Effect.fail(
        isVibeToolError(failure)
          ? failure
          : new VibeToolError({ threadId, detail: String(failure) }),
      );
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
});
