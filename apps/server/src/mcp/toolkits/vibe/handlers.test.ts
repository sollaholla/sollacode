import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VibeInvalidRequestError,
  VibeItemId,
  type VibeMergeGroup,
  VibeMergeGroupId,
  VibeReviewId,
  type VibeItem,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { VibeBoards, type VibeBoardsShape } from "../../../vibe/VibeBoards.ts";
import type { VerificationConfigReport } from "../../../vibe/verification/check.ts";
import {
  type AdHocRunInput,
  VibeVerification,
} from "../../../vibe/verification/VibeVerification.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { noConnectedComputers } from "../consult/testing/noConnectedComputers.ts";
import {
  handleVibeBoard as handleBoardCall,
  handleVibeReportDeployEta,
  handleVibeReportProgress,
  handleVibeSubmitReleaseDecision,
  handleVibeSubmitReview,
  handleVibeSubmitWork,
  handleVibeVerification,
} from "./handlers.ts";
import {
  VibeBoardToolInput,
  VibeSubmitReleaseDecisionInput,
  VibeVerificationConfigReport,
} from "./types.ts";

const handleVibeBoard = (input: Parameters<typeof handleBoardCall>[0]) =>
  handleBoardCall(input).pipe(Effect.provide(noConnectedComputers));

const encodeResult = Schema.encodeEffect(Schema.UnknownFromJsonString);

const threadId = ThreadId.make("vibe-item:item-1:abcd");

interface Calls {
  readonly progress: Array<{ readonly threadId: string; readonly text: string }>;
  readonly submitted: Array<{
    readonly threadId: string;
    readonly summary: string;
    readonly waitSeconds?: number;
  }>;
  wakes: number;
}

const run = <A, E>(
  effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext | VibeBoards>,
  options: {
    readonly capabilities: ReadonlyArray<McpInvocationContext.McpCapability>;
    readonly calls: Calls;
    readonly reviewError?: VibeInvalidRequestError;
    /** What Solla's typecheck at hand-in came to. */
    readonly typecheck?: string;
    readonly toolCallLimitMs?: number;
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
          ...(options.toolCallLimitMs ? { toolCallLimitMs: options.toolCallLimitMs } : {}),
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
              return options.typecheck ?? null;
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
    assert.deepStrictEqual(calls.submitted, [
      { threadId, summary: "Done and tested.", waitSeconds: 40 },
    ]);
    assert.strictEqual(calls.wakes, 1);
    assert.strictEqual(result.status, "recorded");
    assert.strictEqual(
      result.detail,
      "Handed in. An independent reviewer grades it next; end your turn with AGENT_STOP.",
    );
    const checked = yield* run(handleVibeSubmitWork({ summary: "Again.", waitSeconds: 0 }), {
      capabilities: ["vibe"],
      calls,
      typecheck: "Solla typechecked packages/a: no errors.",
    });
    assert.strictEqual(calls.submitted[1]?.waitSeconds, 0);
    assert.include(checked.detail, "Handed in. Solla typechecked packages/a: no errors. An");
  }),
);

it.effect("shortens a hand-in's wait to fit a client whose limit is fixed", () =>
  Effect.gen(function* () {
    const calls = newCalls();
    for (const toolCallLimitMs of [60_000, 240_000])
      yield* run(handleVibeSubmitWork({ summary: "Done.", waitSeconds: 240 }), {
        capabilities: ["vibe"],
        calls,
        toolCallLimitMs,
      });
    assert.deepStrictEqual(
      calls.submitted.map(({ waitSeconds }) => waitSeconds),
      [40, 220],
    );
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
      releaseThreadId: null,
      releaseDecision: null,
      releaseSummary: null,
      releaseVersion: null,
      mergePriority: false,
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
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.succeed([]),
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

it.effect(
  "vibe_board allows read-only inspection on Vibe reviewer, advisor, release, and deploy threads while blocking board and release mutations",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const itemId = VibeItemId.make("item-1");
      const sampleItem: VibeItem = {
        itemId,
        projectId,
        title: "Sample item",
        description: "",
        status: "reviewing",
        position: 0,
        workerThreadId: null,
        advisorThreadId: null,
        workspaceKind: null,
        branch: null,
        baseBranch: null,
        worktreePath: null,
        reviewRound: 1,
        reviewRoundLimit: 6,
        submittedSummary: "The builder claims success",
        attention: null,
        mergedCommit: null,
        releaseThreadId: null,
        releaseDecision: null,
        releaseSummary: null,
        releaseVersion: null,
        mergePriority: false,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
        startedAt: null,
        completedAt: null,
      };

      for (const roleThreadId of [
        ThreadId.make("vibe-review:item-1:1"),
        ThreadId.make("vibe-advisor:item-1:start"),
        ThreadId.make("vibe-release:item-1:abcd"),
        ThreadId.make("vibe-deploy:rel-1:abcd"),
      ]) {
        const layer = Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            threadId: roleThreadId,
            providerSessionId: "session-test",
            providerInstanceId: ProviderInstanceId.make("mock-provider"),
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "collaboration",
              "history",
              "artifacts",
              "preview",
              "terminals",
              ...(roleThreadId.startsWith("vibe-advisor:") ? [] : (["vibe"] as const)),
            ]),
            issuedAt: 1_700_000_000_000,
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
          }),
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
          Layer.mock(VibeBoards)({
            store: {} as VibeBoardsShape["store"],
            git: {} as VibeBoardsShape["git"],
            overview: Effect.succeed({ boards: [] } as never),
            snapshot: () =>
              Effect.succeed({
                board: {
                  projectId,
                  status: "running",
                  releaseApproval: "auto",
                  allowedTags: null,
                },
                items: [sampleItem],
                notes: [{ itemId, kind: "progress", text: "The builder claims success" }],
              } as never),
            itemDetail: () =>
              Effect.succeed({
                item: sampleItem,
                notes: [{ itemId, kind: "progress", text: "The builder claims success" }],
                reviews: [],
              } as never),
            releasePreview: () =>
              Effect.succeed({
                stagedItems: [],
                shippingItems: [],
                targetBranch: "main",
                releaseApproval: "auto",
              } as never),
            releaseHistory: () =>
              Effect.succeed({
                entries: [],
                nextBefore: null,
              } as never),
          }),
        );

        const listed = yield* handleVibeBoard({ action: "list_boards" }).pipe(
          Effect.provide(layer),
        );
        assert.strictEqual(listed.action, "list_boards");

        const board = yield* handleVibeBoard({ action: "get_board" }).pipe(Effect.provide(layer));
        assert.strictEqual(board.action, "get_board");

        const detail = yield* handleVibeBoard({ action: "get_item_detail", itemId }).pipe(
          Effect.provide(layer),
        );
        assert.strictEqual(detail.itemDetail?.item.itemId, itemId);
        const hidden = roleThreadId.startsWith("vibe-review:");
        // The board list carries no summaries or notes, whoever reads it.
        assert.notInclude(yield* encodeResult(board), "The builder claims success");
        assert.strictEqual(
          (yield* encodeResult(detail)).includes("The builder claims success"),
          !hidden,
        );

        const usage = yield* handleVibeBoard({ action: "provider_usage" }).pipe(
          Effect.provide(layer),
        );
        assert.strictEqual(usage.action, "provider_usage");

        const preview = yield* handleVibeBoard({ action: "preview_release" }).pipe(
          Effect.provide(layer),
        );
        assert.strictEqual(preview.action, "preview_release");

        const history = yield* handleVibeBoard({ action: "release_history" }).pipe(
          Effect.provide(layer),
        );
        assert.strictEqual(history.action, "release_history");

        for (const blockedAction of [
          { action: "update_board" as const, status: "paused" as const },
          { action: "create_item" as const, title: "New item" },
          { action: "delete_item" as const, itemId },
          { action: "accept_item" as const, itemId },
          {
            action: "attest_criterion" as const,
            itemId,
            attestCriterion: "C1",
            attestNote: "Self-attested",
          },
          { action: "ship_release" as const },
          { action: "set_merge_after" as const, itemId, mergeUntilReleased: true },
          { action: "lift_merge_after" as const, itemId },
          {
            action: "set_contained_in" as const,
            itemId,
            containedInItemId: VibeItemId.make("item-9"),
          },
          { action: "clear_contained_in" as const, itemId },
          {
            action: "set_merge_group" as const,
            itemId,
            mergeWithItemIds: [VibeItemId.make("item-2")],
          },
          { action: "clear_merge_group" as const, itemId },
          {
            action: "merge_anyway" as const,
            itemId,
            expectedHoldSetAt: "2026-12-10T00:00:00.000Z",
          },
          { action: "deploy_release" as const },
          { action: "clear_done" as const },
          { action: "cleanup_storage" as const },
          { action: "check_verification_config" as const },
        ]) {
          const error = yield* handleVibeBoard(blockedAction).pipe(
            Effect.provide(layer),
            Effect.flip,
          );
          assert.strictEqual(error._tag, "VibeToolError");
          assert.include(error.message, "read-only access to vibe_board");
        }
      }
    }),
);

it.effect(
  "vibe_board allows the assigned worker to control durable verification jobs while blocking board workflow management",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const workerThreadId = ThreadId.make("vibe-item:item-1:abcd");
      const received: unknown[] = [];
      const baseLayer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: workerThreadId,
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["vibe", "collaboration"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          workerDurableJobs: (thread, request) => {
            assert.strictEqual(thread, workerThreadId);
            received.push(request);
            return Effect.succeed({ enabled: true, requests: [], jobs: [] });
          },
          createItem: (input) =>
            Effect.succeed({
              itemId: VibeItemId.make("item-bug"),
              projectId: input.projectId,
              title: input.title,
              description: input.description,
              status: "queued",
              position: 1,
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
              releaseThreadId: null,
              releaseDecision: null,
              releaseSummary: null,
              releaseVersion: null,
              mergePriority: false,
              createdAt: "2026-12-10T00:00:00.000Z",
              updatedAt: "2026-12-10T00:00:00.000Z",
              startedAt: null,
              completedAt: null,
            }),
        }),
      );

      const controlled = yield* handleVibeBoard({
        action: "durable_jobs",
        itemId: VibeItemId.make("unrelated"),
        durableJobs: { action: "pause", jobId: "test" },
      }).pipe(Effect.provide(baseLayer));
      assert.strictEqual(controlled.durableJobs?.enabled, true);
      // The builder may ask a person to launch an exact command, never launch it.
      yield* handleVibeBoard({
        action: "durable_jobs",
        durableJobs: { action: "request", jobId: "suite", argv: ["/usr/bin/make", "test"] },
      }).pipe(Effect.provide(baseLayer));
      assert.deepStrictEqual(received, [
        { action: "pause", jobId: "test" },
        { action: "request", jobId: "suite", argv: ["/usr/bin/make", "test"] },
      ]);

      // Filing a separate follow-up bug is allowed.
      const created = yield* handleVibeBoard({
        action: "create_item",
        title: "Follow-up bug found during work",
        description: "Repro details",
      }).pipe(Effect.provide(baseLayer));
      assert.strictEqual(created.action, "create_item");

      // Self-approving, shipping releases, or changing board settings is blocked.
      for (const blockedAction of [
        { action: "accept_item" as const, itemId: VibeItemId.make("item-1") },
        {
          action: "attest_criterion" as const,
          itemId: VibeItemId.make("item-1"),
          attestCriterion: "C2",
          attestNote: "Ran it on my machine; it works.",
        },
        { action: "ship_release" as const },
        {
          action: "set_merge_after" as const,
          itemId: VibeItemId.make("item-2"),
          mergeUntilReleased: true,
        },
        { action: "lift_merge_after" as const, itemId: VibeItemId.make("item-2") },
        {
          action: "set_contained_in" as const,
          itemId: VibeItemId.make("item-1"),
          containedInItemId: VibeItemId.make("item-2"),
        },
        { action: "clear_contained_in" as const, itemId: VibeItemId.make("item-1") },
        {
          action: "set_merge_group" as const,
          itemId: VibeItemId.make("item-1"),
          mergeWithItemIds: [VibeItemId.make("item-2")],
        },
        { action: "clear_merge_group" as const, itemId: VibeItemId.make("item-2") },
        {
          action: "merge_anyway" as const,
          itemId: VibeItemId.make("item-2"),
          expectedHoldSetAt: "2026-12-10T00:00:00.000Z",
        },
        { action: "update_board" as const, releaseApproval: "auto" as const },
        { action: "delete_item" as const, itemId: VibeItemId.make("item-1") },
        { action: "check_verification_config" as const },
      ]) {
        const error = yield* handleVibeBoard(blockedAction).pipe(
          Effect.provide(baseLayer),
          Effect.flip,
        );
        assert.strictEqual(error._tag, "VibeToolError");
        assert.include(error.message, "Vibe worker chats cannot manage");
      }
    }),
);

