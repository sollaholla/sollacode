// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  GitCommandError,
  type MessageId,
  NonNegativeInt,
  ProjectId,
  VibeReleaseId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VibeItemId,
  VibeBoardUpdateInput,
  VibeDeployedCommit,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type UploadChatImageAttachment,
  type VibeDisciplineGrade,
} from "@t3tools/contracts";
import { recordServerTrace } from "../observability/serverTrace.test-fixture.ts";
import { VIBE_MAX_BUILDER_NUDGES } from "./builderNudge.ts";
import { VibeConnectedComputers } from "./connectedDeploys.ts";
import { vi } from "vite-plus/test";
import { reviewCriteria, reviewRevision } from "./reviewEvidence.ts";
import {
  type CommitChecksReport,
  type EvaluateCommitChecksInput,
  RUNNER_GATE_TIMEOUT_MS,
  noRunnerGate,
  type RunnerGate,
  type RunnerGateInput,
  VibeVerification,
  type VibeVerificationError,
  type VibeVerificationShape,
} from "./verification/VibeVerification.ts";
import type { HandInTypecheck } from "./verification/handInTypecheck.ts";
import { assert } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import {
  VIBE_PAUSE_COMMAND_PREFIX,
  VibeStore,
  type VibeItemRecord,
} from "../persistence/Services/VibeStore.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import {
  describeWorktreeAddFailure,
  formatGitFailureDetail,
  gitStderrExcerpt,
} from "../vcs/gitDriver/failureDetail.ts";
import { HostMemoryProbe, type HostMemoryReading } from "./hostMemory.ts";
import { makeInitialReleaseRecord, VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { VIBE_SETTLE_STABLE_MS, VibeScheduler, VibeSchedulerLive } from "./VibeScheduler.ts";

export const decodeBoardUpdate = Schema.decodeUnknownEffect(VibeBoardUpdateInput);

export const isDeployedCommit = Schema.is(VibeDeployedCommit);

export const isBoardUpdate = Schema.is(VibeBoardUpdateInput);

export const decodeInspectionRevision = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ revision: Schema.String })),
);

export const decodeInspectionProof = Schema.decodeSync(Schema.UnknownFromJsonString);

export const encodeUnknownJson = Schema.encodeEffect(Schema.UnknownFromJsonString);

export const projectId = ProjectId.make("project-vibe");

export const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

/**
 * A fake host: the engine records every command and projects created chats
 * into `shells`; the test plays the agents by settling turns and calling the
 * board's MCP entry points. No provider ever runs.
 */
export interface World {
  liveBuilder?: ThreadId;
  liveBackgroundTaskThread?: ThreadId | undefined;
  readonly idleWarmProviderThreads?: Set<ThreadId>;
  readonly liveTrackedProcessThreads?: Set<ThreadId>;
  /** What the memory probe reads. Unset means it cannot be read. */
  hostMemory?: HostMemoryReading;
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<string, OrchestrationThreadShell>;
  readonly acceptedCommandIds: Set<string>;
  readonly failInterrupts: Set<ThreadId>;
  readonly failProviderStops: Set<ThreadId>;
  readonly deferInterrupts: Set<ThreadId>;
  workspaceRoot: string;
  /** Computers connected to this one. Unset means none. */
  connected?: VibeConnectedComputers["Service"];
  /** While true, the project is missing from the read model, as if its folder were gone. */
  hideProject?: boolean;
  /** More projects than the usual one, by id, with their folders. Deleting an entry removes the project. */
  otherProjects?: Map<ProjectId, string>;
  /** Observer invoked on every `getProjectShellById` read. */
  onProjectRead?: ((id: ProjectId) => void) | undefined;
  onThreadCreate?: ((threadId: ThreadId) => Effect.Effect<void>) | undefined;
  /** Optional activities per thread for `getThreadDetailById` in approval/user-input tests. */
  activities?: Map<ThreadId, ReadonlyArray<unknown>> | undefined;
  /** Optional observer invoked on every `getThreadShellById` read. */
  onShellRead?: ((threadId: ThreadId) => void) | undefined;
  /** Optional hook invoked before each mocked `GitVcsDriver.execute` call. */
  onGitExecute?:
    | ((input: {
        readonly cwd: string;
        readonly args: ReadonlyArray<string>;
      }) => Effect.Effect<void>)
    | undefined;
  /** Optional failure message to reject matching `thread.turn.start` dispatches. */
  failTurnStart?:
    | ((command: Extract<OrchestrationCommand, { type: "thread.turn.start" }>) => string | null)
    | undefined;
  /** The next shell read of `threadId` signals `entered`, then waits for `release`. */
  stallShellOnce?:
    | {
        readonly threadId: ThreadId;
        readonly entered: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
        /** Whether the wait ignores interruption, like a hung native call. */
        readonly uninterruptible: boolean;
      }
    | undefined;
}

export const makeShell = (
  command: Extract<OrchestrationCommand, { type: "thread.create" }>,
): OrchestrationThreadShell =>
  ({
    id: command.threadId,
    projectId: command.projectId,
    title: command.title,
    isSideChat: command.isSideChat === true,
    sideChatParentThreadId:
      command.isSideChat === true ? (command.sideChatParentThreadId ?? null) : null,
    modelSelection: command.modelSelection,
    runtimeMode: command.runtimeMode,
    interactionMode: command.interactionMode,
    branch: command.branch,
    worktreePath: command.worktreePath,
    latestTurn: null,
    createdAt: command.createdAt,
    updatedAt: command.createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  }) as OrchestrationThreadShell;

