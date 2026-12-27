// @effect-diagnostics nodeBuiltinImport:off - These tests reset real worktrees in throwaway repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VibeItemId,
  VibeReleaseId,
  VibeReviewId,
  VIBE_ADVISOR_THREAD_ID_PREFIX,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { HostMemoryProbe } from "./hostMemory.ts";
import { initialize, ledger } from "./durableJobStore.ts";
import { VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { VibeScheduler, VibeSchedulerLive } from "./VibeScheduler.ts";
import { vibeReviewWorktreePath } from "./vibeGit.ts";

const projectId = ProjectId.make("project-reset");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};
const START = Date.parse("2026-06-01T12:00:00.000Z");

const runGit = (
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
const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  const result = runGit(cwd, args);
  assert.strictEqual(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

/** One host across restarts: its folders, its chats, and hooks to stop work at a given point. */
interface Host {
  readonly scratch: string;
  readonly repo: string;
  readonly worktreesDir: string;
  readonly stateDir: string;
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<ThreadId, OrchestrationThreadShell>;
  readonly receipts: Set<string>;
  /** Runs before a Git command; a returned value replaces its result. */
  onGit?: (args: ReadonlyArray<string>) => Effect.Effect<{ readonly stderr: string } | undefined>;
  /** Runs before a chat command; may fail it. */
  onCommand?: (command: OrchestrationCommand) => Effect.Effect<void, PersistenceSqlError>;
}

const threadShell = (
  command: Extract<OrchestrationCommand, { type: "thread.create" }>,
): OrchestrationThreadShell =>
  ({
    id: command.threadId,
    projectId: command.projectId,
    title: command.title,
    isSideChat: command.isSideChat === true,
    sideChatParentThreadId: command.sideChatParentThreadId ?? null,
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

const makeLayer = (host: Host) => {
  const engine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const patch = (threadId: ThreadId, change: Partial<OrchestrationThreadShell>) => {
        const shell = host.shells.get(threadId);
        if (shell) host.shells.set(threadId, { ...shell, ...change });
      };
      return {
        dispatch: (command: OrchestrationCommand) =>
          Effect.gen(function* () {
            if (host.onCommand) yield* host.onCommand(command);
            host.commands.push(command);
            if (host.receipts.has(command.commandId)) return { sequence: host.commands.length };
            host.receipts.add(command.commandId);
            const now = DateTime.formatIso(yield* DateTime.now);
            if (command.type === "thread.create") {
              host.shells.set(command.threadId, threadShell(command));
              yield* sql`INSERT INTO projection_threads
                (thread_id, project_id, title, branch, worktree_path, created_at, updated_at,
                 runtime_mode, interaction_mode, is_side_chat, side_chat_parent_thread_id)
                VALUES (${command.threadId}, ${command.projectId}, ${command.title},
                  ${command.branch ?? null}, ${command.worktreePath ?? null}, ${now}, ${now},
                  ${command.runtimeMode}, ${command.interactionMode},
                  ${command.isSideChat === true ? 1 : 0},
                  ${command.sideChatParentThreadId ?? null})`.pipe(Effect.orDie);
            } else if (command.type === "thread.meta.update") {
              if (command.branch !== undefined) patch(command.threadId, { branch: command.branch });
              if (command.worktreePath !== undefined) {
                patch(command.threadId, { worktreePath: command.worktreePath });
                yield* sql`UPDATE projection_threads SET worktree_path = ${command.worktreePath}
                  WHERE thread_id = ${command.threadId}`.pipe(Effect.orDie);
              }
            } else if (command.type === "thread.archive") {
              // Like the real engine, a chat takes its side chats with it.
              const ids = [...host.shells.values()]
                .filter(
                  (shell) =>
                    shell.id === command.threadId ||
                    shell.sideChatParentThreadId === command.threadId,
                )
                .map((shell) => shell.id);
              for (const id of ids) {
                patch(id, { archivedAt: now });
                yield* sql`UPDATE projection_threads SET archived_at = ${now}
                  WHERE thread_id = ${id}`.pipe(Effect.orDie);
              }
            }
            return { sequence: host.commands.length };
          }),
      } as never;
    }),
  );
  const deps = Layer.mergeAll(
    Layer.mock(ProjectionSnapshotQuery)({
      getProjectShellById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id: projectId,
                title: "Acme",
                workspaceRoot: host.repo,
                defaultModelSelection: model,
                scripts: [],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              })
            : Option.none(),
        ),
      getThreadShellById: (threadId) =>
        Effect.sync(() => {
          const shell = host.shells.get(threadId);
          return shell && shell.archivedAt === null ? Option.some(shell) : Option.none();
        }),
      getThreadDetailById: () => Effect.succeed(Option.none()),
      getThreadMessageById: () => Effect.succeed(Option.none()),
    }),
    engine,
    Layer.succeed(HostMemoryProbe, Effect.succeed(null)),
    Layer.mock(ProviderService)({ listSessions: () => Effect.succeed([]) }),
    Layer.mock(GitVcsDriver)({
      execute: (input) =>
        Effect.gen(function* () {
          const replaced = host.onGit ? yield* host.onGit(input.args) : undefined;
          if (replaced) return { exitCode: 1, stdout: "", stderr: replaced.stderr } as never;
          const result = runGit(input.cwd, input.args, input.env, input.stdin);
          if (input.consumeStdout) {
            input.consumeStdout(Buffer.from(result.stdout));
            result.stdout = "";
          }
          return result as never;
        }),
      createWorktree: (input) =>
        Effect.sync(() => {
          const path = input.path!;
          git(
            input.cwd,
            "worktree",
            "add",
            "-q",
            "-b",
            String(input.newRefName),
            "--",
            path,
            String(input.refName),
          );
          return { worktree: { path } } as never;
        }),
    }),
    Layer.succeed(ServerConfig, {
      attachmentsDir: NodePath.join(host.stateDir, "attachments"),
      worktreesDir: host.worktreesDir,
      stateDir: host.stateDir,
      baseDir: host.stateDir,
    } as never),
  ).pipe(
    Layer.provideMerge(
      VibeStoreLive.pipe(
        Layer.provideMerge(
          NodeSqliteClient.layer({ filename: NodePath.join(host.scratch, "board.sqlite") }),
        ),
      ),
    ),
  );
  return VibeSchedulerLive.pipe(Layer.provideMerge(VibeBoardsLive), Layer.provideMerge(deps));
};
type Services = Layer.Success<ReturnType<typeof makeLayer>>;