const encodeConfigReport = Schema.encodeEffect(VibeVerificationConfigReport);

it.effect("vibe_board check_verification_config returns the owner's settings report", () =>
  Effect.gen(function* () {
    const report = {
      file: "invalid" as const,
      reason: "projects[0].commands[0].timeoutSeconds: expected a number",
      host: { name: "host", status: "problem" as const, detail: "not Windows" },
      projects: [],
      problems: 1,
    };
    const result = yield* checkRunnerSettings(report);
    assert.strictEqual(result.action, "check_verification_config");
    assert.include(result.detail, "projects[0].commands[0].timeoutSeconds");
    assert.deepStrictEqual(result.verificationConfig, report);

    const partial = {
      file: "ok" as const,
      host: { name: "host", status: "ok" as const, detail: "Windows" },
      projects: [],
      problems: 0,
      notChecked: Array.from({ length: 7 }, (_, index) => `/work/acme: step ${index}`),
    };
    const { detail, verificationConfig } = yield* checkRunnerSettings(partial);
    assert.include(detail, "Not checked: /work/acme: step 0;");
    assert.include(detail, "and 2 more");
    assert.deepStrictEqual(yield* encodeConfigReport(verificationConfig!), partial);
  }),
);

const checkRunnerSettings = (report: VerificationConfigReport) =>
  handleVibeBoard({ action: "check_verification_config" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: ThreadId.make("regular-chat-1"),
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({}),
        Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
        }),
        Layer.mock(VibeVerification)({ check: Effect.succeed(report) }),
      ),
    ),
  );

it.effect(
  "vibe_board lets external agents check provider_usage, configure role models, and ship manual releases",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const updates: Array<unknown> = [];
      const shipped: Array<unknown> = [];
      const deployRequests: Array<unknown> = [];
      const fakeProvider = {
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: "antigravity",
        displayName: "Antigravity",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-10T00:00:00.000Z",
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            isDefault: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
          {
            slug: "gemini-4-neon-xhigh",
            name: "Gemini 4 Neon (XHigh)",
            isCustom: false,
            capabilities: null,
          },
        ],
      };

      const layer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: ThreadId.make("agent-manager-1"),
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "history"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([fakeProvider as never]),
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          snapshot: () =>
            Effect.succeed({
              board: {
                projectId,
                status: "running" as const,
                maxConcurrentAgents: 2,
                targetGrade: "A" as const,
                maxReviewRounds: 6,
                modelSelection: null,
                advisorModelSelection: null,
                reviewerModelSelection: null,
                releaseModelSelection: null,
                releaseApproval: "auto" as const,
                targetBranch: null,
                autoReleaseReview: true,
                deployQueuePolicy: "every" as const,
                autoDeploySettleMinutes: 0,
                preInstallDrainMinutes: 0,
                deployMode: "manual" as const,
                deployWorkflowFiles: [],
                deployPrompt: null,
                deployModelSelection: null,
                autoDequeue: true,
                reuseChats: true,
                fastMode: false,
                fastRelease: false,
                fastDeploy: false,
                tagStyles: {},
                createdAt: "2026-12-10T00:00:00.000Z",
                updatedAt: "2026-12-10T00:00:00.000Z",
              },
              items: [],
              notes: [],
              reviews: [],
              recentReleases: [],
              usesWorktrees: true,
              baseBranch: "main",
              availableBranches: ["main"],
            }),
          ensureBoard: () =>
            Effect.succeed({
              projectId,
              status: "running",
              maxConcurrentAgents: 2,
              targetGrade: "A",
              maxReviewRounds: 6,
              modelSelection: null,
              advisorModelSelection: null,
              reviewerModelSelection: null,
              releaseModelSelection: null,
              releaseApproval: "auto",
              targetBranch: null,
              autoReleaseReview: true,
              deployQueuePolicy: "every" as const,
              autoDeploySettleMinutes: 0,
              preInstallDrainMinutes: 0,
              deployMode: "manual",
              deployWorkflowFiles: [],
              deployPrompt: null,
              deployModelSelection: null,
              autoDequeue: true,
              reuseChats: true,
              fastMode: false,
              fastRelease: false,
              fastDeploy: false,
              tagStyles: {},
              createdAt: "2026-12-10T00:00:00.000Z",
              updatedAt: "2026-12-10T00:00:00.000Z",
            }),
          updateBoard: (input) =>
            Effect.sync(() => {
              updates.push(input);
              return {
                board: {
                  projectId,
                  status: "running" as const,
                  maxConcurrentAgents: 2,
                  targetGrade: "A" as const,
                  maxReviewRounds: 6,
                  modelSelection: input.modelSelection ?? null,
                  advisorModelSelection: input.advisorModelSelection ?? null,
                  reviewerModelSelection: input.reviewerModelSelection ?? null,
                  releaseModelSelection: input.releaseModelSelection ?? null,
                  releaseApproval: input.releaseApproval ?? "auto",
                  targetBranch: input.targetBranch ?? null,
                  gitRepoPath: input.gitRepoPath ?? null,
                  autoReleaseReview: input.autoReleaseReview ?? true,
                  deployQueuePolicy: input.deployQueuePolicy ?? "every",
                  autoDeploySettleMinutes: input.autoDeploySettleMinutes ?? 0,
                  preInstallDrainMinutes: input.preInstallDrainMinutes ?? 0,
                  deployAlsoInstallsOn: (input.deployAlsoInstallsOn ?? []).map((environmentId) => ({
                    environmentId,
                    label: "Studio PC",
                  })),
                  deployMode: input.deployMode ?? "manual",
                  deployWorkflowFiles: input.deployWorkflowFiles ?? [],
                  deployPrompt: input.deployPrompt ?? null,
                  deployModelSelection: input.deployModelSelection ?? null,
                  autoDequeue: input.autoDequeue ?? true,
                  autoDequeueResumesAt: input.autoDequeueResumesAt ?? null,
                  reuseChats: input.reuseChats ?? true,
                  fastMode: input.fastMode ?? false,
                  fastRelease: input.fastRelease ?? false,
                  fastDeploy: input.fastDeploy ?? false,
                  tagStyles: {},
                  createdAt: "2026-12-10T00:00:00.000Z",
                  updatedAt: "2026-12-10T00:00:00.000Z",
                },
                items: [],
                notes: [],
                reviews: [],
                recentReleases: [],
                usesWorktrees: true,
                baseBranch: "main",
                availableBranches: ["main"],
              };
            }),
          shipRelease: (input) =>
            Effect.sync(() => {
              shipped.push(input);
              return {
                releaseId: "rel-1" as never,
                shippedCount: 1,
              };
            }),
          deployRelease: (input) =>
            "releaseId" in input && input.releaseId === ("rel-superseded" as never)
              ? Effect.fail(
                  new VibeInvalidRequestError({
                    detail:
                      "Cannot deploy a release older than the latest deployed release (v1.0.2).",
                  }),
                )
              : Effect.sync(() => {
                  deployRequests.push(input);
                  return {
                    releaseId:
                      "releaseId" in input ? input.releaseId : ("workspace-deploy" as never),
                    projectId,
                    workspaceRoot: "workspaceRoot" in input ? input.workspaceRoot : null,
                    baseBranch: "main",
                    releaseVersion: "v1.0.0" as never,
                    status: "shipped" as const,
                    autoApproved: false,
                    itemIds: [],
                    itemTitles: [],
                    landedCommits: [],
                    createdAt: "2026-12-10T00:00:00.000Z",
                    shippedAt: "2026-12-10T00:05:00.000Z",
                    deployStatus: "queued" as const,
                    deployThreadId: null,
                    deploySummary: null,
                    deployError: null,
                    deployStartedAt: null,
                    deployCompletedAt: null,
                    deployFailureAcknowledgedAt: null,
                    supersededByDeploy: false,
                  };
                }),
          releaseHistory: (input) => {
            assert.strictEqual(input.projectId, projectId);
            assert.strictEqual(input.failuresOnly, true);
            return Effect.succeed({ releases: [], next: null });
          },
          acknowledgeDeployFailure: (input) =>
            input.projectId !== projectId
              ? Effect.fail(
                  new VibeInvalidRequestError({ detail: "Release belongs to another board." }),
                )
              : Effect.succeed({
                  releaseId: input.releaseId,
                  projectId,
                  baseBranch: "main",
                  releaseVersion: "v1.0.0" as never,
                  status: "shipped" as const,
                  autoApproved: false,
                  itemIds: [],
                  itemTitles: [],
                  landedCommits: [],
                  createdAt: "2026-12-10T00:00:00.000Z",
                  shippedAt: "2026-12-10T00:05:00.000Z",
                  deployStatus: "failed" as const,
                  deployThreadId: input.deployThreadId,
                  deploySummary: null,
                  deployError: null,
                  deployStartedAt: null,
                  deployCompletedAt: input.deployCompletedAt,
                  deployFailureAcknowledgedAt: "2026-12-10T00:10:00.000Z",
                }),
        }),
      );

      const loaded = yield* handleVibeBoard({ action: "get_board" }).pipe(Effect.provide(layer));
      assert.strictEqual(loaded.action, "get_board");
      assert.strictEqual(loaded.board?.board.releaseApproval, "auto");
      assert.include(loaded.detail, "releaseApproval=auto");

      const usage = yield* handleVibeBoard({ action: "provider_usage" }).pipe(
        Effect.provide(layer),
      );
      assert.strictEqual(usage.action, "provider_usage");
      assert.strictEqual(usage.providers?.length, 1);

      // Omitting releaseApproval preserves the default "auto" mode in update_board responses.
      const updatedDefault = yield* handleVibeBoard({
        action: "update_board",
        maxConcurrentAgents: 2,
      }).pipe(Effect.provide(layer));
      assert.strictEqual(updatedDefault.action, "update_board");
      assert.strictEqual(updatedDefault.board?.board.releaseApproval, "auto");
      assert.include(updatedDefault.detail, "releaseApproval=auto");
      assert.notInclude(updatedDefault.detail, "maxReviewRounds");

      const updated = yield* handleVibeBoard({
        action: "update_board",
        releaseApproval: "manual",
        gitRepoPath: "./app",
        deployMode: "auto",
        deployQueuePolicy: "newest",
        autoDeploySettleMinutes: 0,
        autoDequeue: false,
        autoDequeueResumesAt: "2026-12-11T09:00:00.000Z",
        preInstallDrainMinutes: 45,
        deployAlsoInstallsOn: [EnvironmentId.make("env-studio")],
        deployWorkflowFiles: [".github/workflows/deploy.yml" as never],
        deployPrompt: "Verify health check.",
        builderModel: { instanceId: "antigravity", model: "gemini-4-neon", effort: "medium" },
        advisorModel: { instanceId: "antigravity", model: "gemini-4-neon-xhigh" },
        reviewerModel: { instanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
        deployModel: { instanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
      }).pipe(Effect.provide(layer));
      assert.strictEqual(updated.action, "update_board");
      assert.include(updated.detail, "releaseApproval=manual");
      assert.strictEqual(updated.board?.board.gitRepoPath, "./app");
      assert.strictEqual(updated.board?.board.deployQueuePolicy, "newest");
      assert.strictEqual(updated.board?.board.autoDeploySettleMinutes, 0);
      assert.include(updated.detail, "deployQueuePolicy=newest");
      assert.strictEqual(updated.board?.board.preInstallDrainMinutes, 45);
      assert.include(updated.detail, "preInstallDrainMinutes=45");
      assert.include(updated.detail, "deployAlsoInstallsOn=[Studio PC]");
      assert.deepInclude(updates[1] as object, { deployAlsoInstallsOn: ["env-studio"] });
      assert.notProperty(updates[0], "deployAlsoInstallsOn");
      assert.include(updates[1] as object, { gitRepoPath: "./app" });
      assert.include(updates[1] as object, { autoDequeueResumesAt: "2026-12-11T09:00:00.000Z" });
      assert.include(updated.detail, "autoDequeue=off until 2026-12-11T09:00:00.000Z");
      // A missing time leaves the saved one alone; null has to reach the board to clear it.
      assert.notProperty(updates[0], "autoDequeueResumesAt");
      const cleared = yield* handleVibeBoard({
        action: "update_board",
        autoDequeueResumesAt: null,
        gitRepoPath: null,
        expectedGitRepoPath: "/workspace/app",
      }).pipe(Effect.provide(layer));
      assert.strictEqual(cleared.board?.board.gitRepoPath, null);
      assert.include(updates[2] as object, {
        autoDequeueResumesAt: null,
        gitRepoPath: null,
        expectedGitRepoPath: "/workspace/app",
      });
      assert.deepStrictEqual((updates[1] as { modelSelection?: unknown }).modelSelection, {
        instanceId: "antigravity",
        model: "gemini-4-neon",
        options: [{ id: "effort", value: "medium" }],
      });
      assert.include(updates[1], { deployQueuePolicy: "newest", autoDeploySettleMinutes: 0 });
      assert.strictEqual((updates[1] as { deployMode?: unknown }).deployMode, "auto");
      assert.deepStrictEqual(
        (updates[1] as { deployModelSelection?: unknown }).deployModelSelection,
        {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "high" }],
        },
      );

      const release = yield* handleVibeBoard({
        action: "ship_release",
        expectedRepositoryRoot: "/workspace/repository",
      }).pipe(Effect.provide(layer));
      assert.strictEqual(release.action, "ship_release");
      assert.strictEqual(shipped.length, 1);
      assert.include(shipped[0] as object, { repositoryRoot: "/workspace/repository" });

      const deployed = yield* handleVibeBoard({
        action: "deploy_release",
        releaseId: "rel-1" as never,
      }).pipe(Effect.provide(layer));
      assert.strictEqual(deployed.action, "deploy_release");
      assert.strictEqual(deployed.release?.deployStatus, "queued");
      const standalone = yield* handleVibeBoard({
        action: "deploy_release",
        expectedWorkspaceRoot: "/workspace/deploy",
      }).pipe(Effect.provide(layer));
      assert.strictEqual(standalone.release?.releaseId, "workspace-deploy");
      assert.strictEqual(standalone.release?.workspaceRoot, "/workspace/deploy");
      const canceled = yield* handleVibeBoard({
        action: "deploy_release",
        releaseId: "rel-1" as never,
        cancelPending: true,
      }).pipe(Effect.provide(layer));
      assert.include(canceled.detail, "Canceled pending automatic deploy");
      assert.deepEqual(deployRequests[2], { releaseId: "rel-1", cancelPending: true });

      const supersededErr = yield* Effect.flip(
        handleVibeBoard({
          action: "deploy_release",
          releaseId: "rel-superseded" as never,
        }).pipe(Effect.provide(layer)),
      );
      assert.include(supersededErr.detail, "older than the latest deployed release");

      const history = yield* handleVibeBoard({
        action: "release_history",
        failuresOnly: true,
      }).pipe(Effect.provide(layer));
      assert.deepStrictEqual(history.releaseHistory, { releases: [], next: null });
      const mismatch = yield* Effect.flip(
        handleVibeBoard({
          action: "acknowledge_deploy_failure",
          projectId: ProjectId.make("different-project"),
          releaseId: "rel-1" as never,
          deployCompletedAt: null,
        }).pipe(Effect.provide(layer)),
      );
      assert.strictEqual(mismatch.detail, "Release belongs to another board.");

      const acknowledged = yield* handleVibeBoard({
        action: "acknowledge_deploy_failure",
        releaseId: "rel-1" as never,
        deployCompletedAt: "2026-12-10T00:09:00.000Z",
        deployThreadId: ThreadId.make("vibe-deploy:rel-1:attempt"),
      }).pipe(Effect.provide(layer));
      assert.strictEqual(acknowledged.release?.deployStatus, "failed");
      assert.strictEqual(acknowledged.release?.deployCompletedAt, "2026-12-10T00:09:00.000Z");
      assert.strictEqual(acknowledged.release?.deployThreadId, "vibe-deploy:rel-1:attempt");
      assert.strictEqual(
        acknowledged.release?.deployFailureAcknowledgedAt,
        "2026-12-10T00:10:00.000Z",
      );
    }),
);