export const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
  input?: string,
) => {
  const result = NodeChildProcess.spawnSync("git", args, {
    input,
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

/** Commits on a throwaway branch, so the SHA is never an ancestor of `main`. */
export const sideCommit = (repo: string, branch = "side") => {
  for (const args of [
    ["checkout", "-q", "-b", branch],
    ["commit", "-q", "--allow-empty", "--message", branch],
  ]) {
    const result = runGit(repo, args);
    assert.strictEqual(result.exitCode, 0, result.stderr);
  }
  const sha = runGit(repo, ["rev-parse", "HEAD"]).stdout.trim();
  assert.strictEqual(runGit(repo, ["checkout", "-q", "main"]).exitCode, 0);
  return sha;
};

export const makeRepository = (root: string) => {
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "app.txt"), "initial");
  for (const args of [
    ["init", "--initial-branch=main"],
    ["config", "user.name", "Test Author"],
    ["config", "user.email", "work@example.com"],
    ["config", "commit.gpgsign", "false"],
    ["add", "."],
    ["commit", "-m", "Initial"],
  ]) {
    const result = runGit(root, args);
    assert.strictEqual(result.exitCode, 0, result.stderr);
  }
};

/** `real` runs git against the test's temp repository; otherwise every git call fails (a folder). */
const gitLayer = (
  real: boolean,
  worktreesDir?: string,
  beforeStatus?: Effect.Effect<void>,
  world?: World,
) =>
  Layer.mock(GitVcsDriver)({
    initRepo: ({ cwd }) =>
      Effect.sync(() => {
        assert.isTrue(real);
        const result = runGit(cwd, ["init", "--initial-branch=trunk"]);
        assert.strictEqual(result.exitCode, 0, result.stderr);
      }),
    execute: (input) =>
      Effect.gen(function* () {
        if (world?.onGitExecute) {
          yield* world.onGitExecute({ cwd: input.cwd, args: input.args });
        }
        if (beforeStatus && input.args[0] === "status" && input.args.includes("--ignored=matching"))
          yield* beforeStatus;
        if (!real) return { exitCode: 128, stdout: "", stderr: "not a git repository" } as never;
        const result = runGit(input.cwd, input.args, input.env, input.stdin);
        if (input.consumeStdout) {
          input.consumeStdout(Buffer.from(result.stdout));
          result.stdout = "";
        }
        return result as never;
      }),
    createWorktree: (input) =>
      Effect.gen(function* () {
        const path =
          input.path ??
          NodePath.join(
            worktreesDir
              ? NodePath.join(worktreesDir, NodePath.basename(input.cwd))
              : NodePath.dirname(input.cwd),
            `${worktreesDir ? "" : "wt-"}${String(input.newRefName).replace(/\//gu, "-")}`,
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
        if (result.exitCode !== 0) {
          // Shaped like the real driver's failure, so the scheduler's wording is tested.
          return yield* new GitCommandError({
            operation: "GitVcsDriver.createWorktree",
            command: "git",
            cwd: input.cwd,
            exitCode: result.exitCode,
            detail: formatGitFailureDetail(
              describeWorktreeAddFailure(result.stderr, {
                cwd: input.cwd,
                worktreePath: path,
                branch: String(input.newRefName),
              }) ?? "git worktree add failed",
              gitStderrExcerpt(result.stderr),
            ),
          });
        }
        return { worktree: { path } } as never;
      }),
  });

type FakeTypecheck = ReturnType<typeof fakeTypecheck>;

/** Answers every hand-in typecheck with `answer` and records what was asked. */
export const fakeTypecheck = (answer: HandInTypecheck) => {
  const asked: Array<{ readonly commit: string; readonly waitSeconds: number }> = [];
  const fake = {
    answer,
    asked,
    /** Runs while a check is in progress. */
    during: Effect.void as Effect.Effect<void>,
    typecheckHandIn: (item: { readonly commit: string }, waitSeconds: number) =>
      Effect.suspend(() => {
        asked.push({ commit: item.commit, waitSeconds });
        return Effect.as(fake.during, fake.answer);
      }),
    latestTypecheck: () =>
      Effect.sync(() => {
        const last = asked.at(-1);
        return last ? { commit: last.commit, result: fake.answer } : null;
      }),
  };
  return fake;
};

export const makeLayer = (
  world: World,
  options: {
    readonly databasePath?: string;
    readonly worktreesDir?: string;
    readonly realGit?: boolean;
    readonly beforeStatus?: Effect.Effect<void>;
    /** Provides a verification runner that answers every gate with this result. */
    readonly runnerGate?:
      | RunnerGate
      | Effect.Effect<RunnerGate>
      | ((input: Parameters<VibeVerificationShape["gate"]>[0]) => Effect.Effect<RunnerGate>);
    /** Provides commit check evaluations for prompt injection tests. */
    readonly commitChecks?:
      | CommitChecksReport
      | Effect.Effect<CommitChecksReport, VibeVerificationError>
      | ((
          input: EvaluateCommitChecksInput,
        ) => Effect.Effect<CommitChecksReport, VibeVerificationError>);
    /** Provides a custom VibeVerification layer (e.g. a real ledger-backed runner). */
    readonly verificationLayer?: Layer.Layer<VibeVerification, never, VibeStore>;
    /** Provides a verification runner whose hand-in typecheck answers this way. */
    readonly typecheck?: FakeTypecheck;
  } = {},
) => {
  const typecheck = options.typecheck ?? fakeTypecheck({ status: "skipped" });
  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getThreadMessageById: (threadId, messageId) =>
      Effect.succeed(
        messageId === "agent-image:" + threadId
          ? Option.some({
              role: "assistant",
              createdAt: "2026-06-01T12:01:00.000Z",
              attachments: [{ type: "image" }],
            } as never)
          : Option.none(),
      ),
    getProjectShellById: (id) =>
      Effect.sync(() => {
        world.onProjectRead?.(id);
        const workspaceRoot =
          id === projectId && world.hideProject !== true
            ? world.workspaceRoot
            : world.otherProjects?.get(id);
        return workspaceRoot === undefined
          ? Option.none()
          : Option.some({
              id,
              title: "Vibe project",
              workspaceRoot,
              defaultModelSelection: model,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            } satisfies OrchestrationProjectShell);
      }),
    getThreadShellById: (threadId) =>
      Effect.gen(function* () {
        world.onShellRead?.(threadId);
        const stall = world.stallShellOnce;
        if (stall?.threadId === threadId) {
          world.stallShellOnce = undefined;
          yield* Deferred.succeed(stall.entered, undefined);
          const wait = Deferred.await(stall.release);
          yield* stall.uninterruptible ? Effect.uninterruptible(wait) : wait;
        }
        const shell = world.shells.get(threadId);
        return shell && shell.archivedAt === null ? Option.some(shell) : Option.none();
      }),
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [],
        threads: [...world.shells.values()],
        updatedAt: "2026-01-01T00:00:00.000Z",
      } as never),
    getThreadDetailById: (threadId) =>
      Effect.succeed(
        world.shells.has(threadId)
          ? Option.some({
              messages: [],
              activities: world.activities?.get(threadId) ?? [],
              proposedPlans: [],
              taskTitle: null,
            } as never)
          : Option.none(),
      ),
  });
  const engine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const store = yield* VibeStore;
      const sql = yield* SqlClient.SqlClient;
      return {
        getReadModel: () => Effect.die("unused in VibeScheduler.test"),
        readEvents: () => Effect.die("unused in VibeScheduler.test") as never,
        readThreadEvents: () => Effect.die("unused in VibeScheduler.test") as never,
        latestSequence: Effect.sync(() => world.commands.length),
        streamDomainEvents: Effect.die("unused in VibeScheduler.test") as never,
        dispatch: (command) =>
          Effect.gen(function* () {
            world.commands.push(command);
            if (world.acceptedCommandIds.has(command.commandId)) {
              return { sequence: world.commands.length };
            }
            if (command.type === "thread.turn.interrupt") {
              if (world.failInterrupts.has(command.threadId)) {
                return yield* new PersistenceSqlError({ operation: "test dispatch failure" });
              }
              if (command.commandId.startsWith(VIBE_PAUSE_COMMAND_PREFIX)) {
                if (world.failProviderStops.has(command.threadId)) {
                  yield* store.recordInterruptOutcome({
                    threadId: command.threadId,
                    commandId: command.commandId,
                    stopped: false,
                  });
                } else if (!world.deferInterrupts.has(command.threadId)) {
                  yield* store.recordInterruptOutcome({
                    threadId: command.threadId,
                    commandId: command.commandId,
                    stopped: true,
                  });
                }
              }
            }
            if (command.type === "thread.create" && !world.shells.has(command.threadId)) {
              world.acceptedCommandIds.add(command.commandId);
              world.shells.set(command.threadId, makeShell(command));
              yield* sql`
                INSERT OR IGNORE INTO projection_threads
                  (thread_id, project_id, title, branch, worktree_path, created_at, updated_at,
                   runtime_mode, interaction_mode, is_side_chat, side_chat_parent_thread_id)
                VALUES (
                  ${command.threadId},
                  ${command.projectId},
                  ${command.title},
                  ${command.branch ?? null},
                  ${command.worktreePath ?? null},
                  ${command.createdAt},
                  ${command.createdAt},
                  ${command.runtimeMode},
                  ${command.interactionMode},
                  ${command.isSideChat === true ? 1 : 0},
                  ${command.isSideChat === true ? (command.sideChatParentThreadId ?? null) : null}
                )
              `.pipe(Effect.ignoreCause({ log: false }));
              if (world.onThreadCreate) {
                yield* world.onThreadCreate(command.threadId);
              }
            } else if (command.type === "thread.meta.update") {
              const existing = world.shells.get(command.threadId);
              if (existing) {
                world.shells.set(command.threadId, {
                  ...existing,
                  ...(command.title !== undefined ? { title: command.title } : {}),
                  ...(command.modelSelection ? { modelSelection: command.modelSelection } : {}),
                  ...(command.worktreePath !== undefined
                    ? { worktreePath: command.worktreePath }
                    : {}),
                });
              }
              if (command.title !== undefined) {
                yield* sql`
                  UPDATE projection_threads
                  SET title = ${command.title}
                  WHERE thread_id = ${command.threadId}
                `.pipe(Effect.ignoreCause({ log: false }));
              }
              if (command.worktreePath !== undefined) {
                yield* sql`
                  UPDATE projection_threads
                  SET worktree_path = ${command.worktreePath}
                  WHERE thread_id = ${command.threadId}
                `.pipe(Effect.ignoreCause({ log: false }));
              }
            } else if (command.type === "thread.session.set") {
              const shell = world.shells.get(command.threadId);
              if (shell) world.shells.set(command.threadId, { ...shell, session: command.session });
            } else if (command.type === "thread.settle") {
              const now = DateTime.formatIso(yield* DateTime.now);
              yield* sql`UPDATE projection_threads SET settled_override='settled', settled_at=${now} WHERE thread_id=${command.threadId}`.pipe(
                Effect.orDie,
              );
            } else if (command.type === "thread.archive") {
              const now = DateTime.formatIso(yield* DateTime.now);
              const existing = world.shells.get(command.threadId);
              if (existing) {
                world.shells.set(command.threadId, {
                  ...existing,
                  archivedAt: now,
                  updatedAt: now,
                });
              }
              yield* sql`
                UPDATE projection_threads
                SET archived_at = ${now}, updated_at = ${now}
                WHERE thread_id = ${command.threadId}
              `.pipe(Effect.ignoreCause({ log: false }));
            } else if (command.type === "thread.turn.start") {
              const failureDetail = world.failTurnStart?.(command) ?? null;
              if (failureDetail !== null) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: failureDetail,
                });
              }
              const attachmentsJson =
                command.message.attachments.length > 0
                  ? yield* encodeUnknownJson(command.message.attachments).pipe(
                      Effect.orElseSucceed(() => null),
                    )
                  : null;
              yield* sql`
                INSERT OR IGNORE INTO projection_thread_messages
                  (message_id, thread_id, role, text, attachments_json, is_streaming, created_at, updated_at)
                VALUES (
                  ${command.message.messageId},
                  ${command.threadId},
                  'user',
                  ${command.message.text},
                  ${attachmentsJson},
                  0,
                  ${command.createdAt},
                  ${command.createdAt}
                )
              `.pipe(Effect.ignoreCause({ log: false }));
            }
            return { sequence: world.commands.length };
          }),
      };
    }),
  );
  const database = options.databasePath
    ? NodeSqliteClient.layer({ filename: options.databasePath })
    : NodeSqliteClient.layerMemory();
  const baseStoreLayer = VibeStoreLive.pipe(Layer.provideMerge(database));
  const storeLayer = world.liveTrackedProcessThreads
    ? Layer.effect(
        VibeStore,
        Effect.gen(function* () {
          const inner = yield* VibeStore;
          const liveSet = world.liveTrackedProcessThreads!;
          return {
            ...inner,
            ...(inner.processes
              ? {
                  processes: {
                    ...inner.processes,
                    hasLiveProcesses: (threadId: string) =>
                      liveSet.has(ThreadId.make(threadId))
                        ? Effect.succeed(true)
                        : inner.processes!.hasLiveProcesses(threadId),
                  },
                }
              : {}),
          };
        }),
      ).pipe(Layer.provideMerge(baseStoreLayer))
    : baseStoreLayer;
  const hostLayer = Layer.mergeAll(
    projections,
    Layer.succeed(
      HostMemoryProbe,
      Effect.sync(() => world.hostMemory ?? null),
    ),
    Layer.mock(ProviderService)({
      listSessions: () =>
        Effect.sync(() => [
          ...(world.liveBuilder
            ? [
                {
                  threadId: world.liveBuilder,
                  provider: ProviderDriverKind.make("codex"),
                  runtimeMode: "full-access" as const,
                  status: "connecting" as const,
                  createdAt: "2026-06-01T12:00:00.000Z",
                  updatedAt: "2026-06-01T12:00:00.000Z",
                },
              ]
            : []),
          ...(world.liveBackgroundTaskThread
            ? [
                {
                  threadId: world.liveBackgroundTaskThread,
                  provider: ProviderDriverKind.make("claudeAgent"),
                  runtimeMode: "full-access" as const,
                  status: "ready" as const,
                  activeBackgroundTaskCount: 1,
                  createdAt: "2026-06-01T12:00:00.000Z",
                  updatedAt: "2026-06-01T12:00:00.000Z",
                },
              ]
            : []),
          ...Array.from(world.idleWarmProviderThreads ?? []).map((threadId) => ({
            threadId,
            provider: ProviderDriverKind.make("antigravity"),
            runtimeMode: "full-access" as const,
            status: "ready" as const,
            activeBackgroundTaskCount: 0,
            createdAt: "2026-06-01T12:00:00.000Z",
            updatedAt: "2026-06-01T12:00:00.000Z",
          })),
        ]),
    }),
    engine,
    Layer.succeed(VibeConnectedComputers, {
      list: Effect.suspend(() => world.connected?.list ?? Effect.succeed([])),
      check: (environmentId, request) =>
        world.connected?.check(environmentId, request) ??
        Effect.die("No computer should be asked about a deploy."),
    }),
    gitLayer(options.realGit ?? false, options.worktreesDir, options.beforeStatus, world),
    options.verificationLayer
      ? options.verificationLayer
      : options.typecheck || options.runnerGate || options.commitChecks
        ? Layer.mock(VibeVerification)({
            gate: (input) =>
              typeof options.runnerGate === "function"
                ? options.runnerGate(input)
                : Effect.isEffect(options.runnerGate)
                  ? options.runnerGate
                  : Effect.succeed(options.runnerGate ?? noRunnerGate),
            evaluateCommitChecks: (input) =>
              typeof options.commitChecks === "function"
                ? options.commitChecks(input)
                : Effect.isEffect(options.commitChecks)
                  ? options.commitChecks
                  : Effect.succeed(
                      options.commitChecks ?? {
                        enabled: false,
                        commit: input.commit ?? "",
                        stage: input.stage ?? "review",
                        checks: [],
                      },
                    ),
            typecheckHandIn: typecheck.typecheckHandIn,
            latestTypecheck: typecheck.latestTypecheck,
          })
        : Layer.empty,
  ).pipe(Layer.provideMerge(storeLayer));
  return VibeSchedulerLive.pipe(Layer.provideMerge(VibeBoardsLive), Layer.provideMerge(hostLayer));
};

