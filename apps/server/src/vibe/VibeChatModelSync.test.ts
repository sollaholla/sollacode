import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VibeReviewId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../config.ts";
import { makeOrchestrationCommandLifecycleDispatcher } from "../orchestration/dispatchCommandWithLifecycle.ts";
import {
  PausedThreadResumer,
  PausedThreadResumerLive,
} from "../orchestration/PausedThreadResumer.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { VibeScheduler, VibeSchedulerLive } from "./VibeScheduler.ts";

const projectId = ProjectId.make("project-chat-model-sync");

const boardBuilderDefault: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  options: [{ id: "reasoningEffort", value: "medium" }],
};

const boardAdvisorDefault: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "medium" }],
};

const boardReviewerDefault: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  options: [{ id: "reasoningEffort", value: "high" }],
};

const makeShell = (
  threadId: ThreadId,
  modelSelection: ModelSelection,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell =>
  ({
    id: threadId,
    projectId,
    title: "Vibe Role Thread",
    isSideChat: false,
    sideChatParentThreadId: null,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "agent",
    branch: null,
    worktreePath: "/Users/me/worktrees/item-1",
    latestTurn: null,
    createdAt: "2026-12-20T00:00:00.000Z" as IsoDateTime,
    updatedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    session: {
      threadId,
      status: "running",
      providerName: modelSelection.instanceId,
      runtimeMode: "full-access",
      activeTurnId: TurnId.make("turn-active-1"),
      lastError: null,
      updatedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
    },
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  }) as OrchestrationThreadShell;

const makeTestLayer = (
  shells: Map<string, OrchestrationThreadShell>,
  dispatchedCommands: Array<OrchestrationCommand>,
  options?: {
    readonly onDispatch?: (command: OrchestrationCommand) => Effect.Effect<void, Error> | void;
  },
) => {
  const database = NodeSqliteClient.layerMemory();
  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getProjectShellById: (id) =>
      Effect.succeed(
        id === projectId
          ? Option.some({
              id: projectId,
              title: "Acme",
              workspaceRoot: "/Users/me/acme",
              defaultModelSelection: boardBuilderDefault,
              scripts: [],
              createdAt: "2026-12-20T00:00:00.000Z",
              updatedAt: "2026-12-20T00:00:00.000Z",
            } satisfies OrchestrationProjectShell)
          : Option.none(),
      ),
    getThreadShellById: (threadId) => Effect.succeed(Option.fromNullishOr(shells.get(threadId))),
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [],
        threads: [...shells.values()],
        updatedAt: "2026-12-20T10:00:00.000Z",
      } as never),
    getThreadDetailById: () => Effect.succeed(Option.none()),
  });

  const engine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<OrchestrationEvent>();
      return {
        readEvents: () => Stream.empty,
        readThreadEvents: () => Stream.empty,
        latestSequence: Effect.succeed(0),
        streamDomainEvents: Stream.fromPubSub(events),
        dispatch: (command: OrchestrationCommand) =>
          Effect.gen(function* () {
            dispatchedCommands.push(command);
            if (command.type === "thread.meta.update" && command.modelSelection !== undefined) {
              const existing = shells.get(command.threadId);
              if (existing) {
                shells.set(command.threadId, {
                  ...existing,
                  modelSelection: command.modelSelection,
                });
              }
            }
            const hook = options?.onDispatch?.(command);
            if (hook !== undefined) {
              yield* hook.pipe(Effect.orDie);
            }
            return { sequence: dispatchedCommands.length };
          }),
      };
    }),
  );

  const git = Layer.mock(GitVcsDriver)({
    execute: () => Effect.succeed({ exitCode: 128, stdout: "", stderr: "not a git repo" } as never),
  });

  const storeLayer = VibeStoreLive.pipe(Layer.provideMerge(database));
  const envLayer = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-vibe-chat-sync-" }),
    WorkspacePaths.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const hostLayer = Layer.mergeAll(
    projections,
    Layer.mock(ProviderService)({ listSessions: () => Effect.succeed([]) }),
    engine,
    git,
    envLayer,
  ).pipe(Layer.provideMerge(storeLayer));

  return VibeSchedulerLive.pipe(Layer.provideMerge(VibeBoardsLive), Layer.provideMerge(hostLayer));
};

const makeUserDispatcher = Effect.gen(function* () {
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const vibeStore = yield* VibeStore;
  const vibeBoards = yield* VibeBoards;
  return makeOrchestrationCommandLifecycleDispatcher({
    projectionSnapshotQuery,
    orchestrationEngine,
    vibeStore,
    vibeBoards,
  });
});

