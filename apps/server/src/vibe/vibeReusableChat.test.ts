import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VIBE_INTAKE_THREAD_ID_PREFIX,
  VIBE_STEER_THREAD_ID_PREFIX,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { BACKGROUND_TASK_STALE_AFTER_MS } from "@t3tools/shared/backgroundTasks";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { vibeThreadHasActiveTurn } from "./VibeBoards.ts";
import { resolveReusableProjectVibeThread } from "./vibeReusableChat.ts";

const projectId = ProjectId.make("project-acme");

function makeShell(
  threadId: ThreadId,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell {
  return {
    id: threadId,
    projectId,
    title: "Steering",
    isSideChat: false,
    sideChatParentThreadId: null,
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    },
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId: "turn-1" as never,
      state: "completed",
      requestedAt: "2026-12-15T10:00:00.000Z",
      startedAt: "2026-12-15T10:00:00.000Z",
      completedAt: "2026-12-15T10:00:30.000Z",
      assistantMessageId: null,
    },
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:00:30.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    backgroundTasks: null,
    session: {
      threadId,
      status: "ready",
      providerName: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-12-15T10:00:30.000Z",
    },
    latestUserMessageAt: "2026-12-15T10:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  } as OrchestrationThreadShell;
}

describe("resolveReusableProjectVibeThread", () => {
  it.effect(
    "returns busy instead of rotating a saturated epoch while live background tasks are running",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse("2026-12-15T10:05:00.000Z");
        yield* TestClock.setTime(nowMs);
        const steerThreadId = ThreadId.make(`${VIBE_STEER_THREAD_ID_PREFIX}${projectId}`);
        const shell = makeShell(steerThreadId, {
          backgroundTasks: {
            count: 1,
            startedAt: "2026-12-15T10:00:25.000Z",
            lastActivityAt: "2026-12-15T10:04:00.000Z",
          },
        });
        assert.isTrue(vibeThreadHasActiveTurn(shell, nowMs));

        const dispatched: Array<OrchestrationCommand> = [];
        const baseInput = {
          prefix: VIBE_STEER_THREAD_ID_PREFIX,
          projectId,
          maxTurns: 40,
          fallbackSuffix: "fallback",
          rotateCommandPrefix: "vibe-rotate-steer",
          projections: {
            getThreadShellById: (id: ThreadId) =>
              Effect.succeed(id === steerThreadId ? Option.some(shell) : Option.none()),
          },
          store: {
            getThreadState: (id: ThreadId) =>
              Effect.succeed(id === steerThreadId ? ("active" as const) : ("absent" as const)),
            countThreadUserTurns: () => Effect.succeed(40),
          },
          engine: {
            dispatch: (command: OrchestrationCommand) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: dispatched.length };
              }),
          },
        };

        // Default busy check returns busy without archiving/rotating.
        const withDefault = yield* resolveReusableProjectVibeThread(baseInput);
        assert.strictEqual(withDefault.kind, "busy");
        assert.strictEqual(withDefault.threadId, steerThreadId);
        assert.lengthOf(dispatched, 0);

        // Preferred thread check + vibeThreadHasActiveTurn also returns busy without rotating.
        const withPreferred = yield* resolveReusableProjectVibeThread({
          ...baseInput,
          preferredThreadId: steerThreadId,
          isBusy: vibeThreadHasActiveTurn,
        });
        assert.strictEqual(withPreferred.kind, "busy");
        assert.strictEqual(withPreferred.threadId, steerThreadId);
        assert.lengthOf(dispatched, 0);

        // Once the background task is past the staleness window, rotation proceeds normally.
        const staleAtMs =
          Date.parse("2026-12-15T10:04:00.000Z") + BACKGROUND_TASK_STALE_AFTER_MS + 1_000;
        yield* TestClock.setTime(staleAtMs);
        assert.isFalse(vibeThreadHasActiveTurn(shell, staleAtMs));

        const rotated = yield* resolveReusableProjectVibeThread({
          ...baseInput,
          preferredThreadId: steerThreadId,
          isBusy: vibeThreadHasActiveTurn,
        });
        assert.strictEqual(rotated.kind, "create");
        assert.strictEqual(
          rotated.threadId,
          ThreadId.make(`${VIBE_STEER_THREAD_ID_PREFIX}${projectId}:e1`),
        );
        assert.deepStrictEqual(
          dispatched.map((cmd) => [cmd.type, "threadId" in cmd ? cmd.threadId : null]),
          [["thread.archive", steerThreadId]],
        );
        assert.isTrue(
          dispatched[0]?.commandId.startsWith(`server:vibe-rotate-steer:${steerThreadId}:`) ??
            false,
        );
      }),
  );

  it.effect(
    "revives an archived Auto-route epoch cleanly when reviveArchived is enabled and idle",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-15T10:05:00.000Z"));
        const intakeThreadId = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}${projectId}`);
        let archivedAt: string | null = IsoDateTime.make("2026-12-15T10:01:00.000Z");
        const dispatched: Array<OrchestrationCommand> = [];

        const resolution = yield* resolveReusableProjectVibeThread({
          prefix: VIBE_INTAKE_THREAD_ID_PREFIX,
          projectId,
          maxTurns: 40,
          fallbackSuffix: "fallback",
          rotateCommandPrefix: "vibe-rotate-intake",
          reviveArchived: true,
          projections: {
            getThreadShellById: (id) =>
              Effect.succeed(
                id === intakeThreadId && archivedAt === null
                  ? Option.some(
                      makeShell(intakeThreadId, {
                        archivedAt: null,
                        session: {
                          threadId: intakeThreadId,
                          status: "stopped",
                          providerName: "claudeAgent",
                          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                          runtimeMode: "full-access",
                          activeTurnId: null,
                          lastError: null,
                          updatedAt: DateTime.formatIso(
                            DateTime.makeUnsafe(Date.parse("2026-12-15T10:01:00.000Z")),
                          ),
                        },
                      }),
                    )
                  : Option.none(),
              ),
          },
          store: {
            getThreadState: (id) =>
              Effect.succeed(
                id === intakeThreadId
                  ? archivedAt === null
                    ? ("active" as const)
                    : ("archived" as const)
                  : ("absent" as const),
              ),
            countThreadUserTurns: () => Effect.succeed(5),
          },
          engine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                if (command.type === "thread.unarchive" && command.threadId === intakeThreadId) {
                  archivedAt = null;
                }
                return { sequence: dispatched.length };
              }),
          },
          isBusy: vibeThreadHasActiveTurn,
        });

        assert.strictEqual(resolution.kind, "reuse");
        assert.strictEqual(resolution.threadId, intakeThreadId);
        assert.deepStrictEqual(
          dispatched.map((cmd) => [cmd.type, "threadId" in cmd ? cmd.threadId : null]),
          [["thread.unarchive", intakeThreadId]],
        );
      }),
  );
});