it.effect(
  "vibe_board enforces curated allowed tags on create_item, update_item, and rename_tag and surfaces allowedTags on get_board",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const itemId = VibeItemId.make("item-1");
      const calls: Array<{
        readonly op: string;
        readonly enforceAllowedTags: boolean | undefined;
        readonly payload: unknown;
      }> = [];
      const baseItem: VibeItem = {
        itemId,
        projectId,
        title: "Polish filter bar",
        description: "",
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
        releaseThreadId: null,
        releaseDecision: null,
        releaseSummary: null,
        releaseVersion: null,
        mergePriority: false,
        tags: ["ui"],
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
        startedAt: null,
        completedAt: null,
      };
      const baseBoard = {
        projectId,
        status: "running" as const,
        maxConcurrentAgents: 1,
        targetGrade: "A" as const,
        maxReviewRounds: 6,
        modelSelection: null,
        advisorModelSelection: null,
        reviewerModelSelection: null,
        releaseModelSelection: null,
        releaseApproval: "auto" as const,
        targetBranch: null,
        autoReleaseReview: true,
        deployQueuePolicy: "every" as const,
        autoDeploySettleMinutes: 0,
        preInstallDrainMinutes: 0,
        deployMode: "manual" as const,
        deployWorkflowFiles: [],
        deployPrompt: null,
        deployModelSelection: null,
        autoDequeue: true,
        reuseChats: true,
        fastMode: false,
        fastRelease: false,
        fastDeploy: false,
        tagStyles: {},
        allowedTags: ["rendering", "shaders"] as ReadonlyArray<
          NonNullable<VibeItem["tags"]>[number]
        >,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      };

      const layer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: ThreadId.make("vibe-intake:project-acme:abc"),
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "history"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          snapshot: () =>
            Effect.succeed({
              board: baseBoard,
              items: [baseItem],
              notes: [],
              reviews: [],
              recentReleases: [],
              usesWorktrees: true,
              baseBranch: "main",
              availableBranches: ["main"],
            }),
          createItem: (input, options) => {
            calls.push({
              op: "create_item",
              enforceAllowedTags: options?.enforceAllowedTags,
              payload: input,
            });
            if (input.tags?.includes("performance" as never)) {
              return Effect.fail(
                new VibeInvalidRequestError({
                  detail:
                    'Disallowed tag(s): "performance". Allowed tags for this board: rendering, shaders.',
                }),
              );
            }
            return Effect.succeed({ ...baseItem, tags: input.tags ?? [] });
          },
          updateItem: (input, options) => {
            calls.push({
              op: "update_item",
              enforceAllowedTags: options?.enforceAllowedTags,
              payload: input,
            });
            return Effect.succeed({ ...baseItem, tags: input.tags ?? baseItem.tags ?? [] });
          },
          renameTag: (input, options) => {
            calls.push({
              op: "rename_tag",
              enforceAllowedTags: options?.enforceAllowedTags,
              payload: input,
            });
            return Effect.succeed({
              board: baseBoard,
              items: [baseItem],
              notes: [],
              reviews: [],
              recentReleases: [],
              usesWorktrees: true,
              baseBranch: "main",
              availableBranches: ["main"],
            });
          },
          updateBoard: (input) => {
            calls.push({ op: "update_board", enforceAllowedTags: undefined, payload: input });
            return Effect.succeed({
              board: { ...baseBoard, allowedTags: input.allowedTags ?? null },
              items: [baseItem],
              notes: [],
              reviews: [],
              recentReleases: [],
              usesWorktrees: true,
              baseBranch: "main",
              availableBranches: ["main"],
            });
          },
        }),
      );

      const boardRes = yield* handleVibeBoard({ action: "get_board" }).pipe(Effect.provide(layer));
      assert.include(boardRes.detail, "allowedTags=[rendering, shaders]");

      // Board-level steering threads (`vibe-steer:`) also get full `vibe_board` management access.
      const steerCalls: Array<{ readonly op: string; readonly payload: unknown }> = [];
      const steerLayer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: ThreadId.make("vibe-steer:project-acme:steer-1"),
          providerSessionId: "session-steer",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "history"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          snapshot: () =>
            Effect.succeed({
              board: baseBoard,
              items: [baseItem],
              notes: [],
              reviews: [],
              recentReleases: [],
              usesWorktrees: true,
              baseBranch: "main",
              availableBranches: ["main"],
            }),
          deleteItem: (itemId) => {
            steerCalls.push({ op: "delete_item", payload: { itemId } });
            return Effect.void;
          },
          updateItem: (input) => {
            steerCalls.push({ op: "update_item", payload: input });
            return Effect.succeed({
              ...baseItem,
              ...(input.priority !== undefined ? { priority: input.priority } : {}),
            });
          },
        }),
      );
      const steerBoardRes = yield* handleVibeBoard({ action: "get_board" }).pipe(
        Effect.provide(steerLayer),
      );
      assert.include(steerBoardRes.detail, "Loaded Vibe board");
      yield* handleVibeBoard({
        action: "update_item",
        itemId: baseItem.itemId,
        priority: "high",
      }).pipe(Effect.provide(steerLayer));
      yield* handleVibeBoard({
        action: "delete_item",
        itemId: baseItem.itemId,
      }).pipe(Effect.provide(steerLayer));
      assert.isTrue(steerCalls.some((entry) => entry.op === "update_item"));
      assert.isTrue(steerCalls.some((entry) => entry.op === "delete_item"));

      yield* handleVibeBoard({
        action: "create_item",
        title: "Fix lighting",
        tags: ["rendering" as never],
      }).pipe(Effect.provide(layer));

      const rejected = yield* handleVibeBoard({
        action: "create_item",
        title: "Speed up lighting",
        tags: ["performance" as never],
      }).pipe(Effect.provide(layer), Effect.flip);
      assert.strictEqual(rejected._tag, "VibeToolError");
      assert.include(rejected.message, 'Disallowed tag(s): "performance"');

      yield* handleVibeBoard({
        action: "update_item",
        itemId,
        tags: ["shaders" as never],
      }).pipe(Effect.provide(layer));

      const renamedRes = yield* handleVibeBoard({
        action: "rename_tag",
        fromTag: "legacy-lighting" as never,
        toTag: "RENDERING" as never,
      }).pipe(Effect.provide(layer));
      assert.include(renamedRes.detail, 'Updated tag "legacy-lighting" -> "rendering".');

      // Omitted or empty tags on create_item still route through enforceAllowedTags so VibeBoards derives tags.
      yield* handleVibeBoard({
        action: "create_item",
        title: "Fix shader shadow acne",
      }).pipe(Effect.provide(layer));
      yield* handleVibeBoard({
        action: "create_item",
        title: "Fix terrain LOD pop",
        tags: [],
      }).pipe(Effect.provide(layer));

      const updatedBoardRes = yield* handleVibeBoard({
        action: "update_board",
        allowedTags: ["rendering", "shaders", "ui"] as never,
      }).pipe(Effect.provide(layer));
      assert.include(updatedBoardRes.detail, "allowedTags=[rendering, shaders, ui]");

      assert.strictEqual(calls[0]?.op, "create_item");
      assert.strictEqual(calls[0]?.enforceAllowedTags, true);
      assert.strictEqual(calls[2]?.op, "update_item");
      assert.strictEqual(calls[2]?.enforceAllowedTags, true);
      assert.strictEqual(calls[3]?.op, "rename_tag");
      assert.strictEqual(calls[3]?.enforceAllowedTags, true);
      assert.strictEqual(calls[4]?.op, "create_item");
      assert.strictEqual(calls[4]?.enforceAllowedTags, true);
      assert.strictEqual(calls[5]?.op, "create_item");
      assert.strictEqual(calls[5]?.enforceAllowedTags, true);
      assert.deepStrictEqual(calls[6]?.payload, {
        projectId,
        allowedTags: ["rendering", "shaders", "ui"],
      });
    }),
);

