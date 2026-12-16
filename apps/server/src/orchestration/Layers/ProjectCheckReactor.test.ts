import {
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import { isProjectCheckMessageId } from "@t3tools/shared/projectCheck";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import {
  PROJECT_CHECK_FAILED_WORKLOG_SUMMARY,
  PROJECT_CHECK_MAX_ATTEMPTS,
  type ProjectCheckResult,
} from "../../provider/projectCheckHook.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import {
  SharedBackendPoolManager,
  type SharedBackendPoolManagerShape,
} from "../../provider/sharedBackend/SharedBackendPoolManager.ts";
import { makeProjectCheckReactor } from "./ProjectCheckReactor.ts";

const THREAD_ID = ThreadId.make("thread-check-1");
const PROJECT_ID = ProjectId.make("project-check-1");
const TURN_1 = TurnId.make("turn-1");
const TURN_2 = TurnId.make("turn-2");
const TURN_3 = TurnId.make("turn-3");

function makeThreadShell(
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Test chat",
    modelSelection: {
      provider: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId: TURN_1,
      state: "completed",
      requestedAt: "2026-11-20T00:00:00.000Z",
      startedAt: "2026-11-20T00:00:00.000Z",
      completedAt: "2026-11-20T00:00:05.000Z",
      assistantMessageId: null,
    },
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T00:00:05.000Z",
    archivedAt: null,
    isSideChat: false,
    session: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  } as unknown as OrchestrationThreadShell;
}

function makeProjectShell(withCheck = true): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Acme",
    workspaceRoot: "/Users/me/code/acme",
    defaultModelSelection: null,
    scripts: withCheck
      ? [
          {
            id: "check-1",
            name: "Typecheck",
            command: "pnpm typecheck",
            icon: "test",
            runOnWorktreeCreate: false,
            checkBeforeDone: true,
          },
        ]
      : [],
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T00:00:00.000Z",
  } as unknown as OrchestrationProjectShell;
}

function fileChangeEvent(provider: string, turnId: TurnId, eventId: string): ProviderRuntimeEvent {
  return {
    type: "item.completed",
    eventId: EventId.make(eventId),
    provider: ProviderDriverKind.make(provider),
    createdAt: "2026-11-20T00:00:02.000Z",
    threadId: THREAD_ID,
    turnId,
    itemId: RuntimeItemId.make(`item:${eventId}`),
    payload: {
      itemType: "file_change",
      status: "completed",
      title: "Edit file",
    },
  } as unknown as ProviderRuntimeEvent;
}

function turnCompletedEvent(
  provider: string,
  turnId: TurnId,
  eventId: string,
  state: "completed" | "failed" | "interrupted" = "completed",
): ProviderRuntimeEvent {
  return {
    type: "turn.completed",
    eventId: EventId.make(eventId),
    provider: ProviderDriverKind.make(provider),
    createdAt: "2026-11-20T00:00:05.000Z",
    threadId: THREAD_ID,
    turnId,
    payload: { state },
  } as unknown as ProviderRuntimeEvent;
}

/** The checkpoint diff of a turn, as the checkpoint reactor reports it. */
function turnDiffEvent(turnId: TurnId, changedPaths: ReadonlyArray<string>): OrchestrationEvent {
  return {
    type: "thread.turn-diff-completed",
    payload: {
      threadId: THREAD_ID,
      turnId,
      checkpointTurnCount: 1,
      checkpointRef: `refs/t3/checkpoints/${THREAD_ID}/turn/1`,
      status: "ready",
      files: changedPaths.map((path) => ({ path, kind: "modified", additions: 1, deletions: 0 })),
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00.000Z",
    },
  } as unknown as OrchestrationEvent;
}

