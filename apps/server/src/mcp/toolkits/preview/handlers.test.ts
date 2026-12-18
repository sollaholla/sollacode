// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../../../config.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import {
  PREVIEW_WAIT_SLICE_MS,
  boundedPreviewWaitMs,
  evaluateToFile,
  normalizePreviewOpenInput,
} from "./handlers.ts";

describe("normalizePreviewOpenInput", () => {
  it("opens the inline preview and reuses the current tab by default", () => {
    expect(normalizePreviewOpenInput({})).toEqual({
      open: true,
      reuseExistingTab: true,
      show: true,
    });
  });

  it("preserves an explicit background-only opt-out", () => {
    expect(normalizePreviewOpenInput({ open: false })).toEqual({
      open: false,
      reuseExistingTab: true,
      show: false,
    });
  });

  it("supports show as a legacy alias while preferring open", () => {
    expect(normalizePreviewOpenInput({ show: false })).toEqual({
      open: false,
      reuseExistingTab: true,
      show: false,
    });
    expect(normalizePreviewOpenInput({ open: true, show: false })).toEqual({
      open: true,
      reuseExistingTab: true,
      show: true,
    });
  });
});

describe("boundedPreviewWaitMs", () => {
  it("serves a long wait one slice at a time so the call answers inside the MCP budget", () => {
    // 120s default for a download wait: the MCP client gives up at 60s and
    // discards the answer the desktop then produces.
    expect(boundedPreviewWaitMs(undefined, 120_000)).toBe(PREVIEW_WAIT_SLICE_MS);
    expect(boundedPreviewWaitMs(600_000, 120_000)).toBe(PREVIEW_WAIT_SLICE_MS);
    expect(boundedPreviewWaitMs(60_000, 15_000)).toBe(PREVIEW_WAIT_SLICE_MS);
  });

  it("leaves a short wait alone", () => {
    expect(boundedPreviewWaitMs(undefined, 15_000)).toBe(15_000);
    expect(boundedPreviewWaitMs(2_500, 15_000)).toBe(2_500);
    expect(boundedPreviewWaitMs(0.4, 15_000)).toBe(1);
  });

  it("stays under the client's limit with room for the hop back", () => {
    expect(PREVIEW_WAIT_SLICE_MS).toBeLessThan(60_000);
  });
});

describe("evaluateToFile workspace write gating", () => {
  const iso = "2026-08-22T10:00:00.000Z";
  const threadId = ThreadId.make("thread-preview-save");
  const projectId = ProjectId.make("project-preview-save");

  const runEvaluateToFile = (options: {
    readonly workspaceRoot: string;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly saveTo: string;
    readonly evalResult?: unknown;
  }) => {
    const configLayer = ServerConfig.ServerConfig.layerTest(options.workspaceRoot, {
      prefix: "t3-preview-save-test-",
    }).pipe(Layer.provideMerge(NodeServices.layer));
    const projectionLayer = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.succeed(
          Option.some({
            id: threadId,
            projectId,
            title: "Preview test",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: options.runtimeMode,
            interactionMode: options.interactionMode,
            branch: null,
            worktreePath: null,
            latestTurn: null,
            createdAt: iso,
            updatedAt: iso,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            session: null,
            latestUserMessageAt: iso,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
          }),
        ),
      getProjectShellById: () =>
        Effect.succeed(
          Option.some({
            id: projectId,
            title: "Acme",
            workspaceRoot: options.workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: iso,
            updatedAt: iso,
          }),
        ),
    });
    const brokerLayer = Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
      invoke: () => Effect.succeed((options.evalResult ?? "saved-content") as never),
      mediaHostFor: () => undefined,
    });
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("env-preview-save"),
      threadId,
      providerSessionId: "session-preview-save",
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
      issuedAt: 1,
    };
    return evaluateToFile({ expression: "'saved-content'" }, options.saveTo).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provide(Layer.mergeAll(configLayer, projectionLayer, brokerLayer)),
    );
  };

  it.effect(
    "refuses workspace writes in plan or approval-required modes while allowing temp writes",
    () =>
      Effect.gen(function* () {
        const workspaceRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "preview-ws-")),
        );
        const scratchTempDir = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "preview-plan-ok-")),
        );
        const workspaceTarget = NodePath.join(workspaceRoot, "renders", "out.txt");
        const tempTarget = NodePath.join(scratchTempDir, "out.txt");

        return yield* Effect.gen(function* () {
          const planErr = yield* Effect.flip(
            runEvaluateToFile({
              workspaceRoot,
              runtimeMode: "full-access",
              interactionMode: "plan",
              saveTo: workspaceTarget,
            }),
          );
          expect(planErr._tag).toBe("PreviewAutomationSaveRefusedError");
          expect(planErr.message).toMatch(/temp folder/);
          expect(NodeFS.existsSync(workspaceTarget)).toBe(false);

          const approvalErr = yield* Effect.flip(
            runEvaluateToFile({
              workspaceRoot,
              runtimeMode: "approval-required",
              interactionMode: "default",
              saveTo: workspaceTarget,
            }),
          );
          expect(approvalErr._tag).toBe("PreviewAutomationSaveRefusedError");
          expect(approvalErr.message).toMatch(/temp folder/);
          expect(NodeFS.existsSync(workspaceTarget)).toBe(false);

          // Temp folder remains seamlessly writable even in plan mode.
          const ok = yield* runEvaluateToFile({
            workspaceRoot,
            runtimeMode: "approval-required",
            interactionMode: "plan",
            saveTo: tempTarget,
          });
          expect(NodeFS.readFileSync(ok.savedTo, "utf8")).toBe("saved-content");

          // Full-access non-plan chat writes inside workspace seamlessly, but still cannot overwrite t3.json.
          const allowed = yield* runEvaluateToFile({
            workspaceRoot,
            runtimeMode: "full-access",
            interactionMode: "default",
            saveTo: workspaceTarget,
          });
          expect(NodeFS.readFileSync(allowed.savedTo, "utf8")).toBe("saved-content");

          const t3JsonErr = yield* Effect.flip(
            runEvaluateToFile({
              workspaceRoot,
              runtimeMode: "full-access",
              interactionMode: "default",
              saveTo: NodePath.join(workspaceRoot, "t3.json"),
            }),
          );
          expect(t3JsonErr._tag).toBe("PreviewAutomationSaveRefusedError");
          expect(t3JsonErr.message).toMatch(/repository metadata/);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              NodeFS.rmSync(scratchTempDir, { recursive: true, force: true });
              NodeFS.rmSync(workspaceRoot, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );
});
