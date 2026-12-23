/**
 * A made-up workspace a live voice can be run against: a scripted fast model in
 * front of the real lookups and actions, and everything they changed on record.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type OrchestrationCommand,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/unstable/http";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadHistoryQuery } from "../mcp/toolkits/history/ThreadHistoryQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { VmAgentCollaborationStore } from "../persistence/Services/VmAgentCollaborations.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { RelayedEnvironments } from "../relay/RelayedEnvironments.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import { VibeBoards } from "../vibe/VibeBoards.ts";
import { AgentCalls } from "../vm/AgentCalls.ts";
import type { QuickAnswerRequest } from "./VoiceLookups.ts";

export const SCOUT = ThreadId.make("thread-scout");
export const TILES = ThreadId.make("thread-tiles");

/** `minutes` past the start of the test clock's day. */
export const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(minutes * 60_000));

const CLAUDE = ProviderInstanceId.make("claude");
const provider = (instanceId: string, models: ReadonlyArray<readonly [string, string]>) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "1",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: at(0),
    availability: "available",
    models: models.map(([slug, name]) => ({ slug, name, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
  }) satisfies ServerProvider;

export const thread = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id: ThreadId.make(id),
  projectId: "project-racer",
  title,
  modelSelection: { instanceId: CLAUDE, model: "opus-9" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: at(0),
  updatedAt: at(0),
  latestUserMessageAt: at(0),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  session: null,
  pendingWork: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  ...over,
});

/** What a thread looks like while its turn runs, since `minutes`. */
export const running = (minutes: number, turnId = "turn-1") => ({
  session: { status: "running", activeTurnId: turnId, lastError: null, updatedAt: at(minutes) },
  latestTurn: {
    turnId,
    state: "running",
    requestedAt: at(minutes),
    startedAt: at(minutes),
    completedAt: null,
    assistantMessageId: null,
  },
});

export const ticket = (title: string, status: string, over: Record<string, unknown> = {}) => ({
  itemId: `item-${title}`,
  projectId: "project-racer",
  title,
  description: "",
  status,
  attention: null,
  submittedSummary: null,
  reviewRound: 0,
  updatedAt: at(0),
  ...over,
});

const decodeBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeArguments = Schema.encodeSync(Schema.UnknownFromJsonString);

/** What the model was told besides its rules. */
export const told = (body: Record<string, unknown> | undefined) =>
  encodeArguments(body?.input ?? null);

/** The model says something. */
export const says = (text: string) => ({
  type: "message",
  content: [{ type: "output_text", text }],
});
/** The model calls a tool. */
export const calls = (name: string, args: Record<string, unknown> = {}) => ({
  type: "function_call",
  call_id: `call-${name}`,
  name,
  arguments: encodeArguments(args),
});

type ModelTurn = ReadonlyArray<unknown> | Response | "never answers";