/** Runs `body` on one host; `running` is one run of the app, so calling it twice is a restart. */
const hostTest = <E>(
  name: string,
  body: (
    host: Host,
    running: <A, E2>(app: Effect.Effect<A, E2, Services>) => Effect.Effect<A, E2>,
  ) => Effect.Effect<void, E>,
) =>
  it.effect(name, () => {
    const scratch = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-reset-")),
    );
    const host: Host = {
      scratch,
      repo: NodePath.join(scratch, "acme"),
      worktreesDir: NodePath.join(scratch, "worktrees"),
      stateDir: NodePath.join(scratch, "state"),
      commands: [],
      shells: new Map(),
      receipts: new Set(),
    };
    NodeFS.mkdirSync(host.repo);
    NodeFS.mkdirSync(host.stateDir);
    NodeFS.writeFileSync(NodePath.join(host.repo, "app.txt"), "initial\n");
    NodeFS.writeFileSync(
      NodePath.join(host.repo, ".gitignore"),
      "node_modules\n.env\ndist/\n.solla-cache/\n",
    );
    git(host.repo, "init", "-q", "--initial-branch=main");
    git(host.repo, "config", "user.name", "Test Author");
    git(host.repo, "config", "user.email", "work@example.com");
    git(host.repo, "config", "commit.gpgsign", "false");
    git(host.repo, "add", ".");
    git(host.repo, "commit", "-q", "-m", "Initial");
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* body(host, (app) =>
        Effect.gen(function* () {
          yield* runMigrations().pipe(Effect.orDie);
          return yield* app;
        }).pipe(Effect.provide(makeLayer(host).pipe(Layer.orDie)), Effect.scoped),
      );
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  });

const loadItem = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const item = yield* (yield* VibeStore).getItem(itemId);
    assert.ok(Option.isSome(item));
    return item.value;
  });

/** An item whose Builder started and was sent back to a queue that no longer starts by itself. */
const queuedWithWorktree = (title = "Add a settings page") =>
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    const { itemId } = yield* boards.createItem({
      projectId,
      title,
      description: "[inspection] The settings page exists.",
    });
    yield* scheduler.drain;
    yield* scheduler.drain;
    yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
    const item = yield* loadItem(itemId);
    const { worktreePath, branch, workerThreadId } = item;
    assert.strictEqual(item.status, "queued");
    assert.ok(worktreePath && branch && workerThreadId);
    return { item, itemId, worktreePath, branch, workerThreadId };
  });

