// @effect-diagnostics nodeBuiltinImport:off - Tests use temporary SQLite databases and git repos.
/** Two boards with real git projects and a real store, whose chats and providers are stand-ins. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderInstanceId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { noConnectedComputers } from "../../mcp/toolkits/consult/testing/noConnectedComputers.ts";
import { VibeToolkitHandlersLive } from "../../mcp/toolkits/vibe/handlers.ts";
import { VibeToolkit } from "../../mcp/toolkits/vibe/tools.ts";
import {
  VibeToolError,
  type VibeMergeWaitInput,
  type VibeMergeWaitResult,
} from "../../mcp/toolkits/vibe/types.ts";
import { handleWorkspaceOrchestration } from "../../mcp/toolkits/workspace/handlers.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeVibeStoreLayer } from "../../persistence/Layers/VibeStore.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { TerminalManager } from "../../terminal/Manager.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { AgentCalls } from "../../vm/AgentCalls.ts";
import { type VibeBoards, VibeBoardsLive } from "../VibeBoards.ts";
import { VibeSchedulerLive } from "../VibeScheduler.ts";

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const isVibeToolError = Schema.is(VibeToolError);
export const projectA = ProjectId.make("project-acme-a");
export const projectB = ProjectId.make("project-acme-b");
export const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

export interface HarnessWorld {
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<string, OrchestrationThreadShell>;
  readonly projects: Map<ProjectId, OrchestrationProjectShell>;
  /** While true, no prompt reaches its chat, as when Solla closes before it is sent. */
  loseTurns: boolean;
}

export const makeWorld = (rootA: string, rootB: string): HarnessWorld => {
  const now = "2026-12-14T12:00:00.000Z";
  return {
    commands: [],
    loseTurns: false,
    shells: new Map(),
    projects: new Map([
      [
        projectA,
        {
          id: projectA,
          title: "Acme Web",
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
          title: "Acme API",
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

const initGitRepo = (dir: string) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  const run = (args: ReadonlyArray<string>) => {
    const out = NodeChildProcess.spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (out.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${out.stderr}`);
    }
    return out.stdout.trim();
  };
  run(["init", "-b", "main"]);
  run(["config", "user.name", "Test"]);
  run(["config", "user.email", "test@example.com"]);
  NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "# Acme\n");
  run(["add", "README.md"]);
  run(["commit", "-m", "initial"]);
  return run(["rev-parse", "HEAD"]);
};

export const buildServerLayer = (options: {
  readonly world: HarnessWorld;
  readonly databasePath?: string;
  readonly runtimeEpoch: string;
}) => {
  const { world } = options;
  const database = options.databasePath
    ? NodeSqliteClient.layer({ filename: options.databasePath })
    : NodeSqliteClient.layerMemory();

  const storeLayer = makeVibeStoreLayer({
    runtimeEpoch: options.runtimeEpoch,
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
            if (world.loseTurns && command.type === "thread.turn.start") {
              return yield* Effect.die("Solla closed before the prompt was sent.");
            }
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
    const out = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    return {
      exitCode: out.status ?? 1,
      stdout: out.stdout ?? "",
      stderr: out.stderr ?? "",
    };
  };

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

export const callMergeWait = (
  threadId: ThreadId,
  input: VibeMergeWaitInput,
): Effect.Effect<
  { readonly result: VibeMergeWaitResult },
  VibeToolError,
  VibeBoards | ProjectionSnapshotQuery
> =>
  Effect.gen(function* () {
    const toolkit = yield* VibeToolkit.pipe(Effect.provide(VibeToolkitHandlersLive));
    const outcome = yield* toolkit.handle("vibe_merge_wait", input).pipe(
      Stream.unwrap,
      Stream.runLast,
      Effect.catchCause((cause) =>
        Effect.fail(new VibeToolError({ threadId, detail: String(cause) })),
      ),
    );
    if (Option.isNone(outcome)) {
      return yield* Effect.die("Expected tool result from vibe_merge_wait");
    }
    if (outcome.value.isFailure) {
      const failure = outcome.value.result;
      return yield* isVibeToolError(failure)
        ? failure
        : new VibeToolError({ threadId, detail: String(failure) });
    }
    return { result: outcome.value.result as VibeMergeWaitResult };
  }).pipe(
    Effect.provide(noConnectedComputers),
    Effect.provideService(McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      threadId,
      providerInstanceId: ProviderInstanceId.make("mock-provider"),
      providerSessionId: "test-session",
      capabilities: new Set(["vibe"] as const),
      issuedAt: Date.parse("2026-12-14T12:00:00.000Z"),
    }),
  );

/** The Orchestrator writes to `threadId` with its own tool, for `senders` when they asked it to. */
export const orchestratorSends = (
  world: HarnessWorld,
  threadId: ThreadId,
  message: string,
  senders: ReadonlyArray<ThreadId> = [],
) =>
  handleWorkspaceOrchestration({ action: "send_to_thread", threadId, message }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionSnapshotQuery)({
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 0,
              projects: [...world.projects.values()],
              threads: [...world.shells.values()],
              updatedAt: "2026-12-14T12:00:00.000Z",
            }),
          getTurnTrigger: () =>
            Effect.succeed(
              Option.some({
                senderThreadId: senders[0] ?? null,
                delegationId: null,
                senderThreadIds: senders,
              }),
            ),
        }),
        Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(TerminalManager)({}),
        Layer.mock(AgentCalls)({}),
        NodeCrypto.layer,
      ),
    ),
    Effect.provideService(McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ORCHESTRATOR_THREAD_ID,
      providerInstanceId: ProviderInstanceId.make("mock-provider"),
      providerSessionId: "test-session",
      capabilities: new Set(["collaboration"] as const),
      issuedAt: Date.parse("2026-12-14T12:00:00.000Z"),
    }),
  );

export const finishTurn = (world: HarnessWorld, threadId: ThreadId) => {
  const existing = world.shells.get(threadId);
  if (existing?.session) {
    world.shells.set(threadId, {
      ...existing,
      session: {
        ...existing.session,
        status: "ready",
        activeTurnId: null,
      },
    });
  }
};

export const withTempRepos = <A, E>(
  fn: (dirs: {
    readonly tmp: string;
    readonly rootA: string;
    readonly rootB: string;
  }) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-waits-"));
      const rootA = NodePath.join(tmp, "repo-a");
      const rootB = NodePath.join(tmp, "repo-b");
      initGitRepo(rootA);
      initGitRepo(rootB);
      return { tmp, rootA, rootB };
    }),
    fn,
    ({ tmp }) =>
      Effect.sync(() => {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }),
  );
