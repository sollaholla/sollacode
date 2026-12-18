// @effect-diagnostics nodeBuiltinImport:off - Isolated temp SQLite and synthetic worker process tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_DEPLOY_THREAD_ID_PREFIX,
  VibeReleaseId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type VibeDeployWorkflowFile,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { makeVibeStoreLayer } from "../persistence/Layers/VibeStore.ts";
import { VibeStore, type VibeReleaseRecord } from "../persistence/Services/VibeStore.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import {
  decideDeployReconciliation,
  validateDeployWorkerEvidence,
  type DeployWorkerEvidence,
} from "./deployReconciliation.ts";
import type { JobProcess, processHost } from "./processHost.ts";

type ProcessHost = typeof processHost;
import { makeInitialReleaseRecord, VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import {
  VIBE_RESTART_RESUME_GRACE_MS,
  VIBE_SETTLE_STABLE_MS,
  VibeScheduler,
  VibeSchedulerLive,
} from "./VibeScheduler.ts";

const encodeUnknownJson = Schema.encodeEffect(Schema.UnknownFromJsonString);
const SYNTHETIC_PROJECT_ID = ProjectId.make("project-synthetic-deploy");
const SYNTHETIC_SHA = "1111111111111111111111111111111111111111";
const MISMATCHED_SHA = "2222222222222222222222222222222222222222";
const SYNTHETIC_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function spawnSyntheticWorker(): {
  readonly pid: number;
  readonly started: string;
  readonly stop: () => void;
} {
  const child = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const pid = child.pid;
  if (!pid) throw new Error("Failed to spawn synthetic deploy worker");
  return {
    pid,
    started: "2026-12-18T00:00:00.000Z",
    stop: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited
      }
    },
  };
}

interface SyntheticWorld {
  readonly workspaceRoot: string;
  readonly commands: OrchestrationCommand[];
  readonly shells: Map<ThreadId, OrchestrationThreadShell>;
}

function makeDeployShell(
  threadId: ThreadId,
  workspaceRoot: string,
  turnState: "running" | "interrupted" | "incomplete" | "completed",
): OrchestrationThreadShell {
  return {
    id: threadId,
    projectId: SYNTHETIC_PROJECT_ID,
    title: "Deploy v9.9.9-synthetic",
    isSideChat: false,
    sideChatParentThreadId: null,
    modelSelection: SYNTHETIC_MODEL,
    runtimeMode: "full-access",
    interactionMode: "agent",
    branch: null,
    worktreePath: workspaceRoot,
    latestTurn: {
      turnId: TurnId.make(`turn-${threadId}`),
      state: turnState,
      requestedAt: "2026-12-18T00:00:01.000Z",
      startedAt: "2026-12-18T00:00:01.000Z",
      completedAt: turnState === "running" ? null : "2026-12-18T00:01:00.000Z",
      assistantMessageId: null,
    },
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:01:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    session: {
      threadId,
      status: turnState === "running" ? "running" : "stopped",
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "full-access",
      activeTurnId: turnState === "running" ? TurnId.make(`turn-${threadId}`) : null,
      lastError: null,
      updatedAt: "2026-12-18T00:01:00.000Z",
    },
    latestUserMessageAt: "2026-12-18T00:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  } as OrchestrationThreadShell;
}

function makeSyntheticProcessHost(
  workersByToken: ReadonlyMap<string, () => ReadonlyArray<JobProcess>>,
): ProcessHost {
  return {
    inspect: async (sessions) => {
      const result = new Map<string, JobProcess[]>();
      for (const session of sessions) {
        const provider = workersByToken.get(session.token);
        const live = provider ? provider().filter((entry) => isPidAlive(entry.pid)) : [];
        result.set(session.token, [...live]);
      }
      return result;
    },
    stop: async () => {},
  };
}

function makeIsolatedHostLayer(input: {
  readonly dbPath: string;
  readonly world: SyntheticWorld;
  readonly runtimeEpoch: string;
  readonly processHost: ProcessHost;
}) {
  const database = NodeSqliteClient.layer({ filename: input.dbPath });
  const storeLayer = makeVibeStoreLayer({
    runtimeEpoch: input.runtimeEpoch,
    processHost: input.processHost,
  }).pipe(Layer.provideMerge(database));

  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getProjectShellById: (id) =>
      Effect.succeed(
        id === SYNTHETIC_PROJECT_ID
          ? Option.some({
              id: SYNTHETIC_PROJECT_ID,
              title: "Synthetic Deploy Project",
              workspaceRoot: input.world.workspaceRoot,
              defaultModelSelection: SYNTHETIC_MODEL,
              scripts: [],
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:00.000Z",
            } satisfies OrchestrationProjectShell)
          : Option.none(),
      ),
    getThreadShellById: (threadId) =>
      Effect.succeed(Option.fromNullishOr(input.world.shells.get(threadId))),
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [],
        threads: [...input.world.shells.values()],
        updatedAt: "2026-12-18T00:00:00.000Z",
      } as never),
    getThreadDetailById: (threadId) =>
      Effect.succeed(
        input.world.shells.has(threadId)
          ? Option.some({
              messages: [],
              activities: [],
              proposedPlans: [],
              taskTitle: null,
            } as never)
          : Option.none(),
      ),
  });

  const engine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return {
        getReadModel: () => Effect.die("unused"),
        readEvents: () => Effect.die("unused") as never,
        readThreadEvents: () => Effect.die("unused") as never,
        latestSequence: Effect.sync(() => input.world.commands.length),
        streamDomainEvents: Stream.empty as never,
        dispatch: (command: OrchestrationCommand) =>
          Effect.gen(function* () {
            input.world.commands.push(command);
            if (command.type === "thread.turn.start") {
              const shell = input.world.shells.get(command.threadId);
              if (shell) {
                input.world.shells.set(command.threadId, {
                  ...shell,
                  latestTurn: {
                    turnId: TurnId.make(`turn-${command.message.messageId}`),
                    state: "running",
                    requestedAt: command.createdAt,
                    startedAt: command.createdAt,
                    completedAt: null,
                    assistantMessageId: null,
                  },
                  session: shell.session
                    ? {
                        ...shell.session,
                        status: "running",
                        activeTurnId: TurnId.make(`turn-${command.message.messageId}`),
                        updatedAt: command.createdAt,
                      }
                    : null,
                });
              }
              yield* sql`
                INSERT OR IGNORE INTO projection_turns
                  (thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at)
                VALUES (
                  ${command.threadId},
                  ${`turn-${command.message.messageId}`},
                  ${command.message.messageId},
                  'running',
                  ${command.createdAt},
                  ${command.createdAt},
                  NULL
                )
              `.pipe(Effect.ignoreCause({ log: false }));
            }
            return { sequence: input.world.commands.length };
          }),
      };
    }),
  );

  const git = Layer.mock(GitVcsDriver)({
    execute: () => Effect.succeed({ exitCode: 128, stdout: "", stderr: "not a git repo" } as never),
  });

  const providers = Layer.mock(ProviderService)({
    listSessions: () => Effect.succeed([]),
  });

  const hostLayer = Layer.mergeAll(projections, engine, git, providers).pipe(
    Layer.provideMerge(storeLayer),
  );
  return VibeSchedulerLive.pipe(Layer.provideMerge(VibeBoardsLive), Layer.provideMerge(hostLayer));
}