const write = (folder: string, path: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(folder, path)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, path), text);
};
const savedRefs = (host: Host) =>
  git(host.repo, "for-each-ref", "--format=%(refname)", "refs/vibe/reset")
    .split("\n")
    .filter(Boolean);
const branches = (host: Host) =>
  git(host.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const openChat = (host: Host, threadId: ThreadId, change: Partial<OrchestrationThreadShell>) =>
  host.shells.set(threadId, { ...host.shells.get(threadId)!, ...change });
const runningSession = { status: "running", activeTurnId: "turn-1" } as never;
const isArchived = (host: Host, threadId: ThreadId) =>
  host.shells.get(threadId)?.archivedAt !== null;

const createChat = (input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly worktreePath: string | null;
  readonly parent?: ThreadId;
}) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.create",
      commandId: `create:${input.threadId}` as never,
      threadId: input.threadId,
      projectId,
      title: input.title,
      modelSelection: model,
      runtimeMode: "full-access",
      interactionMode: "agent",
      branch: null,
      worktreePath: input.worktreePath,
      ...(input.parent ? { isSideChat: true, sideChatParentThreadId: input.parent } : {}),
      createdAt: "2026-06-01T12:00:00.000Z" as never,
    } as OrchestrationCommand);
  });

const refusalOf = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const error = yield* (yield* VibeBoards).resetItem(itemId).pipe(Effect.flip);
    return error.message;
  });

