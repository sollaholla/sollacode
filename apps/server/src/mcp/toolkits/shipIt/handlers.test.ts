import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  SHIP_IT_CTA_ACTIVITY_KIND,
  ServerSettingsError,
  ThreadId,
  type IsoDateTime,
  type OrchestrationCommand,
  type OrchestrationMessage,
  type OrchestrationThread,
  type ProviderInteractionMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { handlePresentShipIt } from "./handlers.ts";
import { ShipItThreadNotFoundError } from "./types.ts";

const createdAt = "2026-11-21T10:00:00.000Z" as IsoDateTime;
const threadId = ThreadId.make("thread-ship-it");
const projectId = ProjectId.make("project-acme");
const instanceId = ProviderInstanceId.make("claude");

const makeThread = (
  messages: ReadonlyArray<OrchestrationMessage> = [],
  interactionMode: ProviderInteractionMode = "default",
): OrchestrationThread => ({
  id: threadId,
  projectId,
  title: "Acme deploy",
  isSideChat: false,
  sideChatParentThreadId: null,
  modelSelection: { instanceId, model: "claude-opus-5-5" },
  runtimeMode: "full-access",
  interactionMode,
  branch: "main",
  worktreePath: null,
  latestTurn: null,
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  messages: [...messages],
  proposedPlans: [],
  activities: [],
  checkpoints: [],
  session: null,
});

const run = (
  input: Parameters<typeof handlePresentShipIt>[0],
  options: {
    readonly missingThread?: boolean;
    readonly messages?: ReadonlyArray<OrchestrationMessage>;
    readonly interactionMode?: ProviderInteractionMode;
    readonly agentModeAutoShip?: boolean;
    readonly settingsReadError?: boolean;
  } = {},
) => {
  const commands: Array<OrchestrationCommand> = [];
  const settingsLayer = options.settingsReadError
    ? Layer.mock(ServerSettingsService)({
        getSettings: Effect.fail(
          new ServerSettingsError({
            settingsPath: "<test>",
            operation: "read-file",
            cause: new Error("corrupt settings"),
          }),
        ),
      })
    : ServerSettingsService.layerTest(
        options.agentModeAutoShip === undefined
          ? {}
          : { agentModeAutoShip: options.agentModeAutoShip },
      );
  const layer = Layer.mergeAll(
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadDetailById: (id) =>
        Effect.succeed(
          !options.missingThread && id === threadId
            ? Option.some(makeThread(options.messages, options.interactionMode))
            : Option.none(),
        ),
    }),
    Layer.mock(OrchestrationEngineService)({
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          commands.push(command);
          return { sequence: commands.length };
        }),
    }),
    settingsLayer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-test"),
      threadId,
      providerSessionId: "session-test",
      providerInstanceId: instanceId,
      capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration"]),
      issuedAt: 1_700_000_000_000,
    }),
    NodeServices.layer,
  );
  return handlePresentShipIt(input).pipe(
    Effect.provide(layer),
    Effect.map((result) => ({ result, commands })),
  );
};

it.effect("appends a Ship it CTA activity with defaults, summary, and baselineUserMessageId", () =>
  Effect.gen(function* () {
    const { result, commands } = yield* run(
      {
        summary: "Deploy Acme Web v2.4 to production",
      },
      {
        messages: [
          {
            id: MessageId.make("msg-u1"),
            role: "user",
            text: "Prepare v2.4 for production",
            turnId: null,
            streaming: false,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: MessageId.make("msg-settings"),
            role: "user",
            text: "Settings updated: fast mode on",
            turnId: null,
            streaming: false,
            createdAt,
            updatedAt: createdAt,
          },
        ],
      },
    );

    expect(result.status).toBe("presented");
    expect(result.label).toBe("Ship it");
    expect(result.prompt).toBe("Ship it");
    expect(result.summary).toBe("Deploy Acme Web v2.4 to production");
    expect(commands).toHaveLength(1);
    const command = commands[0];
    expect(command?.type).toBe("thread.activity.append");
    if (command?.type === "thread.activity.append") {
      expect(command.activity.kind).toBe(SHIP_IT_CTA_ACTIVITY_KIND);
      expect(command.activity.payload).toMatchObject({
        ctaId: result.ctaId,
        label: "Ship it",
        prompt: "Ship it",
        summary: "Deploy Acme Web v2.4 to production",
        baselineUserMessageId: "msg-u1",
      });
    }
  }),
);

it.effect(
  "omits baselineUserMessageId when the 25-message tail window has only non-user messages",
  () =>
    Effect.gen(function* () {
      const assistantTail: OrchestrationMessage[] = Array.from({ length: 25 }, (_, index) => ({
        id: MessageId.make(`msg-a-${index}`),
        role: "assistant",
        text: `Step ${index}`,
        turnId: null,
        streaming: false,
        createdAt,
        updatedAt: createdAt,
      }));
      const { commands } = yield* run({}, { messages: assistantTail });
      expect(commands).toHaveLength(1);
      const command = commands[0];
      expect(command?.type).toBe("thread.activity.append");
      if (command?.type === "thread.activity.append") {
        expect(command.activity.payload).not.toHaveProperty("baselineUserMessageId");
      }
    }),
);

it.effect(
  "auto-ships immediately in Agent mode by default (agentModeAutoShip defaults to true)",
  () =>
    Effect.gen(function* () {
      const { result, commands } = yield* run(
        { summary: "Deploy Acme Web v2.5" },
        { interactionMode: "agent" },
      );

      expect(result.status).toBe("auto_shipped");
      expect(result.message).toContain("auto-ship is enabled");
      expect(commands).toHaveLength(1);
      const command = commands[0];
      expect(command?.type).toBe("thread.activity.append");
      if (command?.type === "thread.activity.append") {
        expect(command.activity.payload).toMatchObject({
          ctaId: result.ctaId,
          autoShipped: true,
          summary: "Deploy Acme Web v2.5",
        });
      }
    }),
);

it.effect("waits for confirmation in Agent mode when agentModeAutoShip is turned off", () =>
  Effect.gen(function* () {
    const { result, commands } = yield* run(
      { summary: "Deploy Acme Web v2.5" },
      { interactionMode: "agent", agentModeAutoShip: false },
    );

    expect(result.status).toBe("presented");
    expect(commands).toHaveLength(1);
    const command = commands[0];
    if (command?.type === "thread.activity.append") {
      expect(command.activity.payload).not.toHaveProperty("autoShipped");
    }
  }),
);

it.effect("waits for confirmation in plan mode and fails closed when settings cannot be read", () =>
  Effect.gen(function* () {
    const planRun = yield* run({}, { interactionMode: "plan" });
    expect(planRun.result.status).toBe("presented");

    const errorRun = yield* run({}, { interactionMode: "agent", settingsReadError: true });
    expect(errorRun.result.status).toBe("presented");
  }),
);

it.effect("fails with ShipItThreadNotFoundError when the thread does not exist", () =>
  Effect.gen(function* () {
    const error = yield* run({}, { missingThread: true }).pipe(Effect.flip);
    expect(error).toBeInstanceOf(ShipItThreadNotFoundError);
  }),
);