export const newWorld = (): World => ({
  commands: [],
  shells: new Map(),
  acceptedCommandIds: new Set(),
  failInterrupts: new Set(),
  failProviderStops: new Set(),
  deferInterrupts: new Set(),
  workspaceRoot: "/nonexistent/vibe-project",
});

/** Mirrors archiving a thread in both the in-memory shell projection and SQLite. */
export const archiveThread = (world: World, threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    const existing = world.shells.get(threadId);
    if (existing) {
      world.shells.set(threadId, { ...existing, archivedAt: now, updatedAt: now });
    }
    yield* sql`
      UPDATE projection_threads
      SET archived_at = ${now}, updated_at = ${now}
      WHERE thread_id = ${threadId}
    `;
  });

/** Mirrors deleting a thread (optionally after deleted-thread persistence purge). */
export const deleteThread = (
  world: World,
  threadId: ThreadId,
  options: { readonly purged?: boolean } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    world.shells.delete(threadId);
    if (options.purged) {
      yield* sql`DELETE FROM projection_threads WHERE thread_id = ${threadId}`;
      yield* sql`
        INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
           command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
        VALUES (
          ${`evt-del-${threadId}-${world.commands.length}`},
          'thread',
          ${threadId},
          1,
          'thread.deleted',
          ${now},
          ${`cmd-del-${threadId}`},
          NULL,
          NULL,
          'client',
          '{}',
          '{}'
        )
      `;
    } else {
      yield* sql`
        UPDATE projection_threads
        SET deleted_at = ${now}, updated_at = ${now}
        WHERE thread_id = ${threadId}
      `;
    }
  });