describe("Vibe item reset", () => {
  hostTest("discards the worktree and chats, then starts over in the new chat", (host, running) =>
    running(
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const { itemId, worktreePath, branch, workerThreadId } = yield* queuedWithWorktree();
        yield* boards.createItem({ projectId, title: "Behind it", description: "" });
        yield* boards.steerItem({ itemId, message: "Use the compact layout" });
        yield* boards.setWorktreeRetention({ projectId, itemId, keep: true });

        // One failed review round, with its own chat and an Advisor chat.
        const advisorThreadId = ThreadId.make(`${VIBE_ADVISOR_THREAD_ID_PREFIX}${itemId}`);
        const reviewerThreadId = ThreadId.make(`${VIBE_REVIEW_THREAD_ID_PREFIX}${itemId}`);
        const sideChatId = ThreadId.make("side-chat");
        yield* createChat({ threadId: advisorThreadId, title: "Advisor", worktreePath });
        yield* createChat({ threadId: reviewerThreadId, title: "Reviewer", worktreePath });
        yield* createChat({
          threadId: sideChatId,
          title: "Side question",
          worktreePath,
          parent: workerThreadId,
        });
        const reviewId = VibeReviewId.make("review-1");
        yield* store.insertReview({
          reviewId,
          itemId,
          round: NonNegativeInt.make(1),
          reviewerThreadId,
          status: "failed",
          targetGrade: "A",
          grades: [{ discipline: "Programming", grade: "B", findings: "Missing test." }],
          summary: "Needs a test.",
          reviewedCommit: null,
          createdAt: "2026-06-01T12:00:00.000Z",
          completedAt: "2026-06-01T12:01:00.000Z",
          workspaceFingerprint: null,
          promptMessageId: MessageId.make("review-message"),
          promptDispatchedAt: null,
          promptAttempts: NonNegativeInt.make(0),
          nudgedAt: null,
        } as never);
        yield* store.saveItem({
          ...(yield* loadItem(itemId)),
          reviewRound: NonNegativeInt.make(1),
        });

        // Work of every kind, a sensitive ignored file, build output, and a shared folder link.
        write(worktreePath, "committed.txt", "committed\n");
        git(worktreePath, "add", ".");
        git(worktreePath, "commit", "-q", "-m", "First part");
        write(worktreePath, "app.txt", "staged\n");
        git(worktreePath, "add", "app.txt");
        write(worktreePath, "app.txt", "edited\n");
        write(worktreePath, "notes/new file.txt", "untracked\n");
        write(worktreePath, ".env", "TOKEN=example\n");
        write(worktreePath, "dist/out.js", "built\n");
        const shared = NodePath.join(host.scratch, "shared-modules");
        write(shared, "library/index.js", "module\n");
        NodeFS.symlinkSync(shared, NodePath.join(worktreePath, "node_modules"), "junction");
        const reviewPath = vibeReviewWorktreePath(worktreePath, itemId)!;
        git(host.repo, "worktree", "add", "-q", "--detach", reviewPath, "main");

        const measured = yield* boards.cleanupStorage({
          projectId,
          dryRun: true,
          measureUsage: true,
        });
        const row = measured.usage?.find((entry) => entry.worktreePath === worktreePath);
        assert.strictEqual(row?.itemId, itemId);
        const preview = yield* boards.previewItemReset(itemId);
        assert.deepStrictEqual(preview, {
          refusal: null,
          uncommittedFiles: NonNegativeInt.make(2),
          unmergedCommits: NonNegativeInt.make(1),
          worktreeBytes: row?.bytes ?? null,
          ...(row?.privateBytes === undefined ? {} : { worktreePrivateBytes: row.privateBytes }),
          keepWorktree: true,
        });
        assert.isNotNull(preview.worktreeBytes);

        const before = yield* loadItem(itemId);
        const result = yield* boards.resetItem(itemId);

        assert.isTrue(result.worktreeRemoved, result.notes.join(" "));
        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.isFalse(NodeFS.existsSync(reviewPath));
        assert.notInclude(branches(host), branch);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(shared, "library/index.js"), "utf8"),
          "module\n",
        );
        const after = yield* loadItem(itemId);
        assert.strictEqual(after.status, "queued");
        assert.strictEqual(after.position, before.position);
        assert.strictEqual(after.title, before.title);
        assert.strictEqual(after.description, before.description);
        assert.include(after.resumeNote ?? "", "Use the compact layout");
        assert.isNull(after.worktreePath);
        assert.isNull(after.branch);
        assert.isTrue(after.keepWorktree);
        assert.strictEqual(after.reviewInvalidatedThroughRound, 1);
        const detail = yield* boards.itemDetail(itemId);
        assert.deepStrictEqual(
          detail.reviews.map((review) => review.reviewId),
          [reviewId],
        );
        assert.include(
          (yield* boards.acceptItem({ itemId, reviewId }).pipe(Effect.flip)).message.length > 0
            ? "refused"
            : "",
          "refused",
        );

        // The old chats are archived together; the item links to a new, empty one.
        for (const id of [workerThreadId, advisorThreadId, reviewerThreadId, sideChatId])
          assert.isTrue(isArchived(host, id), id);
        const freshThreadId = after.workerThreadId;
        assert.ok(freshThreadId && freshThreadId !== workerThreadId);
        assert.isFalse(isArchived(host, freshThreadId));
        assert.isNull(host.shells.get(freshThreadId)!.worktreePath);
        const storage = yield* boards.cleanupStorage({
          projectId,
          dryRun: true,
          measureUsage: true,
        });
        assert.isFalse(storage.usage?.some((entry) => entry.worktreePath === worktreePath));
        assert.deepStrictEqual(storage.keptDetails, []);

        // Everything Git can see comes back from the saved ref, staged version included.
        const ref = result.savedWorkRef;
        assert.ok(ref);
        assert.deepStrictEqual(savedRefs(host), [ref]);
        git(host.repo, "branch", "recovered", ref);
        assert.strictEqual(git(host.repo, "show", "recovered:committed.txt"), "committed");
        assert.strictEqual(git(host.repo, "show", "recovered:app.txt"), "edited");
        assert.strictEqual(git(host.repo, "show", "recovered:notes/new file.txt"), "untracked");
        assert.strictEqual(git(host.repo, "show", "recovered^2:app.txt"), "staged");
        assert.strictEqual(git(host.repo, "log", "-1", "--format=%s", "recovered^1"), "First part");
        const files = git(host.repo, "ls-tree", "-r", "--name-only", "recovered").split("\n");
        for (const ignored of [".env", "dist/out.js", "node_modules"])
          assert.notInclude(files, ignored);

        // Starting again uses the target as it is now, in the chat that was already open.
        write(host.repo, "later.txt", "landed later\n");
        git(host.repo, "add", "later.txt");
        git(host.repo, "commit", "-q", "-m", "Landed later");
        yield* boards.startItem(itemId);
        yield* scheduler.drain;
        yield* scheduler.drain;
        const started = yield* loadItem(itemId);
        assert.strictEqual(started.status, "working");
        assert.strictEqual(started.workerThreadId, freshThreadId);
        assert.ok(started.worktreePath && started.branch);
        assert.notStrictEqual(started.branch, branch);
        assert.strictEqual(git(started.worktreePath, "status", "--porcelain"), "");
        assert.isTrue(NodeFS.existsSync(NodePath.join(started.worktreePath, "later.txt")));
        assert.isFalse(NodeFS.existsSync(NodePath.join(started.worktreePath, "committed.txt")));
        const chat = host.shells.get(freshThreadId)!;
        assert.strictEqual(chat.worktreePath, started.worktreePath);
        assert.strictEqual(chat.branch, started.branch);
        assert.strictEqual(started.promptSeq, before.promptSeq + 1);
        const prompt = host.commands.findLast((command) => command.type === "thread.turn.start");
        assert.strictEqual(prompt?.threadId, freshThreadId);
        assert.include(prompt?.message.text ?? "", "The settings page exists.");
        assert.include(prompt?.message.text ?? "", "Use the compact layout");
        assert.notInclude(prompt?.message.text ?? "", "Missing test.");
      }),
    ),
  );

  hostTest(
    "saves nothing for a clean worktree and drops saved work with its item",
    (host, running) =>
      running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const clean = yield* queuedWithWorktree("Clean");
          const result = yield* boards.resetItem(clean.itemId);
          assert.isTrue(result.worktreeRemoved);
          assert.isNull(result.savedWorkRef);
          assert.deepStrictEqual(savedRefs(host), []);

          yield* boards.updateBoard({ projectId, autoDequeue: true });
          yield* boards.deleteItem(clean.itemId);
          const deleted = yield* queuedWithWorktree("Deleted later");
          write(deleted.worktreePath, "app.txt", "edited\n");
          assert.isNotNull((yield* boards.resetItem(deleted.itemId)).savedWorkRef);
          yield* boards.deleteItem(deleted.itemId);
          assert.deepStrictEqual(savedRefs(host), []);

          yield* boards.updateBoard({ projectId, autoDequeue: true });
          const finished = yield* queuedWithWorktree("Done later");
          write(finished.worktreePath, "app.txt", "edited\n");
          yield* boards.resetItem(finished.itemId);
          yield* boards.retireDoneWorktrees();
          assert.strictEqual(savedRefs(host).length, 1);
          yield* store.saveItem({ ...(yield* loadItem(finished.itemId)), status: "done" });
          yield* boards.retireDoneWorktrees();
          assert.deepStrictEqual(savedRefs(host), []);
          assert.deepStrictEqual(yield* store.listSavedWork("finished"), []);
        }),
      ),
  );

  hostTest("refuses with the reason and changes nothing", (host, running) =>
    running(
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        const queued = yield* queuedWithWorktree();
        const { itemId, worktreePath, workerThreadId } = queued;
        write(worktreePath, "app.txt", "edited\n");
        const before = yield* loadItem(itemId);
        const refuses = (reason: string, unchanged = before) =>
          Effect.gen(function* () {
            const commands = host.commands.length;
            assert.include(yield* refusalOf(itemId), reason);
            assert.include((yield* boards.previewItemReset(itemId)).refusal ?? "", reason);
            assert.deepStrictEqual(yield* loadItem(itemId), unchanged);
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(worktreePath, "app.txt"), "utf8"),
              "edited\n",
            );
            assert.include(branches(host), queued.branch);
            assert.deepStrictEqual(savedRefs(host), []);
            assert.deepStrictEqual(yield* store.listSavedWork({ itemId }), []);
            assert.deepStrictEqual(yield* store.listDeletedWorktrees(projectId), []);
            assert.strictEqual(host.commands.length, commands);
          });

        // One of the item's chats is running, waiting for an answer, or has a busy side chat.
        openChat(host, workerThreadId, { session: runningSession });
        yield* refuses('The chat "Add a settings page" is still running');
        openChat(host, workerThreadId, { session: null, hasPendingUserInput: true });
        yield* refuses("waiting for an answer");
        openChat(host, workerThreadId, { hasPendingUserInput: false });
        const sideChatId = ThreadId.make("side-chat");
        yield* createChat({
          threadId: sideChatId,
          title: "Side question",
          worktreePath: null,
          parent: workerThreadId,
        });
        openChat(host, sideChatId, { session: runningSession });
        yield* refuses('The chat "Side question" is still running');
        openChat(host, sideChatId, { session: null });

        // Someone else's chat works in the folder.
        const otherId = ThreadId.make("other-chat");
        yield* createChat({
          threadId: otherId,
          title: "Try an idea",
          worktreePath: NodePath.join(worktreePath, "src"),
        });
        yield* refuses('The chat "Try an idea" also uses this worktree');
        yield* (yield* OrchestrationEngineService).dispatch({
          type: "thread.archive",
          commandId: "archive-other" as never,
          threadId: otherId,
        });

        // A failed deploy and a durable job each hold the item.
        const releaseId = VibeReleaseId.make("release-1");
        yield* store.insertRelease({
          releaseId,
          projectId,
          baseBranch: "main",
          releaseVersion: "1.0.0",
          status: "shipped",
          autoApproved: false,
          itemIds: [itemId],
          itemTitles: ["Add a settings page"],
          landedCommits: ["abc1234"],
          createdAt: "2026-06-01T11:55:00.000Z",
          shippedAt: "2026-06-01T12:00:00.000Z",
          deployStatus: "failed",
          deployThreadId: null,
          deploySummary: null,
          deployError: "failed",
          deployStartedAt: null,
          deployCompletedAt: null,
          deployFailureAcknowledgedAt: null,
          deployPromptMessageId: null,
          deployPromptDispatchedAt: null,
          deployPromptAttempts: NonNegativeInt.make(0),
          deployNudgedAt: null,
        } as never);
        yield* store.saveItem({
          ...before,
          deployRecovery: {
            releaseId,
            targetBranch: "main",
            deployThreadId: null,
            failedAt: IsoDateTime.make("2026-06-01T12:00:00.000Z"),
            manual: false,
          },
        });
        const repairing = yield* loadItem(itemId);
        yield* refuses("repairs a failed deploy", repairing);
        yield* store.saveDeployHold(releaseId, itemId);
        yield* refuses("holds the failed deploy of 1.0.0", repairing);
        yield* store.deleteDeployHoldsForItem(itemId);
        yield* store.saveItem(before);
        const jobs = NodePath.join(host.stateDir, "durable-jobs");
        NodeFS.mkdirSync(jobs, { recursive: true });
        const job = (action: "add" | "remove") => {
          const db = ledger(NodePath.join(jobs, "jobs.sqlite"));
          initialize(db);
          if (action === "add")
            db.prepare(
              "INSERT INTO jobs(id,project,item,command,started,token,worker) VALUES('j',?,?,'test','now','t','w')",
            ).run(projectId, itemId);
          else db.exec("DELETE FROM jobs");
          db.close();
        };
        job("add");
        yield* refuses("durable verification job");
        job("remove");

        // Git says no: a locked worktree, then one it no longer finds.
        git(host.repo, "worktree", "lock", worktreePath);
        yield* refuses("cannot be removed safely");
        git(host.repo, "worktree", "unlock", worktreePath);

        // Work that cannot be saved whole stops the reset.
        const nested = NodePath.join(worktreePath, "vendor");
        NodeFS.mkdirSync(nested);
        git(nested, "init", "-q");
        git(nested, "config", "user.name", "Test Author");
        git(nested, "config", "user.email", "work@example.com");
        git(nested, "commit", "-q", "--allow-empty", "-m", "Nested");
        assert.include(yield* refusalOf(itemId), "contains another Git repository (vendor");
        NodeFS.rmSync(nested, { recursive: true });
        host.onGit = (args) =>
          Effect.succeed(args[0] === "update-ref" ? { stderr: "disk full" } : undefined);
        assert.include(yield* refusalOf(itemId), "disk full");
        delete host.onGit;
        assert.deepStrictEqual(yield* loadItem(itemId), before);
        assert.isTrue(NodeFS.existsSync(worktreePath));
        assert.deepStrictEqual(savedRefs(host), []);
        assert.deepStrictEqual(yield* store.listSavedWork({ itemId }), []);

        // Only queued items with a worktree qualify.
        yield* boards.startItem(itemId);
        assert.include(yield* refusalOf(itemId), "Only queued items can be reset");
        const plain = yield* boards.createItem({ projectId, title: "New", description: "" });
        assert.include(yield* refusalOf(plain.itemId), "no worktree to reset");
      }),
    ),
  );

  hostTest(
    "cannot start or be deleted while a reset runs, even if its client leaves",
    (host, running) =>
      running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const { itemId, worktreePath } = yield* queuedWithWorktree();
          write(worktreePath, "app.txt", "edited\n");
          const saving = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          host.onGit = (args) =>
            args[0] === "update-ref" && args.includes("--no-deref") && !args.includes("-d")
              ? Deferred.succeed(saving, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(undefined),
                )
              : Effect.succeed(undefined);
          const client = yield* boards.resetItem(itemId).pipe(Effect.forkChild);
          yield* Deferred.await(saving);
          yield* Fiber.interrupt(client);

          for (const attempt of [
            boards.startItem(itemId).pipe(Effect.asVoid),
            boards.deleteItem(itemId),
            boards.resetItem(itemId).pipe(Effect.asVoid),
          ])
            assert.include((yield* attempt.pipe(Effect.flip)).message, "being reset");
          yield* boards.updateBoard({ projectId, autoDequeue: true });
          yield* scheduler.drain;
          assert.strictEqual((yield* loadItem(itemId)).status, "queued");
          assert.strictEqual((yield* loadItem(itemId)).worktreePath, worktreePath);

          delete host.onGit;
          yield* boards.updateBoard({ projectId, autoDequeue: false });
          const resetDone = Effect.gen(function* () {
            while ((yield* boards.resettingItems).has(itemId)) yield* boards.takeWake;
          });
          yield* Deferred.succeed(release, undefined);
          yield* resetDone;
          assert.isFalse(NodeFS.existsSync(worktreePath));
          const after = yield* loadItem(itemId);
          assert.isNull(after.worktreePath);
          yield* boards.startItem(itemId);
          yield* scheduler.drain;
          assert.strictEqual((yield* loadItem(itemId)).status, "working");
        }),
      ),
  );

  hostTest("finishes after a restart that cut the reset off", (host, running) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const queued = yield* running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const queued = yield* queuedWithWorktree();
          write(queued.worktreePath, "app.txt", "edited\n");
          // The app stops right after the item let go of its worktree and chats.
          host.onCommand = (command) =>
            command.type === "thread.create"
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void;
          yield* boards.resetItem(queued.itemId).pipe(Effect.forkChild);
          yield* Deferred.await(reached);
          return queued;
        }),
      );
      delete host.onCommand;
      assert.isTrue(NodeFS.existsSync(queued.worktreePath));

      yield* running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const { itemId } = queued;
          const reset = yield* loadItem(itemId);
          assert.strictEqual(reset.status, "queued");
          assert.isNull(reset.worktreePath);
          assert.isFalse(isArchived(host, queued.workerThreadId));

          // The item is usable at once, next to the checkout that is still there.
          yield* boards.startItem(itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const started = yield* loadItem(itemId);
          assert.strictEqual(started.status, "working");
          assert.strictEqual(started.workerThreadId, reset.workerThreadId);
          assert.ok(started.worktreePath);
          assert.notStrictEqual(started.worktreePath, queued.worktreePath);
          assert.isTrue(NodeFS.existsSync(queued.worktreePath));
          const prompt = host.commands.findLast((command) => command.type === "thread.turn.start");
          assert.strictEqual(prompt?.threadId, started.workerThreadId);
          assert.isNotNull(started.promptMessageId);

          yield* boards.retireDoneWorktrees();
          assert.isTrue(isArchived(host, queued.workerThreadId));
          assert.isFalse(NodeFS.existsSync(queued.worktreePath));
          assert.notInclude(branches(host), queued.branch);
          assert.isTrue(NodeFS.existsSync(started.worktreePath));
          assert.strictEqual((yield* loadItem(itemId)).worktreePath, started.worktreePath);
          const [ref] = savedRefs(host);
          assert.ok(ref);
          assert.strictEqual(git(host.repo, "show", `${ref}:app.txt`), "edited");
        }),
      );
    }),
  );

  hostTest("a retry opens another chat when the one a reset chose is rejected", (host, running) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const itemId = yield* running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const { itemId } = yield* queuedWithWorktree();
          host.onCommand = (command) =>
            command.type === "thread.create"
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void;
          yield* boards.resetItem(itemId).pipe(Effect.forkChild);
          yield* Deferred.await(reached);
          return itemId;
        }),
      );
      yield* running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const rejected = (yield* loadItem(itemId)).workerThreadId;
          assert.isNotNull(rejected);
          // Like the real engine, a rejected command stays rejected.
          host.onCommand = (command) =>
            command.type === "thread.create" && command.threadId === rejected
              ? Effect.fail(new PersistenceSqlError({ operation: "test rejection" }))
              : Effect.void;
          yield* boards.startItem(itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const stopped = yield* loadItem(itemId);
          assert.strictEqual(stopped.attention?.kind, "setup-failed");

          yield* boards.retryItem(itemId, "front");
          yield* boards.startItem(itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const started = yield* loadItem(itemId);
          assert.strictEqual(started.status, "working");
          assert.notStrictEqual(started.workerThreadId, rejected);
          assert.strictEqual(started.worktreePath, stopped.worktreePath);
          const prompt = host.commands.findLast((command) => command.type === "thread.turn.start");
          assert.strictEqual(prompt?.threadId, started.workerThreadId);
        }),
      );
    }),
  );

  hostTest("stays usable when the chat or the removal fails", (host, running) =>
    running(
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const { itemId, worktreePath, branch } = yield* queuedWithWorktree();
        host.onCommand = (command) =>
          command.type === "thread.create"
            ? Effect.fail(new PersistenceSqlError({ operation: "test failure" }))
            : Effect.void;
        host.onGit = (args) =>
          Effect.succeed(
            args[0] === "worktree" && args[1] === "remove" ? { stderr: "in use" } : undefined,
          );
        const result = yield* boards.resetItem(itemId);
        assert.isFalse(result.worktreeRemoved);
        assert.include(result.notes.join(" "), "in use");
        const after = yield* loadItem(itemId);
        assert.strictEqual(after.status, "queued");
        assert.isNull(after.worktreePath);
        assert.isNull(after.workerThreadId);
        // Storage still shows the folder, as this item's leftover.
        const storage = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.deepInclude(storage.keptDetails?.[0], {
          deletedItemId: itemId,
          leftByReset: true,
          itemId: null,
          title: "Add a settings page",
          worktreePath,
          branch,
        });

        delete host.onCommand;
        delete host.onGit;
        yield* boards.startItem(itemId);
        yield* scheduler.drain;
        yield* scheduler.drain;
        const started = yield* loadItem(itemId);
        assert.strictEqual(started.status, "working");
        assert.isNotNull(started.promptMessageId);
        yield* boards.retireDoneWorktrees();
        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.notInclude(branches(host), branch);
        assert.isTrue(NodeFS.existsSync(started.worktreePath!));
      }),
    ),
  );

  hostTest(
    "reports the observed rise in free space and omits drops, small noise, or unmeasured previews",
    (_host, running) =>
      running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const GiB = 1024 ** 3;
          const MiB = 1024 ** 2;

          // Opening Reset before any background measurement returns null without walking disk.
          const first = yield* queuedWithWorktree("First");
          const unmeasured = yield* boards.previewItemReset(first.itemId);
          assert.isNull(unmeasured.worktreeBytes);
          assert.isUndefined(unmeasured.worktreePrivateBytes);

          // Simulate drive free space readings during removal (defaulting to 50 GiB for setup checks).
          let reads: number[] = [];
          const statfs = vi.spyOn(NodeFS.promises, "statfs").mockImplementation((async () => ({
            bavail: reads.length > 0 ? reads.shift()! : 50 * GiB,
            bsize: 1,
          })) as never);
          NodeModule.syncBuiltinESMExports();
          try {
            reads = [50 * GiB, 55 * GiB];
            const risen = yield* boards.resetItem(first.itemId);
            assert.strictEqual(risen.freedBytes, 5 * GiB);
            const risenNotes = (yield* boards.itemDetail(first.itemId)).notes
              .map((note) => note.text)
              .join("\n");
            assert.include(risenNotes, "About 5 GB of disk space came back.");

            // Drop in free space (other work writing concurrently) is omitted from result and note.
            yield* boards.deleteItem(first.itemId);
            yield* boards.updateBoard({ projectId, autoDequeue: true });
            const second = yield* queuedWithWorktree("Second");
            reads = [50 * GiB, 49 * GiB];
            const dropped = yield* boards.resetItem(second.itemId);
            assert.isUndefined(dropped.freedBytes);
            const droppedNotes = (yield* boards.itemDetail(second.itemId)).notes
              .map((note) => note.text)
              .join("\n");
            assert.notInclude(droppedNotes, "disk space came back");

            // Rise under 1 MiB is treated as noise and omitted.
            yield* boards.deleteItem(second.itemId);
            yield* boards.updateBoard({ projectId, autoDequeue: true });
            const third = yield* queuedWithWorktree("Third");
            reads = [50 * GiB, 50 * GiB + 512 * 1024];
            const noisy = yield* boards.resetItem(third.itemId);
            assert.isUndefined(noisy.freedBytes);
            const noisyNotes = (yield* boards.itemDetail(third.itemId)).notes
              .map((note) => note.text)
              .join("\n");
            assert.notInclude(noisyNotes, "disk space came back");
            assert.isAbove(MiB, 512 * 1024);
          } finally {
            statfs.mockRestore();
            NodeModule.syncBuiltinESMExports();
          }
        }),
      ),
  );
});
