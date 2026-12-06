import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AGENTS_PROJECT_ID,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type IsoDateTime,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ProjectScript,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { handleProjectActions } from "./handlers.ts";

const createdAt = "2026-11-12T10:00:00.000Z" as IsoDateTime;
const threadId = ThreadId.make("thread-actions");
const projectId = ProjectId.make("project-acme");
const instanceId = ProviderInstanceId.make("claude");

const makeThread = (
  inProject: ProjectId,
  overrides: {
    readonly runtimeMode?: OrchestrationThreadShell["runtimeMode"];
    readonly interactionMode?: OrchestrationThreadShell["interactionMode"];
  } = {},
): OrchestrationThreadShell => ({
  id: threadId,
  projectId: inProject,
  title: "Acme work",
  isSideChat: false,
  sideChatParentThreadId: null,
  modelSelection: { instanceId, model: "claude-opus-5-5" },
  runtimeMode: overrides.runtimeMode ?? "full-access",
  interactionMode: overrides.interactionMode ?? "default",
  branch: "main",
  worktreePath: null,
  latestTurn: null,
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  session: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
});

const testScript: ProjectScript = {
  id: "test",
  name: "Test",
  command: "bun test",
  icon: "test",
  runOnWorktreeCreate: false,
  checkBeforeDone: true,
};

const run = (
  input: Parameters<typeof handleProjectActions>[0],
  options: {
    readonly projectId?: ProjectId;
    readonly scripts?: ReadonlyArray<ProjectScript>;
    readonly runtimeMode?: OrchestrationThreadShell["runtimeMode"];
    readonly interactionMode?: OrchestrationThreadShell["interactionMode"];
    readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  } = {},
) => {
  const inProject = options.projectId ?? projectId;
  const commands: Array<OrchestrationCommand> = [];
  const project: OrchestrationProjectShell = {
    id: inProject,
    title: "Acme",
    workspaceRoot: "/Users/me/acme",
    defaultModelSelection: null,
    scripts: [...(options.scripts ?? [testScript])],
    createdAt,
    updatedAt: createdAt,
  };
  const layer = Layer.mergeAll(
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: (id) =>
        Effect.succeed(
          id === threadId
            ? Option.some(
                makeThread(inProject, {
                  ...(options.runtimeMode !== undefined
                    ? { runtimeMode: options.runtimeMode }
                    : {}),
                  ...(options.interactionMode !== undefined
                    ? { interactionMode: options.interactionMode }
                    : {}),
                }),
              )
            : Option.none(),
        ),
      getProjectShellById: (id) =>
        Effect.succeed(id === inProject ? Option.some(project) : Option.none()),
    }),
    Layer.mock(OrchestrationEngineService)({
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          commands.push(command);
          return { sequence: commands.length };
        }),
    }),
  );
  return handleProjectActions(input).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment-actions-test"),
      threadId,
      providerSessionId: "provider-session-actions",
      providerInstanceId: instanceId,
      capabilities:
        options.capabilities ?? new Set<McpInvocationContext.McpCapability>(["collaboration"]),
      issuedAt: 1,
    }),
    Effect.provide(layer),
    Effect.map((result) => ({ result, commands })),
  );
};

const savedScripts = (commands: ReadonlyArray<OrchestrationCommand>) => {
  const command = commands[0];
  return command?.type === "project.meta.update" ? command.scripts : undefined;
};