export function resumeBuilderChat(world: World, threadId: ThreadId) {
  const stoppedShell = world.shells.get(threadId)!;
  world.shells.set(threadId, {
    ...stoppedShell,
    session: {
      ...(stoppedShell.session ?? {
        threadId,
        providerName: "antigravity",
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      status: "running",
      activeTurnId: TurnId.make("turn-manual-resume"),
      lastError: null,
    },
  });
}

/** Plays one finished turn: the prompt's turn row, the chat's latest turn and its last reply. */
export const settleTurn = (
  world: World,
  input: {
    readonly threadId: ThreadId;
    readonly messageId: string;
    readonly state: "running" | "completed" | "incomplete" | "interrupted" | "error";
    readonly reply?: string;
    readonly lastError?: string | null;
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const turnId = `turn-${input.messageId}`;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO projection_turns
        (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
      VALUES (${input.threadId}, ${turnId}, ${input.messageId}, ${input.state}, ${now}, '[]')
    `;
    if (input.reply !== undefined) {
      yield* sql`
        INSERT INTO projection_thread_messages
          (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at)
        VALUES (${`reply-${input.messageId}`}, ${input.threadId}, ${turnId}, 'assistant',
          ${input.reply}, 0, ${now}, ${now})
      `;
    }
    const shell = world.shells.get(input.threadId);
    assert.ok(shell, `chat ${input.threadId} exists`);
    world.shells.set(input.threadId, {
      ...shell,
      latestTurn: { turnId, state: input.state, requestedAt: now } as never,
      ...(input.lastError !== undefined
        ? {
            session: {
              threadId: input.threadId,
              status: input.state === "error" ? "error" : "ready",
              providerName: "mock",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: input.lastError,
              updatedAt: now,
            } as never,
          }
        : {}),
    });
  });

/** Writes a chat event as the server stores it, stamped with the test clock. */
export const recordEvent = (
  threadId: ThreadId,
  version: number,
  type:
    | "thread.turn-start-requested"
    | "thread.turn-interrupt-requested"
    | "thread.session-stop-requested",
  options: {
    readonly messageId?: MessageId;
    readonly turnId?: string;
    readonly actor?: "client" | "server";
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
         command_id, actor_kind, payload_json, metadata_json)
      VALUES (${`event-${version}`}, 'thread', ${threadId}, ${version}, ${type}, ${DateTime.formatIso(yield* DateTime.now)},
        ${`command-${version}`}, ${options.actor ?? "client"},
        ${yield* encodeUnknownJson({
          threadId,
          messageId: options.messageId,
          turnId: options.turnId,
        })}, '{}')
    `;
  });

export const turnStarts = (world: World) =>
  world.commands.filter(
    (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
      command.type === "thread.turn.start",
  );

export const lastTurnStart = (world: World) => {
  const starts = turnStarts(world);
  const last = starts[starts.length - 1];
  assert.ok(last, "a turn was started");
  return last;
};

export const getItem = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const store = yield* VibeStore;
    const item = yield* store.getItem(itemId);
    assert.ok(Option.isSome(item));
    return item.value;
  });

/** Uses up the Builder's nudges, so its next stop without a hand-in goes to the owner. */
export const useUpNudges = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const store = yield* VibeStore;
    yield* store.saveItem({
      ...(yield* getItem(itemId)),
      builderNudges: NonNegativeInt.make(VIBE_MAX_BUILDER_NUDGES),
    });
  });