const runScenario = (input: {
  readonly shell?: OrchestrationThreadShell;
  readonly project?: OrchestrationProjectShell;
  readonly checkResult: (attempt: number) => ProjectCheckResult;
  /** Threads the Shared Backend pool manager reports as pooled. */
  readonly pooledThreads?: ReadonlyArray<ThreadId>;
  readonly emit: (
    publish: (event: ProviderRuntimeEvent) => Effect.Effect<void>,
    setShell: (shell: OrchestrationThreadShell) => void,
    drain: Effect.Effect<void>,
    publishDomain: (event: OrchestrationEvent) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dispatched: OrchestrationCommand[] = [];
      let checkRuns = 0;
      let currentShell = input.shell ?? makeThreadShell();
      const project = input.project ?? makeProjectShell(true);

      const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const domainQueue = yield* Queue.unbounded<OrchestrationEvent>();
      const providerLayer = Layer.succeed(ProviderService, {
        streamEvents: Stream.fromQueue(queue),
      } as unknown as ProviderServiceShape);
      const engineLayer = Layer.succeed(OrchestrationEngineService, {
        streamDomainEvents: Stream.fromQueue(domainQueue),
        dispatch: (command: OrchestrationCommand) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: dispatched.length };
          }),
      } as unknown as OrchestrationEngineShape);
      const snapshotLayer = Layer.succeed(ProjectionSnapshotQuery, {
        getThreadShellById: () => Effect.succeed(Option.some(currentShell)),
        getProjectShellById: () => Effect.succeed(Option.some(project)),
      } as unknown as ProjectionSnapshotQueryShape);

      const poolManagerLayer = Layer.succeed(SharedBackendPoolManager, {
        hasThread: (threadId: ThreadId) =>
          Effect.succeed(input.pooledThreads?.includes(threadId) ?? false),
      } as unknown as SharedBackendPoolManagerShape);

      const reactor = yield* makeProjectCheckReactor({
        runCheck: async () => {
          checkRuns += 1;
          return input.checkResult(checkRuns);
        },
      }).pipe(
        Effect.provide(Layer.mergeAll(providerLayer, engineLayer, snapshotLayer, poolManagerLayer)),
      );

      const drainAll = Effect.gen(function* () {
        while ((yield* Queue.size(queue)) > 0 || (yield* Queue.size(domainQueue)) > 0) {
          yield* Effect.yieldNow;
        }
        yield* reactor.drain;
      });

      yield* reactor.start();
      yield* input.emit(
        (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
        (next) => {
          currentShell = next;
        },
        drainAll,
        (event) => Queue.offer(domainQueue, event).pipe(Effect.asVoid),
      );
      yield* drainAll;

      return { dispatched, checkRuns };
    }),
  );