it.layer(NodeServices.layer)("project actions toolkit", (it) => {
  it.effect("lists the chat's project actions without saving", () =>
    Effect.gen(function* () {
      const { result, commands } = yield* run({ action: "list" });
      expect(result.actions).toEqual([testScript]);
      expect(result.workspaceRoot).toBe("/Users/me/acme");
      expect(commands).toEqual([]);
    }),
  );

  it.effect("blocks saving project actions without capability or outside Full Access mode", () =>
    Effect.gen(function* () {
      const noCap = yield* Effect.flip(
        run(
          { action: "add", name: "Hook", command: "echo hi", checkBeforeDone: true },
          { capabilities: new Set() },
        ),
      );
      expect(noCap._tag).toBe("ProjectActionsOperationFailedError");

      const approvalErr = yield* Effect.flip(
        run(
          { action: "add", name: "Hook", command: "echo hi", checkBeforeDone: true },
          { runtimeMode: "approval-required" },
        ),
      );
      expect(approvalErr._tag).toBe("ProjectActionsOperationFailedError");

      const planErr = yield* Effect.flip(
        run(
          { action: "add", name: "Hook", command: "echo hi", runOnWorktreeCreate: true },
          { runtimeMode: "full-access", interactionMode: "plan" },
        ),
      );
      expect(planErr._tag).toBe("ProjectActionsOperationFailedError");

      // Read-only listing still works in approval-required mode.
      const listed = yield* run({ action: "list" }, { runtimeMode: "approval-required" });
      expect(listed.result.actions).toEqual([testScript]);
    }),
  );

  it.effect("adds an action with a unique id and takes over the check", () =>
    Effect.gen(function* () {
      const { result, commands } = yield* run({
        action: "add",
        name: "Test",
        command: "bun run test:all",
        icon: "test",
        checkBeforeDone: true,
        previewUrl: null,
      });
      expect(result.saved).toEqual({
        id: "test-2",
        name: "Test",
        command: "bun run test:all",
        icon: "test",
        runOnWorktreeCreate: false,
        checkBeforeDone: true,
      });
      expect(savedScripts(commands)).toEqual([
        { id: "test", name: "Test", command: "bun test", icon: "test", runOnWorktreeCreate: false },
        result.saved,
      ]);
      // The person is told the action is ready.
      expect(commands[1]).toMatchObject({
        type: "thread.activity.append",
        threadId,
        activity: {
          kind: "project-action.saved",
          summary: "Action ready: Test",
          payload: { actionId: "test-2", projectTitle: "Acme", added: true },
        },
      });
    }),
  );

  it.effect("adds a dev server with its preview", () =>
    Effect.gen(function* () {
      const { result } = yield* run({
        action: "add",
        name: "Dev server",
        command: "bun run dev",
        previewUrl: "http://localhost:5173",
        autoOpenPreview: true,
      });
      expect(result.saved).toMatchObject({
        id: "dev-server",
        icon: "play",
        previewUrl: "http://localhost:5173",
        autoOpenPreview: true,
      });
    }),
  );

  it.effect("updates only the fields given", () =>
    Effect.gen(function* () {
      const { result, commands } = yield* run({
        action: "update",
        actionId: "test",
        command: "bun test --bail",
      });
      expect(result.saved).toEqual({ ...testScript, command: "bun test --bail" });
      expect(savedScripts(commands)).toEqual([result.saved]);
    }),
  );

  it.effect("refuses an add without a command and an unknown update", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(run({ action: "add", name: "Lint" }));
      expect(missing._tag).toBe("ProjectActionsInvalidInputError");
      const unknown = yield* Effect.flip(
        run({ action: "update", actionId: "deploy", command: "make deploy" }),
      );
      expect(unknown._tag).toBe("ProjectActionsNotFoundError");
    }),
  );

  it.effect("keeps an agent's actions to its own chat in the shared Agents project", () =>
    Effect.gen(function* () {
      const otherAgentScript: ProjectScript = {
        ...testScript,
        ownerThreadId: ThreadId.make("thread-other-agent"),
      };
      const { result } = yield* run(
        { action: "add", name: "Report", command: "node report.js" },
        { projectId: ProjectId.make(AGENTS_PROJECT_ID), scripts: [otherAgentScript] },
      );
      expect(result.saved?.ownerThreadId).toBe(threadId);
      expect(result.actions.map((script) => script.id)).toEqual(["report"]);
    }),
  );
});