/** Makes the backup folder look like a drive of its own. `free` is what the two drives show. */
export const fakeBackupDrive = (
  backupWorktreesDir: string,
  free: { here: number; backup: number },
) => {
  NodeFS.mkdirSync(backupWorktreesDir, { recursive: true });
  const isBackup = (path: unknown) => String(path).startsWith(backupWorktreesDir);
  const dev = 987_654_321n;
  const { stat } = NodeFS.promises;
  const spies = [
    vi.spyOn(NodeFS.promises, "statfs").mockImplementation((async (path: string) => ({
      bavail: isBackup(path) ? free.backup : free.here,
      bsize: 1,
    })) as never),
    vi.spyOn(NodeFS.promises, "stat").mockImplementation((async (
      path: string,
      options?: { readonly bigint?: boolean },
    ) => {
      const stats = await stat(path, options as never);
      return options?.bigint && isBackup(path) ? Object.assign(stats, { dev }) : stats;
    }) as never),
  ];
  NodeModule.syncBuiltinESMExports();
  return {
    drive: dev.toString(),
    restore: Effect.sync(() => {
      for (const spy of spies) spy.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }),
  };
};

/** What the item's card says about waiting for room, as clients receive it. */
export const spaceWaitOf = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    const snapshot = yield* boards.snapshot(projectId);
    return snapshot.items.find((item) => item.itemId === itemId)?.spaceWait;
  });