it.effect(
  "vibe_board supports get_item_detail, clear_done, and cleanup_storage while restricting worker chats",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const itemId = VibeItemId.make("item-1");
      const baseItem: VibeItem = {
        itemId,
        projectId,
        title: "Polish filter bar",
        description: "",
        status: "done",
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
        releaseThreadId: null,
        releaseDecision: null,
        releaseSummary: null,
        releaseVersion: null,
        mergePriority: false,
        tags: ["ui"],
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
        startedAt: null,
        completedAt: "2026-12-10T01:00:00.000Z",
      };
      const calls: Array<{ readonly op: string; readonly payload: unknown }> = [];

      const makeLayer = (callerThreadId: ThreadId) =>
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            threadId: callerThreadId,
            providerSessionId: "session-test",
            providerInstanceId: ProviderInstanceId.make("mock-provider"),
            capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "vibe"]),
            issuedAt: 1_700_000_000_000,
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
          }),
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
          Layer.mock(VibeBoards)({
            store: {} as VibeBoardsShape["store"],
            git: {} as VibeBoardsShape["git"],
            itemDetail: (id) => {
              calls.push({ op: "itemDetail", payload: id });
              return Effect.succeed({
                item: baseItem,
                notes: [],
                reviews: [],
              });
            },
            clearDone: (input) => {
              calls.push({ op: "clearDone", payload: input });
              return Effect.succeed({ deletedCount: 3 as never });
            },
            cleanupStorage: (pid) => {
              calls.push({ op: "cleanupStorage", payload: pid });
              return Effect.succeed({
                removedWorktrees: 2 as never,
                removedBranches: 2 as never,
                keptWorktrees: 1 as never,
                notes: ["Kept dirty worktree"],
              });
            },
          }),
        );

      const userLayer = makeLayer(ThreadId.make("user-thread-1"));
      const detailRes = yield* handleVibeBoard({ action: "get_item_detail", itemId }).pipe(
        Effect.provide(userLayer),
      );
      assert.strictEqual(detailRes.itemDetail?.item.itemId, itemId);

      const clearRes = yield* handleVibeBoard({
        action: "clear_done",
        olderThanDays: 7 as never,
      }).pipe(Effect.provide(userLayer));
      assert.strictEqual(clearRes.deletedCount, 3);

      const cleanRes = yield* handleVibeBoard({ action: "cleanup_storage" }).pipe(
        Effect.provide(userLayer),
      );
      assert.strictEqual(cleanRes.storageCleanup?.removedWorktrees, 2);
      assert.strictEqual(cleanRes.storageCleanup?.keptWorktrees, 1);

      // Worker threads can inspect detail, but cannot clear_done or cleanup_storage.
      const workerLayer = makeLayer(ThreadId.make("vibe-item:item-1:abcd"));
      const workerDetail = yield* handleVibeBoard({ action: "get_item_detail", itemId }).pipe(
        Effect.provide(workerLayer),
      );
      assert.strictEqual(workerDetail.itemDetail?.item.itemId, itemId);

      const workerClearErr = yield* handleVibeBoard({ action: "clear_done" }).pipe(
        Effect.provide(workerLayer),
        Effect.flip,
      );
      assert.strictEqual(workerClearErr._tag, "VibeToolError");

      const workerCleanupErr = yield* handleVibeBoard({ action: "cleanup_storage" }).pipe(
        Effect.provide(workerLayer),
        Effect.flip,
      );
      assert.strictEqual(workerCleanupErr._tag, "VibeToolError");

      assert.deepStrictEqual(calls, [
        { op: "itemDetail", payload: itemId },
        { op: "clearDone", payload: { projectId, olderThanDays: 7 } },
        { op: "cleanupStorage", payload: projectId },
        { op: "itemDetail", payload: itemId },
      ]);
    }),
);

const isBoardToolInput = Schema.is(VibeBoardToolInput);

it.effect(
  "vibe_board sets and ends a ticket's wait for a chat, but not from a Vibe role chat",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const itemId = VibeItemId.make("item-1");
      const results = ThreadId.make("chat-results");
      const steering = ThreadId.make("chat-steering");
      const waits: Array<unknown> = [];
      const ended: Array<unknown> = [];
      const shell = (id: ThreadId) =>
        ({
          projectId,
          title: id === results ? "Test results" : "Planning",
          archivedAt: null,
        }) as never;
      const layerFor = (threadId: ThreadId) =>
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            threadId,
            providerSessionId: "session-test",
            providerInstanceId: ProviderInstanceId.make("mock-provider"),
            capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "vibe"]),
            issuedAt: 1_700_000_000_000,
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: (id) => Effect.succeed(Option.some(shell(id))),
          }),
          Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(VibeBoards)({
            store: {} as VibeBoardsShape["store"],
            git: {} as VibeBoardsShape["git"],
            setWait: (input, by) =>
              Effect.sync(() => {
                waits.push({ ...input, by });
                return {
                  itemId,
                  title: "Publish the report",
                  status: "queued",
                  wait: { state: "waiting" },
                } as VibeItem;
              }),
            clearMergeWait: (id, by) =>
              Effect.sync(() => {
                ended.push({ id, by });
                return { itemId, title: "Publish the report", status: "waiting-merge" } as VibeItem;
              }),
          }),
        );
      const set = {
        action: "set_wait",
        itemId,
        waitForThreadId: results,
        waitSentence: "ten scans are still running",
        waitLatest: "2026-06-02T09:00:00Z",
        waitCriteria: ["C2"],
      } as const;
      const waiting = yield* handleVibeBoard(set).pipe(Effect.provide(layerFor(steering)));
      assert.include(waiting.detail, "nobody is alerted");
      assert.include(waiting.detail, "keeps its place in the queue");
      const by = { kind: "chat", threadId: steering, title: "Planning" };
      assert.deepStrictEqual(waits, [
        {
          itemId,
          request: {
            target: {
              kind: "chat",
              chat: {
                threadId: results,
                title: "Test results",
                environmentId: null,
                computer: null,
              },
            },
            sentence: "ten scans are still running",
            latestAt: "2026-06-02T09:00:00Z",
            criteria: ["C2"],
          },
          by,
        },
      ]);
      const both = yield* Effect.flip(
        handleVibeBoard({ ...set, waitUntil: "2026-06-02T09:00:00Z" }).pipe(
          Effect.provide(layerFor(steering)),
        ),
      );
      assert.include(both.message, "exactly one of waitForItemId, waitForThreadId or waitUntil");

      const end = { action: "clear_merge_wait", itemId } as const;
      yield* handleVibeBoard(end).pipe(Effect.provide(layerFor(steering)));
      assert.deepStrictEqual(ended, [{ id: itemId, by }]);

      for (const role of ["vibe-item:item-1:abc", "vibe-review:item-1:r1"]) {
        for (const input of [set, end]) {
          yield* Effect.flip(
            handleVibeBoard(input).pipe(Effect.provide(layerFor(ThreadId.make(role)))),
          );
        }
      }
      assert.lengthOf(waits, 1);
      assert.lengthOf(ended, 1);
      // Skipping checks is the owner's own choice in Solla, so no tool offers it.
      assert.isFalse(isBoardToolInput({ action: "continue_anyway", itemId }));
    }),
);

it.effect(
  "vibe_board accept_item forwards reviewId and surfaces validation errors for invalidated reviews",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const itemId = VibeItemId.make("item-conflict-1");
      const staleReviewId = VibeReviewId.make("review-3");
      const acceptedCalls: Array<unknown> = [];

      const layer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: ThreadId.make("user-thread-accept"),
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "vibe"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          acceptItem: (input) => {
            acceptedCalls.push(input);
            return Effect.fail(
              new VibeInvalidRequestError({
                detail:
                  "Review round 3 cannot be accepted because it occurred before or at a merge conflict, deployment error, or failed release check.",
              }),
            );
          },
        }),
      );

      const err = yield* handleVibeBoard({
        action: "accept_item",
        itemId,
        reviewId: staleReviewId,
      }).pipe(Effect.provide(layer), Effect.flip);

      assert.strictEqual(err._tag, "VibeToolError");
      assert.include(err.message, "Review round 3 cannot be accepted");
      assert.deepStrictEqual(acceptedCalls, [{ itemId, reviewId: staleReviewId }]);
    }),
);

it.effect(
  "vibe_board attest_criterion relays the owner's note from a non-Vibe chat and refuses Vibe role chats",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const itemId = VibeItemId.make("item-owner-1");
      const calls: Array<unknown> = [];
      const layerFor = (threadId: ThreadId) =>
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            threadId,
            providerSessionId: "session-test",
            providerInstanceId: ProviderInstanceId.make("mock-provider"),
            capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "vibe"]),
            issuedAt: 1_700_000_000_000,
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
          }),
          Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(VibeBoards)({
            store: {} as VibeBoardsShape["store"],
            git: {} as VibeBoardsShape["git"],
            attestCriterion: (input, attestedBy, relayThreadId) => {
              calls.push({ input, attestedBy, relayThreadId });
              return Effect.succeed({
                item: { title: "Fix level streaming" } as never,
                ownerCriteria: [],
              });
            },
          }),
        );
      const request = {
        action: "attest_criterion" as const,
        itemId,
        attestCriterion: "C2",
        attestNote: "Ran the level on my GPU box; no holes.",
      };

      const relayed = yield* handleVibeBoard(request).pipe(
        Effect.provide(layerFor(ThreadId.make("user-thread-owner"))),
      );
      assert.include(relayed.detail, "Every owner criterion");
      assert.deepStrictEqual(calls, [
        {
          input: { itemId, criterion: "C2", note: "Ran the level on my GPU box; no holes." },
          attestedBy: "Owner via chat user-thread-owner",
          relayThreadId: "user-thread-owner",
        },
      ]);

      for (const threadId of ["vibe-item:item-owner-1", "vibe-review:item-owner-1:r1"]) {
        const refused = yield* handleVibeBoard(request).pipe(
          Effect.provide(layerFor(ThreadId.make(threadId))),
          Effect.flip,
        );
        assert.strictEqual(refused._tag, "VibeToolError");
      }
      const missingNote = yield* handleVibeBoard({ ...request, attestNote: null }).pipe(
        Effect.provide(layerFor(ThreadId.make("user-thread-owner"))),
        Effect.flip,
      );
      assert.include(missingNote.message, "attestNote");
      assert.strictEqual(calls.length, 1, "refused chats never reach the board");
    }),
);

it.effect(
  "vibe_board decide_hold relays the owner's decision and refuses every Vibe role chat",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const itemId = VibeItemId.make("deploy-resolution-1");
      const replaceItemId = VibeItemId.make("item-active-2");
      const failedAt = "2026-12-16T10:00:00.000Z";
      const calls: Array<unknown> = [];
      const layerFor = (threadId: ThreadId) =>
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            threadId,
            providerSessionId: "session-test",
            providerInstanceId: ProviderInstanceId.make("mock-provider"),
            capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "vibe"]),
            issuedAt: 1_700_000_000_000,
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
          }),
          Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(VibeBoards)({
            store: {} as VibeBoardsShape["store"],
            git: {} as VibeBoardsShape["git"],
            decideHold: (input, actor) => {
              calls.push({ input, actor });
              return Effect.succeed({
                item: { title: "Resolve failed deploy" } as never,
                detail: 'Escalated "Resolve failed deploy": the recovery started now.',
              });
            },
          }),
        );
      const request = {
        action: "decide_hold" as const,
        itemId,
        holdDecision: "escalate" as const,
        expectedFailedAt: failedAt,
        replaceItemId,
      };

      const relayed = yield* handleVibeBoard(request).pipe(
        Effect.provide(layerFor(ThreadId.make("user-thread-owner"))),
      );
      assert.include(relayed.detail, "the recovery started now");
      assert.deepStrictEqual(calls, [
        {
          input: { itemId, decision: "escalate", expectedFailedAt: failedAt, replaceItemId },
          actor: "Owner via chat user-thread-owner",
        },
      ]);

      for (const threadId of [
        "vibe-item:item-owner-1",
        "vibe-review:item-owner-1:r1",
        "vibe-advisor:item-owner-1",
        "vibe-release:release-1",
        "vibe-deploy:release-1",
      ]) {
        for (const holdDecision of ["escalate", "cancel", "veto", "reinstate"] as const) {
          const refused = yield* handleVibeBoard({ ...request, holdDecision }).pipe(
            Effect.provide(layerFor(ThreadId.make(threadId))),
            Effect.flip,
          );
          assert.strictEqual(refused._tag, "VibeToolError", threadId);
        }
      }
      const missing = yield* handleVibeBoard({ ...request, expectedFailedAt: null }).pipe(
        Effect.provide(layerFor(ThreadId.make("user-thread-owner"))),
        Effect.flip,
      );
      assert.include(missing.message, "expectedFailedAt");
      assert.strictEqual(calls.length, 1, "refused chats never reach the board");
    }),
);

