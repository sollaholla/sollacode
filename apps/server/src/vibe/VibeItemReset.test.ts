// @effect-diagnostics nodeBuiltinImport:off - These tests reset real worktrees in throwaway repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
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
const countObjects = (cwd: string) => {
  const entries = Object.fromEntries(
    git(cwd, "count-objects", "-v")
      .split("\n")
      .map((line) => line.split(": "))
      .filter((parts): parts is [string, string] => parts.length === 2)
      .map(([key, value]) => [key, Number.parseInt(value, 10)]),
  );
  return { count: entries.count ?? 0, size: entries.size ?? 0 };
};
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
          unsavedWorkNote: null,
        });
        assert.isNotNull(preview.worktreeBytes);

        yield* (yield* VibeStore).saveItem({
          ...(yield* loadItem(itemId)),
          builderNudges: NonNegativeInt.make(2),
        });
        const before = yield* loadItem(itemId);
        const result = yield* boards.resetItem(itemId);

        assert.strictEqual(before.builderNudges, 2);
        assert.isUndefined((yield* loadItem(itemId)).builderNudges);
        assert.isTrue(result.worktreeRemoved, result.notes.join(" "));
        assert.isNull(result.savedWorkRef);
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

        // No hidden backup ref or saved-work record is created.
        assert.deepStrictEqual(savedRefs(host), []);
        assert.deepStrictEqual(yield* store.listSavedWork({ itemId }), []);
        const resetNote = detail.notes.findLast((note) => note.text.startsWith("Reset:"));
        assert.include(resetNote?.text ?? "", "Unsaved work was deleted with no copy kept.");
        assert.notInclude(resetNote?.text ?? "", "git branch recovered-work");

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
    "notes a clean worktree, leaves legacy reset copies alone on reset, and still drops them on delete or Done",
    (host, running) =>
      running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const head = git(host.repo, "rev-parse", "HEAD");
          const seedLegacyRef = (itemId: VibeItemId, attempt: string) =>
            Effect.gen(function* () {
              const ref = `refs/vibe/reset/${itemId.replace(/[^A-Za-z0-9_-]/gu, "-")}/${attempt}`;
              git(host.repo, "update-ref", "--no-deref", ref, head);
              yield* store.rememberSavedWork({
                ref,
                itemId,
                repositoryRoot: host.repo,
                commit: head,
                createdAt: IsoDateTime.make("2026-06-01T11:00:00.000Z"),
              });
              return ref;
            });

          const clean = yield* queuedWithWorktree("Clean");
          const result = yield* boards.resetItem(clean.itemId);
          assert.isTrue(result.worktreeRemoved);
          assert.isNull(result.savedWorkRef);
          assert.deepStrictEqual(savedRefs(host), []);
          const cleanNote = (yield* boards.itemDetail(clean.itemId)).notes.findLast((note) =>
            note.text.startsWith("Reset:"),
          );
          assert.include(cleanNote?.text ?? "", "There was no unsaved work.");

          yield* boards.updateBoard({ projectId, autoDequeue: true });
          yield* boards.deleteItem(clean.itemId);
          const deleted = yield* queuedWithWorktree("Deleted later");
          const legacyDeleteRef = yield* seedLegacyRef(deleted.itemId, "1-old");
          write(deleted.worktreePath, "app.txt", "edited\n");
          assert.isNull((yield* boards.resetItem(deleted.itemId)).savedWorkRef);
          // Earlier reset copies survive new resets and are still dropped when the item is deleted.
          assert.deepStrictEqual(savedRefs(host), [legacyDeleteRef]);
          yield* boards.deleteItem(deleted.itemId);
          assert.deepStrictEqual(savedRefs(host), []);

          yield* boards.updateBoard({ projectId, autoDequeue: true });
          const finished = yield* queuedWithWorktree("Done later");
          const legacyDoneRef = yield* seedLegacyRef(finished.itemId, "1-old");
          write(finished.worktreePath, "app.txt", "edited\n");
          assert.isNull((yield* boards.resetItem(finished.itemId)).savedWorkRef);
          yield* boards.retireDoneWorktrees();
          assert.deepStrictEqual(savedRefs(host), [legacyDoneRef]);
          yield* store.saveItem({ ...(yield* loadItem(finished.itemId)), status: "done" });
          yield* boards.retireDoneWorktrees();
          assert.deepStrictEqual(savedRefs(host), []);
          assert.deepStrictEqual(yield* store.listSavedWork("finished"), []);
        }),
      ),
  );

  hostTest(
    "writes no uncommitted file contents to Git's object store, even for a large untracked file",
    (host, running) =>
      running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const { itemId, worktreePath, branch } = yield* queuedWithWorktree("Large untracked");
          // Seed an unrelated legacy reset copy to verify this reset neither adds nor removes refs.
          const other = yield* boards.createItem({
            projectId,
            title: "Other item",
            description: "",
          });
          const legacyRef = `refs/vibe/reset/${other.itemId.replace(/[^A-Za-z0-9_-]/gu, "-")}/legacy`;
          const head = git(host.repo, "rev-parse", "HEAD");
          git(host.repo, "update-ref", "--no-deref", legacyRef, head);
          yield* store.rememberSavedWork({
            ref: legacyRef,
            itemId: other.itemId,
            repositoryRoot: host.repo,
            commit: head,
            createdAt: IsoDateTime.make("2026-06-01T11:00:00.000Z"),
          });

          const largePath = NodePath.join(worktreePath, "render-output.bin");
          NodeFS.writeFileSync(largePath, NodeCrypto.randomBytes(8 * 1024 * 1024));
          const blobId = git(worktreePath, "hash-object", "render-output.bin");
          assert.notStrictEqual(runGit(host.repo, ["cat-file", "-e", blobId]).exitCode, 0);
          const beforeObjects = countObjects(host.repo);

          const result = yield* boards.resetItem(itemId);
          assert.isTrue(result.worktreeRemoved, result.notes.join(" "));
          assert.isNull(result.savedWorkRef);
          assert.isFalse(NodeFS.existsSync(worktreePath));
          assert.notInclude(branches(host), branch);

          assert.notStrictEqual(
            runGit(host.repo, ["cat-file", "-e", blobId]).exitCode,
            0,
            "Large untracked file must never be written to the repository object store",
          );
          const afterObjects = countObjects(host.repo);
          assert.isAtMost(afterObjects.count, beforeObjects.count);
          assert.isAtMost(afterObjects.size, beforeObjects.size);
          assert.deepStrictEqual(savedRefs(host), [legacyRef]);
          assert.deepStrictEqual(yield* store.listSavedWork({ itemId }), []);
          const resetNote = (yield* boards.itemDetail(itemId)).notes.findLast((note) =>
            note.text.startsWith("Reset:"),
          );
          assert.include(resetNote?.text ?? "", "Unsaved work was deleted with no copy kept.");
          assert.notInclude(resetNote?.text ?? "", "recovered-work");
        }),
      ),
  );

  hostTest(
    "refuses with nothing removed when the worktree changes during the reset",
    (host, running) =>
      running(
        Effect.gen(function* () {
          const store = yield* VibeStore;
          const { itemId, worktreePath, branch } = yield* queuedWithWorktree("Changing checkout");
          write(worktreePath, "notes.txt", "aaaa\n");
          const nested = NodePath.join(worktreePath, "vendor");
          NodeFS.mkdirSync(nested);
          git(nested, "init", "-q", "--initial-branch=main");
          write(nested, "lib.txt", "1111\n");

          // 1. Same-size edit to an untracked file while commitItemReset is checking the worktree.
          const before = yield* loadItem(itemId);
          let mutated = false;
          host.onGit = (args) => {
            if (!mutated && args[0] === "status" && args.includes("--ignored=matching")) {
              mutated = true;
              write(worktreePath, "notes.txt", "bbbb\n");
            }
            return Effect.as(Effect.void, undefined);
          };
          assert.include(
            yield* refusalOf(itemId),
            "The worktree changed during the reset. Nothing was removed.",
          );
          delete host.onGit;
          assert.deepStrictEqual(yield* loadItem(itemId), before);
          assert.isTrue(NodeFS.existsSync(worktreePath));
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(worktreePath, "notes.txt"), "utf8"),
            "bbbb\n",
          );
          assert.include(branches(host), branch);
          assert.deepStrictEqual(savedRefs(host), []);
          assert.deepStrictEqual(yield* store.listSavedWork({ itemId }), []);

          // 2. Same-size edit inside an untracked nested Git repository during reset.
          mutated = false;
          host.onGit = (args) => {
            if (!mutated && args[0] === "status" && args.includes("--ignored=matching")) {
              mutated = true;
              write(nested, "lib.txt", "2222\n");
            }
            return Effect.as(Effect.void, undefined);
          };
          assert.include(
            yield* refusalOf(itemId),
            "The worktree changed during the reset. Nothing was removed.",
          );
          delete host.onGit;
          assert.deepStrictEqual(yield* loadItem(itemId), before);
          assert.isTrue(NodeFS.existsSync(worktreePath));
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(nested, "lib.txt"), "utf8"),
            "2222\n",
          );
          assert.include(branches(host), branch);
        }),
      ),
  );

  hostTest(
    "names nested Git repositories and unresolved conflicts in the preview and deletes them cleanly",
    (host, running) =>
      running(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;

          // 1. Nested Git repo with commits + nested Git repo without commits.
          const nestedCase = yield* queuedWithWorktree("Nested repos");
          const withCommits = NodePath.join(nestedCase.worktreePath, "vendor");
          NodeFS.mkdirSync(withCommits);
          git(withCommits, "init", "-q", "--initial-branch=main");
          git(withCommits, "config", "user.name", "Test Author");
          git(withCommits, "config", "user.email", "work@example.com");
          git(withCommits, "config", "commit.gpgsign", "false");
          write(withCommits, "pkg.txt", "nested-content\n");
          git(withCommits, "add", ".");
          git(withCommits, "commit", "-q", "-m", "Nested commit");

          const singlePreview = yield* boards.previewItemReset(nestedCase.itemId);
          assert.isNull(singlePreview.refusal);
          assert.strictEqual(singlePreview.uncommittedFiles, NonNegativeInt.make(1));
          assert.include(
            singlePreview.unsavedWorkNote ?? "",
            "Contains another Git repository (vendor)",
          );

          const withoutCommits = NodePath.join(nestedCase.worktreePath, "empty-nested");
          NodeFS.mkdirSync(withoutCommits);
          git(withoutCommits, "init", "-q", "--initial-branch=main");
          const multiPreview = yield* boards.previewItemReset(nestedCase.itemId);
          assert.isNull(multiPreview.refusal);
          assert.strictEqual(multiPreview.uncommittedFiles, NonNegativeInt.make(2));
          assert.include(multiPreview.unsavedWorkNote ?? "", "nested Git repositories");
          assert.include(multiPreview.unsavedWorkNote ?? "", "and 1 more");

          const nestedResult = yield* boards.resetItem(nestedCase.itemId);
          assert.isTrue(nestedResult.worktreeRemoved, nestedResult.notes.join(" "));
          assert.isNull(nestedResult.savedWorkRef);
          assert.isFalse(NodeFS.existsSync(nestedCase.worktreePath));
          assert.notInclude(branches(host), nestedCase.branch);
          assert.deepStrictEqual(savedRefs(host), []);

          // 2. Unresolved conflict left by `git stash pop` (no MERGE_HEAD).
          yield* boards.deleteItem(nestedCase.itemId);
          yield* boards.updateBoard({ projectId, autoDequeue: true });
          const conflictCase = yield* queuedWithWorktree("Stash pop conflict");
          write(conflictCase.worktreePath, "app.txt", "stashed\n");
          git(conflictCase.worktreePath, "stash", "push", "-q");
          write(conflictCase.worktreePath, "app.txt", "committed\n");
          git(conflictCase.worktreePath, "commit", "-q", "-am", "Diverge");
          const popped = runGit(conflictCase.worktreePath, ["stash", "pop", "-q"]);
          assert.notStrictEqual(popped.exitCode, 0);

          const conflictPreview = yield* boards.previewItemReset(conflictCase.itemId);
          assert.isNull(conflictPreview.refusal);
          assert.strictEqual(conflictPreview.uncommittedFiles, NonNegativeInt.make(1));
          assert.strictEqual(conflictPreview.unmergedCommits, NonNegativeInt.make(1));
          assert.include(
            conflictPreview.unsavedWorkNote ?? "",
            "Has an unresolved merge conflict (app.txt)",
          );

          const conflictResult = yield* boards.resetItem(conflictCase.itemId);
          assert.isTrue(conflictResult.worktreeRemoved, conflictResult.notes.join(" "));
          assert.isNull(conflictResult.savedWorkRef);
          assert.isFalse(NodeFS.existsSync(conflictCase.worktreePath));
          assert.notInclude(branches(host), conflictCase.branch);
          assert.deepStrictEqual(savedRefs(host), []);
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

        // Git says no: a locked worktree, then a failing Git status check.
        git(host.repo, "worktree", "lock", worktreePath);
        yield* refuses("cannot be removed safely");
        git(host.repo, "worktree", "unlock", worktreePath);

        host.onGit = (args) =>
          Effect.succeed(
            args[0] === "status" && args.includes("--porcelain=v2")
              ? { stderr: "status unavailable" }
              : undefined,
          );
        assert.include(yield* refusalOf(itemId), "status unavailable");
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
          let paused = false;
          host.onGit = (args) => {
            if (!paused && args[0] === "status" && args.includes("--porcelain=v2")) {
              paused = true;
              return Deferred.succeed(saving, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(undefined),
              );
            }
            return Effect.as(Effect.void, undefined);
          };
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
          assert.deepStrictEqual(savedRefs(host), []);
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