/** Two observations a settle period apart: the loop acts on a chat only once it stays finished. */
export const drainSettled = Effect.gen(function* () {
  const scheduler = yield* VibeScheduler;
  yield* scheduler.drain;
  yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1_000));
  yield* scheduler.drain;
});

export const setUp = Effect.gen(function* () {
  yield* runMigrations();
  const boards = yield* VibeBoards;
  // Start the clock somewhere realistic so ISO timestamps order sensibly.
  yield* TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z"));
  return boards;
});

/** Takes a new item through pickup, its chat, and its first prompt. */
export const startItem = (world: World, title = "Add a settings page") =>
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    const created = yield* boards.createItem({
      projectId,
      title,
      description: "[inspection] Inspect the settings page source.",
    });
    yield* scheduler.drain; // claim + chat
    yield* scheduler.drain; // first prompt
    const item = yield* getItem(created.itemId);
    assert.ok(item.workerThreadId, "the item has a worker chat");
    return item;
  });

// Minimal 1x1 transparent PNG
const tinyPngDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export const mockupUpload: UploadChatImageAttachment = {
  type: "image",
  name: "mockup.png" as UploadChatImageAttachment["name"],
  mimeType: "image/png" as UploadChatImageAttachment["mimeType"],
  sizeBytes: NonNegativeInt.make(68),
  dataUrl: tinyPngDataUrl as UploadChatImageAttachment["dataUrl"],
};

export const passingGrades: ReadonlyArray<VibeDisciplineGrade> = [
  { discipline: "Programming", grade: "A", findings: "" },
  { discipline: "UI/UX design", grade: "A+", findings: "" },
];

export const failingGrades: ReadonlyArray<VibeDisciplineGrade> = [
  { discipline: "Programming", grade: "A", findings: "" },
  {
    discipline: "Accessibility",
    grade: "C",
    findings: "The save button has no label (page.tsx:40).",
  },
];

// Generated repair briefs normally require a runner. These scheduler fixtures
// exercise release transitions with an explicitly inspection-only acceptance list.
export const inspectionRepairReview = Effect.fn("test.inspectionRepairReview")(function* (
  world: World,
  itemId: VibeItemId,
) {
  const item = yield* getItem(itemId);
  yield* (yield* VibeStore).saveItem({
    ...item,
    description: item.description + "\n## Acceptance\n- [inspection] Inspect the repair diff",
  });
  return yield* handInAndOpenReview(world, itemId);
});

/** What the test Builder says when only its ticket, not the check, asks for visible motion. */
export const NOTHING_VISIBLE = "The diff only edits how the settings page loads its data";

export const inspectBuilder = Effect.fn("test.inspectBuilder")(function* (threadId: ThreadId) {
  const boards = yield* VibeBoards;
  const item = Option.getOrThrow(yield* (yield* VibeStore).getItemByWorkerThread(threadId));
  if (!item.inspection || item.submittedAt || item.mergeResolution) return {};
  const raw = yield* boards.reportProgress({
    threadId,
    text: "Read inspection state",
    inspection: { action: "status" },
  });
  assert.ok(raw);
  const { revision } = decodeInspectionRevision(raw);
  const checks = reviewCriteria(item)
    .filter((c) => c.required !== "owner")
    .map((c) => ({
      criterion: c.id,
      kind: "behavior" as const,
      status: "passed" as const,
      expected: "The page retains its title",
      risk: "The title disappears after reload",
      steps: "Open and reload the settings page",
      observed: "The heading remained after reload",
      artifact: "settings.test.ts:12",
      ...(raw.includes('"motionMark"') ? { noVisibleChange: NOTHING_VISIBLE } : {}),
    }));
  if (checks.length)
    yield* boards.reportProgress({
      threadId,
      text: "Checked the settings page",
      inspection: { action: "record", revision, checks },
    });
  return { inspectionRevision: revision };
});

