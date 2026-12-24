// @effect-diagnostics nodeBuiltinImport:off - Creates throwaway git repositories in temp directories for pipeline tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type VibeDisciplineGrade,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { reviewCriteria, reviewRevision } from "./reviewEvidence.ts";
import { VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import {
  endedReleaseAuditThread,
  shouldWakeVibeSchedulerForEvent,
  VIBE_SETTLE_STABLE_MS,
  VibeScheduler,
  VibeSchedulerLive,
} from "./VibeScheduler.ts";

const decodeInspectionRevision = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ revision: Schema.String })),
);
const encodeUnknownJson = Schema.encodeEffect(Schema.UnknownFromJsonString);

const projectId = ProjectId.make("project-efficiency");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

const runGit = (cwd: string, args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
  });
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const makeRepository = (root: string) => {
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "base.txt"), "base\n");
  for (const args of [
    ["init", "--initial-branch=main"],
    ["config", "user.name", "Test Author"],
    ["config", "user.email", "work@example.com"],
    ["config", "commit.gpgsign", "false"],
    ["add", "."],
    ["commit", "-m", "Initial"],
  ]) {
    const res = runGit(root, args);
    assert.strictEqual(res.exitCode, 0, res.stderr);
  }
};

interface TestWorld {
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<string, OrchestrationThreadShell>;
  readonly workspaceRoot: string;
  events?: PubSub.PubSub<OrchestrationEvent>;
}