describe("Vibe role chat to item model sync", () => {
  it.effect(
    "syncs Builder Apply and turn model/account/effort changes to item settings, pushes boardStream updates, avoids duplicate switch or revert, and normalizes board default",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      const commands: Array<OrchestrationCommand> = [];
      const claudeAccountAHigh: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_a"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const claudeAccountALow: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_a"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "low" }],
      };
      const claudeAccountBLow: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_b"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "low" }],
      };

      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const dispatcher = yield* makeUserDispatcher;

        yield* boards.updateBoard({
          projectId,
          status: "running",
          modelSelection: boardBuilderDefault,
          reviewerModelSelection: boardReviewerDefault,
          advisorModelSelection: boardAdvisorDefault,
        });

        const created = yield* boards.createItem({
          projectId,
          title: "Sync builder chat changes",
          description: "Verify builder chat Apply and turn model/account/effort sync.",
        });
        const item = Option.getOrThrow(yield* store.getItem(created.itemId));
        const workerThreadId = ThreadId.make(`vibe-item:${item.itemId}`);
        const promptMessageId = MessageId.make(`vibe-prompt:builder:${item.itemId}`);
        yield* store.saveItem({
          ...item,
          status: "working",
          workerThreadId,
          promptMessageId,
          promptDispatchedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
          promptSeq: NonNegativeInt.make(1),
        });
        shells.set(workerThreadId, makeShell(workerThreadId, boardBuilderDefault));

        // Subscribe to live boardStream to prove UI receives updates without reload.
        const streamedBuilderSelections: Array<ModelSelection | null> = [];
        const subscribed = yield* Deferred.make<void>();
        const updatedPush = yield* Deferred.make<void>();
        yield* boards.boardStream(projectId).pipe(
          Stream.runForEach(({ snapshot }) =>
            Effect.gen(function* () {
              const found = snapshot.items.find((entry) => entry.itemId === item.itemId);
              streamedBuilderSelections.push(found?.builderModelSelection ?? null);
              yield* Deferred.succeed(subscribed, undefined);
              if (streamedBuilderSelections.length >= 2) {
                yield* Deferred.succeed(updatedPush, undefined);
              }
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(subscribed);

        // 1) User clicks Apply in Builder chat (thread.turn.start with new model + account + effort,
        // before ProviderCommandReactor updates shell.modelSelection).
        const commandsBeforeApply = commands.length;
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.turn.start",
          commandId: CommandId.make("automated-chat-turn:apply-builder-1"),
          threadId: workerThreadId,
          message: {
            messageId: MessageId.make("apply-builder-1"),
            role: "user",
            text: "Settings updated: Claude Opus 4.6 with high effort. Apply these settings immediately and continue the current task without waiting for another message.",
            attachments: [],
          },
          modelSelection: claudeAccountAHigh,
          runtimeMode: "full-access",
          interactionMode: "agent",
          createdAt: "2026-12-20T10:01:00.000Z" as IsoDateTime,
        });

        // Item override is persisted immediately; board default is untouched.
        const afterApply = Option.getOrThrow(yield* store.getItem(item.itemId));
        assert.deepStrictEqual(afterApply.builderModelSelection, claudeAccountAHigh);
        const boardAfterApply = Option.getOrThrow(yield* store.getBoard(projectId));
        assert.deepStrictEqual(boardAfterApply.modelSelection, boardBuilderDefault);

        // Live boardStream delivered the updated item to connected clients.
        yield* TestClock.adjust("500 millis");
        yield* Deferred.await(updatedPush);
        assert.deepStrictEqual(
          streamedBuilderSelections[streamedBuilderSelections.length - 1],
          claudeAccountAHigh,
        );

        // Running scheduler.drain BEFORE shell.modelSelection catches up must NOT dispatch
        // a duplicate vibe-model-switch or revert the chat.
        yield* scheduler.drain;
        const vibeSwitchesDuringTransition = commands
          .slice(commandsBeforeApply)
          .filter(
            (cmd) =>
              String(cmd.commandId).startsWith("vibe-model-switch:") ||
              String(cmd.commandId).startsWith("vibe-model-sync:"),
          );
        assert.lengthOf(vibeSwitchesDuringTransition, 0);

        // Simulate ProviderCommandReactor finishing the switch and updating shell.modelSelection.
        shells.set(workerThreadId, makeShell(workerThreadId, claudeAccountAHigh));
        yield* scheduler.drain;
        const vibeSwitchesAfterLand = commands
          .slice(commandsBeforeApply)
          .filter(
            (cmd) =>
              String(cmd.commandId).startsWith("vibe-model-switch:") ||
              String(cmd.commandId).startsWith("vibe-model-sync:"),
          );
        assert.lengthOf(vibeSwitchesAfterLand, 0);
        assert.deepStrictEqual(shells.get(workerThreadId)?.modelSelection, claudeAccountAHigh);

        // 2) User changes effort only via thread.meta.update + thread.turn.start.
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("send:effort-1:metadata"),
          threadId: workerThreadId,
          modelSelection: claudeAccountALow,
        });
        const afterEffort = Option.getOrThrow(yield* store.getItem(item.itemId));
        assert.deepStrictEqual(afterEffort.builderModelSelection, claudeAccountALow);
        yield* scheduler.drain;
        assert.deepStrictEqual(shells.get(workerThreadId)?.modelSelection, claudeAccountALow);

        // 3) User changes provider account only.
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("send:account-1:metadata"),
          threadId: workerThreadId,
          modelSelection: claudeAccountBLow,
        });
        const afterAccount = Option.getOrThrow(yield* store.getItem(item.itemId));
        assert.deepStrictEqual(afterAccount.builderModelSelection, claudeAccountBLow);
        yield* scheduler.drain;
        assert.deepStrictEqual(shells.get(workerThreadId)?.modelSelection, claudeAccountBLow);

        // 4) Subsequent recovery/retry preserves the updated selection.
        yield* store.saveItem({
          ...afterAccount,
          status: "needs-you",
          attention: {
            kind: "stopped",
            message: "Paused manually.",
            at: "2026-12-20T10:02:00.000Z" as IsoDateTime,
          },
        });
        const retried = yield* boards.retryItem(item.itemId, "front");
        assert.deepStrictEqual(retried.builderModelSelection, claudeAccountBLow);

        // Restore working status and switch back to the inherited board default -> normalizes to null.
        const workingAgain = Option.getOrThrow(yield* store.getItem(item.itemId));
        yield* store.saveItem({ ...workingAgain, status: "working", workerThreadId });
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("send:reset-default:metadata"),
          threadId: workerThreadId,
          modelSelection: boardBuilderDefault,
        });
        const normalized = Option.getOrThrow(yield* store.getItem(item.itemId));
        assert.isNull(normalized.builderModelSelection);
      }).pipe(Effect.provide(makeTestLayer(shells, commands)));
    },
  );

  it.effect(
    "syncs active Advisor and Reviewer chat model, account, and effort changes without scheduler revert",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      const commands: Array<OrchestrationCommand> = [];
      const customAdvisorSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_alt"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "max" }],
      };
      const customReviewerSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex_alt"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "low" }],
      };

      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const dispatcher = yield* makeUserDispatcher;

        yield* boards.updateBoard({
          projectId,
          status: "running",
          modelSelection: boardBuilderDefault,
          reviewerModelSelection: boardReviewerDefault,
          advisorModelSelection: boardAdvisorDefault,
        });

        const created = yield* boards.createItem({
          projectId,
          title: "Advisor and reviewer sync",
          description: "Verify advisor and reviewer chat model sync.",
        });
        const baseItem = Option.getOrThrow(yield* store.getItem(created.itemId));
        const workerThreadId = ThreadId.make(`vibe-item:${baseItem.itemId}`);
        const advisorThreadId = ThreadId.make(`vibe-advisor:${baseItem.itemId}`);

        // Active Advisor chat in working state.
        yield* store.saveItem({
          ...baseItem,
          status: "working",
          workerThreadId,
          advisorThreadId,
          advisorPromptMessageId: MessageId.make(`vibe-prompt:advisor:${baseItem.itemId}`),
          advisorPromptDispatchedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
          promptSeq: NonNegativeInt.make(1),
        });
        shells.set(workerThreadId, makeShell(workerThreadId, boardBuilderDefault));
        shells.set(advisorThreadId, makeShell(advisorThreadId, boardAdvisorDefault));

        const beforeAdvisorCmds = commands.length;
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.turn.start",
          commandId: CommandId.make("automated-chat-turn:advisor-apply-1"),
          threadId: advisorThreadId,
          message: {
            messageId: MessageId.make("advisor-apply-1"),
            role: "user",
            text: "Settings updated: Claude Opus 4.6 with max effort.",
            attachments: [],
          },
          modelSelection: customAdvisorSelection,
          runtimeMode: "full-access",
          interactionMode: "agent",
          createdAt: "2026-12-20T10:01:00.000Z" as IsoDateTime,
        });
        shells.set(advisorThreadId, makeShell(advisorThreadId, customAdvisorSelection));

        const afterAdvisor = Option.getOrThrow(yield* store.getItem(baseItem.itemId));
        assert.deepStrictEqual(afterAdvisor.advisorModelSelection, customAdvisorSelection);
        assert.isNull(afterAdvisor.builderModelSelection);

        yield* scheduler.drain;
        assert.isEmpty(
          commands
            .slice(beforeAdvisorCmds)
            .filter(
              (cmd) =>
                String(cmd.commandId).startsWith("vibe-model-switch:") ||
                String(cmd.commandId).startsWith("vibe-model-sync:"),
            ),
        );
        assert.deepStrictEqual(shells.get(advisorThreadId)?.modelSelection, customAdvisorSelection);

        // Switching Advisor back to board default normalizes advisorModelSelection to null.
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("send:advisor-default:metadata"),
          threadId: advisorThreadId,
          modelSelection: boardAdvisorDefault,
        });
        assert.isNull(
          Option.getOrThrow(yield* store.getItem(baseItem.itemId)).advisorModelSelection,
        );

        // Active Reviewer chat in reviewing state.
        const reviewId = VibeReviewId.make("review-active-1");
        const reviewerThreadId = ThreadId.make(`vibe-review:${baseItem.itemId}:1`);
        yield* store.insertReview({
          reviewId,
          itemId: baseItem.itemId,
          round: NonNegativeInt.make(1),
          reviewerThreadId,
          status: "running",
          targetGrade: "A",
          grades: [],
          summary: "",
          reviewedCommit: null,
          workspaceFingerprint: null,
          promptMessageId: MessageId.make(`vibe-prompt:review:${baseItem.itemId}:1`),
          promptDispatchedAt: "2026-12-20T10:03:00.000Z" as IsoDateTime,
          promptAttempts: NonNegativeInt.make(0),
          nudgedAt: null,
          createdAt: "2026-12-20T10:03:00.000Z" as IsoDateTime,
          completedAt: null,
        });
        const currentForReview = Option.getOrThrow(yield* store.getItem(baseItem.itemId));
        yield* store.saveItem({
          ...currentForReview,
          status: "reviewing",
          advisorThreadId: null,
          activeReviewId: reviewId,
        });
        shells.set(reviewerThreadId, makeShell(reviewerThreadId, boardReviewerDefault));

        const beforeReviewerCmds = commands.length;
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("send:reviewer-apply-1:metadata"),
          threadId: reviewerThreadId,
          modelSelection: customReviewerSelection,
        });
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.turn.start",
          commandId: CommandId.make("send:reviewer-apply-1"),
          threadId: reviewerThreadId,
          message: {
            messageId: MessageId.make("reviewer-apply-1"),
            role: "user",
            text: "Continue review on updated account and effort.",
            attachments: [],
          },
          modelSelection: customReviewerSelection,
          runtimeMode: "full-access",
          interactionMode: "agent",
          createdAt: "2026-12-20T10:04:00.000Z" as IsoDateTime,
        });

        const afterReviewer = Option.getOrThrow(yield* store.getItem(baseItem.itemId));
        assert.deepStrictEqual(afterReviewer.reviewerModelSelection, customReviewerSelection);
        assert.isNull(afterReviewer.builderModelSelection);

        yield* scheduler.drain;
        assert.isEmpty(
          commands
            .slice(beforeReviewerCmds)
            .filter(
              (cmd) =>
                String(cmd.commandId).startsWith("vibe-model-switch:") ||
                String(cmd.commandId).startsWith("vibe-model-sync:"),
            ),
        );
        assert.deepStrictEqual(
          shells.get(reviewerThreadId)?.modelSelection,
          customReviewerSelection,
        );
      }).pipe(Effect.provide(makeTestLayer(shells, commands)));
    },
  );

  it.effect(
    "preserves Vibe UI and MCP item/board updates switching active chats immediately with no feedback loop",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      const commands: Array<OrchestrationCommand> = [];
      const chatSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_a"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const vibeUiSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex_b"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      };

      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const dispatcher = yield* makeUserDispatcher;

        yield* boards.updateBoard({
          projectId,
          status: "running",
          modelSelection: boardBuilderDefault,
        });

        const created = yield* boards.createItem({
          projectId,
          title: "Reverse direction switch",
          description: "Verify Vibe UI update switches active chat with no ping-pong.",
        });
        const item = Option.getOrThrow(yield* store.getItem(created.itemId));
        const workerThreadId = ThreadId.make(`vibe-item:${item.itemId}`);
        yield* store.saveItem({
          ...item,
          status: "working",
          workerThreadId,
          promptMessageId: MessageId.make(`vibe-prompt:builder:${item.itemId}`),
          promptDispatchedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
          promptSeq: NonNegativeInt.make(1),
        });
        shells.set(workerThreadId, makeShell(workerThreadId, boardBuilderDefault));

        // First, user updates Builder from chat to chatSelection.
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("send:chat-pick:metadata"),
          threadId: workerThreadId,
          modelSelection: chatSelection,
        });
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.getItem(item.itemId)).builderModelSelection,
          chatSelection,
        );

        // Next, user updates the item from the Vibe UI / MCP to vibeUiSelection.
        const beforeUiUpdate = commands.length;
        yield* boards.updateItem({
          itemId: item.itemId,
          builderModelSelection: vibeUiSelection,
        });
        yield* scheduler.drain;

        const switchCmds = commands.slice(beforeUiUpdate);
        const switchTurn = switchCmds.find(
          (cmd) =>
            cmd.type === "thread.turn.start" &&
            cmd.threadId === workerThreadId &&
            String(cmd.commandId).startsWith("vibe-model-switch:"),
        );
        const syncMeta = switchCmds.find(
          (cmd) =>
            cmd.type === "thread.meta.update" &&
            cmd.threadId === workerThreadId &&
            String(cmd.commandId).startsWith("vibe-model-sync:"),
        );
        assert.ok(switchTurn && switchTurn.type === "thread.turn.start");
        assert.deepStrictEqual(switchTurn.modelSelection, vibeUiSelection);
        assert.ok(syncMeta && syncMeta.type === "thread.meta.update");
        assert.deepStrictEqual(syncMeta.modelSelection, vibeUiSelection);

        // Subsequent drain must NOT loop or revert.
        const beforeSecondDrain = commands.length;
        yield* scheduler.drain;
        assert.lengthOf(commands.slice(beforeSecondDrain), 0);
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.getItem(item.itemId)).builderModelSelection,
          vibeUiSelection,
        );
        assert.deepStrictEqual(shells.get(workerThreadId)?.modelSelection, vibeUiSelection);
      }).pipe(Effect.provide(makeTestLayer(shells, commands)));
    },
  );

  it.effect("leaves non-Vibe and inactive or stale Vibe role threads unaffected", () => {
    const shells = new Map<string, OrchestrationThreadShell>();
    const commands: Array<OrchestrationCommand> = [];
    const altSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claude_alt"),
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "high" }],
    };

    return Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* VibeStore;
      const boards = yield* VibeBoards;
      const dispatcher = yield* makeUserDispatcher;

      yield* boards.updateBoard({
        projectId,
        status: "running",
        modelSelection: boardBuilderDefault,
        reviewerModelSelection: boardReviewerDefault,
        advisorModelSelection: boardAdvisorDefault,
      });

      const created = yield* boards.createItem({
        projectId,
        title: "Stale thread isolation",
        description: "Ensure non-Vibe and stale role threads do not mutate item settings.",
      });
      const item = Option.getOrThrow(yield* store.getItem(created.itemId));
      const workerThreadId = ThreadId.make(`vibe-item:${item.itemId}`);
      const staleWorkerThreadId = ThreadId.make(`vibe-item:${item.itemId}:stale`);
      const inactiveAdvisorThreadId = ThreadId.make(`vibe-advisor:${item.itemId}`);
      const staleReviewId = VibeReviewId.make("review-round-1");
      const activeReviewId = VibeReviewId.make("review-round-2");
      const staleReviewerThreadId = ThreadId.make(`vibe-review:${item.itemId}:1`);
      const activeReviewerThreadId = ThreadId.make(`vibe-review:${item.itemId}:2`);
      const releaseThreadId = ThreadId.make(`vibe-release:${item.itemId}:rel-1`);
      const normalThreadId = ThreadId.make("thread-regular-user-chat");

      yield* store.insertReview({
        reviewId: staleReviewId,
        itemId: item.itemId,
        round: NonNegativeInt.make(1),
        reviewerThreadId: staleReviewerThreadId,
        status: "failed",
        targetGrade: "A",
        grades: [],
        summary: "Old round",
        reviewedCommit: null,
        workspaceFingerprint: null,
        promptMessageId: MessageId.make(`vibe-prompt:review:${item.itemId}:1`),
        promptDispatchedAt: "2026-12-20T09:00:00.000Z" as IsoDateTime,
        promptAttempts: NonNegativeInt.make(0),
        nudgedAt: null,
        createdAt: "2026-12-20T09:00:00.000Z" as IsoDateTime,
        completedAt: "2026-12-20T09:10:00.000Z" as IsoDateTime,
      });
      yield* store.insertReview({
        reviewId: activeReviewId,
        itemId: item.itemId,
        round: NonNegativeInt.make(2),
        reviewerThreadId: activeReviewerThreadId,
        status: "running",
        targetGrade: "A",
        grades: [],
        summary: "",
        reviewedCommit: null,
        workspaceFingerprint: null,
        promptMessageId: MessageId.make(`vibe-prompt:review:${item.itemId}:2`),
        promptDispatchedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
        promptAttempts: NonNegativeInt.make(0),
        nudgedAt: null,
        createdAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
        completedAt: null,
      });
      yield* store.saveItem({
        ...item,
        status: "reviewing",
        workerThreadId,
        advisorThreadId: null,
        activeReviewId,
      });

      for (const tid of [
        normalThreadId,
        releaseThreadId,
        staleWorkerThreadId,
        workerThreadId,
        inactiveAdvisorThreadId,
        staleReviewerThreadId,
      ]) {
        shells.set(tid, makeShell(tid, boardBuilderDefault));
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make(`meta:${tid}`),
          threadId: tid,
          modelSelection: altSelection,
        });
      }

      // None of the non-Vibe, release, inactive builder (during reviewing),
      // inactive advisor, or stale round-1 reviewer threads may mutate the item.
      const unchanged = Option.getOrThrow(yield* store.getItem(item.itemId));
      assert.isNull(unchanged.builderModelSelection);
      assert.isNull(unchanged.reviewerModelSelection);
      assert.isNull(unchanged.advisorModelSelection);

      // Done item builder thread is also inactive and must not mutate the item.
      yield* store.saveItem({ ...unchanged, status: "done", activeReviewId: null });
      yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
        type: "thread.meta.update",
        commandId: CommandId.make("meta:done-builder"),
        threadId: workerThreadId,
        modelSelection: altSelection,
      });
      const stillUnchanged = Option.getOrThrow(yield* store.getItem(item.itemId));
      assert.isNull(stillUnchanged.builderModelSelection);
    }).pipe(Effect.provide(makeTestLayer(shells, commands)));
  });

  it.effect(
    "handles Vibe UI -> chat -> Vibe UI round-trip (A -> B -> C -> B) without stale synced-model blocking",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      const commands: Array<OrchestrationCommand> = [];
      const modelA = boardBuilderDefault;
      const modelB: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_a"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const modelC: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_b"),
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "low" }],
      };

      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const dispatcher = yield* makeUserDispatcher;

        yield* boards.updateBoard({
          projectId,
          status: "running",
          modelSelection: modelA,
        });

        const created = yield* boards.createItem({
          projectId,
          title: "Round-trip A->B->C->B",
          description: "Verify Vibe UI can switch back to previously Vibe-synced model B.",
        });
        const item = Option.getOrThrow(yield* store.getItem(created.itemId));
        const workerThreadId = ThreadId.make(`vibe-item:${item.itemId}`);
        yield* store.saveItem({
          ...item,
          status: "working",
          workerThreadId,
          promptMessageId: MessageId.make(`vibe-prompt:builder:${item.itemId}`),
          promptDispatchedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
          promptSeq: NonNegativeInt.make(1),
        });
        shells.set(workerThreadId, makeShell(workerThreadId, modelA));

        // 1) A -> B via Vibe UI: scheduler switches chat to B and records synced state for B.
        yield* boards.updateItem({
          itemId: item.itemId,
          builderModelSelection: modelB,
        });
        yield* scheduler.drain;
        assert.deepStrictEqual(shells.get(workerThreadId)?.modelSelection, modelB);

        // 2) B -> C via chat (user meta update / Apply).
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("send:chat-b-to-c:metadata"),
          threadId: workerThreadId,
          modelSelection: modelC,
        });
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.getItem(item.itemId)).builderModelSelection,
          modelC,
        );
        assert.deepStrictEqual(shells.get(workerThreadId)?.modelSelection, modelC);

        // 3) C -> B via Vibe UI again: must NOT be blocked by stale synced key for B.
        const beforeSwitchBack = commands.length;
        yield* boards.updateItem({
          itemId: item.itemId,
          builderModelSelection: modelB,
        });
        yield* scheduler.drain;

        const switchBackCmds = commands.slice(beforeSwitchBack);
        const switchTurn = switchBackCmds.find(
          (cmd) =>
            cmd.type === "thread.turn.start" &&
            cmd.threadId === workerThreadId &&
            String(cmd.commandId).startsWith("vibe-model-switch:"),
        );
        const syncMeta = switchBackCmds.find(
          (cmd) =>
            cmd.type === "thread.meta.update" &&
            cmd.threadId === workerThreadId &&
            String(cmd.commandId).startsWith("vibe-model-sync:"),
        );
        assert.ok(switchTurn && switchTurn.type === "thread.turn.start");
        assert.deepStrictEqual(switchTurn.modelSelection, modelB);
        assert.ok(syncMeta && syncMeta.type === "thread.meta.update");
        assert.deepStrictEqual(syncMeta.modelSelection, modelB);
        assert.deepStrictEqual(shells.get(workerThreadId)?.modelSelection, modelB);

        // Verify board update on another project does not clear this project's synced state.
        const otherProjectId = ProjectId.make("project-other-board");
        const otherThreadId = ThreadId.make("vibe-item:other-item");
        yield* boards.recordThreadModelSynced({
          threadId: otherThreadId,
          projectId: otherProjectId,
          modelSelection: modelC,
        });
        yield* boards.updateBoard({
          projectId,
          modelSelection: modelB,
        });
        assert.isTrue(yield* boards.isThreadModelSynced(otherThreadId, modelC));
      }).pipe(Effect.provide(makeTestLayer(shells, commands)));
    },
  );

  it.effect(
    "prevents concurrent scheduler drain between command dispatch and syncRoleModelFromChat from reverting chat",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      const commands: Array<OrchestrationCommand> = [];
      const userChoice: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_race"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      };

      let drainDuringDispatch: Effect.Effect<void> = Effect.void;
      let drainedMidDispatch = false;

      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const dispatcher = yield* makeUserDispatcher;

        yield* boards.updateBoard({
          projectId,
          status: "running",
          modelSelection: boardBuilderDefault,
        });

        const created = yield* boards.createItem({
          projectId,
          title: "Race guard check",
          description: "Verify in-flight chat command guard prevents spurious revert.",
        });
        const item = Option.getOrThrow(yield* store.getItem(created.itemId));
        const workerThreadId = ThreadId.make(`vibe-item:${item.itemId}`);
        yield* store.saveItem({
          ...item,
          status: "working",
          workerThreadId,
          promptMessageId: MessageId.make(`vibe-prompt:builder:${item.itemId}`),
          promptDispatchedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
          promptSeq: NonNegativeInt.make(1),
        });
        shells.set(workerThreadId, makeShell(workerThreadId, boardBuilderDefault));

        // Trigger scheduler.drain right after shell.modelSelection updates inside dispatch,
        // BEFORE syncRoleModelFromChat runs.
        drainDuringDispatch = Effect.gen(function* () {
          if (drainedMidDispatch) return;
          drainedMidDispatch = true;
          yield* scheduler.drain;
        });

        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("send:race-test:metadata"),
          threadId: workerThreadId,
          modelSelection: userChoice,
        });

        assert.isTrue(drainedMidDispatch);
        const revertCommands = commands.filter(
          (cmd) =>
            String(cmd.commandId).startsWith("vibe-model-switch:") ||
            String(cmd.commandId).startsWith("vibe-model-sync:"),
        );
        assert.isEmpty(revertCommands);
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.getItem(item.itemId)).builderModelSelection,
          userChoice,
        );
        assert.deepStrictEqual(shells.get(workerThreadId)?.modelSelection, userChoice);
      }).pipe(
        Effect.provide(
          makeTestLayer(shells, commands, {
            onDispatch: (command) =>
              command.type === "thread.meta.update" &&
              String(command.commandId) === "send:race-test:metadata"
                ? drainDuringDispatch
                : undefined,
          }),
        ),
      );
    },
  );

  it.effect(
    "matches active reviewer/builder parity during waiting-resource and syncs only switched threads from PausedThreadResumer",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      const commands: Array<OrchestrationCommand> = [];
      const reviewerChoice: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_rev"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const builderChoice: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex_b"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "low" }],
      };

      const baseLayer = makeTestLayer(shells, commands);
      const testLayer = PausedThreadResumerLive.pipe(Layer.provideMerge(baseLayer));

      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const resumer = yield* PausedThreadResumer;
        const dispatcher = yield* makeUserDispatcher;

        yield* boards.updateBoard({
          projectId,
          status: "running",
          modelSelection: boardBuilderDefault,
          reviewerModelSelection: boardReviewerDefault,
        });

        const created = yield* boards.createItem({
          projectId,
          title: "Waiting resource parity",
          description:
            "Verify waiting-resource reviewer ownership and PausedThreadResumer boundary.",
        });
        const item = Option.getOrThrow(yield* store.getItem(created.itemId));
        const workerThreadId = ThreadId.make(`vibe-item:${item.itemId}`);
        const reviewId = VibeReviewId.make("review-waiting-1");
        const reviewerThreadId = ThreadId.make(`vibe-review:${item.itemId}:1`);

        yield* store.insertReview({
          reviewId,
          itemId: item.itemId,
          round: NonNegativeInt.make(1),
          reviewerThreadId,
          status: "running",
          targetGrade: "A",
          grades: [],
          summary: "",
          reviewedCommit: null,
          workspaceFingerprint: null,
          promptMessageId: MessageId.make(`vibe-prompt:review:${item.itemId}:1`),
          promptDispatchedAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
          promptAttempts: NonNegativeInt.make(0),
          nudgedAt: null,
          createdAt: "2026-12-20T10:00:00.000Z" as IsoDateTime,
          completedAt: null,
        });
        yield* store.saveItem({
          ...item,
          status: "waiting-resource",
          workerThreadId,
          activeReviewId: reviewId,
        });
        shells.set(workerThreadId, makeShell(workerThreadId, boardBuilderDefault));
        shells.set(reviewerThreadId, makeShell(reviewerThreadId, boardReviewerDefault));

        // While waiting-resource with a running review, Builder is NOT active (locked), Reviewer IS active.
        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("meta:waiting-builder"),
          threadId: workerThreadId,
          modelSelection: builderChoice,
        });
        assert.isNull(Option.getOrThrow(yield* store.getItem(item.itemId)).builderModelSelection);

        yield* dispatcher.dispatchNormalizedCommandWithLifecycle({
          type: "thread.meta.update",
          commandId: CommandId.make("meta:waiting-reviewer"),
          threadId: reviewerThreadId,
          modelSelection: reviewerChoice,
        });
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.getItem(item.itemId)).reviewerModelSelection,
          reviewerChoice,
        );

        // PausedThreadResumer skips mid-turn threads and only syncs actually switched threads.
        const activeMidTurnItem = Option.getOrThrow(yield* store.getItem(item.itemId));
        yield* store.saveItem({
          ...activeMidTurnItem,
          status: "needs-you",
          activeReviewId: null,
        });
        const midTurnBuilderThread = makeShell(workerThreadId, boardBuilderDefault, {
          session: {
            threadId: workerThreadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: TurnId.make("turn-still-running"),
            lastError: null,
            updatedAt: "2026-12-20T10:05:00.000Z" as IsoDateTime,
          },
        });
        shells.set(workerThreadId, midTurnBuilderThread);

        const switchedByResumer: Array<ThreadId> = [];
        yield* resumer.resume(
          {
            threadIds: [workerThreadId],
            modelSelection: builderChoice,
          },
          {
            onThreadModelSwitched: (threadId, selection) =>
              Effect.sync(() => {
                switchedByResumer.push(threadId);
              }).pipe(
                Effect.andThen(
                  boards
                    .syncRoleModelFromChat({ threadId, modelSelection: selection })
                    .pipe(Effect.asVoid),
                ),
              ),
            withChatModelUpdateGuard: boards.withChatModelUpdateGuard,
          },
        );
        yield* resumer.stop;
        assert.isEmpty(switchedByResumer);
        assert.isNull(Option.getOrThrow(yield* store.getItem(item.itemId)).builderModelSelection);

        // Now mark the thread genuinely paused (no activeTurnId) -> switchAll switches & syncs it.
        shells.set(
          workerThreadId,
          makeShell(workerThreadId, boardBuilderDefault, {
            session: {
              threadId: workerThreadId,
              status: "error",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Usage limit exceeded",
              updatedAt: "2026-12-20T10:06:00.000Z" as IsoDateTime,
            },
          }),
        );
        yield* resumer.resume(
          {
            threadIds: [workerThreadId],
            modelSelection: builderChoice,
          },
          {
            onThreadModelSwitched: (threadId, selection) =>
              Effect.sync(() => {
                switchedByResumer.push(threadId);
              }).pipe(
                Effect.andThen(
                  boards
                    .syncRoleModelFromChat({ threadId, modelSelection: selection })
                    .pipe(Effect.asVoid),
                ),
              ),
            withChatModelUpdateGuard: boards.withChatModelUpdateGuard,
          },
        );
        yield* resumer.stop;
        assert.include(switchedByResumer, workerThreadId);
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.getItem(item.itemId)).builderModelSelection,
          builderChoice,
        );
      }).pipe(Effect.provide(testLayer));
    },
  );
});