export const submitInspected = Effect.fn("test.submitInspected")(function* (input: {
  threadId: ThreadId;
  summary: string;
}) {
  const boards = yield* VibeBoards;
  yield* boards.submitWork({ ...input, ...(yield* inspectBuilder(input.threadId)) });
});

/** Hands the worker's prompt in and runs the loop until the reviewer has its prompt. */
export const handInAndOpenReview = (world: World, itemId: VibeItemId) =>
  Effect.gen(function* () {
    const scheduler = yield* VibeScheduler;
    const item = yield* getItem(itemId);
    assert.ok(item.workerThreadId && item.promptMessageId);
    yield* submitInspected({ threadId: item.workerThreadId, summary: "Built and verified." });
    yield* settleTurn(world, {
      threadId: item.workerThreadId,
      messageId: item.promptMessageId,
      state: "completed",
    });
    yield* drainSettled; // review starts
    yield* scheduler.drain; // reviewer chat
    yield* scheduler.drain; // reviewer prompt
    const reviewing = yield* getItem(itemId);
    assert.strictEqual(reviewing.status, "reviewing");
    const store = yield* VibeStore;
    const review = yield* store.getReview(reviewing.activeReviewId as never);
    assert.ok(Option.isSome(review));
    return review.value;
  });

export const passingEvidence = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const review = Option.getOrThrow(yield* (yield* VibeStore).getReviewByThread(threadId));
    const item = yield* getItem(review.itemId);
    if (
      item.inspection &&
      !review.fastMode &&
      ((review.status === "running" && item.status === "reviewing") ||
        item.attention?.kind === "owner-question") &&
      !review.grades.length
    )
      yield* (yield* VibeBoards).reportProgress({
        threadId,
        text: "Inspected the result",
        inspection: {
          action: "review",
          revision: reviewRevision(item, review),
          criterion: reviewCriteria(item)[0]!.id,
          expected: "The title remains visible on a second visit",
          observation: "The title persists on a second visit",
          artifact: "review.diff:2",
          discrepancy: false,
        },
      });
    return {
      reconciliation: "The reload observation agrees with the saved heading in review.diff.",
      revision: reviewRevision(item, review),
      checks: reviewCriteria(item).map(({ id }) => ({
        criterion: id,
        source: "reviewer" as const,
        status: "passed" as const,
        kind: "inspection" as const,
        steps: "Compare the patch with the brief",
        result: "The patch includes the requested changes",
        artifact: "review.diff",
      })),
    };
  });

export const gradeAndSettle = (
  world: World,
  review: { readonly reviewerThreadId: ThreadId; readonly promptMessageId: string },
  grades: ReadonlyArray<VibeDisciplineGrade>,
) =>
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    yield* boards.submitReview({
      threadId: review.reviewerThreadId,
      grades,
      evidence: yield* passingEvidence(review.reviewerThreadId),
      summary: "Reviewed.",
    });
    yield* settleTurn(world, {
      threadId: review.reviewerThreadId,
      messageId: review.promptMessageId,
      state: "completed",
    });
    yield* drainSettled;
  });