it.effect(
  "vibe_board mark_release_deployed passes on the attempt the owner saw and refuses every Vibe role chat",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const calls: Array<unknown> = [];
      const layerFor = (threadId: ThreadId) =>
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            threadId,
            providerSessionId: "session-test",
            providerInstanceId: ProviderInstanceId.make("mock-provider"),
            capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "vibe"]),
            issuedAt: 1_700_000_000_000,
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
          }),
          Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(VibeBoards)({
            store: {} as VibeBoardsShape["store"],
            git: {} as VibeBoardsShape["git"],
            markReleaseDeployed: (input) => {
              calls.push(input);
              return input.deployCompletedAt === "2026-12-29T10:00:00.000Z"
                ? Effect.succeed({ releaseId: input.releaseId, releaseVersion: "v1.2.3" } as never)
                : Effect.fail(
                    new VibeInvalidRequestError({
                      detail: "This deploy failure is no longer current.",
                    }),
                  );
            },
          }),
        );
      const request = {
        action: "mark_release_deployed" as const,
        releaseId: "rel-1" as never,
        deployCompletedAt: "2026-12-29T10:00:00.000Z",
        deployThreadId: ThreadId.make("vibe-deploy:project-acme"),
        deployNote: "The owner checked the version page.",
      };
      const asOwnerChat = Effect.provide(layerFor(ThreadId.make("user-thread-owner")));

      const recorded = yield* handleVibeBoard(request).pipe(asOwnerChat);
      assert.strictEqual(recorded.detail, "Recorded v1.2.3 as deployed. Nothing was deployed.");
      assert.deepStrictEqual(calls, [
        {
          projectId,
          releaseId: "rel-1",
          deployCompletedAt: "2026-12-29T10:00:00.000Z",
          deployThreadId: "vibe-deploy:project-acme",
          note: "The owner checked the version page.",
        },
      ]);

      const outdated = yield* handleVibeBoard({
        ...request,
        deployCompletedAt: "2026-12-29T09:00:00.000Z",
      }).pipe(asOwnerChat, Effect.flip);
      assert.include(outdated.message, "no longer current");
      const { deployCompletedAt: _omitted, ...unguarded } = request;
      const missing = yield* handleVibeBoard(unguarded).pipe(asOwnerChat, Effect.flip);
      assert.include(missing.message, "deployCompletedAt");
      assert.lengthOf(calls, 2);

      for (const threadId of [
        "vibe-item:item-owner-1",
        "vibe-review:item-owner-1:r1",
        "vibe-advisor:item-owner-1",
        "vibe-release:release-1",
        "vibe-deploy:project-acme",
      ]) {
        const refused = yield* handleVibeBoard(request).pipe(
          Effect.provide(layerFor(ThreadId.make(threadId))),
          Effect.flip,
        );
        assert.strictEqual(refused._tag, "VibeToolError", threadId);
      }
      assert.lengthOf(calls, 2, "refused chats never reach the board");
    }),
);

it.effect(
  "vibe_board surfaces the named priority blocker in accept_item detail and start_item errors",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const blockerId = VibeItemId.make("item-holder-1");
      const otherId = VibeItemId.make("item-other-2");
      const blockerMessage = `${"Fix auth race"} (${blockerId}) is a priority merge and holds this board until it lands. Wait for it to finish, or move it back to Queue first to Cancel blocker or Veto hold; it keeps the hold there.`;

      const layer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: ThreadId.make("user-thread-blocker"),
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "vibe"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(VibeBoards)({
          store: {
            getItem: () =>
              Effect.succeed(
                Option.some({
                  itemId: otherId,
                  releaseTargetBranch: "release/stable",
                } as never),
              ),
          } as unknown as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          activationGate: () =>
            Effect.succeed({
              blockerId,
              blockerTitle: "Fix auth race",
              blockerQueued: false,
              blockerStatus: "working",
              blockerIsDeployRecovery: false,
              blockerIsCapacityHold: false,
              blockerActive: true,
              pendingInterrupts: false,
              blockerInterrupts: false,
            }),
          startItem: () => Effect.fail(new VibeInvalidRequestError({ detail: blockerMessage })),
          acceptItem: () =>
            Effect.succeed({
              itemId: otherId,
              projectId,
              title: "Other item",
              status: "merging",
              baseBranch: "main",
            } as unknown as VibeItem),
        }),
      );

      const startErr = yield* handleVibeBoard({
        action: "start_item",
        itemId: otherId,
      }).pipe(Effect.provide(layer), Effect.flip);
      assert.strictEqual(startErr._tag, "VibeToolError");
      assert.strictEqual(startErr.message, blockerMessage);

      const accepted = yield* handleVibeBoard({
        action: "accept_item",
        itemId: otherId,
        shipImmediately: true,
      }).pipe(Effect.provide(layer));
      assert.include(accepted.detail, "release/stable");
      assert.include(accepted.detail, `Fix auth race (${blockerId})`);
      assert.include(accepted.detail, "once priority merge Fix auth race");
      assert.include(accepted.detail, "move it back to Queue first to Cancel blocker or Veto hold");
      assert.notInclude(accepted.detail, "move it to the queue to release the hold");
    }),
);

const decodeReleaseDecisionInput = Schema.decodeUnknownEffect(VibeSubmitReleaseDecisionInput);

it.effect(
  "vibe_submit_release_decision accepts issues as an array of strings or a single string",
  () =>
    Effect.gen(function* () {
      const releaseThreadId = ThreadId.make("vibe-release:item-1:abcd");
      const decisions: Array<unknown> = [];
      let wakes = 0;

      const layer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: releaseThreadId,
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["vibe"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          wake: Effect.sync(() => {
            wakes += 1;
          }),
          submitReleaseDecision: (input) =>
            Effect.sync(() => {
              decisions.push(input);
              return {} as VibeItem;
            }),
        }),
      );

      const decodedArray = yield* decodeReleaseDecisionInput({
        verdict: "request_changes",
        summary: "Merge conflict in docs/user/vibe.md.",
        issues: [
          "Preserve both documentation sections before Quick Start.",
          "- Re-run targeted docs check.",
        ],
        blocker: true,
      });
      const arrayResult = yield* handleVibeSubmitReleaseDecision(decodedArray).pipe(
        Effect.provide(layer),
      );
      assert.strictEqual(arrayResult.status, "recorded");

      const decodedString = yield* decodeReleaseDecisionInput({
        verdict: "request_changes",
        summary: "Single string issue.",
        itemId: "item-2",
        issues: "Fix merge conflict in docs/user/vibe.md.",
        blocker: false,
      });
      const stringResult = yield* handleVibeSubmitReleaseDecision(decodedString).pipe(
        Effect.provide(layer),
      );
      assert.strictEqual(stringResult.status, "recorded");

      assert.strictEqual(wakes, 2);
      assert.deepStrictEqual(decisions, [
        {
          threadId: releaseThreadId,
          verdict: "request_changes",
          summary: "Merge conflict in docs/user/vibe.md.",
          itemId: undefined,
          issues:
            "- Preserve both documentation sections before Quick Start.\n- Re-run targeted docs check.",
          blocker: true,
          releaseVersion: undefined,
        },
        {
          threadId: releaseThreadId,
          verdict: "request_changes",
          summary: "Single string issue.",
          itemId: "item-2",
          issues: "Fix merge conflict in docs/user/vibe.md.",
          blocker: false,
          releaseVersion: undefined,
        },
      ]);
    }),
);

it.effect(
  "vibe_verification passes an argv run's criteria through and refuses a run without them",
  () =>
    Effect.gen(function* () {
      const started: Array<AdHocRunInput> = [];
      const verification = Layer.mock(VibeVerification)({
        runAdHoc: (_threadId, input) =>
          Effect.sync(() => {
            started.push(input);
            return {
              receipt: {
                receiptId: "0".repeat(32),
                status: "running" as const,
                criteria: input.criteria,
                provesCommit: false,
                startedAt: "2026-12-14T00:00:00.000Z",
              },
              reused: false,
            };
          }),
      });
      const asReviewer = <A, E>(
        effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext | VibeVerification>,
      ) =>
        effect.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("env-test"),
                threadId: ThreadId.make("vibe-review:item-1"),
                providerSessionId: "session-test",
                providerInstanceId: ProviderInstanceId.make("mock-provider"),
                capabilities: new Set<McpInvocationContext.McpCapability>(),
                issuedAt: 1_700_000_000_000,
              }),
              verification,
            ),
          ),
        );
      const argv = ["/usr/bin/node", "--test", "draft.test.js"];
      const refused = yield* Effect.flip(
        asReviewer(handleVibeVerification({ action: "run", argv })),
      );
      assert.match(refused.detail, /criteria is required for an argv run/u);
      assert.lengthOf(started, 0);

      const result = yield* asReviewer(
        handleVibeVerification({ action: "run", argv, criteria: ["C2"] }),
      );
      assert.deepStrictEqual(
        started.map((input) => input.criteria),
        [["C2"]],
      );
      assert.deepStrictEqual(
        (result.result as { readonly receipt: { readonly criteria: ReadonlyArray<string> } })
          .receipt.criteria,
        ["C2"],
      );
    }),
);

it.effect("vibe_verification binds the hand-in typecheck to the criteria a reviewer names", () =>
  Effect.gen(function* () {
    const cited: Array<readonly [string, ReadonlyArray<string>]> = [];
    const layer = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        threadId: ThreadId.make("vibe-review:item-1"),
        providerSessionId: "session-test",
        providerInstanceId: ProviderInstanceId.make("mock-provider"),
        capabilities: new Set<McpInvocationContext.McpCapability>(),
        issuedAt: 1_700_000_000_000,
      }),
      Layer.mock(VibeVerification)({
        citeHandIn: (_threadId, receiptId, criteria) =>
          Effect.sync(() => {
            cited.push([receiptId, criteria]);
            return {
              receiptId: "1".repeat(32),
              status: "passed" as const,
              criteria,
              provesCommit: true,
              startedAt: "2026-12-14T00:00:00.000Z",
            };
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const result = yield* handleVibeVerification({
        action: "run",
        receiptId: "r1",
        criteria: ["C2"],
      });
      assert.deepStrictEqual(cited, [["r1", ["C2"]]]);
      assert.deepInclude(result.result, { reused: true });
      const both = yield* Effect.flip(
        handleVibeVerification({
          action: "run",
          receiptId: "r1",
          argv: ["node", "--version"],
          criteria: ["C2"],
        }),
      );
      assert.match(both.detail, /not both/u);
      assert.lengthOf(cited, 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("vibe_verification passes the requested wait to get and to a listed command", () =>
  Effect.gen(function* () {
    const asked: Array<readonly [string, string, number | undefined]> = [];
    const receipt = {
      receiptId: "0".repeat(32),
      status: "passed" as const,
      criteria: [],
      provesCommit: true,
      startedAt: "2026-12-14T00:00:00.000Z",
    };
    const layer = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        threadId: ThreadId.make("vibe-review:item-1"),
        providerSessionId: "session-test",
        providerInstanceId: ProviderInstanceId.make("mock-provider"),
        capabilities: new Set<McpInvocationContext.McpCapability>(),
        issuedAt: 1_700_000_000_000,
      }),
      Layer.mock(VibeVerification)({
        run: (_threadId, commandId, waitSeconds) =>
          Effect.sync(() => {
            asked.push(["run", commandId, waitSeconds]);
            return { receipt, reused: false };
          }),
        get: (_threadId, receiptId, waitSeconds) =>
          Effect.sync(() => {
            asked.push(["get", receiptId, waitSeconds]);
            return { receipt: receipt as never, provesCommit: true, artifacts: [] };
          }),
      }),
    );
    yield* Effect.gen(function* () {
      yield* handleVibeVerification({ action: "run", commandId: "unit", waitSeconds: 200 });
      yield* handleVibeVerification({ action: "get", receiptId: "r1", waitSeconds: 60 });
      yield* handleVibeVerification({ action: "get", receiptId: "r1" });
    }).pipe(Effect.provide(layer));
    assert.deepStrictEqual(asked, [
      ["run", "unit", 200],
      ["get", "r1", 60],
      ["get", "r1", undefined],
    ]);
  }),
);

it.effect("vibe_verification answers with the running receipt before a fixed client limit", () =>
  Effect.gen(function* () {
    const asked: Array<number | undefined> = [];
    const receipt = {
      receiptId: "0".repeat(32),
      status: "running" as const,
      criteria: [],
      provesCommit: true,
      startedAt: "2026-12-14T00:00:00.000Z",
    };
    // As the runner does when the wait ends first: the run goes on and its receipt says so.
    const waitThenRunning = (waitSeconds: number | undefined) =>
      Effect.sync(() => asked.push(waitSeconds)).pipe(
        Effect.andThen(Effect.sleep(`${waitSeconds ?? 0} seconds`)),
        Effect.as({ receipt, reused: false }),
      );
    const layer = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        threadId: ThreadId.make("vibe-review:item-1"),
        providerSessionId: "session-test",
        providerInstanceId: ProviderInstanceId.make("mock-provider"),
        capabilities: new Set<McpInvocationContext.McpCapability>(),
        issuedAt: 1_700_000_000_000,
        toolCallLimitMs: 60_000,
      }),
      Layer.mock(VibeVerification)({
        run: (_threadId, _commandId, waitSeconds) => waitThenRunning(waitSeconds),
        runAdHoc: (_threadId, input) => waitThenRunning(input.waitSeconds),
      }),
    );
    for (const input of [
      { action: "run", commandId: "unit", waitSeconds: 240 },
      // An argv run waits 120 seconds when the call names no time.
      { action: "run", argv: ["node", "--test"], criteria: ["C1"] },
    ] as const) {
      const running = yield* handleVibeVerification(input).pipe(
        Effect.provide(layer),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("40 seconds");
      const { result } = yield* Fiber.join(running);
      assert.deepInclude(result, { receipt });
    }
    assert.deepStrictEqual(asked, [40, 40]);
  }),
);

it.effect(
  "vibe_verification enforces role boundaries for Merge (read-only), Deploy (configured commandId only), and Worker (refused)",
  () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const receipt = {
        receiptId: "a".repeat(32),
        status: "passed" as const,
        criteria: [],
        provesCommit: true,
        startedAt: "2026-12-28T00:00:00.000Z",
      };
      const verification = Layer.mock(VibeVerification)({
        list: (threadId) =>
          Effect.sync(() => {
            calls.push(`list:${threadId}`);
            return { enabled: true, commands: [] };
          }),
        get: (threadId, receiptId) =>
          Effect.sync(() => {
            calls.push(`get:${threadId}:${receiptId}`);
            return { receipt: receipt as never, provesCommit: true, artifacts: [] };
          }),
        run: (threadId, commandId) =>
          Effect.sync(() => {
            calls.push(`run:${threadId}:${commandId}`);
            return { receipt, reused: false };
          }),
      });
      const asThread = <A, E>(
        threadId: string,
        effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext | VibeVerification>,
      ) =>
        effect.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("env-test"),
                threadId: ThreadId.make(threadId),
                providerSessionId: "session-test",
                providerInstanceId: ProviderInstanceId.make("mock-provider"),
                capabilities: new Set<McpInvocationContext.McpCapability>(),
                issuedAt: 1_700_000_000_000,
              }),
              verification,
            ),
          ),
        );

      // Merge Agent: list and get allowed; run refused.
      yield* asThread("vibe-release:item-1", handleVibeVerification({ action: "list" }));
      yield* asThread(
        "vibe-release:item-1",
        handleVibeVerification({ action: "get", receiptId: receipt.receiptId }),
      );
      const mergeRunErr = yield* Effect.flip(
        asThread(
          "vibe-release:item-1",
          handleVibeVerification({ action: "run", commandId: "unit-tests" }),
        ),
      );
      assert.match(mergeRunErr.detail, /read-only/u);

      // Deploy Agent: list, get, and run by commandId allowed; argv and hand-in receiptId refused.
      yield* asThread("vibe-deploy:rel-1", handleVibeVerification({ action: "list" }));
      yield* asThread(
        "vibe-deploy:rel-1",
        handleVibeVerification({ action: "get", receiptId: receipt.receiptId }),
      );
      yield* asThread(
        "vibe-deploy:rel-1",
        handleVibeVerification({ action: "run", commandId: "whole-sim" }),
      );
      const deployArgvErr = yield* Effect.flip(
        asThread(
          "vibe-deploy:rel-1",
          handleVibeVerification({ action: "run", argv: ["node", "-v"], criteria: ["C1"] }),
        ),
      );
      assert.match(deployArgvErr.detail, /commandId/u);
      const deployHandInErr = yield* Effect.flip(
        asThread(
          "vibe-deploy:rel-1",
          handleVibeVerification({ action: "run", receiptId: receipt.receiptId, criteria: ["C1"] }),
        ),
      );
      assert.match(deployHandInErr.detail, /commandId/u);

      // Builder worker: refused.
      const workerErr = yield* Effect.flip(
        asThread("vibe-item:item-1", handleVibeVerification({ action: "list" })),
      );
      assert.match(workerErr.detail, /Reviewer, Merge, or Deploy/u);

      assert.deepStrictEqual(calls, [
        "list:vibe-release:item-1",
        `get:vibe-release:item-1:${receipt.receiptId}`,
        "list:vibe-deploy:rel-1",
        `get:vibe-deploy:rel-1:${receipt.receiptId}`,
        "run:vibe-deploy:rel-1:whole-sim",
      ]);
    }),
);