function makeRunningRelease(input: {
  readonly releaseId: VibeReleaseId;
  readonly deployThreadId: ThreadId;
  readonly promptMessageId: MessageId;
  readonly workspaceRoot: string;
  readonly identity: string | null;
  readonly deployedCommit?: string | null;
  readonly deploySupersededBy?: string | null;
}): VibeReleaseRecord {
  const base = makeInitialReleaseRecord({
    projectId: SYNTHETIC_PROJECT_ID,
    releaseId: input.releaseId,
    workspaceRoot: input.workspaceRoot,
    status: "shipped",
    baseBranch: "main",
    releaseVersion: "v9.9.9-synthetic",
    autoApproved: true,
    itemIds: [],
    itemTitles: ["Synthetic release item"],
    landedCommits: [SYNTHETIC_SHA],
    createdAt: "2026-12-18T00:00:00.000Z",
    shippedAt: "2026-12-18T00:00:00.000Z",
  });
  return {
    ...base,
    deployedCommit: input.deployedCommit === undefined ? SYNTHETIC_SHA : input.deployedCommit,
    deploySupersededBy: input.deploySupersededBy ?? null,
    deployStatus: "running",
    deployThreadId: input.deployThreadId,
    deployStartedAt: "2026-12-18T00:00:01.000Z",
    deployPromptMessageId: input.promptMessageId,
    deployPromptDispatchedAt: "2026-12-18T00:00:01.000Z",
    deployPromptAttempts: NonNegativeInt.make(1),
    deployExecution: {
      deployQueuePolicy: "newest",
      autoDeploySettleMinutes: 0,
      identity: input.identity ?? "synthetic-workspace-identity",
      workflowFiles: ["scripts/deploy.sh" as VibeDeployWorkflowFile],
      customPrompt: "Synthetic deploy verification.",
      modelSelection: SYNTHETIC_MODEL,
    },
  };
}

function seedDeployFixture(input: {
  readonly dbPath: string;
  readonly workspaceRoot: string;
  readonly release: VibeReleaseRecord;
  readonly workerToken?: string;
  readonly workerPid?: number;
  readonly workerStarted?: string;
  readonly workerEpoch?: string;
  readonly workerSnapshotJson?: string;
  readonly workerWorktree?: string;
  readonly workerStopping?: number;
  readonly workerSettled?: number;
  readonly promptTurnState?: string;
}) {
  const layer = makeVibeStoreLayer({ runtimeEpoch: "seed-epoch" }).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: input.dbPath })),
  );
  return Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const store = yield* VibeStore;
    yield* store.insertRelease(input.release);
    if (input.release.deployThreadId && input.release.deployPromptMessageId) {
      yield* sql`
        INSERT OR IGNORE INTO projection_threads
          (thread_id, project_id, title, branch, worktree_path, created_at, updated_at,
           runtime_mode, interaction_mode, is_side_chat, side_chat_parent_thread_id)
        VALUES (
          ${input.release.deployThreadId},
          ${SYNTHETIC_PROJECT_ID},
          'Deploy v9.9.9-synthetic',
          NULL,
          ${input.workspaceRoot},
          '2026-12-18T00:00:00.000Z',
          '2026-12-18T00:00:00.000Z',
          'full-access',
          'agent',
          0,
          NULL
        )
      `;
      yield* sql`
        INSERT OR IGNORE INTO projection_turns
          (thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at, checkpoint_files_json)
        VALUES (
          ${input.release.deployThreadId},
          ${`turn-${input.release.deployThreadId}`},
          ${input.release.deployPromptMessageId},
          ${input.promptTurnState ?? "interrupted"},
          '2026-12-18T00:00:01.000Z',
          '2026-12-18T00:00:01.000Z',
          '2026-12-18T00:01:00.000Z',
          '[]'
        )
      `;
    }
    if (input.workerToken && input.release.deployThreadId) {
      const snapshot =
        input.workerSnapshotJson ??
        (yield* encodeUnknownJson(
          input.workerPid
            ? [
                {
                  pid: input.workerPid,
                  started: input.workerStarted ?? "2026-12-18T00:00:00.000Z",
                  executable: "node",
                  group: input.workerPid,
                },
              ]
            : [],
        ));
      yield* sql`
        INSERT INTO vibe_process_sessions
          (token, epoch, thread_id, item_id, release_id, worktree, started, checkout, snapshot, interrupted, stopping, retiring, settled)
        VALUES (
          ${input.workerToken},
          ${input.workerEpoch ?? "prior-host-epoch"},
          ${input.release.deployThreadId},
          NULL,
          ${input.release.releaseId},
          ${input.workerWorktree ?? input.workspaceRoot},
          1797552000000,
          NULL,
          ${snapshot},
          '[]',
          ${input.workerStopping ?? 0},
          0,
          ${input.workerSettled ?? 0}
        )
      `;
    }
  }).pipe(Effect.provide(layer));
}