export const exhaustBuilder = Effect.fn("test.exhaustBuilder")(function* (
  itemId: VibeItemId,
  reason = "Gave up after 8 failed attempts: private diagnostic",
) {
  const { workerThreadId, promptMessageId } = yield* getItem(itemId);
  assert.ok(workerThreadId && promptMessageId);
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO thread_work_obligations
      (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
       blocked_reason, created_at, updated_at)
    VALUES (${promptMessageId}, ${workerThreadId}, ${`turn-start:${promptMessageId}`}, 'active-turn-recovery',
      'cancelled', 'codex', ${reason}, ${now}, ${now})
  `;
  yield* drainSettled;
  const paused = yield* getItem(itemId);
  assert.strictEqual(paused.attention?.kind, "dispatch-failed");
  assert.notInclude(paused.attention?.message ?? "", "private diagnostic");
});

export const deployRecoveryFixture = <A, E>(
  test: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    | VibeBoards
    | VibeScheduler
    | VibeStore
    | SqlClient.SqlClient
    | OrchestrationEngineService
    | ProjectionSnapshotQuery
  >,
) => {
  const world = newWorld();
  const scratch = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-recovery-")),
  );
  const repo = NodePath.join(scratch, "repo");
  NodeFS.mkdirSync(repo);
  const git = (...args: Array<string>) => {
    const result = runGit(repo, args);
    assert.strictEqual(result.exitCode, 0, result.stderr);
  };
  git("init", "--initial-branch=main");
  git("config", "user.name", "Test Author");
  git("config", "user.email", "work@example.com");
  git("config", "commit.gpgsign", "false");
  git("commit", "--allow-empty", "--message", "initial");
  world.workspaceRoot = repo;
  return Effect.gen(function* () {
    const boards = yield* setUp;
    yield* boards.updateBoard({
      projectId,
      maxConcurrentAgents: 2,
      autoReleaseReview: false,
      deployPrompt: "Run deploy verification.",
    });
    return yield* test(world);
  }).pipe(
    Effect.provide(makeLayer(world, { realGit: true })),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
  );
};

export const launchTestDeploy = (
  version: string,
  itemIds: ReadonlyArray<VibeItemId> = [],
  targetBranch = "main",
) =>
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    const store = yield* VibeStore;
    const releaseId = VibeReleaseId.make(`release-${version}`);
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* store.insertRelease(
      makeInitialReleaseRecord({
        releaseId,
        projectId,
        baseBranch: targetBranch,
        releaseVersion: version as NonNullable<
          ReturnType<typeof makeInitialReleaseRecord>["releaseVersion"]
        >,
        status: "shipped",
        autoApproved: false,
        itemIds,
        itemTitles: [],
        landedCommits: [],
        createdAt: now,
        shippedAt: now,
      }),
    );
    yield* boards.deployRelease({ releaseId });
    yield* scheduler.drain;
    const release = yield* store.getRelease(releaseId);
    assert.ok(Option.isSome(release));
    const threadId = release.value.deployThreadId;
    const messageId = release.value.deployPromptMessageId;
    assert.ok(threadId && messageId);
    return { releaseId, threadId, messageId };
  });

export function gitOutput(cwd: string, ...args: Array<string>): string {
  const result = runGit(cwd, args);
  assert.strictEqual(result.exitCode, 0, result.stderr);
  return result.stdout.trim();
}

export const withReviewerEditRepo = <A, E, R>(
  test: (world: World) => Effect.Effect<A, E, R>,
  layerOptions: Parameters<typeof makeLayer>[1] = {},
) => {
  const world = newWorld();
  return Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-reviewer-edit-"))),
    (scratch) =>
      Effect.gen(function* () {
        const repo = NodePath.join(scratch, "repo");
        NodeFS.mkdirSync(repo);
        gitOutput(repo, "init", "--initial-branch=main");
        gitOutput(repo, "config", "user.name", "Test Author");
        gitOutput(repo, "config", "user.email", "work@example.com");
        gitOutput(repo, "config", "commit.gpgsign", "false");
        NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "base\n");
        gitOutput(repo, "add", "--all");
        gitOutput(repo, "commit", "--message", "initial");
        world.workspaceRoot = repo;
        return yield* test(world).pipe(
          Effect.provide(makeLayer(world, { ...layerOptions, realGit: true })),
        );
      }),
    (scratch) => Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
  );
};

/** Puts an item straight into needs-you, as the loop would. */
export const needsYou = (
  itemId: VibeItemId,
  patch: Partial<VibeItemRecord> & { readonly attention: VibeItemRecord["attention"] },
) =>
  Effect.gen(function* () {
    const store = yield* VibeStore;
    const item = yield* getItem(itemId);
    yield* store.saveItem({ ...item, status: "needs-you", ...patch });
  });

/**
 * A runner on a computer too busy to read its receipts. While `silent` it never
 * answers. Otherwise a commit takes `workMs` the first time; an ask that runs
 * out of time keeps what it did, as the real gate does.
 */
export const makeBusyRunner = Effect.gen(function* () {
  const asked = yield* Queue.unbounded<void>();
  const state = {
    silent: false as boolean | ((input: RunnerGateInput) => boolean),
    asks: 0,
    /** Asks that run now, and the most that ever did. */
    running: 0,
    mostAtOnce: 0,
    workMs: 0,
    blockers: [] as ReadonlyArray<string>,
  };
  const done = new Map<string, number>();
  const work = (input: RunnerGateInput) =>
    Effect.gen(function* () {
      if (typeof state.silent === "function" ? state.silent(input) : state.silent) {
        yield* Queue.offer(asked, undefined);
        return yield* Effect.never;
      }
      const commit = input.commit ?? "";
      const left = state.workMs - (done.get(commit) ?? 0);
      if (left > 0) {
        yield* Queue.offer(asked, undefined);
        const startedAt = yield* Clock.currentTimeMillis;
        yield* Effect.sleep(Duration.millis(left)).pipe(
          Effect.ensuring(
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => done.set(commit, (done.get(commit) ?? 0) + now - startedAt)),
            ),
          ),
        );
      }
      return { provenReceipts: new Map(), blockers: state.blockers, available: true };
    });
  const gate = (input: RunnerGateInput): Effect.Effect<RunnerGate> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        state.asks += 1;
        state.running += 1;
        state.mostAtOnce = Math.max(state.mostAtOnce, state.running);
      }),
      () => work(input),
      () =>
        Effect.sync(() => {
          state.running -= 1;
        }),
    );
  /** Runs `effect` until the silent gate it reaches has timed out. */
  const throughTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      // Asks made in the background before this one.
      yield* Queue.clear(asked);
      const fiber = yield* Effect.forkChild(effect);
      const reached = yield* Effect.raceFirst(
        Effect.as(Queue.take(asked), true),
        Effect.as(Fiber.await(fiber), false),
      );
      assert.isTrue(reached, "the gate was never asked");
      yield* TestClock.adjust(Duration.millis(RUNNER_GATE_TIMEOUT_MS));
      return yield* Fiber.join(fiber);
    });
  return { state, gate, throughTimeout };
});

/**
 * Records what `server.trace.ndjson` would get: the production filter, log
 * lines as span events, and a span for every Git process, as the real driver
 * writes one.
 */
export const recordTraces = Effect.fn("test.recordTraces")(function* (world: World) {
  const { records, traced } = yield* recordServerTrace;
  const gitRuns: Array<ReadonlyArray<string>> = [];
  world.onGitExecute = ({ args }) =>
    Effect.sync(() => {
      gitRuns.push(args);
    }).pipe(
      Effect.withSpan("createTrace2Monitor"),
      Effect.withSpan("runGitCommand"),
      Effect.withSpan(`Vibe.git.${args[0]}`),
    );
  const reset = () => {
    records.length = 0;
    gitRuns.length = 0;
  };
  return { records, gitRuns, traced, reset };
});