it.effect(
  "vibe_board create_item and update_item resolve and reset per-ticket role model overrides",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-item-models");
      const createdInputs: Array<unknown> = [];
      const updatedInputs: Array<unknown> = [];
      let currentItem = {
        itemId: "item-roles-1" as never,
        projectId,
        title: "Harden scheduler",
        description: "Test per-ticket overrides.",
        status: "queued" as const,
        position: 1,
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
        releaseThreadId: null,
        releaseDecision: null,
        releaseSummary: null,
        releaseVersion: null,
        mergePriority: false,
        builderModelSelection: null as unknown,
        advisorModelSelection: null as unknown,
        reviewerModelSelection: null as unknown,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
        startedAt: null,
        completedAt: null,
      };
      const fakeProvider = {
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: "antigravity" as const,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-12-15T00:00:00.000Z",
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            isDefault: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
          {
            slug: "gemini-4-neon-xhigh",
            name: "Gemini 4 Neon (XHigh)",
            isCustom: false,
            capabilities: null,
          },
        ],
      };
      const layer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: ThreadId.make("thread-owner"),
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "history"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([fakeProvider as never]),
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          ensureBoard: () =>
            Effect.succeed({
              projectId,
              status: "running",
              maxConcurrentAgents: 2,
              targetGrade: "A",
              maxReviewRounds: 6,
              modelSelection: null,
              advisorModelSelection: null,
              reviewerModelSelection: null,
              releaseModelSelection: null,
              releaseApproval: "auto",
              targetBranch: null,
              autoReleaseReview: true,
              deployQueuePolicy: "every" as const,
              autoDeploySettleMinutes: 0,
              preInstallDrainMinutes: 0,
              deployMode: "manual",
              deployWorkflowFiles: [],
              deployPrompt: null,
              deployModelSelection: null,
              autoDequeue: true,
              reuseChats: true,
              fastMode: false,
              fastRelease: false,
              fastDeploy: false,
              tagStyles: {},
              createdAt: "2026-12-15T00:00:00.000Z",
              updatedAt: "2026-12-15T00:00:00.000Z",
            }),
          createItem: (input) =>
            Effect.sync(() => {
              createdInputs.push(input);
              currentItem = {
                ...currentItem,
                title: input.title,
                description: input.description,
                builderModelSelection: input.builderModelSelection ?? null,
                advisorModelSelection: input.advisorModelSelection ?? null,
                reviewerModelSelection: input.reviewerModelSelection ?? null,
              };
              return currentItem as never;
            }),
          itemDetail: () =>
            Effect.succeed({
              item: currentItem as never,
              notes: [],
              reviews: [],
            }),
          updateItem: (input) =>
            Effect.sync(() => {
              updatedInputs.push(input);
              currentItem = {
                ...currentItem,
                ...(input.builderModelSelection !== undefined
                  ? { builderModelSelection: input.builderModelSelection }
                  : {}),
                ...(input.advisorModelSelection !== undefined
                  ? { advisorModelSelection: input.advisorModelSelection }
                  : {}),
                ...(input.reviewerModelSelection !== undefined
                  ? { reviewerModelSelection: input.reviewerModelSelection }
                  : {}),
              };
              return currentItem as never;
            }),
        }),
      );

      const created = yield* handleVibeBoard({
        action: "create_item",
        title: "Harden scheduler",
        description: "Route to high effort.",
        builderModel: { instanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
        reviewerModel: { instanceId: "antigravity", model: "gemini-4-neon-xhigh" },
        advisorModel: { instanceId: "antigravity", model: "gemini-4-neon", effort: "medium" },
      }).pipe(Effect.provide(layer));
      assert.strictEqual(created.action, "create_item");
      assert.deepStrictEqual(
        (createdInputs[0] as { builderModelSelection?: unknown }).builderModelSelection,
        {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "high" }],
        },
      );
      assert.deepStrictEqual(
        (createdInputs[0] as { reviewerModelSelection?: unknown }).reviewerModelSelection,
        {
          instanceId: "antigravity",
          model: "gemini-4-neon-xhigh",
        },
      );
      assert.deepStrictEqual(
        (createdInputs[0] as { advisorModelSelection?: unknown }).advisorModelSelection,
        {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "medium" }],
        },
      );

      const cleared = yield* handleVibeBoard({
        action: "update_item",
        itemId: "item-roles-1" as never,
        builderModel: null,
        reviewerModel: { instanceId: "antigravity", model: "gemini-4-neon", effort: "medium" },
        advisorModel: null,
      }).pipe(Effect.provide(layer));
      assert.strictEqual(cleared.action, "update_item");
      assert.strictEqual(
        (updatedInputs[0] as { builderModelSelection?: unknown }).builderModelSelection,
        null,
      );
      assert.deepStrictEqual(
        (updatedInputs[0] as { reviewerModelSelection?: unknown }).reviewerModelSelection,
        {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "medium" }],
        },
      );
      assert.strictEqual(
        (updatedInputs[0] as { advisorModelSelection?: unknown }).advisorModelSelection,
        null,
      );
    }),
);

it.effect(
  "vibe_board exposes and updates schedule fields across create_item, update_item, get_board, and get_item_detail",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-sched-mcp");
      const itemId = VibeItemId.make("item-sched-mcp");
      let currentItem: VibeItem = {
        itemId,
        projectId,
        title: "Daily audit",
        description: "Audit logs daily",
        status: "queued",
        position: 1,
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
        releaseThreadId: null,
        releaseDecision: null,
        releaseSummary: null,
        releaseVersion: null,
        mergePriority: false,
        itemType: "chore",
        priority: "medium",
        tags: ["infra" as never],
        attachments: [],
        schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" },
        nextRunAt: "2026-12-16T09:00:00.000Z" as never,
        lastTriggeredAt: null,
        scheduleRunCount: 0,
        createdAt: "2026-12-15T10:00:00.000Z",
        updatedAt: "2026-12-15T10:00:00.000Z",
        startedAt: null,
        completedAt: null,
      };
      const baseBoard = {
        projectId,
        status: "running" as const,
        maxConcurrentAgents: 2,
        targetGrade: "A" as const,
        maxReviewRounds: 6,
        modelSelection: null,
        advisorModelSelection: null,
        reviewerModelSelection: null,
        releaseModelSelection: null,
        releaseApproval: "auto" as const,
        targetBranch: null,
        autoReleaseReview: true,
        deployQueuePolicy: "every" as const,
        autoDeploySettleMinutes: 0,
        preInstallDrainMinutes: 0,
        deployMode: "manual" as const,
        deployWorkflowFiles: [],
        deployPrompt: null,
        deployModelSelection: null,
        autoDequeue: true,
        reuseChats: true,
        fastMode: false,
        fastRelease: false,
        fastDeploy: false,
        tagStyles: {},
        allowedTags: null,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
      };

      const layer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: ThreadId.make("thread-owner-1"),
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "history"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          createItem: (input) =>
            Effect.sync(() => {
              currentItem = {
                ...currentItem,
                title: input.title,
                description: input.description,
                schedule: input.schedule ?? null,
                nextRunAt:
                  input.schedule && input.schedule.enabled !== false
                    ? ("2026-12-16T09:00:00.000Z" as never)
                    : null,
              };
              return currentItem;
            }),
          updateItem: (input) =>
            Effect.sync(() => {
              currentItem = {
                ...currentItem,
                ...(input.schedule !== undefined
                  ? {
                      schedule: input.schedule,
                      nextRunAt:
                        input.schedule && input.schedule.enabled !== false
                          ? ("2026-12-17T10:30:00.000Z" as never)
                          : null,
                    }
                  : {}),
              };
              return currentItem;
            }),
          snapshot: () =>
            Effect.succeed({
              board: baseBoard,
              items: [currentItem],
              notes: [],
              reviews: [],
              recentReleases: [],
              usesWorktrees: true,
              baseBranch: "main",
              availableBranches: ["main"],
            }),
          itemDetail: () =>
            Effect.succeed({
              item: currentItem,
              notes: [],
              reviews: [],
            }),
        }),
      );

      const created = yield* handleVibeBoard({
        action: "create_item",
        title: "Daily audit",
        description: "Audit logs daily",
        schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" },
      }).pipe(Effect.provide(layer));
      assert.include(created.detail, "Scheduled");
      assert.strictEqual(created.item?.schedule?.kind, "daily");
      assert.strictEqual(created.item?.nextRunAt, "2026-12-16T09:00:00.000Z");

      const board = yield* handleVibeBoard({ action: "get_board" }).pipe(Effect.provide(layer));
      assert.strictEqual(
        board.board?.items?.[0]?.waitingOn,
        "Its scheduled run at 2026-12-16T09:00:00.000Z",
      );

      const paused = yield* handleVibeBoard({
        action: "update_item",
        itemId,
        schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC", enabled: false },
      }).pipe(Effect.provide(layer));
      assert.include(paused.detail, "schedule paused");
      assert.strictEqual(paused.item?.schedule?.enabled, false);
      assert.strictEqual(paused.item?.nextRunAt, null);

      const detail = yield* handleVibeBoard({ action: "get_item_detail", itemId }).pipe(
        Effect.provide(layer),
      );
      assert.strictEqual(detail.itemDetail?.item.schedule?.enabled, false);
      assert.notInclude(detail.detail, "priorityResourceAllocation");

      currentItem = { ...currentItem, priorityResourceAllocation: true };
      const allocated = yield* handleVibeBoard({ action: "get_item_detail", itemId }).pipe(
        Effect.provide(layer),
      );
      assert.isTrue(allocated.itemDetail?.item.priorityResourceAllocation);
      assert.include(allocated.detail, "priorityResourceAllocation=on");
      assert.notInclude(allocated.detail, "skipReview");

      currentItem = { ...currentItem, skipReview: true };
      const skipped = yield* handleVibeBoard({ action: "get_item_detail", itemId }).pipe(
        Effect.provide(layer),
      );
      assert.isTrue(skipped.itemDetail?.item.skipReview);
      assert.include(skipped.detail, "skipReview=on");

      const cleared = yield* handleVibeBoard({
        action: "update_item",
        itemId,
        schedule: null,
      }).pipe(Effect.provide(layer));
      assert.include(cleared.detail, "schedule cleared");
      assert.strictEqual(cleared.item?.schedule, null);
    }),
);

