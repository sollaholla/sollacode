import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VibeInvalidRequestError,
  VibeItemId,
  type VibeItem,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeBoards, type VibeBoardsShape } from "../../../vibe/VibeBoards.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  handleVibeBoard,
  handleVibeReportProgress,
  handleVibeSubmitReview,
  handleVibeSubmitWork,
} from "./handlers.ts";

const threadId = ThreadId.make("vibe-item:item-1:abcd");

interface Calls {
  readonly progress: Array<{ readonly threadId: string; readonly text: string }>;
  readonly submitted: Array<{ readonly threadId: string; readonly summary: string }>;
  wakes: number;
}

const run = <A, E>(
  effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext | VibeBoards>,
  options: {
    readonly capabilities: ReadonlyArray<McpInvocationContext.McpCapability>;
    readonly calls: Calls;
    readonly reviewError?: VibeInvalidRequestError;
  },
) =>
  effect.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId,
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set(options.capabilities),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          wake: Effect.sync(() => {
            options.calls.wakes += 1;
          }),
          reportProgress: (input) =>
            Effect.sync(() => {
              options.calls.progress.push(input);
            }),
          submitWork: (input) =>
            Effect.sync(() => {
              options.calls.submitted.push(input);
            }),
          submitReview: () =>
            options.reviewError ? Effect.fail(options.reviewError) : Effect.void,
        }),
      ),
    ),
  );

const newCalls = (): Calls => ({ progress: [], submitted: [], wakes: 0 });

it.effect("acts as the calling chat and wakes the loop on a hand-in", () =>
  Effect.gen(function* () {
    const calls = newCalls();
    yield* run(handleVibeReportProgress({ note: "Wrote the page." }), {
      capabilities: ["vibe"],
      calls,
    });
    const result = yield* run(handleVibeSubmitWork({ summary: "Done and tested." }), {
      capabilities: ["vibe"],
      calls,
    });
    assert.deepStrictEqual(calls.progress, [{ threadId, text: "Wrote the page." }]);
    assert.deepStrictEqual(calls.submitted, [{ threadId, summary: "Done and tested." }]);
    assert.strictEqual(calls.wakes, 1);
    assert.strictEqual(result.status, "recorded");
  }),
);

it.effect("refuses chats that are not running a Vibe item", () =>
  Effect.gen(function* () {
    const calls = newCalls();
    const error = yield* run(handleVibeSubmitWork({ summary: "Sneaky." }), {
      capabilities: ["collaboration", "history"],
      calls,
    }).pipe(Effect.flip);
    assert.strictEqual(error._tag, "VibeToolError");
    assert.strictEqual(calls.submitted.length, 0);
  }),
);

it.effect("passes the board's refusal back to the agent in plain words", () =>
  Effect.gen(function* () {
    const error = yield* run(
      handleVibeSubmitReview({
        grades: [{ discipline: "Programming", grade: "A", findings: "" }],
        summary: "Good.",
      }),
      {
        capabilities: ["vibe"],
        calls: newCalls(),
        reviewError: new VibeInvalidRequestError({
          detail: "Grades for this review were already submitted; a review is submitted once.",
        }),
      },
    ).pipe(Effect.flip);
    assert.strictEqual(error._tag, "VibeToolError");
    assert.include(error.message, "already submitted");
  }),
);

it.effect("vibe_board resolves the calling thread's project and queues work items", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-acme");
    const created: Array<{ projectId: string; title: string; description: string }> = [];
    const fakeItem: VibeItem = {
      itemId: VibeItemId.make("item-99"),
      projectId,
      title: "Migrate ongoing tasks",
      description: "Continue work on the board.",
      status: "queued",
      position: 0,
      workerThreadId: null,
      advisorThreadId: null,
      workspaceKind: null,
      branch: null,
      baseBranch: null,
      worktreePath: null,
      reviewRound: 0,
      reviewRoundLimit: 6,
      submittedSummary: null,
      attention: null,
      mergedCommit: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      startedAt: null,
      completedAt: null,
    };

    const result = yield* handleVibeBoard({
      action: "create_item",
      title: "Migrate ongoing tasks",
      description: "Continue work on the board.",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            threadId: ThreadId.make("regular-chat-1"),
            providerSessionId: "session-test",
            providerInstanceId: ProviderInstanceId.make("mock-provider"),
            capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "history"]),
            issuedAt: 1_700_000_000_000,
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
          }),
          Layer.mock(VibeBoards)({
            store: {} as VibeBoardsShape["store"],
            git: {} as VibeBoardsShape["git"],
            createItem: (input) =>
              Effect.sync(() => {
                created.push(input);
                return fakeItem;
              }),
          }),
        ),
      ),
    );

    assert.strictEqual(result.action, "create_item");
    assert.deepStrictEqual(created, [
      {
        projectId,
        title: "Migrate ongoing tasks",
        description: "Continue work on the board.",
      },
    ]);
    assert.strictEqual(result.item?.itemId, fakeItem.itemId);
  }),
);

it.effect("vibe_board refuses Vibe reviewer and advisor threads to keep them isolated", () =>
  Effect.gen(function* () {
    for (const blockedThreadId of [
      ThreadId.make("vibe-review:item-1:1"),
      ThreadId.make("vibe-advisor:item-1:start"),
    ]) {
      const error = yield* handleVibeBoard({ action: "list_boards" }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env-test"),
              threadId: blockedThreadId,
              providerSessionId: "session-test",
              providerInstanceId: ProviderInstanceId.make("mock-provider"),
              capabilities: new Set<McpInvocationContext.McpCapability>(["vibe", "collaboration"]),
              issuedAt: 1_700_000_000_000,
            }),
            Layer.mock(ProjectionSnapshotQuery)({}),
            Layer.mock(VibeBoards)({
              store: {} as VibeBoardsShape["store"],
              git: {} as VibeBoardsShape["git"],
            }),
          ),
        ),
        Effect.flip,
      );

      assert.strictEqual(error._tag, "VibeToolError");
      assert.include(error.message, "does not have access");
    }
  }),
);