const makeShell = (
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

const makeTestLayer = (world: TestWorld, realGit = false) => {
  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getProjectShellById: (id) =>
      Effect.succeed(
        id === projectId
          ? Option.some({
              id: projectId,
              title: "Acme",
              workspaceRoot: world.workspaceRoot,
              defaultModelSelection: model,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            } satisfies OrchestrationProjectShell)
          : Option.none(),
      ),
    getThreadShellById: (threadId) => {
      const shell = world.shells.get(threadId);
      return Effect.succeed(
        shell && shell.archivedAt === null ? Option.some(shell) : Option.none(),
      );
    },
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [],
        threads: [...world.shells.values()],
        updatedAt: "2026-01-01T00:00:00.000Z",
      } as never),
    getThreadDetailById: () => Effect.succeed(Option.none()),
  });

  const engine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = world.events ?? (yield* PubSub.unbounded<OrchestrationEvent>());
      world.events = events;
      return {
        readEvents: () => Stream.empty,
        readThreadEvents: () => Stream.empty,
        latestSequence: Effect.sync(() => world.commands.length),
        streamDomainEvents: Stream.fromPubSub(events),
        dispatch: (command) =>
          Effect.gen(function* () {
            world.commands.push(command);
            if (command.type === "thread.create") {
              world.shells.set(command.threadId, makeShell(command));
              const modelSelectionJson = yield* encodeUnknownJson(command.modelSelection).pipe(
                Effect.orElseSucceed(() => "{}"),
              );
              yield* sql`
                INSERT OR IGNORE INTO projection_threads
                  (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
                   branch, worktree_path, created_at, updated_at)
                VALUES (
                  ${command.threadId}, ${command.projectId}, ${command.title},
                  ${modelSelectionJson}, ${command.runtimeMode}, ${command.interactionMode},
                  ${command.branch}, ${command.worktreePath}, ${command.createdAt}, ${command.createdAt}
                )
              `.pipe(Effect.ignoreCause({ log: false }));
            } else if (command.type === "thread.turn.start") {
              const shell = world.shells.get(command.threadId);
              if (shell) {
                const turnId = TurnId.make(`turn-${world.commands.length}`);
                world.shells.set(command.threadId, {
                  ...shell,
                  latestTurn: {
                    turnId,
                    state: "running",
                    requestedAt: command.createdAt,
                    startedAt: command.createdAt,
                    completedAt: null,
                    assistantMessageId: null,
                  },
                  session: {
                    threadId: command.threadId,
                    status: "running",
                    providerName: "codex",
                    runtimeMode: command.runtimeMode,
                    activeTurnId: turnId,
                    lastError: null,
                    updatedAt: command.createdAt,
                  },
                });
              }
            }
            return { sequence: world.commands.length };
          }),
      };
    }),
  );

  const git = Layer.mock(GitVcsDriver)({
    execute: (input) =>
      Effect.sync(() => {
        if (!realGit) return { exitCode: 128, stdout: "", stderr: "not a git repository" } as never;
        return runGit(input.cwd, input.args) as never;
      }),
    createWorktree: (input) =>
      Effect.sync(() => {
        const path =
          input.path ??
          NodePath.join(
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

  const database = NodeSqliteClient.layerMemory();
  const storeLayer = VibeStoreLive.pipe(Layer.provideMerge(database));
  const hostLayer = Layer.mergeAll(
    projections,
    Layer.mock(ProviderService)({ listSessions: () => Effect.succeed([]) }),
    engine,
    git,
  ).pipe(Layer.provideMerge(storeLayer));
  return VibeSchedulerLive.pipe(Layer.provideMerge(VibeBoardsLive), Layer.provideMerge(hostLayer));
};

const settleTurn = (
  world: TestWorld,
  input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly state: "completed";
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    const turnId = TurnId.make(`settled-${input.messageId}`);
    const shell = world.shells.get(input.threadId);
    assert.ok(shell);
    world.shells.set(input.threadId, {
      ...shell,
      latestTurn: {
        turnId,
        state: input.state,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        assistantMessageId: null,
      },
      session: {
        threadId: input.threadId,
        status: "ready",
        providerName: "codex",
        runtimeMode: shell.runtimeMode,
        activeTurnId: null,
        lastError: null,
        updatedAt: now,
      },
    });
    yield* sql`
      INSERT OR REPLACE INTO projection_turns
        (thread_id, turn_id, pending_message_id, source_proposed_plan_thread_id, source_proposed_plan_id,
         assistant_message_id, state, requested_at, started_at, completed_at, checkpoint_files_json)
      VALUES (${input.threadId}, ${turnId}, ${input.messageId}, NULL, NULL, NULL, ${input.state}, ${now}, ${now}, ${now}, '[]')
    `;
  });

describe("Vibe pipeline efficiency optimizations", () => {
  it("shouldWakeVibeSchedulerForEvent filters accurately to Vibe turn/session/input/lifecycle events", () => {
    const base = {
      sequence: 1,
      eventId: EventId.make("evt-1"),
      aggregateKind: "thread" as const,
      aggregateId: ThreadId.make("vibe-item:abc:1"),
      occurredAt: "2026-06-01T12:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
    };
    const makeSessionEvent = (
      threadId: ThreadId,
      status: "running" | "starting" | "ready" | "stopped" | "error" | "interrupted",
    ): OrchestrationEvent =>
      ({
        ...base,
        aggregateId: threadId,
        type: "thread.session-set",
        payload: {
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: base.occurredAt,
          },
        },
      }) as OrchestrationEvent;

    assert.isTrue(
      shouldWakeVibeSchedulerForEvent(makeSessionEvent(ThreadId.make("vibe-item:1:a"), "ready")),
    );
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent(makeSessionEvent(ThreadId.make("vibe-review:1"), "error")),
    );
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent(makeSessionEvent(ThreadId.make("vibe-advisor:1"), "stopped")),
    );
    assert.isFalse(
      shouldWakeVibeSchedulerForEvent(makeSessionEvent(ThreadId.make("vibe-item:1:a"), "running")),
    );
    assert.isFalse(
      shouldWakeVibeSchedulerForEvent(makeSessionEvent(ThreadId.make("vibe-item:1:a"), "starting")),
    );
    assert.isFalse(
      shouldWakeVibeSchedulerForEvent(makeSessionEvent(ThreadId.make("ordinary-chat"), "ready")),
    );

    // Only the end of a Release Agent turn tells open boards to count agents again.
    const releaseChat = ThreadId.make("vibe-release:project-1");
    assert.strictEqual(
      endedReleaseAuditThread(makeSessionEvent(releaseChat, "ready")),
      releaseChat,
    );
    assert.isNull(endedReleaseAuditThread(makeSessionEvent(releaseChat, "running")));
    assert.isNull(
      endedReleaseAuditThread(makeSessionEvent(ThreadId.make("vibe-item:1:a"), "ready")),
    );

    assert.isTrue(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.turn-diff-completed",
        payload: { threadId: ThreadId.make("vibe-item:1:a") },
      } as OrchestrationEvent),
    );
    assert.isFalse(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.turn-diff-completed",
        payload: { threadId: ThreadId.make("ordinary-chat") },
      } as OrchestrationEvent),
    );
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.activity-appended",
        payload: {
          threadId: ThreadId.make("vibe-item:1:a"),
          activity: { kind: "user-input.resolved" },
        },
      } as OrchestrationEvent),
    );
    assert.isFalse(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.activity-appended",
        payload: {
          threadId: ThreadId.make("vibe-item:1:a"),
          activity: { kind: "tool.started" },
        },
      } as OrchestrationEvent),
    );
    // Human chat replies and inline steers on Vibe owner-question threads wake immediately,
    // while Vibe's own prompts and Agent continuations do not.
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.turn-start-requested",
        payload: {
          threadId: ThreadId.make("vibe-item:1:a"),
          messageId: MessageId.make("user-msg-1"),
        },
      } as OrchestrationEvent),
    );
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.turn-start-requested",
        payload: {
          threadId: ThreadId.make("vibe-item:1:a"),
          messageId: MessageId.make("vibe-steer:1:abcdef"),
        },
      } as OrchestrationEvent),
    );
    assert.isFalse(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.turn-start-requested",
        payload: {
          threadId: ThreadId.make("vibe-item:1:a"),
          messageId: MessageId.make("vibe:1:1"),
        },
      } as OrchestrationEvent),
    );
    assert.isFalse(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.turn-start-requested",
        payload: {
          threadId: ThreadId.make("vibe-item:1:a"),
          messageId: MessageId.make("agent-auto-resume-message:vibe-item:1:a:turn-1"),
        },
      } as OrchestrationEvent),
    );

    // Board-level steering threads wake immediately on start, active/terminal session changes, interrupts, and archive/delete.
    const steerThreadId = ThreadId.make("vibe-steer:proj-1:run-1");
    assert.isTrue(shouldWakeVibeSchedulerForEvent(makeSessionEvent(steerThreadId, "starting")));
    assert.isTrue(shouldWakeVibeSchedulerForEvent(makeSessionEvent(steerThreadId, "running")));
    assert.isTrue(shouldWakeVibeSchedulerForEvent(makeSessionEvent(steerThreadId, "ready")));
    assert.isTrue(shouldWakeVibeSchedulerForEvent(makeSessionEvent(steerThreadId, "error")));
    assert.isTrue(shouldWakeVibeSchedulerForEvent(makeSessionEvent(steerThreadId, "stopped")));
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.turn-start-requested",
        payload: { threadId: steerThreadId },
      } as OrchestrationEvent),
    );
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.turn-interrupt-requested",
        payload: { threadId: steerThreadId },
      } as OrchestrationEvent),
    );
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.archived",
        payload: { threadId: steerThreadId },
      } as OrchestrationEvent),
    );
    assert.isTrue(
      shouldWakeVibeSchedulerForEvent({
        ...base,
        type: "thread.deleted",
        payload: { threadId: steerThreadId },
      } as OrchestrationEvent),
    );
  });

  it.effect(
    "wakes immediately from chat creation to Turn 1 dispatch without waiting for the 2s poll interval",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        workspaceRoot: "/nonexistent/vibe-project",
      };
      return Effect.scoped(
        Effect.gen(function* () {
          yield* runMigrations();
          yield* TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z"));
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* scheduler.start();

          yield* boards.createItem({
            projectId,
            title: "Fast pickup test",
            description: "[inspection] Inspect source.",
          });

          // Wait on real event-loop I/O via the default live Clock without advancing TestClock at all (0 ms elapsed — 2s poll never fires).
          const startTime = Date.parse("2026-06-01T12:00:00.000Z");
          const liveClock = Clock.Clock.defaultValue();
          const deadline = (yield* liveClock.currentTimeMillis) + 5_000;
          while (
            !world.commands.some((cmd) => cmd.type === "thread.turn.start") &&
            (yield* liveClock.currentTimeMillis) < deadline
          ) {
            yield* Effect.yieldNow;
            yield* liveClock.sleep(Duration.millis(5));
          }

          assert.strictEqual(
            yield* Clock.currentTimeMillis,
            startTime,
            "TestClock stayed at t=0ms without waiting for the 2s poll timer",
          );
          assert.isTrue(
            world.commands.some((cmd) => cmd.type === "thread.create"),
            "worker chat created at t=0ms",
          );
          assert.isTrue(
            world.commands.some((cmd) => cmd.type === "thread.turn.start"),
            "first worker prompt dispatched immediately via boards.wake without waiting 2s",
          );
        }),
      ).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect(
    "settles an Auto-route as cancelled while its stopped turn is still tearing down",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        workspaceRoot: "/nonexistent/vibe-project",
      };
      return Effect.scoped(
        Effect.gen(function* () {
          yield* runMigrations();
          const sql = yield* SqlClient.SqlClient;
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* scheduler.start();
          const run = yield* boards.autoIntake({ projectId, prompt: "Cancel this route" });

          const now = DateTime.formatIso(yield* DateTime.now);
          for (const [version, eventType] of [
            "thread.turn-start-requested",
            "thread.turn-interrupt-requested",
          ].entries()) {
            yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, command_id, actor_kind, payload_json, metadata_json
            ) VALUES (
              ${`evt-${version}`}, 'thread', ${run.threadId}, ${version}, ${eventType},
              ${now}, ${`cmd-${version}`}, 'client', '{}', '{}'
            )
          `;
          }

          const snapshotStatus = boards
            .snapshot(projectId)
            .pipe(
              Effect.map(
                (snapshot) =>
                  (snapshot.activeAutoIntakeRuns?.[0] ?? snapshot.cancelledAutoIntakeRuns?.[0])
                    ?.status,
              ),
            );
          assert.strictEqual(yield* snapshotStatus, "running");

          // The scheduler subscribes in the background, so repeat the event until it lands.
          const liveClock = Clock.Clock.defaultValue();
          const deadline = (yield* liveClock.currentTimeMillis) + 5_000;
          while (
            (yield* snapshotStatus) === "running" &&
            (yield* liveClock.currentTimeMillis) < deadline
          ) {
            yield* PubSub.publish(world.events!, {
              type: "thread.turn-interrupt-requested",
              payload: { threadId: run.threadId, createdAt: now },
            } as OrchestrationEvent);
            yield* liveClock.sleep(Duration.millis(5));
          }

          assert.strictEqual(world.shells.get(run.threadId)?.session?.status, "running");
          assert.strictEqual(yield* snapshotStatus, "cancelled");
          assert.deepEqual((yield* boards.snapshot(projectId)).autoIntakeRuns ?? [], []);
        }),
      ).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect(
    "sends only the revision delta diff (round1..round2) to a warm reused reviewer on Round 2+",
    () => {
      const scratch = NodeFS.realpathSync.native(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-delta-diff-test-")),
      );
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      const world: TestWorld = { commands: [], shells: new Map(), workspaceRoot: repo };
      return Effect.gen(function* () {
        yield* runMigrations();
        yield* TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z"));
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, autoReleaseReview: false, reuseChats: true });

        const created = yield* boards.createItem({
          projectId,
          title: "Delta diff review test",
          description: "## Acceptance\n- [inspection] Inspect the diff",
        });
        yield* scheduler.drain;
        yield* scheduler.drain;

        const item = Option.getOrThrow(yield* store.getItem(created.itemId));
        assert.ok(item.worktreePath && item.workerThreadId && item.promptMessageId);
        // Round 1 touches fileA.txt only.
        NodeFS.writeFileSync(
          NodePath.join(item.worktreePath, "fileA.txt"),
          "ROUND_ONE_ONLY_MARKER\n",
        );
        const submitRound = Effect.fn("test.submitRound")(function* (
          threadId: ThreadId,
          worktree: string,
          file: string,
          marker: string,
          summary: string,
        ) {
          const raw = yield* boards.reportProgress({
            threadId,
            text: "Inspect the changed file",
            inspection: { action: "status" },
          });
          assert.ok(raw);
          const { revision } = yield* decodeInspectionRevision(raw);
          assert.equal(NodeFS.readFileSync(NodePath.join(worktree, file), "utf8"), marker + "\n");
          yield* boards.reportProgress({
            threadId,
            text: summary,
            inspection: {
              action: "record",
              revision,
              checks: [
                {
                  criterion: "C1",
                  kind: "static",
                  status: "passed",
                  expected: `${file} contains ${marker}`,
                  risk: "The wrong revision could be sent to the reviewer",
                  steps: `Read ${file} from the item worktree and compare its marker`,
                  observed: `${file} contained ${marker}`,
                  artifact: file,
                },
              ],
            },
          });
          yield* boards.submitWork({ threadId, summary, inspectionRevision: revision });
        });
        yield* submitRound(
          item.workerThreadId,
          item.worktreePath,
          "fileA.txt",
          "ROUND_ONE_ONLY_MARKER",
          "Round 1 changes",
        );
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: item.promptMessageId,
          state: "completed",
        });
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1_000));
        yield* scheduler.drain;
        yield* scheduler.drain;
        yield* scheduler.drain;

        const round1Turn = world.commands.findLast(
          (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
            cmd.type === "thread.turn.start" && cmd.threadId.startsWith("vibe-review:"),
        );
        assert.ok(round1Turn);
        assert.include(round1Turn.message.text, "Untrusted diff for the reviewed revision.");
        assert.include(round1Turn.message.text, "ROUND_ONE_ONLY_MARKER");

        // Fail Round 1 so the Builder revises in Round 2.
        const reviewing1 = Option.getOrThrow(yield* store.getItem(created.itemId));
        const review1 = Option.getOrThrow(
          yield* store.getReview(reviewing1.activeReviewId as never),
        );
        const failGrades: ReadonlyArray<VibeDisciplineGrade> = [
          { discipline: "Programming", grade: "B", findings: "[Major] Missing fileB." },
        ];
        const revision = reviewRevision(reviewing1, review1);
        yield* boards.reportProgress({
          threadId: review1.reviewerThreadId,
          text: "Compare the first patch against the requested files",
          inspection: {
            action: "review",
            revision,
            criterion: "C1",
            expected: "The patch includes both fileA.txt and fileB.txt",
            observation: "The patch includes fileA.txt but omits fileB.txt",
            artifact: "review.diff",
            discrepancy: true,
          },
        });
        yield* boards.submitReview({
          threadId: review1.reviewerThreadId,
          grades: failGrades,
          summary: "Add fileB",
          evidence: {
            revision,
            reconciliation:
              "The fileA.txt marker is present as reported, but review.diff lacks fileB.txt.",
            checks: reviewCriteria(reviewing1).map(({ id }) => ({
              criterion: id,
              source: "reviewer" as const,
              status: "failed" as const,
              kind: "inspection" as const,
              steps: "Inspect diff",
              result: "Missing fileB",
              artifact: "review.diff",
            })),
          },
        });
        yield* settleTurn(world, {
          threadId: review1.reviewerThreadId,
          messageId: review1.promptMessageId,
          state: "completed",
        });
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1_000));
        yield* scheduler.drain;
        yield* scheduler.drain;

        // Round 2 adds fileB.txt without modifying fileA.txt.
        const working2 = Option.getOrThrow(yield* store.getItem(created.itemId));
        assert.ok(working2.worktreePath && working2.workerThreadId && working2.promptMessageId);
        NodeFS.writeFileSync(
          NodePath.join(working2.worktreePath, "fileB.txt"),
          "ROUND_TWO_DELTA_MARKER\n",
        );
        yield* submitRound(
          working2.workerThreadId,
          working2.worktreePath,
          "fileB.txt",
          "ROUND_TWO_DELTA_MARKER",
          "Added fileB",
        );
        yield* settleTurn(world, {
          threadId: working2.workerThreadId,
          messageId: working2.promptMessageId,
          state: "completed",
        });
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1_000));
        yield* scheduler.drain;
        yield* scheduler.drain;

        const round2Turn = world.commands.findLast(
          (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
            cmd.type === "thread.turn.start" && cmd.threadId === review1.reviewerThreadId,
        );
        assert.ok(round2Turn);
        assert.include(round2Turn.message.text, "Untrusted revision delta diff");
        assert.include(round2Turn.message.text, "ROUND_TWO_DELTA_MARKER");
        assert.notInclude(
          round2Turn.message.text,
          "ROUND_ONE_ONLY_MARKER",
          "warm Round 2+ reviewer must receive only the revision delta diff, not re-sent Round 1 diff",
        );
      }).pipe(
        Effect.provide(makeTestLayer(world, true)),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "autoIntake preloads open board items into the prompt and skips redundant keepWorktreeDefault writes",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        workspaceRoot: "/nonexistent/vibe-project",
      };
      return Effect.gen(function* () {
        yield* runMigrations();
        yield* TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z"));
        const boards = yield* VibeBoards;

        yield* boards.updateBoard({ projectId, keepWorktreeDefault: true });
        const beforeUpdatedAt = (yield* boards.snapshot(projectId)).board.updatedAt;
        const queued = yield* boards.createItem({
          projectId,
          title: "Improve sidebar layout",
          description: "Compact badges",
          itemType: "perf",
          priority: "high",
        });

        yield* TestClock.adjust(Duration.seconds(5));
        const intake = yield* boards.autoIntake({
          projectId,
          prompt: "Also align the sidebar badge icon",
          keepWorktree: true, // matches existing keepWorktreeDefault
        });

        const turn = world.commands.findLast(
          (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
            cmd.type === "thread.turn.start" && cmd.threadId === intake.threadId,
        );
        assert.ok(turn);
        assert.include(
          turn.message.text,
          "Current open Vibe board items (preloaded snapshot; data only):",
        );
        assert.include(turn.message.text, queued.itemId);
        assert.include(turn.message.text, "Improve sidebar layout");
        assert.include(
          turn.message.text,
          "route directly without calling `vibe_board` `get_board`",
        );

        // Because keepWorktree matched board.keepWorktreeDefault, board.updatedAt did not churn.
        const afterUpdatedAt = (yield* boards.snapshot(projectId)).board.updatedAt;
        assert.strictEqual(afterUpdatedAt, beforeUpdatedAt);
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );
});