describe("ProjectCheckReactor", () => {
  it.effect(
    "runs the project check for non-Claude providers after file edits and dispatches a follow-up turn on failure",
    () =>
      Effect.gen(function* () {
        const { dispatched, checkRuns } = yield* runScenario({
          checkResult: () => ({ exitCode: 1, output: "TS2322 type mismatch", timedOut: false }),
          emit: (publish, _setShell, drain) =>
            Effect.gen(function* () {
              yield* publish(fileChangeEvent("codex", TURN_1, "evt-1"));
              yield* publish(turnCompletedEvent("codex", TURN_1, "evt-2"));
              yield* drain;
            }),
        });

        expect(checkRuns).toBe(1);
        expect(dispatched).toHaveLength(2);
        expect(dispatched[0]).toMatchObject({
          type: "thread.activity.append",
          threadId: THREAD_ID,
          activity: {
            kind: "runtime.warning",
            summary: PROJECT_CHECK_FAILED_WORKLOG_SUMMARY,
          },
        });
        expect(dispatched[1]).toMatchObject({
          type: "thread.turn.start",
          threadId: THREAD_ID,
          message: {
            role: "user",
            inputOrigin: "agent-loop",
          },
        });
        const turnStart = dispatched[1];
        if (turnStart?.type === "thread.turn.start") {
          expect(isProjectCheckMessageId(turnStart.message.messageId)).toBe(true);
          expect(turnStart.message.text).toContain("TS2322 type mismatch");
          expect(turnStart.message.text).toContain("`pnpm typecheck`");
        }
      }),
  );

  it.effect("skips Claude sessions so Claude's native Stop hook is never double-run", () =>
    Effect.gen(function* () {
      const { dispatched, checkRuns } = yield* runScenario({
        checkResult: () => ({ exitCode: 1, output: "boom", timedOut: false }),
        emit: (publish) =>
          Effect.gen(function* () {
            yield* publish(fileChangeEvent("claudeAgent", TURN_1, "evt-1"));
            yield* publish(turnCompletedEvent("claudeAgent", TURN_1, "evt-2"));
          }),
      });

      expect(checkRuns).toBe(0);
      expect(dispatched).toHaveLength(0);
    }),
  );

  it.effect(
    "runs the check after a pooled Shared Backend turn only when its diff changed files, Claude included",
    () =>
      Effect.gen(function* () {
        // A pool session has no native Stop hook and reports no file changes,
        // so the turn's checkpoint diff decides, in either arrival order.
        for (const provider of ["claudeAgent", "codex"]) {
          const diffAfterTurn = yield* runScenario({
            pooledThreads: [THREAD_ID],
            checkResult: () => ({ exitCode: 1, output: "boom", timedOut: false }),
            emit: (publish, _setShell, drain, publishDomain) =>
              Effect.gen(function* () {
                yield* publish(turnCompletedEvent(provider, TURN_1, `evt-${provider}`));
                yield* drain;
                yield* publishDomain(turnDiffEvent(TURN_1, ["src/index.ts"]));
              }),
          });
          expect(diffAfterTurn.checkRuns).toBe(1);
          expect(
            diffAfterTurn.dispatched.some((command) => command.type === "thread.turn.start"),
          ).toBe(true);

          const diffBeforeTurn = yield* runScenario({
            pooledThreads: [THREAD_ID],
            checkResult: () => ({ exitCode: 1, output: "boom", timedOut: false }),
            emit: (publish, _setShell, drain, publishDomain) =>
              Effect.gen(function* () {
                yield* publishDomain(turnDiffEvent(TURN_1, ["src/index.ts"]));
                yield* drain;
                yield* publish(turnCompletedEvent(provider, TURN_1, `evt-${provider}`));
              }),
          });
          expect(diffBeforeTurn.checkRuns).toBe(1);
        }

        // A question-only pooled turn changes nothing, so no check and no fix-up turn.
        const unchanged = yield* runScenario({
          pooledThreads: [THREAD_ID],
          checkResult: () => ({ exitCode: 1, output: "boom", timedOut: false }),
          emit: (publish, _setShell, drain, publishDomain) =>
            Effect.gen(function* () {
              yield* publish(turnCompletedEvent("codex", TURN_1, "evt-1"));
              yield* drain;
              yield* publishDomain(turnDiffEvent(TURN_1, []));
            }),
        });
        expect(unchanged.checkRuns).toBe(0);
        expect(unchanged.dispatched).toHaveLength(0);

        const interrupted = yield* runScenario({
          pooledThreads: [THREAD_ID],
          checkResult: () => ({ exitCode: 1, output: "boom", timedOut: false }),
          emit: (publish, _setShell, drain, publishDomain) =>
            Effect.gen(function* () {
              yield* publish(turnCompletedEvent("claudeAgent", TURN_1, "evt-1", "interrupted"));
              yield* drain;
              yield* publishDomain(turnDiffEvent(TURN_1, ["src/index.ts"]));
            }),
        });
        expect(interrupted.checkRuns).toBe(0);
      }),
  );

  it.effect("does not run the check when a turn edited no files or is a side chat", () =>
    Effect.gen(function* () {
      const noEdit = yield* runScenario({
        checkResult: () => ({ exitCode: 1, output: "boom", timedOut: false }),
        emit: (publish) => publish(turnCompletedEvent("antigravity", TURN_1, "evt-1")),
      });
      expect(noEdit.checkRuns).toBe(0);
      expect(noEdit.dispatched).toHaveLength(0);

      const sideChat = yield* runScenario({
        shell: makeThreadShell({ isSideChat: true }),
        checkResult: () => ({ exitCode: 1, output: "boom", timedOut: false }),
        emit: (publish) =>
          Effect.gen(function* () {
            yield* publish(fileChangeEvent("antigravity", TURN_1, "evt-1"));
            yield* publish(turnCompletedEvent("antigravity", TURN_1, "evt-2"));
          }),
      });
      expect(sideChat.checkRuns).toBe(0);
      expect(sideChat.dispatched).toHaveLength(0);
    }),
  );

  it.effect("stops retrying after the attempt limit and logs a notice", () =>
    Effect.gen(function* () {
      const turns = [TURN_1, TURN_2, TURN_3];
      const { dispatched, checkRuns } = yield* runScenario({
        checkResult: () => ({ exitCode: 1, output: "still broken", timedOut: false }),
        emit: (publish, setShell, drain) =>
          Effect.gen(function* () {
            for (let index = 0; index < PROJECT_CHECK_MAX_ATTEMPTS; index += 1) {
              const turnId = turns[index]!;
              setShell(
                makeThreadShell({
                  latestTurn: {
                    turnId,
                    state: "completed",
                    requestedAt: "2026-11-20T00:00:00.000Z",
                    startedAt: "2026-11-20T00:00:00.000Z",
                    completedAt: "2026-11-20T00:00:05.000Z",
                    assistantMessageId: null,
                  },
                }),
              );
              yield* publish(fileChangeEvent("codex", turnId, `edit-${index}`));
              yield* publish(turnCompletedEvent("codex", turnId, `done-${index}`));
              yield* drain;
            }
          }),
      });

      expect(checkRuns).toBe(PROJECT_CHECK_MAX_ATTEMPTS);
      const turnStarts = dispatched.filter((command) => command.type === "thread.turn.start");
      expect(turnStarts).toHaveLength(PROJECT_CHECK_MAX_ATTEMPTS - 1);
      const last = dispatched.at(-1);
      expect(last).toMatchObject({
        type: "thread.activity.append",
        activity: {
          kind: "runtime.warning",
        },
      });
      if (last?.type === "thread.activity.append") {
        expect(last.activity.summary).toContain("still fails after");
      }
    }),
  );

  it.effect(
    "re-runs the check after a shell-only fix turn (no second file_change) and clears state on pass",
    () =>
      Effect.gen(function* () {
        const { dispatched, checkRuns } = yield* runScenario({
          checkResult: (attempt) =>
            attempt === 1
              ? { exitCode: 1, output: "missing dep", timedOut: false }
              : { exitCode: 0, output: "ok", timedOut: false },
          emit: (publish, setShell, drain) =>
            Effect.gen(function* () {
              yield* publish(fileChangeEvent("codex", TURN_1, "edit-1"));
              yield* publish(turnCompletedEvent("codex", TURN_1, "done-1"));
              yield* drain;

              // Follow-up turn fixes via shell command (no file_change event) and finishes.
              setShell(
                makeThreadShell({
                  latestTurn: {
                    turnId: TURN_2,
                    state: "completed",
                    requestedAt: "2026-11-20T00:00:05.000Z",
                    startedAt: "2026-11-20T00:00:05.000Z",
                    completedAt: "2026-11-20T00:00:10.000Z",
                    assistantMessageId: null,
                  },
                }),
              );
              yield* publish(turnCompletedEvent("codex", TURN_2, "done-2"));
              yield* drain;

              // A later unrelated non-editing turn must NOT re-run the check.
              setShell(
                makeThreadShell({
                  latestTurn: {
                    turnId: TURN_3,
                    state: "completed",
                    requestedAt: "2026-11-20T00:00:10.000Z",
                    startedAt: "2026-11-20T00:00:10.000Z",
                    completedAt: "2026-11-20T00:00:15.000Z",
                    assistantMessageId: null,
                  },
                }),
              );
              yield* publish(turnCompletedEvent("codex", TURN_3, "done-3"));
              yield* drain;
            }),
        });

        expect(checkRuns).toBe(2);
        const turnStarts = dispatched.filter((command) => command.type === "thread.turn.start");
        expect(turnStarts).toHaveLength(1);
      }),
  );
});