describe("Vibe deploy reconciliation (isolated SQLite persistence & synthetic worker)", () => {
  it.effect(
    "reattaches once to a verified surviving synthetic worker after recoverable stopAll restart without duplicate launches or source holds",
    () =>
      Effect.gen(function* () {
        const scratch = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-reconcile-")),
        );
        const dbPath = NodePath.join(scratch, "host.sqlite");
        const workspaceRoot = NodePath.join(scratch, "workspace");
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "scripts"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(workspaceRoot, "scripts/deploy.sh"),
          "#!/bin/sh\necho ok\n",
        );
        const worker = spawnSyntheticWorker();
        const workerToken = NodeCrypto.randomBytes(16).toString("hex");
        const releaseId = VibeReleaseId.make("rel-synthetic-survive");
        const deployThreadId = ThreadId.make(
          `${VIBE_DEPLOY_THREAD_ID_PREFIX}${releaseId}:a1b2c3d4`,
        );
        const promptMessageId = MessageId.make(`vibe:deploy:${releaseId}:1`);

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const world: SyntheticWorld = {
              workspaceRoot,
              commands: [],
              shells: new Map([
                [deployThreadId, makeDeployShell(deployThreadId, workspaceRoot, "interrupted")],
              ]),
            };
            const processHost = makeSyntheticProcessHost(
              new Map([
                [
                  workerToken,
                  () => [
                    {
                      pid: worker.pid,
                      started: worker.started,
                      executable: "node",
                      group: worker.pid,
                    },
                  ],
                ],
              ]),
            );

            const hostLayer = makeIsolatedHostLayer({
              dbPath,
              world,
              runtimeEpoch: "restarted-host-epoch",
              processHost,
            });

            const identity = yield* Effect.gen(function* () {
              yield* runMigrations();
              const boards = yield* VibeBoards;
              return yield* boards.deployDirectoryIdentity(workspaceRoot);
            }).pipe(Effect.provide(hostLayer));

            const release = makeRunningRelease({
              releaseId,
              deployThreadId,
              promptMessageId,
              workspaceRoot,
              identity,
            });
            yield* seedDeployFixture({
              dbPath,
              workspaceRoot,
              release,
              workerToken,
              workerPid: worker.pid,
              workerStarted: worker.started,
            });

            yield* Effect.gen(function* () {
              yield* TestClock.setTime(Date.parse("2026-12-18T00:01:05.000Z"));
              const store = yield* VibeStore;
              const marked = yield* store.recordRecoverableStopAllDeploys(
                IsoDateTime.make("2026-12-18T00:00:59.000Z"),
              );
              assert.strictEqual(marked, 1);

              const boards = yield* VibeBoards;
              yield* boards.ensureBoard(SYNTHETIC_PROJECT_ID);
              const scheduler = yield* VibeScheduler;

              // First drain registers settle time; advancing past settle grace runs reconciliation.
              yield* scheduler.drain;
              yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 500));
              yield* scheduler.drain;
              // Repeated drains while attached must NOT dispatch a second launch.
              yield* scheduler.drain;

              const afterReattach = Option.getOrThrow(yield* store.getRelease(releaseId));
              assert.strictEqual(afterReattach.deployStatus, "running");
              assert.strictEqual(afterReattach.deployThreadId, deployThreadId);
              assert.strictEqual(afterReattach.deployStopIntent, "recoverable");
              assert.ok(
                afterReattach.deployReconcileToken?.startsWith(`${deployThreadId}:${workerToken}:`),
              );

              // Zero new deploy threads created; exactly 1 guarded reattach check dispatched.
              assert.strictEqual(
                world.commands.filter((c) => c.type === "thread.create").length,
                0,
              );
              const turnStarts = world.commands.filter((c) => c.type === "thread.turn.start");
              assert.strictEqual(turnStarts.length, 1);

              // Zero source-defect holds created.
              const holds = yield* store.listDeployHolds(SYNTHETIC_PROJECT_ID);
              assert.strictEqual(holds.length, 0);

              // Surviving process row stays un-stopped (stopping=0) while reattached.
              const sql = yield* SqlClient.SqlClient;
              const [proc] = yield* sql<{ stopping: number }>`
                SELECT stopping FROM vibe_process_sessions WHERE token = ${workerToken}
              `;
              assert.strictEqual(proc?.stopping, 0);

              // Surviving worker completes and submits authoritative outcome.
              yield* boards.submitDeployResult({
                threadId: deployThreadId,
                status: "succeeded",
                summary: "Synthetic deployment verified healthy after reattach.",
              });
              const completed = Option.getOrThrow(yield* store.getRelease(releaseId));
              assert.strictEqual(completed.deployStatus, "succeeded");
            }).pipe(Effect.provide(hostLayer));
          }),
          Effect.sync(() => {
            worker.stop();
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        );
      }),
  );

  it.effect(
    "serializes two simultaneous reconcilers sharing the same SQLite DB to one claim, one launch, one outcome, and zero duplicate side effects",
    () =>
      Effect.gen(function* () {
        const scratch = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-race-")),
        );
        const dbPath = NodePath.join(scratch, "shared-host.sqlite");
        const workspaceRoot = NodePath.join(scratch, "workspace");
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "scripts"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(workspaceRoot, "scripts/deploy.sh"),
          "#!/bin/sh\necho ok\n",
        );
        const worker = spawnSyntheticWorker();
        const workerToken = NodeCrypto.randomBytes(16).toString("hex");
        const releaseId = VibeReleaseId.make("rel-synthetic-race");
        const deployThreadId = ThreadId.make(
          `${VIBE_DEPLOY_THREAD_ID_PREFIX}${releaseId}:b2c3d4e5`,
        );
        const promptMessageId = MessageId.make(`vibe:deploy:${releaseId}:1`);

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const worldA: SyntheticWorld = {
              workspaceRoot,
              commands: [],
              shells: new Map([
                [deployThreadId, makeDeployShell(deployThreadId, workspaceRoot, "interrupted")],
              ]),
            };
            const worldB: SyntheticWorld = {
              workspaceRoot,
              commands: [],
              shells: new Map([
                [deployThreadId, makeDeployShell(deployThreadId, workspaceRoot, "interrupted")],
              ]),
            };
            const processHost = makeSyntheticProcessHost(
              new Map([
                [
                  workerToken,
                  () => [
                    {
                      pid: worker.pid,
                      started: worker.started,
                      executable: "node",
                      group: worker.pid,
                    },
                  ],
                ],
              ]),
            );

            const hostA = makeIsolatedHostLayer({
              dbPath,
              world: worldA,
              runtimeEpoch: "host-a-epoch",
              processHost,
            });
            const hostB = makeIsolatedHostLayer({
              dbPath,
              world: worldB,
              runtimeEpoch: "host-b-epoch",
              processHost,
            });

            const identity = yield* Effect.gen(function* () {
              yield* runMigrations();
              const boards = yield* VibeBoards;
              return yield* boards.deployDirectoryIdentity(workspaceRoot);
            }).pipe(Effect.provide(hostA));

            const release = makeRunningRelease({
              releaseId,
              deployThreadId,
              promptMessageId,
              workspaceRoot,
              identity,
            });
            yield* seedDeployFixture({
              dbPath,
              workspaceRoot,
              release,
              workerToken,
              workerPid: worker.pid,
              workerStarted: worker.started,
            });

            // Mark recoverable stop intent before both hosts reconcile concurrently.
            yield* Effect.gen(function* () {
              const store = yield* VibeStore;
              yield* store.recordRecoverableStopAllDeploys(
                IsoDateTime.make("2026-12-18T00:00:59.000Z"),
              );
            }).pipe(Effect.provide(hostA));

            // Simultaneous SQL CAS claims from two separate host layers sharing host.sqlite.
            const [claimA, claimB] = yield* Effect.all(
              [
                Effect.gen(function* () {
                  const store = yield* VibeStore;
                  return yield* store.claimDeployReconciliation({
                    projectId: SYNTHETIC_PROJECT_ID,
                    releaseId,
                    deployThreadId,
                    deployedCommit: SYNTHETIC_SHA,
                    reconcileToken: `${deployThreadId}:${workerToken}:hostA`,
                    reconciledAt: IsoDateTime.make("2026-12-18T00:01:05.000Z"),
                    previousToken: null,
                  });
                }).pipe(Effect.provide(hostA)),
                Effect.gen(function* () {
                  const store = yield* VibeStore;
                  return yield* store.claimDeployReconciliation({
                    projectId: SYNTHETIC_PROJECT_ID,
                    releaseId,
                    deployThreadId,
                    deployedCommit: SYNTHETIC_SHA,
                    reconcileToken: `${deployThreadId}:${workerToken}:hostB`,
                    reconciledAt: IsoDateTime.make("2026-12-18T00:01:05.000Z"),
                    previousToken: null,
                  });
                }).pipe(Effect.provide(hostB)),
              ],
              { concurrency: "unbounded" },
            );
            assert.strictEqual(Number(claimA) + Number(claimB), 1);

            // Simultaneous duplicate & conflicting result submissions across two independent hosts.
            const authoritativeInput = {
              threadId: deployThreadId,
              status: "succeeded" as const,
              summary: "Authoritative synthetic release succeeded.",
            };
            yield* Effect.all(
              [
                Effect.gen(function* () {
                  const boards = yield* VibeBoards;
                  yield* boards.submitDeployResult(authoritativeInput);
                }).pipe(Effect.provide(hostA)),
                Effect.gen(function* () {
                  const boards = yield* VibeBoards;
                  yield* boards.submitDeployResult(authoritativeInput);
                }).pipe(Effect.provide(hostB)),
              ],
              { concurrency: "unbounded" },
            );

            // Late conflicting result on hostB must be rejected without mutating the authoritative outcome.
            const conflictingExit = yield* Effect.gen(function* () {
              const boards = yield* VibeBoards;
              return yield* boards
                .submitDeployResult({
                  threadId: deployThreadId,
                  status: "failed",
                  failureCategory: "verification",
                  summary: "Late conflicting failure",
                  error: "Late conflicting failure",
                })
                .pipe(Effect.result);
            }).pipe(Effect.provide(hostB));
            assert.strictEqual(conflictingExit._tag, "Failure");

            // Authoritative outcome remains succeeded with zero duplicate holds or resolutions.
            yield* Effect.gen(function* () {
              const store = yield* VibeStore;
              const finalRelease = Option.getOrThrow(yield* store.getRelease(releaseId));
              assert.strictEqual(finalRelease.deployStatus, "succeeded");
              assert.strictEqual(finalRelease.deploySummary, authoritativeInput.summary);
              assert.deepStrictEqual(yield* store.listDeployHolds(SYNTHETIC_PROJECT_ID), []);
              assert.deepStrictEqual(yield* store.listItems(SYNTHETIC_PROJECT_ID), []);
            }).pipe(Effect.provide(hostA));
          }),
          Effect.sync(() => {
            worker.stop();
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        );
      }),
  );

  it.effect(
    "never restarts explicitly cancelled, unknown-intent, or superseded deploys and never creates source-defect holds for stopped chats alone",
    () =>
      Effect.gen(function* () {
        const scratch = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-intents-")),
        );
        const dbPath = NodePath.join(scratch, "intents.sqlite");
        const workspaceRoot = NodePath.join(scratch, "workspace");
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "scripts"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(workspaceRoot, "scripts/deploy.sh"),
          "#!/bin/sh\necho ok\n",
        );
        const worker = spawnSyntheticWorker();

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const scenarios = [
              {
                name: "cancelled",
                releaseId: VibeReleaseId.make("rel-synthetic-cancelled"),
                preSeedIntent: "cancelled" as const,
                supersededBy: null,
                expectedFinalStatus: "failed" as const,
              },
              {
                name: "unknown",
                releaseId: VibeReleaseId.make("rel-synthetic-unknown"),
                preSeedIntent: null,
                supersededBy: null,
                expectedFinalStatus: "failed" as const,
              },
              {
                name: "superseded",
                releaseId: VibeReleaseId.make("rel-synthetic-superseded"),
                preSeedIntent: "superseded" as const,
                supersededBy: "v10.0.0-synthetic",
                expectedFinalStatus: null,
              },
            ];

            for (const scenario of scenarios) {
              const workerToken = NodeCrypto.randomBytes(16).toString("hex");
              const deployThreadId = ThreadId.make(
                `${VIBE_DEPLOY_THREAD_ID_PREFIX}${scenario.releaseId}:c3d4e5f6`,
              );
              const promptMessageId = MessageId.make(`vibe:deploy:${scenario.releaseId}:1`);
              const world: SyntheticWorld = {
                workspaceRoot,
                commands: [],
                shells: new Map([
                  [deployThreadId, makeDeployShell(deployThreadId, workspaceRoot, "interrupted")],
                ]),
              };
              const processHost = makeSyntheticProcessHost(
                new Map([
                  [
                    workerToken,
                    () => [
                      {
                        pid: worker.pid,
                        started: worker.started,
                        executable: "node",
                        group: worker.pid,
                      },
                    ],
                  ],
                ]),
              );
              const hostLayer = makeIsolatedHostLayer({
                dbPath,
                world,
                runtimeEpoch: `epoch-${scenario.name}`,
                processHost,
              });

              const identity = yield* Effect.gen(function* () {
                yield* runMigrations();
                const boards = yield* VibeBoards;
                yield* boards.ensureBoard(SYNTHETIC_PROJECT_ID);
                return yield* boards.deployDirectoryIdentity(workspaceRoot);
              }).pipe(Effect.provide(hostLayer));

              const release = makeRunningRelease({
                releaseId: scenario.releaseId,
                deployThreadId,
                promptMessageId,
                workspaceRoot,
                identity,
                deploySupersededBy: scenario.supersededBy,
              });
              yield* seedDeployFixture({
                dbPath,
                workspaceRoot,
                release,
                workerToken,
                workerPid: worker.pid,
                workerStarted: worker.started,
              });

              yield* Effect.gen(function* () {
                yield* TestClock.setTime(Date.parse("2026-12-18T00:01:05.000Z"));
                const store = yield* VibeStore;
                if (scenario.preSeedIntent) {
                  yield* store.recordDeployStopIntent({
                    threadId: deployThreadId,
                    intent: scenario.preSeedIntent,
                    recordedAt: IsoDateTime.make("2026-12-18T00:00:50.000Z"),
                  });
                  // Even a later stopAll must NOT downgrade cancelled or superseded intent.
                  yield* store.recordRecoverableStopAllDeploys(
                    IsoDateTime.make("2026-12-18T00:00:59.000Z"),
                  );
                }

                const scheduler = yield* VibeScheduler;
                yield* scheduler.drain;
                yield* TestClock.adjust(Duration.millis(VIBE_RESTART_RESUME_GRACE_MS + 500));
                yield* scheduler.drain;

                // Zero restarts/launches dispatched (thread.settle cleanup is allowed).
                const launchCommands = world.commands.filter(
                  (c) => c.type === "thread.create" || c.type === "thread.turn.start",
                );
                assert.strictEqual(launchCommands.length, 0, `${scenario.name} must never restart`);

                const updated = Option.getOrThrow(yield* store.getRelease(scenario.releaseId));
                assert.strictEqual(updated.deployStatus, scenario.expectedFinalStatus);

                // A stopped chat alone must NEVER create a source-defect hold or resolution item.
                assert.deepStrictEqual(yield* store.listDeployHolds(SYNTHETIC_PROJECT_ID), []);
                assert.deepStrictEqual(yield* store.listItems(SYNTHETIC_PROJECT_ID), []);
              }).pipe(Effect.provide(hostLayer));
            }
          }),
          Effect.sync(() => {
            worker.stop();
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        );
      }),
  );

  it.effect(
    "rejects corrupt, stale, mismatched, or incomplete worker evidence without reattaching or creating source-defect holds",
    () =>
      Effect.gen(function* () {
        const baseExpected = {
          projectId: SYNTHETIC_PROJECT_ID,
          releaseId: VibeReleaseId.make("rel-evidence"),
          deployThreadId: ThreadId.make(`${VIBE_DEPLOY_THREAD_ID_PREFIX}rel-evidence:d4e5f6a7`),
          deployedCommit: SYNTHETIC_SHA,
          workspaceRoot: "/tmp/synthetic-workspace",
        };
        const validEvidence: DeployWorkerEvidence = {
          token: "0123456789abcdef0123456789abcdef",
          projectId: baseExpected.projectId,
          releaseId: baseExpected.releaseId,
          deployThreadId: baseExpected.deployThreadId,
          deployedCommit: SYNTHETIC_SHA,
          worktree: baseExpected.workspaceRoot,
          checkout: null,
          livePids: [42424],
          stopping: false,
          settled: false,
        };

        assert.isTrue(validateDeployWorkerEvidence(validEvidence, baseExpected).ok);
        assert.isFalse(
          validateDeployWorkerEvidence({ ...validEvidence, corrupted: true }, baseExpected).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence({ ...validEvidence, livePids: [] }, baseExpected).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence({ ...validEvidence, stopping: true }, baseExpected).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence({ ...validEvidence, settled: true }, baseExpected).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence(
            { ...validEvidence, projectId: ProjectId.make("other-project") },
            baseExpected,
          ).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence(
            { ...validEvidence, releaseId: VibeReleaseId.make("other-release") },
            baseExpected,
          ).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence(
            { ...validEvidence, deployThreadId: ThreadId.make("vibe-deploy:other:0000") },
            baseExpected,
          ).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence(
            { ...validEvidence, deployedCommit: MISMATCHED_SHA },
            baseExpected,
          ).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence(
            { ...validEvidence, deployedCommit: "not-a-sha" },
            baseExpected,
          ).ok,
        );
        assert.isFalse(
          validateDeployWorkerEvidence(
            { ...validEvidence, worktree: "/tmp/other-workspace" },
            baseExpected,
          ).ok,
        );

        const decision = decideDeployReconciliation({
          stopIntent: "recoverable",
          ...baseExpected,
          superseded: false,
          evidence: [
            { ...validEvidence, corrupted: true },
            { ...validEvidence, deployedCommit: MISMATCHED_SHA },
            { ...validEvidence, livePids: [] },
          ],
        });
        assert.strictEqual(decision.kind, "stop-without-source-hold");
        if (decision.kind === "stop-without-source-hold") {
          assert.strictEqual(decision.rejectedEvidenceReasons.length, 3);
        }

        // End-to-end corrupt snapshot JSON in real SQLite rejects reattach and creates 0 source holds.
        const scratch = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-corrupt-")),
        );
        const dbPath = NodePath.join(scratch, "corrupt.sqlite");
        const workspaceRoot = NodePath.join(scratch, "workspace");
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "scripts"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(workspaceRoot, "scripts/deploy.sh"),
          "#!/bin/sh\necho ok\n",
        );
        const worker = spawnSyntheticWorker();
        const workerToken = NodeCrypto.randomBytes(16).toString("hex");
        const releaseId = VibeReleaseId.make("rel-synthetic-corrupt");
        const deployThreadId = ThreadId.make(
          `${VIBE_DEPLOY_THREAD_ID_PREFIX}${releaseId}:e5f6a7b8`,
        );
        const promptMessageId = MessageId.make(`vibe:deploy:${releaseId}:1`);

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const world: SyntheticWorld = {
              workspaceRoot,
              commands: [],
              shells: new Map([
                [deployThreadId, makeDeployShell(deployThreadId, workspaceRoot, "interrupted")],
              ]),
            };
            const hostLayer = makeIsolatedHostLayer({
              dbPath,
              world,
              runtimeEpoch: "corrupt-check-epoch",
              processHost: makeSyntheticProcessHost(
                new Map([
                  [
                    workerToken,
                    () => [
                      {
                        pid: worker.pid,
                        started: worker.started,
                        executable: "node",
                        group: worker.pid,
                      },
                    ],
                  ],
                ]),
              ),
            });
            const identity = yield* Effect.gen(function* () {
              yield* runMigrations();
              const boards = yield* VibeBoards;
              yield* boards.ensureBoard(SYNTHETIC_PROJECT_ID);
              return yield* boards.deployDirectoryIdentity(workspaceRoot);
            }).pipe(Effect.provide(hostLayer));
            yield* seedDeployFixture({
              dbPath,
              workspaceRoot,
              release: makeRunningRelease({
                releaseId,
                deployThreadId,
                promptMessageId,
                workspaceRoot,
                identity,
              }),
              workerToken,
              workerSnapshotJson: "{corrupt-json",
            });

            yield* Effect.gen(function* () {
              yield* TestClock.setTime(Date.parse("2026-12-18T00:01:05.000Z"));
              const store = yield* VibeStore;
              yield* store.recordRecoverableStopAllDeploys(
                IsoDateTime.make("2026-12-18T00:00:59.000Z"),
              );
              const scheduler = yield* VibeScheduler;
              yield* scheduler.drain;
              yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 500));
              yield* scheduler.drain;

              const launchCommands = world.commands.filter(
                (c) => c.type === "thread.create" || c.type === "thread.turn.start",
              );
              assert.strictEqual(launchCommands.length, 0);
              const updated = Option.getOrThrow(yield* store.getRelease(releaseId));
              assert.strictEqual(updated.deployStatus, "failed");
              assert.include(updated.deployError ?? "", "corrupt");
              assert.deepStrictEqual(yield* store.listDeployHolds(SYNTHETIC_PROJECT_ID), []);
            }).pipe(Effect.provide(hostLayer));
          }),
          Effect.sync(() => {
            worker.stop();
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        );
      }),
  );

  it.effect(
    "preserves genuine verification failure holds and leaves historical failed/acknowledged rows untouched",
    () =>
      Effect.gen(function* () {
        const scratch = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-verify-")),
        );
        const dbPath = NodePath.join(scratch, "verify.sqlite");
        const workspaceRoot = NodePath.join(scratch, "workspace");
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "scripts"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(workspaceRoot, "scripts/deploy.sh"),
          "#!/bin/sh\necho ok\n",
        );
        const releaseId = VibeReleaseId.make("rel-synthetic-verify-fail");
        const deployThreadId = ThreadId.make(
          `${VIBE_DEPLOY_THREAD_ID_PREFIX}${releaseId}:f6a7b8c9`,
        );
        const promptMessageId = MessageId.make(`vibe:deploy:${releaseId}:1`);
        const historicalReleaseId = VibeReleaseId.make("rel-synthetic-historical");

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const world: SyntheticWorld = {
              workspaceRoot,
              commands: [],
              shells: new Map([
                [deployThreadId, makeDeployShell(deployThreadId, workspaceRoot, "running")],
              ]),
            };
            const hostLayer = makeIsolatedHostLayer({
              dbPath,
              world,
              runtimeEpoch: "verify-epoch",
              processHost: makeSyntheticProcessHost(new Map()),
            });

            const identity = yield* Effect.gen(function* () {
              yield* runMigrations();
              const boards = yield* VibeBoards;
              yield* boards.ensureBoard(SYNTHETIC_PROJECT_ID);
              return yield* boards.deployDirectoryIdentity(workspaceRoot);
            }).pipe(Effect.provide(hostLayer));

            const historicalAckAt = IsoDateTime.make("2026-12-17T23:00:00.000Z");
            const historical: VibeReleaseRecord = {
              ...makeInitialReleaseRecord({
                projectId: SYNTHETIC_PROJECT_ID,
                releaseId: historicalReleaseId,
                workspaceRoot,
                status: "shipped",
                baseBranch: "main",
                releaseVersion: "v9.9.8-historical",
                autoApproved: true,
                itemIds: [],
                itemTitles: ["Historical release"],
                landedCommits: [MISMATCHED_SHA],
                createdAt: "2026-12-17T20:00:00.000Z",
                shippedAt: "2026-12-17T21:00:00.000Z",
              }),
              deployStatus: "failed",
              deployError: "Historical deploy stopped without a result.",
              deployCompletedAt: IsoDateTime.make("2026-12-17T22:00:00.000Z"),
              deployFailureAcknowledgedAt: historicalAckAt,
            };

            yield* seedDeployFixture({
              dbPath,
              workspaceRoot,
              release: makeRunningRelease({
                releaseId,
                deployThreadId,
                promptMessageId,
                workspaceRoot,
                identity,
              }),
              promptTurnState: "running",
            });

            yield* Effect.gen(function* () {
              const store = yield* VibeStore;
              const boards = yield* VibeBoards;
              yield* store.insertRelease(historical);

              // Genuine verification failure creates a legitimate deploy-resolution hold.
              const verificationFailure = {
                threadId: deployThreadId,
                status: "failed" as const,
                failureCategory: "verification" as const,
                summary: "Post-deploy smoke verification failed on health endpoint.",
                error: "Smoke check returned HTTP 500.",
              };
              yield* boards.submitDeployResult(verificationFailure);
              // Duplicate retry of the exact same failure stays idempotent (still 1 hold, 1 item).
              yield* boards.submitDeployResult(verificationFailure);

              const holds = yield* store.listDeployHolds(SYNTHETIC_PROJECT_ID);
              assert.strictEqual(holds.length, 1);
              assert.strictEqual(holds[0]?.releaseId, releaseId);
              const items = yield* store.listItems(SYNTHETIC_PROJECT_ID);
              assert.strictEqual(items.length, 1);
              assert.strictEqual(items[0]?.deployRecovery?.releaseId, releaseId);

              // Historical failed & acknowledged row remains completely intact.
              const histReloaded = Option.getOrThrow(yield* store.getRelease(historicalReleaseId));
              assert.strictEqual(histReloaded.deployStatus, "failed");
              assert.strictEqual(histReloaded.deployError, historical.deployError);
              assert.strictEqual(histReloaded.deployFailureAcknowledgedAt, historicalAckAt);
            }).pipe(Effect.provide(hostLayer));
          }),
          Effect.sync(() => {
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        );
      }),
  );

  it.effect(
    "populates carriedReleases provenance and titles carried-forward failures honestly",
    () =>
      Effect.gen(function* () {
        const scratch = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-provenance-")),
        );
        const dbPath = NodePath.join(scratch, "host.sqlite");
        const workspaceRoot = NodePath.join(scratch, "workspace");
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "scripts"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(workspaceRoot, "scripts/deploy.sh"),
          "#!/bin/sh\necho ok\n",
        );
        const earlierReleaseId = VibeReleaseId.make("rel-carried-v1020");
        const middleReleaseId = VibeReleaseId.make("rel-carried-v1021");
        const newestReleaseId = VibeReleaseId.make("rel-carried-v1022");
        const deployThreadId = ThreadId.make(
          `${VIBE_DEPLOY_THREAD_ID_PREFIX}${newestReleaseId}:c0ffee01`,
        );
        const promptMessageId = MessageId.make(`vibe:deploy:${newestReleaseId}:1`);

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const world: SyntheticWorld = {
              workspaceRoot,
              commands: [],
              shells: new Map([
                [deployThreadId, makeDeployShell(deployThreadId, workspaceRoot, "completed")],
              ]),
            };
            const hostLayer = makeIsolatedHostLayer({
              dbPath,
              world,
              runtimeEpoch: "provenance-test-epoch",
              processHost: makeSyntheticProcessHost(new Map()),
            });
            const identity = yield* Effect.gen(function* () {
              yield* runMigrations();
              const boards = yield* VibeBoards;
              return yield* boards.deployDirectoryIdentity(workspaceRoot);
            }).pipe(Effect.provide(hostLayer));

            const earlierRelease: VibeReleaseRecord = {
              ...makeInitialReleaseRecord({
                projectId: SYNTHETIC_PROJECT_ID,
                releaseId: earlierReleaseId,
                workspaceRoot,
                status: "shipped",
                baseBranch: "main",
                releaseVersion: "v1.0.20",
                autoApproved: true,
                itemIds: [],
                itemTitles: ["Earlier change"],
                landedCommits: [MISMATCHED_SHA],
                createdAt: "2026-12-18T01:00:00.000Z",
                shippedAt: "2026-12-18T01:05:00.000Z",
              }),
              deployStatus: "failed",
              deployError: "Earlier failure",
              deployCompletedAt: IsoDateTime.make("2026-12-18T01:10:00.000Z"),
            };
            const middleRelease: VibeReleaseRecord = {
              ...makeInitialReleaseRecord({
                projectId: SYNTHETIC_PROJECT_ID,
                releaseId: middleReleaseId,
                workspaceRoot,
                status: "shipped",
                baseBranch: "main",
                releaseVersion: "v1.0.21",
                autoApproved: true,
                itemIds: [],
                itemTitles: ["Middle change"],
                landedCommits: [MISMATCHED_SHA],
                createdAt: "2026-12-18T02:00:00.000Z",
                shippedAt: "2026-12-18T02:05:00.000Z",
              }),
            };
            const newestRelease: VibeReleaseRecord = {
              ...makeRunningRelease({
                releaseId: newestReleaseId,
                deployThreadId,
                promptMessageId,
                workspaceRoot,
                identity,
              }),
              releaseVersion: "v1.0.22",
              createdAt: IsoDateTime.make("2026-12-18T03:00:00.000Z"),
              shippedAt: IsoDateTime.make("2026-12-18T03:05:00.000Z"),
            };
            yield* seedDeployFixture({
              dbPath,
              workspaceRoot,
              release: newestRelease,
              promptTurnState: "running",
            });

            yield* Effect.gen(function* () {
              const store = yield* VibeStore;
              const boards = yield* VibeBoards;
              yield* store.insertRelease(earlierRelease);
              yield* store.insertRelease(middleRelease);
              yield* boards.submitDeployResult({
                threadId: deployThreadId,
                status: "failed",
                failureCategory: "tests",
                summary: "Regression suite failed on inherited test.",
                error: "Existing assertion failed.",
              });

              const items = yield* store.listItems(SYNTHETIC_PROJECT_ID);
              assert.strictEqual(items.length, 1);
              const recovery = items[0]!;
              assert.ok(recovery.title.includes("v1.0.20..v1.0.22"));
              assert.ok(recovery.title.includes("2 carried"));
              assert.ok(recovery.description.includes("carried 2 earlier uncertified releases"));
              assert.strictEqual(
                recovery.deployRecovery?.earliestUncertifiedRelease?.releaseId,
                earlierReleaseId,
              );
              assert.strictEqual(
                recovery.deployRecovery?.earliestFailedRelease?.releaseId,
                earlierReleaseId,
              );
              assert.deepStrictEqual(
                recovery.deployRecovery?.carriedReleases?.map((entry) => entry.releaseId),
                [earlierReleaseId, middleReleaseId],
              );
            }).pipe(Effect.provide(hostLayer));
          }),
          Effect.sync(() => {
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        );
      }),
  );

  it.effect(
    "attaches follow-up carried failures onto the existing chain blocker, preserves active work, and clears all linked holds on abandon",
    () =>
      Effect.gen(function* () {
        const scratch = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-dedup-")),
        );
        const dbPath = NodePath.join(scratch, "host.sqlite");
        const workspaceRoot = NodePath.join(scratch, "workspace");
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "scripts"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(workspaceRoot, "scripts/deploy.sh"),
          "#!/bin/sh\necho ok\n",
        );
        const rel1Id = VibeReleaseId.make("rel-chain-1");
        const rel2Id = VibeReleaseId.make("rel-chain-2");
        const thread1 = ThreadId.make(`${VIBE_DEPLOY_THREAD_ID_PREFIX}${rel1Id}:11111111`);
        const thread2 = ThreadId.make(`${VIBE_DEPLOY_THREAD_ID_PREFIX}${rel2Id}:22222222`);

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const world: SyntheticWorld = {
              workspaceRoot,
              commands: [],
              shells: new Map([
                [thread1, makeDeployShell(thread1, workspaceRoot, "completed")],
                [thread2, makeDeployShell(thread2, workspaceRoot, "completed")],
              ]),
            };
            const hostLayer = makeIsolatedHostLayer({
              dbPath,
              world,
              runtimeEpoch: "dedup-test-epoch",
              processHost: makeSyntheticProcessHost(new Map()),
            });
            const identity = yield* Effect.gen(function* () {
              yield* runMigrations();
              const boards = yield* VibeBoards;
              return yield* boards.deployDirectoryIdentity(workspaceRoot);
            }).pipe(Effect.provide(hostLayer));

            const rel1: VibeReleaseRecord = {
              ...makeRunningRelease({
                releaseId: rel1Id,
                deployThreadId: thread1,
                promptMessageId: MessageId.make(`vibe:deploy:${rel1Id}:1`),
                workspaceRoot,
                identity,
              }),
              releaseVersion: "v1.0.20",
              createdAt: IsoDateTime.make("2026-12-18T01:00:00.000Z"),
              shippedAt: IsoDateTime.make("2026-12-18T01:05:00.000Z"),
            };
            const rel2: VibeReleaseRecord = {
              ...makeRunningRelease({
                releaseId: rel2Id,
                deployThreadId: thread2,
                promptMessageId: MessageId.make(`vibe:deploy:${rel2Id}:1`),
                workspaceRoot,
                identity,
              }),
              releaseVersion: "v1.0.21",
              createdAt: IsoDateTime.make("2026-12-18T02:00:00.000Z"),
              shippedAt: IsoDateTime.make("2026-12-18T02:05:00.000Z"),
            };
            yield* seedDeployFixture({
              dbPath,
              workspaceRoot,
              release: rel1,
              promptTurnState: "running",
            });

            yield* Effect.gen(function* () {
              const store = yield* VibeStore;
              const boards = yield* VibeBoards;
              yield* store.insertRelease(rel2);
              yield* boards.submitDeployResult({
                threadId: thread1,
                status: "failed",
                failureCategory: "tests",
                summary: "First failure",
                error: "Assertion failed",
              });
              const firstItems = yield* store.listItems(SYNTHETIC_PROJECT_ID);
              assert.strictEqual(firstItems.length, 1);
              const primary = firstItems[0]!;
              const workerThread = ThreadId.make("vibe-worker:chain-primary");
              yield* store.saveItem({
                ...primary,
                status: "working",
                workerThreadId: workerThread,
                worktreePath: "/tmp/chain-wt",
              });

              // Follow-up failure carrying rel1 attaches to the active primary blocker.
              yield* boards.submitDeployResult({
                threadId: thread2,
                status: "failed",
                failureCategory: "tests",
                summary: "Carried failure",
                error: "Same assertion failed",
              });

              const afterItems = yield* store.listItems(SYNTHETIC_PROJECT_ID);
              assert.strictEqual(afterItems.length, 1);
              const updated = afterItems[0]!;
              assert.strictEqual(updated.itemId, primary.itemId);
              assert.strictEqual(updated.status, "working");
              assert.strictEqual(updated.workerThreadId, workerThread);
              assert.strictEqual(updated.worktreePath, "/tmp/chain-wt");
              assert.strictEqual(updated.deployRecovery?.capacityHold, undefined);
              assert.deepStrictEqual(updated.deployRecovery?.linkedReleaseIds, [rel1Id, rel2Id]);
              const holds = yield* store.listDeployHolds(SYNTHETIC_PROJECT_ID);
              assert.strictEqual(holds.length, 2);
              assert.ok(holds.every((hold) => hold.itemId === primary.itemId));

              // Simulate idle item then abandon all linked holds via deleteItem.
              yield* store.saveItem({
                ...updated,
                status: "needs-you",
                workerThreadId: null,
                worktreePath: null,
              });
              yield* boards.deleteItem(primary.itemId, { abandonDeploy: true });
              assert.deepStrictEqual(yield* store.listDeployHolds(SYNTHETIC_PROJECT_ID), []);
              assert.ok(Option.getOrThrow(yield* store.getRelease(rel1Id)).deployAbandonedAt);
              assert.ok(Option.getOrThrow(yield* store.getRelease(rel2Id)).deployAbandonedAt);
            }).pipe(Effect.provide(hostLayer));
          }),
          Effect.sync(() => {
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        );
      }),
  );
});