it.effect("vibe_board takes fast modes and priority schedules, but not from worker chats", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-acme");
    const boardUpdates: Array<Record<string, unknown>> = [];
    const itemUpdates: Array<Record<string, unknown>> = [];
    const itemCreates: Array<Record<string, unknown>> = [];
    const fakeItem = {
      itemId: VibeItemId.make("item-fast"),
      title: "Rename a label",
    } as VibeItem;
    const callAs = (chat: string, input: Parameters<typeof handleVibeBoard>[0]) =>
      handleVibeBoard(input).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env-test"),
              threadId: ThreadId.make(chat),
              providerSessionId: "session-test",
              providerInstanceId: ProviderInstanceId.make("mock-provider"),
              capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration", "vibe"]),
              issuedAt: 1_700_000_000_000,
            }),
            Layer.mock(ProjectionSnapshotQuery)({
              getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
            }),
            Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(VibeBoards)({
              store: {} as VibeBoardsShape["store"],
              git: {} as VibeBoardsShape["git"],
              updateBoard: (input) =>
                Effect.sync(() => {
                  boardUpdates.push({ ...input });
                  return {
                    board: {
                      status: "running",
                      maxConcurrentAgents: 1,
                      targetGrade: "A",
                      fastMode: input.fastMode ?? false,
                      fastRelease: input.fastRelease ?? false,
                      fastDeploy: input.fastDeploy ?? false,
                      useBackupWorktrees: input.useBackupWorktrees ?? true,
                    },
                    items: [],
                    baseBranch: "main",
                  } as never;
                }),
              createItem: (input) =>
                Effect.sync(() => {
                  itemCreates.push({ ...input });
                  return fakeItem;
                }),
              updateItem: (input) =>
                Effect.sync(() => {
                  itemUpdates.push({ ...input });
                  return fakeItem;
                }),
            }),
          ),
        ),
      );

    const updated = yield* callAs("regular-chat-1", {
      action: "update_board",
      fastMode: true,
      fastRelease: true,
      fastDeploy: false,
    });
    assert.deepStrictEqual(boardUpdates, [
      { projectId, fastMode: true, fastRelease: true, fastDeploy: false },
    ]);
    assert.include(updated.detail, "fastMode=on, fastRelease=on, fastDeploy=off");

    // Null leaves board settings unchanged.
    yield* callAs("regular-chat-1", {
      action: "update_board",
      fastMode: null,
      useBackupWorktrees: null,
    });
    assert.deepStrictEqual(boardUpdates[1], { projectId });

    const optedOut = yield* callAs("regular-chat-1", {
      action: "update_board",
      useBackupWorktrees: false,
    });
    assert.deepStrictEqual(boardUpdates[2], { projectId, useBackupWorktrees: false });
    assert.include(optedOut.detail, "useBackupWorktrees=off");

    yield* callAs("regular-chat-1", {
      action: "create_item",
      title: "Rename a label",
      fastMode: true,
    });
    assert.strictEqual(itemCreates[0]?.fastMode, true);

    // Null on an item clears its override so it inherits the board.
    yield* callAs("regular-chat-1", {
      action: "update_item",
      itemId: fakeItem.itemId,
      fastMode: null,
    });
    assert.deepStrictEqual(itemUpdates, [{ itemId: fakeItem.itemId, fastMode: null }]);

    const refused = yield* callAs("vibe-item:item-1:abcd", {
      action: "create_item",
      title: "Follow-up bug",
      fastMode: true,
    }).pipe(Effect.flip);
    assert.include(refused.detail, "cannot set fastMode");
    assert.strictEqual(itemCreates.length, 1);
    // A worker may still file a follow-up that inherits the board.
    yield* callAs("vibe-item:item-1:abcd", { action: "create_item", title: "Follow-up bug" });
    assert.strictEqual(itemCreates.length, 2);
    assert.isUndefined(itemCreates[1]?.fastMode);

    // A priority schedule may pause other work, so it is refused the same way.
    const nightly = { kind: "daily", hour: 2, minute: 0, timezone: "UTC" } as const;
    const priority = { ...nightly, priority: true };
    yield* callAs("regular-chat-1", {
      action: "create_item",
      title: "Nightly audit",
      schedule: priority,
    });
    assert.deepStrictEqual(itemCreates[2]?.schedule, priority);
    yield* callAs("regular-chat-1", {
      action: "update_item",
      itemId: fakeItem.itemId,
      schedule: priority,
    });
    assert.deepStrictEqual(itemUpdates[1], { itemId: fakeItem.itemId, schedule: priority });

    const refusedPriority = yield* callAs("vibe-item:item-1:abcd", {
      action: "create_item",
      title: "Nightly audit",
      schedule: priority,
    }).pipe(Effect.flip);
    assert.include(refusedPriority.detail, "cannot set schedule.priority");
    yield* callAs("vibe-item:item-1:abcd", {
      action: "create_item",
      title: "Nightly audit",
      schedule: nightly,
    });
    assert.lengthOf(itemCreates, 4);

    // The ticket's own flag has the same power, so the same rule applies.
    yield* callAs("regular-chat-1", {
      action: "create_item",
      title: "Release audit",
      priorityResourceAllocation: true,
    });
    assert.strictEqual(itemCreates[4]?.priorityResourceAllocation, true);
    for (const on of [true, false]) {
      yield* callAs("regular-chat-1", {
        action: "update_item",
        itemId: fakeItem.itemId,
        priorityResourceAllocation: on,
      });
      assert.deepStrictEqual(itemUpdates.at(-1), {
        itemId: fakeItem.itemId,
        priorityResourceAllocation: on,
      });
    }
    const refusedAllocation = yield* callAs("vibe-item:item-1:abcd", {
      action: "create_item",
      title: "Follow-up bug",
      priorityResourceAllocation: true,
    }).pipe(Effect.flip);
    assert.include(refusedAllocation.detail, "cannot set priorityResourceAllocation");
    yield* callAs("vibe-item:item-1:abcd", {
      action: "create_item",
      title: "Follow-up bug",
      priorityResourceAllocation: false,
    });
    assert.lengthOf(itemCreates, 6);

    // Per-ticket skipReview is owner-only on create_item and update_item, and never piggybacks
    // onto a worker's requiredResources estimate update.
    yield* callAs("regular-chat-1", {
      action: "create_item",
      title: "Direct to staged",
      skipReview: true,
    });
    assert.strictEqual(itemCreates.at(-1)?.skipReview, true);
    for (const on of [true, false]) {
      yield* callAs("regular-chat-1", {
        action: "update_item",
        itemId: fakeItem.itemId,
        skipReview: on,
      });
      assert.deepStrictEqual(itemUpdates.at(-1), {
        itemId: fakeItem.itemId,
        skipReview: on,
      });
    }
    const refusedSkipCreate = yield* callAs("vibe-item:item-1:abcd", {
      action: "create_item",
      title: "Follow-up bug",
      skipReview: true,
    }).pipe(Effect.flip);
    assert.include(refusedSkipCreate.detail, "cannot set skipReview");
    const refusedSkipPiggyback = yield* callAs("vibe-item:item-1:abcd", {
      action: "update_item",
      itemId: fakeItem.itemId,
      requiredResources: [{ resource: "GPU", amount: 50, unit: "percent" }],
      skipReview: true,
    }).pipe(Effect.flip);
    assert.include(refusedSkipPiggyback.detail, "cannot manage the board workflow");
    yield* callAs("vibe-item:item-1:abcd", {
      action: "create_item",
      title: "Follow-up bug",
      skipReview: false,
    });
    assert.lengthOf(itemCreates, 8);
  }),
);

it.effect("vibe_report_deploy_eta forwards active deploy ETA updates and surfaces rejections", () =>
  Effect.gen(function* () {
    const calls: Array<{ readonly threadId: string; readonly estimatedCompletionAt: string }> = [];
    const deployThread = ThreadId.make("vibe-deploy:rel-eta-mcp:1");
    const layer = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        threadId: deployThread,
        providerSessionId: "session-test",
        providerInstanceId: ProviderInstanceId.make("mock-provider"),
        capabilities: new Set<McpInvocationContext.McpCapability>(["vibe"]),
        issuedAt: 1_700_000_000_000,
      }),
      Layer.mock(VibeBoards)({
        store: {} as VibeBoardsShape["store"],
        git: {} as VibeBoardsShape["git"],
        reportDeployEta: (input) => {
          calls.push(input);
          if (input.estimatedCompletionAt === "invalid") {
            return Effect.fail(
              new VibeInvalidRequestError({
                detail: "Invalid estimatedCompletionAt timestamp.",
              }),
            );
          }
          return Effect.succeed({
            releaseId: "rel-eta-mcp" as never,
            estimatedCompletionAt: "2026-12-19T18:30:00.000Z" as never,
            updatedAt: "2026-12-19T18:05:00.000Z" as never,
          });
        },
      }),
    );

    const recorded = yield* handleVibeReportDeployEta({
      estimatedCompletionAt: "2026-12-19T18:30:00Z",
    }).pipe(Effect.provide(layer));
    assert.strictEqual(recorded.status, "recorded");
    assert.include(recorded.detail, "2026-12-19T18:30:00.000Z");
    assert.deepStrictEqual(calls, [
      { threadId: deployThread, estimatedCompletionAt: "2026-12-19T18:30:00Z" },
    ]);

    const rejected = yield* handleVibeReportDeployEta({
      estimatedCompletionAt: "invalid",
    }).pipe(Effect.provide(layer), Effect.flip);
    assert.include(rejected.detail, "Invalid estimatedCompletionAt");
  }),
);

it.effect(
  "a chat that manages the board merges a held item anyway, and says what it waits for",
  () =>
    Effect.gen(function* () {
      const chatId = ThreadId.make("chat-spring-release");
      const projectId = ProjectId.make("project-acme");
      const itemId = VibeItemId.make("item-1");
      const at = "2026-12-28T14:00:00.000Z";
      const by = { kind: "chat", threadId: chatId, title: "Plan the spring release" } as const;
      const calls: Array<unknown> = [];
      const approved = {
        itemId,
        projectId,
        title: "Add new field",
        status: "ready-to-release",
        baseBranch: "main",
        mergeAfter: { condition: { kind: "release" }, mergeWhenMet: true, setAt: at, metAt: at },
      } as VibeItem;
      let result = approved;
      let board = { status: "running" };
      let items: ReadonlyArray<VibeItem> = [approved];
      const layer = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId: chatId,
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration"]),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () =>
            Effect.succeed(Option.some({ projectId, title: by.title } as never)),
        }),
        Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          mergeAnyway: (input, actor) =>
            Effect.sync(() => {
              calls.push([input, actor]);
              return result;
            }),
          liftMergeAfter: () => Effect.sync(() => result),
          snapshot: () => Effect.sync(() => ({ board, items }) as never),
        }),
      );
      const act = (input: Parameters<typeof handleVibeBoard>[0]) =>
        handleVibeBoard(input).pipe(Effect.provide(layer));
      const merge = act({ action: "merge_anyway", itemId, expectedHoldSetAt: at });

      const unread = yield* Effect.flip(act({ action: "merge_anyway", itemId }));
      assert.include(unread.message, "needs expectedHoldSetAt");
      assert.lengthOf(calls, 0);

      result = { ...approved, status: "merging", mergeAfter: null };
      assert.include((yield* merge).detail, 'Merging "Add new field" without waiting.');
      assert.deepStrictEqual(calls, [[{ itemId, expectedSetAt: at }, by]]);

      result = approved;
      items = [
        approved,
        {
          ...approved,
          itemId: VibeItemId.make("item-9"),
          title: "Repair the build",
          status: "needs-you",
          mergePriority: true,
          mergeAfter: null,
        },
      ];
      const behind = "into main automatically once priority merge Repair the build (item-9) lands";
      assert.include((yield* merge).detail, behind);
      assert.include((yield* act({ action: "lift_merge_after", itemId })).detail, behind);
      board = { status: "paused" };
      assert.include((yield* merge).detail, "it merges when the board runs");
    }),
);