export const voiceWorld = () => {
  const world = {
    key: Option.some("k") as Option.Option<string>,
    threads: [
      thread(SCOUT, "Scout", { projectId: "solla-agents" }),
      thread(TILES, "Terrain tiles", running(0)),
      thread("thread-pricing", "Pricing page", { projectId: "project-shop" }),
    ],
    messages: [] as ReadonlyArray<unknown>,
    activities: [] as ReadonlyArray<unknown>,
    tasks: [] as ReadonlyArray<{ readonly detail: string | null; readonly startedAt: string }>,
    tickets: [] as ReadonlyArray<ReturnType<typeof ticket>>,
    /** What the model does, one turn per request to it. */
    model: [] as Array<ModelTurn>,
    /** Runs before each command is taken, for one that hangs or fails. */
    beforeDispatch: Effect.void as Effect.Effect<void>,
    /** The requests the model got. */
    asked: [] as Array<Record<string, unknown>>,
    commands: [] as Array<OrchestrationCommand>,
    boardCalls: [] as Array<unknown>,
  };
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    world.asked.push(decodeBody(new TextDecoder().decode(init?.body as Uint8Array)));
    const turn = world.model.shift() ?? [];
    if (turn === "never answers") return new Promise<Response>(() => {});
    return turn instanceof Response ? turn : Response.json({ output: turn });
  }) as typeof globalThis.fetch;
  const find = (threadId: ThreadId) =>
    Option.fromNullishOr(world.threads.find((entry) => entry.id === threadId) as never);
  const layer = Layer.mergeAll(
    FetchHttpClient.layer,
    Layer.mock(ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-here")),
      getDescriptor: Effect.succeed({ label: "Studio Mac" } as never),
    }),
    Layer.mock(ServerSecretStore)({
      get: () =>
        Effect.sync(() => Option.map(world.key, (value) => new TextEncoder().encode(value))),
    }),
    Layer.mock(VmAgentStore)({
      list: () => Effect.succeed([]),
      getByThreadId: () => Effect.succeed(Option.none()),
    }),
    Layer.mock(ProviderRegistry)({
      getProviders: Effect.succeed([
        provider("other", [["opus-9", "Opus 9"]]),
        provider("claude", [
          ["opus-9", "Opus 9"],
          ["sonnet-9", "Sonnet 9"],
        ]),
      ]),
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getShellSnapshot: () =>
        Effect.sync(
          () =>
            ({
              snapshotSequence: 1,
              updatedAt: at(0),
              projects: [
                { id: "project-racer", title: "Acme Racer", workspaceRoot: "/Users/me/racer" },
                { id: "project-shop", title: "Acme Shop", workspaceRoot: "/Users/me/shop" },
                { id: "solla-agents", title: "Agents", workspaceRoot: "/Users/me/agents" },
              ],
              threads: world.threads,
            }) as never,
        ),
      getThreadShellById: (threadId) => Effect.sync(() => find(threadId)),
      getThreadDetailById: () =>
        Effect.sync(() =>
          Option.some({
            messages: world.messages,
            activities: world.activities,
            proposedPlans: [],
            taskTitle: null,
          } as never),
        ),
      getThreadMessageById: () => Effect.succeed(Option.none()),
      getMessageDeliveryReceipt: () => Effect.succeed(null),
      getThreadProviderTurnForMessage: () => Effect.succeed(Option.none()),
      isThreadStoppedByPerson: () => Effect.succeed(false),
      getTurnTrigger: () => Effect.succeed(Option.none()),
      listRunningBackgroundTasks: () => Effect.sync(() => world.tasks as never),
    }),
    Layer.mock(OrchestrationEngineService)({
      dispatch: (command) =>
        Effect.suspend(() => world.beforeDispatch).pipe(
          Effect.map(() => ({ sequence: world.commands.push(command) })),
        ),
      streamDomainEvents: Stream.never,
    }),
    Layer.mock(RelayedEnvironments)({ sources: Effect.succeed([]) }),
    Layer.mock(ThreadHistoryQuery)({
      query: () => Effect.succeed({ entries: [], pagination: { nextCursor: null } } as never),
    }),
    Layer.mock(VibeBoards)({
      store: {} as never,
      git: {} as never,
      overview: Effect.sync(
        () =>
          ({
            boards: [
              {
                projectId: "project-racer",
                status: "running",
                counts: { queued: 1 },
                activeTitles: ["Lap timer"],
              },
            ],
          }) as never,
      ),
      snapshot: () =>
        Effect.sync(() => ({ board: { status: "running" }, items: world.tickets }) as never),
      itemDetail: (itemId) =>
        Effect.sync(
          () =>
            ({
              item: world.tickets.find((item) => item.itemId === itemId),
              notes: [{ createdAt: at(1), text: "Started." }],
              reviews: [],
            }) as never,
        ),
      createItem: (input) =>
        Effect.sync(() => {
          world.boardCalls.push(input);
          return ticket(input.title, "queued") as never;
        }),
      updateBoard: (input) =>
        Effect.sync(() => {
          world.boardCalls.push(input);
          return { board: { ...input, allowedTags: null }, items: world.tickets } as never;
        }),
    }),
    Layer.mock(VmAgentCollaborationStore)({}),
    Layer.mock(TerminalManager)({}),
    Layer.mock(AgentCalls)({}),
    ServerSettingsService.layerTest(),
    SqlitePersistenceMemory,
    NodeServices.layer,
  ).pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch)));
  return { world, layer };
};

/** One request to the voice of Scout, which may do anything a voice can. */
export const request = (
  requestId: string,
  over: Partial<QuickAnswerRequest> = {},
): QuickAnswerRequest => ({
  callId: "call-1",
  requestId,
  speaksFor: SCOUT,
  speakerName: "Scout",
  authority: "full",
  confirmStops: true,
  canWorkAlongside: true,
  tellsOtherNews: false,
  transcript: "user [0-900ms]: Hello?",
  ...over,
});