it.effect("a chat that manages the board holds, releases and stops merges under its own name", () =>
  Effect.gen(function* () {
    const chatId = ThreadId.make("chat-spring-release");
    const itemId = VibeItemId.make("item-1");
    const by = { kind: "chat", threadId: chatId, title: "Plan the spring release" } as const;
    const calls: Array<unknown> = [];
    const itemWith = (fields: Partial<VibeItem>) =>
      ({ itemId, title: "Show the new field", status: "ready-to-release", ...fields }) as VibeItem;
    const at = "2026-12-28T14:00:00.000Z";
    const layer = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        threadId: chatId,
        providerSessionId: "session-test",
        providerInstanceId: ProviderInstanceId.make("mock-provider"),
        capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration"]),
        issuedAt: 1_700_000_000_000,
      }),
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: () =>
          Effect.succeed(
            Option.some({ projectId: ProjectId.make("project-acme"), title: by.title } as never),
          ),
      }),
      Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(VibeBoards)({
        store: {} as VibeBoardsShape["store"],
        git: {} as VibeBoardsShape["git"],
        setMergeAfter: (input, actor) =>
          Effect.sync(() => {
            calls.push([input, actor]);
            return itemWith({
              mergeAfter: {
                condition: { kind: "time", at },
                reason: "launch day",
                mergeWhenMet: false,
                setBy: actor,
                setAt: at,
              },
            });
          }),
        liftMergeAfter: (id, actor) =>
          Effect.sync(() => {
            calls.push([id, actor]);
            return itemWith({ status: "merging" });
          }),
        setContainedIn: (input, actor) =>
          Effect.sync(() => {
            calls.push([input, actor]);
            return input.containedInItemId === null
              ? itemWith({ status: "queued" })
              : itemWith({
                  status: "queued",
                  mergeAfter: {
                    condition: {
                      kind: "contained",
                      target: {
                        itemId: input.containedInItemId,
                        title: "Add shared schema",
                        state: "waiting",
                      },
                    },
                    mergeWhenMet: false,
                    setBy: actor,
                    setAt: at,
                  },
                });
          }),
        cancelMerge: (id, actor) =>
          Effect.sync(() => {
            calls.push([id, actor]);
            return itemWith({ status: "needs-you" });
          }),
        projectContext: () => Effect.succeed(Option.none()),
        shipRelease: () =>
          Effect.succeed({
            releaseId: "release-1",
            shippedCount: 1,
            heldItems: [
              {
                itemId,
                title: "Show the new field",
                mergeAfter: {
                  condition: { kind: "time", at },
                  reason: "launch day",
                  mergeWhenMet: false,
                  setAt: at,
                },
              },
            ],
          } as never),
      }),
    );
    const act = (input: Parameters<typeof handleVibeBoard>[0]) =>
      handleVibeBoard(input).pipe(Effect.provide(layer));

    const held = yield* act({
      action: "set_merge_after",
      itemId,
      mergeNotBefore: "2026-12-28T09:00:00-05:00",
      mergeHoldReason: "launch day",
    });
    assert.include(held.detail, "Merges 2026-12-28 14:00 UTC: launch day");
    yield* act({ action: "lift_merge_after", itemId });
    yield* act({ action: "cancel_merge", itemId });
    assert.deepStrictEqual(calls, [
      [
        {
          itemId,
          condition: { kind: "time", at: "2026-12-28T09:00:00-05:00" },
          reason: "launch day",
          mergeWhenMet: false,
        },
        by,
      ],
      [itemId, by],
      [itemId, by],
    ]);

    const shipped = yield* act({ action: "ship_release" });
    assert.include(
      shipped.detail,
      '"Show the new field" (Merges 2026-12-28 14:00 UTC: launch day)',
    );

    for (const conditions of [
      {},
      { mergeUntilReleased: true, mergeNotBefore: at },
      { mergeAfterItemIds: [] },
    ]) {
      const refused = yield* Effect.flip(act({ action: "set_merge_after", itemId, ...conditions }));
      assert.include(refused.message, "exactly one of");
    }
    assert.lengthOf(calls, 3);

    const containedInItemId = VibeItemId.make("item-9");
    const marked = yield* act({ action: "set_contained_in", itemId, containedInItemId });
    assert.include(marked.detail, "Contained in Add shared schema");
    yield* act({ action: "clear_contained_in", itemId });
    assert.deepStrictEqual(calls.slice(3), [
      [{ itemId, containedInItemId }, by],
      [{ itemId, containedInItemId: null }, by],
    ]);
    const nameless = yield* Effect.flip(act({ action: "set_contained_in", itemId }));
    assert.include(nameless.message, "needs containedInItemId");
    assert.lengthOf(calls, 5);
  }),
);

it.effect("a chat that manages the board sets and undoes a merge group under its own name", () =>
  Effect.gen(function* () {
    const chatId = ThreadId.make("chat-spring-release");
    const itemId = VibeItemId.make("item-1");
    const mate = VibeItemId.make("item-2");
    const by = { kind: "chat", threadId: chatId, title: "Plan the spring release" } as const;
    const calls: Array<unknown> = [];
    const mergeGroup: VibeMergeGroup = {
      groupId: VibeMergeGroupId.make("group-1"),
      members: [
        { itemId, title: "Show the new field", ready: true },
        { itemId: mate, title: "Add shared schema", ready: false },
      ],
      reason: "one release",
      setBy: by,
      setAt: "2026-12-28T14:00:00.000Z",
    };
    const item = { itemId, title: "Show the new field", status: "ready-to-release" } as VibeItem;
    const layer = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        threadId: chatId,
        providerSessionId: "session-test",
        providerInstanceId: ProviderInstanceId.make("mock-provider"),
        capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration"]),
        issuedAt: 1_700_000_000_000,
      }),
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: () =>
          Effect.succeed(
            Option.some({ projectId: ProjectId.make("project-acme"), title: by.title } as never),
          ),
      }),
      Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(VibeBoards)({
        store: {} as VibeBoardsShape["store"],
        git: {} as VibeBoardsShape["git"],
        setMergeGroup: (input, actor) =>
          Effect.sync(() => {
            calls.push([input, actor]);
            return { ...item, mergeGroup };
          }),
        clearMergeGroup: (id, actor) =>
          Effect.sync(() => {
            calls.push([id, actor]);
            return item;
          }),
        releasePreview: () =>
          Effect.succeed({
            stagedItems: [],
            shippingItems: [],
            targetBranch: "main",
            releaseApproval: "manual",
            groupedItems: [{ itemId, title: item.title, mergeGroup }],
          } as never),
      }),
    );
    const act = (input: Parameters<typeof handleVibeBoard>[0]) =>
      handleVibeBoard(input).pipe(Effect.provide(layer));

    const grouped = yield* act({
      action: "set_merge_group",
      itemId,
      mergeWithItemIds: [mate],
      mergeGroupReason: "one release",
    });
    assert.include(grouped.detail, "Merges together with Add shared schema: one release");
    assert.include(
      (yield* act({ action: "preview_release" })).detail,
      'Left out until their whole merge group is ready: "Show the new field"',
    );
    yield* act({ action: "clear_merge_group", itemId });
    assert.deepStrictEqual(calls, [
      [{ itemId, itemIds: [mate], reason: "one release" }, by],
      [itemId, by],
    ]);
    for (const mergeWithItemIds of [undefined, null, []]) {
      const refused = yield* Effect.flip(
        act({ action: "set_merge_group", itemId, mergeWithItemIds }),
      );
      assert.include(refused.message, "needs mergeWithItemIds");
    }
    assert.lengthOf(calls, 2);
  }),
);

it.effect(
  "vibe_board rejects mutating actions from archived threads and superseded project vibe-steer epochs",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-acme");
      const oldSteerId = ThreadId.make(`vibe-steer:${projectId}`);
      const activeSteerId = ThreadId.make(`vibe-steer:${projectId}:e1`);
      const archivedChatId = ThreadId.make("regular-chat-archived");
      const createdTitles: Array<string> = [];
      const lifecycleByThread = new Map<ThreadId, "active" | "archived" | "deleted" | "absent">([
        [archivedChatId, "archived"],
        [oldSteerId, "active"],
        [activeSteerId, "active"],
      ]);
      let boardSteeringThreadId: ThreadId | null = activeSteerId;

      const callAs = (callerThreadId: ThreadId, input: Parameters<typeof handleVibeBoard>[0]) =>
        handleVibeBoard(input).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("env-test"),
                threadId: callerThreadId,
                providerSessionId: "session-test",
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                capabilities: new Set<McpInvocationContext.McpCapability>([
                  "collaboration",
                  "history",
                ]),
                issuedAt: 1_700_000_000_000,
              }),
              Layer.mock(ProjectionSnapshotQuery)({
                getThreadLifecycleState: (id) =>
                  Effect.succeed(lifecycleByThread.get(id) ?? "absent"),
                getThreadShellById: (id) =>
                  Effect.succeed(
                    lifecycleByThread.get(id) === "active"
                      ? Option.some({ projectId, archivedAt: null } as never)
                      : Option.none(),
                  ),
              }),
              Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
              Layer.mock(VibeBoards)({
                store: {
                  getBoard: () =>
                    Effect.succeed(
                      Option.some({
                        projectId,
                        steeringThreadId: boardSteeringThreadId,
                      } as never),
                    ),
                } as unknown as VibeBoardsShape["store"],
                git: {} as VibeBoardsShape["git"],
                createItem: (createInput) =>
                  Effect.sync(() => {
                    createdTitles.push(createInput.title);
                    return {
                      itemId: VibeItemId.make("item-steer-ok"),
                      projectId,
                      title: createInput.title,
                      description: createInput.description,
                      status: "queued",
                    } as never;
                  }),
              }),
            ),
          ),
        );

      // 1. Archived thread cannot mutate the board.
      const archivedError = yield* Effect.flip(
        callAs(archivedChatId, {
          action: "create_item",
          projectId,
          title: "Should be blocked",
        }),
      );
      assert.strictEqual(archivedError._tag, "VibeToolError");
      assert.include(archivedError.message, "archived");

      // 2. Old project steering epoch superseded by an active newer board.steeringThreadId is rejected.
      const supersededError = yield* Effect.flip(
        callAs(oldSteerId, {
          action: "create_item",
          projectId,
          title: "Stale steering mutation",
        }),
      );
      assert.strictEqual(supersededError._tag, "VibeToolError");
      assert.include(supersededError.message, "superseded");
      assert.deepStrictEqual(createdTitles, []);

      // 3. The active replacement steering epoch is permitted to mutate the board.
      const allowed = yield* callAs(activeSteerId, {
        action: "create_item",
        projectId,
        title: "Current steering mutation",
      });
      assert.strictEqual(allowed.action, "create_item");
      assert.deepStrictEqual(createdTitles, ["Current steering mutation"]);

      // 4. If the old steering epoch itself is archived, it is rejected as archived too.
      lifecycleByThread.set(oldSteerId, "archived");
      const archivedSteerError = yield* Effect.flip(
        callAs(oldSteerId, {
          action: "create_item",
          projectId,
          title: "Archived steering mutation",
        }),
      );
      assert.strictEqual(archivedSteerError._tag, "VibeToolError");
      assert.include(archivedSteerError.message, "archived");

      // 5. If the replacement epoch is archived and the old epoch was explicitly restored, it is allowed.
      lifecycleByThread.set(oldSteerId, "active");
      lifecycleByThread.set(activeSteerId, "archived");
      const restoredAllowed = yield* callAs(oldSteerId, {
        action: "create_item",
        projectId,
        title: "Restored steering mutation",
      });
      assert.strictEqual(restoredAllowed.action, "create_item");
      assert.deepStrictEqual(createdTitles, [
        "Current steering mutation",
        "Restored steering mutation",
      ]);
      boardSteeringThreadId = null;
    }),
);
