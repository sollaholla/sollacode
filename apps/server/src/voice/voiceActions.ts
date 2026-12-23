/**
 * The small things a live voice does itself, at once, instead of handing them to
 * its chat: message, start or stop a chat, file a ticket, pause a board, change a
 * chat's model.
 *
 * Only the host's fast path reaches these, never a device. Each runs through the
 * handler the same tool has for a chat, as the chat the voice speaks for, so
 * every refusal there holds here too. Anything that deletes, approves, releases,
 * spends or reaches outside Solla Code is not here: the chat does that, under
 * its own approvals.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  type OrchestrationThreadShell,
  type OrchestratorSettings,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { isThreadSessionWorking } from "@t3tools/shared/threadWorking";
import { normalizeReference, referenceTokens } from "@t3tools/shared/threadRouting";
import type { VoiceLookupTool } from "@t3tools/shared/voiceLookups";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { handleThreadCollaboration } from "../mcp/toolkits/collaboration/handlers.ts";
import { handleProjectChat } from "../mcp/toolkits/projectChat/handlers.ts";
import { handleVibeBoard } from "../mcp/toolkits/vibe/handlers.ts";
import { handleWorkspaceOrchestration } from "../mcp/toolkits/workspace/handlers.ts";
import { isProviderUsable } from "../mcp/toolkits/workspace/providerUsage.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { located, refuse, type VoiceWorkspace } from "./voiceWorkspace.ts";

export type VoiceAuthority = OrchestratorSettings["authority"];

/** Who acts, and how far the person lets it go by voice. */
export interface VoiceActor {
  /** The chat the voice speaks for. */
  readonly speaksFor: ThreadId;
  readonly authority: VoiceAuthority;
  /** Stopping another chat waits for the person's yes. */
  readonly confirmStops: boolean;
}

const AUTHORITY_RANK: Record<VoiceAuthority, number> = { "read-only": 0, send: 1, full: 2 };

const text = (description: string) => ({ type: "string", description });
const action = (
  name: string,
  minAuthority: VoiceAuthority,
  description: string,
  properties: Record<string, unknown>,
  required: ReadonlyArray<string>,
) => ({
  minAuthority,
  tool: {
    type: "function",
    name,
    description,
    parameters: { type: "object", properties, required, additionalProperties: false },
  } satisfies VoiceLookupTool,
});

const TICKET_TYPES = ["bug", "feature", "chore", "refactor", "docs", "perf"] as const;

/** What each action needs: the levels the orchestrator's own tools ask for the same thing. */
const VOICE_ACTIONS = [
  action(
    "message_chat",
    "send",
    "Pass a message to another chat or agent, or give it something to do. It is sent, not answered here.",
    {
      chat: text("The chat, agent or project, as the person called it."),
      message: text("The whole message, in the person's meaning: the chat can't hear this call."),
    },
    ["chat", "message"],
  ),
  action(
    "start_chat",
    "send",
    "Start a new chat in a project and give it a job.",
    {
      project: text("The project, as the person called it."),
      task: text(
        "Everything the chat needs to do the job, in full: it can't hear this call. Include what the person asked for and any detail they gave.",
      ),
      title: text("A short title for the chat."),
    },
    ["project", "task", "title"],
  ),
  action(
    "file_ticket",
    "send",
    "File a ticket on a project's Vibe board.",
    {
      project: text("The project, as the person called it."),
      title: text("A short title."),
      description: text("What is wanted or wrong, with every detail the person gave."),
      type: {
        type: "string",
        enum: TICKET_TYPES,
        description: "What kind of ticket it is, when clear.",
      },
    },
    ["project", "title", "description"],
  ),
  // Pausing stops every chat at work on the board, so it asks what stopping one does.
  action(
    "set_board",
    "full",
    "Pause a project's Vibe board, which stops the work on it and puts those tickets back in the queue, or set it running again.",
    {
      project: text("The project, as the person called it."),
      status: { type: "string", enum: ["paused", "running"] },
    },
    ["project", "status"],
  ),
  action(
    "stop_chat",
    "full",
    "Stop what a chat is doing right now. Leave chat out to stop your own chat.",
    { chat: text("The chat or agent to stop, as the person called it. Omit for your own.") },
    [],
  ),
  action(
    "set_chat_model",
    "full",
    "Change the model another chat or agent uses, from its next turn on.",
    {
      chat: text("The chat or agent, as the person called it."),
      model: text("The model's name, as the person said it."),
      effort: text("Reasoning effort, only when the person names one: low, medium, high or xhigh."),
    },
    ["chat", "model"],
  ),
] as const;

const ACTION_AUTHORITY = new Map<string, VoiceAuthority>(
  VOICE_ACTIONS.map(({ tool, minAuthority }) => [tool.name, minAuthority]),
);

export const isVoiceAction = (name: string) => ACTION_AUTHORITY.has(name);

const allows = (authority: VoiceAuthority, needed: VoiceAuthority) =>
  AUTHORITY_RANK[authority] >= AUTHORITY_RANK[needed];

/** The tighter of two limits. */
export const lesserAuthority = (left: VoiceAuthority, right: VoiceAuthority): VoiceAuthority =>
  allows(left, right) ? right : left;

/** The actions a voice may be offered at this authority. */
export const voiceActionTools = (authority: VoiceAuthority): ReadonlyArray<VoiceLookupTool> =>
  VOICE_ACTIONS.filter(({ minAuthority }) => allows(authority, minAuthority)).map(
    ({ tool }) => tool,
  );

const encodeArguments = Schema.encodeSync(Schema.UnknownFromJsonString);

/** How long a question such as "should I stop it?" waits for its yes. */
const CONFIRM_WITHIN_MS = 3 * 60_000;
/** What a call did lately, for the voice to remember. */
const MAX_REMEMBERED = 10;

/** What one voice call did and asked, so nothing is done twice or without its yes. */
export interface VoiceCallLog {
  readonly startedAt: number;
  readonly done: Array<{
    readonly requestId: string;
    /** The action and its arguments, so one request never does the same thing twice. */
    readonly call: string;
    readonly said: string;
    /** Whether the chat has been told, so it doesn't do it again. */
    told: boolean;
  }>;
  /** A stop waiting for the person's yes, which only a later request can carry. */
  asked: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly requestId: string;
    readonly at: number;
  } | null;
  /** Whether the person wants news of other chats; null until they say. */
  otherNews: boolean | null;
}

export const startCallLog = (now: number): VoiceCallLog => ({
  startedAt: now,
  done: [],
  asked: null,
  otherNews: null,
});

/** The stop still waiting for a yes, or null. */
export const askedToStop = (log: VoiceCallLog, now: number) =>
  log.asked !== null && now - log.asked.at <= CONFIRM_WITHIN_MS ? log.asked : null;

/** What the voice did that its chat has not heard of; asking marks it as told. */
export function takeUntold(log: VoiceCallLog): ReadonlyArray<string> {
  const untold = log.done.filter((entry) => !entry.told);
  for (const entry of untold) entry.told = true;
  return untold.map((entry) => entry.said);
}

/** Tells the chat what the voice did in its name, so the same request is not done twice. */
export const alreadyDoneNote = (alreadyDone: ReadonlyArray<string>): string =>
  alreadyDone.length === 0
    ? ""
    : [
        "You already did this yourself on the call, so don't do it again:",
        ...alreadyDone.map((said) => `- ${said}`),
      ].join("\n");

/** The model a person means by name, on the chat's own account when that has it. */
export function findModel(
  providers: ReadonlyArray<ServerProvider>,
  currentInstanceId: string,
  spoken: string,
): {
  readonly instanceId: ServerProvider["instanceId"];
  readonly model: string;
  readonly name: string;
} | null {
  const wanted = referenceTokens(spoken);
  if (wanted.length === 0) return null;
  const phrase = normalizeReference(spoken);
  const offered = providers
    .filter(isProviderUsable)
    .toSorted(
      (left, right) =>
        Number(right.instanceId === currentInstanceId) -
        Number(left.instanceId === currentInstanceId),
    )
    .flatMap((provider) =>
      provider.models.map((model) => ({
        instanceId: provider.instanceId,
        model: model.slug,
        name: model.name,
        names: [model.name, model.shortName ?? model.name, model.slug].map(normalizeReference),
      })),
    );
  const found =
    offered.find(({ names }) => names.includes(phrase)) ??
    // "Opus" fits "Opus 5.6"; the first is the provider's newest.
    offered.find(({ names }) =>
      names.some((name) => {
        const words = new Set(name.split(" "));
        return wanted.every((word) => words.has(word));
      }),
    );
  return found === undefined
    ? null
    : { instanceId: found.instanceId, model: found.model, name: found.name };
}

type HandlerServices<F extends (...args: never) => Effect.Effect<unknown, unknown, unknown>> =
  Exclude<Effect.Services<ReturnType<F>>, McpInvocationContext.McpInvocationContext>;

type ActionServices =
  | HandlerServices<typeof handleThreadCollaboration>
  | HandlerServices<typeof handleProjectChat>
  | HandlerServices<typeof handleVibeBoard>
  | HandlerServices<typeof handleWorkspaceOrchestration>;

export const makeVoiceActions = Effect.fn("voice.makeActions")(function* (
  workspace: VoiceWorkspace,
) {
  const environment = yield* ServerEnvironment;
  const projection = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const providerRegistry = yield* ProviderRegistry;
  const context = yield* Effect.context<ActionServices>();
  const relatedMessages: Parameters<typeof handleThreadCollaboration>[1] = new Map();

  const readShell = (threadId: ThreadId) =>
    projection.getThreadShellById(threadId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => refuse("That chat is no longer there."),
          onSome: Effect.succeed,
        }),
      ),
    );

  /** Runs a chat tool's own handler as the chat the voice speaks for. */
  const asChat = Effect.fn("voice.asChat")(function* (chat: OrchestrationThreadShell) {
    const invocation = McpInvocationContext.McpInvocationContext.of({
      environmentId: yield* environment.getEnvironmentId,
      threadId: chat.id,
      providerSessionId: "voice",
      providerInstanceId: chat.modelSelection.instanceId,
      capabilities: new Set(["collaboration"] as const),
      issuedAt: DateTime.toEpochMillis(yield* DateTime.now),
    });
    return <A, E, R extends ActionServices | McpInvocationContext.McpInvocationContext>(
      handled: Effect.Effect<A, E, R>,
    ) =>
      handled.pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideContext(context),
      );
  });

  /** A chat on this computer the person named, for what can only be done here. */
  const findLocalChat = Effect.fn("voice.findLocalChat")(function* (
    speaksFor: ThreadId,
    name: string,
  ) {
    const chat = yield* workspace.findChat(speaksFor, name);
    if (chat.environmentId !== undefined)
      return yield* refuse(
        `"${chat.title}" is on ${chat.computer ?? "another computer"}, so that can't be done from here.`,
      );
    return yield* readShell(chat.threadId);
  });

  const stop = Effect.fn("voice.stopChat")(function* (
    actor: VoiceActor,
    log: VoiceCallLog,
    requestId: string,
    name: string | undefined,
  ) {
    const chat =
      name === undefined
        ? yield* readShell(actor.speaksFor)
        : yield* findLocalChat(actor.speaksFor, name);
    const own = chat.id === actor.speaksFor;
    if (!own && isOrchestratorThreadId(chat.id))
      return yield* refuse("Only the person can stop the orchestrator, from its chat.");
    if (!isThreadSessionWorking(chat))
      return yield* refuse(
        `${own ? "Your own chat" : `"${chat.title}"`} is not working right now.`,
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (!own && actor.confirmStops) {
      const asked = askedToStop(log, now);
      if (asked?.threadId !== chat.id || asked.requestId === requestId) {
        log.asked = { threadId: chat.id, title: chat.title, requestId, at: now };
        return yield* refuse(
          `Not stopped yet. Ask the person whether to stop "${chat.title}", and stop it once they say yes.`,
        );
      }
    }
    log.asked = null;
    // No `server:` prefix: this is the person's own stop, so the chat stays
    // stopped until they, not another chat, put it back to work.
    yield* engine.dispatch({
      type: "thread.turn.interrupt",
      commandId: CommandId.make(`voice-stop:${NodeCrypto.randomUUID()}`),
      threadId: chat.id,
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    });
    return own ? "Stopped your own chat's work." : `Stopped "${chat.title}".`;
  });

  const message = Effect.fn("voice.messageChat")(function* (
    actor: VoiceActor,
    requestId: string,
    name: string,
    words: string,
  ) {
    const chat = yield* workspace.findChat(actor.speaksFor, name);
    if (chat.threadId === actor.speaksFor)
      return yield* refuse("That is your own chat: hand the request over with start_work instead.");
    const sent = `Told "${chat.title}": ${words}`;
    const own = yield* readShell(actor.speaksFor);
    const target =
      chat.environmentId === undefined
        ? Option.getOrNull(yield* projection.getThreadShellById(chat.threadId))
        : null;
    // A chat's own side chats, and its parent, are reached as family.
    if (
      target?.sideChatParentThreadId === actor.speaksFor ||
      own.sideChatParentThreadId === chat.threadId
    ) {
      const run = yield* asChat(own);
      yield* run(
        handleThreadCollaboration(
          { action: "message_related_chat", threadId: chat.threadId, message: words },
          relatedMessages,
        ),
      );
      return sent;
    }
    const result = yield* workspace.consult(
      actor.speaksFor,
      {
        action: "ask",
        threadId: chat.threadId,
        ...located(chat),
        question: words,
        waitMs: 0,
        retryKey: `voice:${requestId}`,
      },
      { reads: false },
    );
    return result.delivery === "failed" ? yield* refuse(result.status) : sent;
  });

  const startChat = Effect.fn("voice.startChat")(function* (
    actor: VoiceActor,
    input: { readonly project: string; readonly task: string; readonly title: string },
  ) {
    const project = yield* workspace.findProject(actor.speaksFor, input.project);
    const title = input.title.slice(0, 120);
    if (project.environmentId !== undefined) {
      yield* workspace.consult(
        actor.speaksFor,
        {
          action: "ask",
          projectId: project.projectId,
          ...located(project),
          title,
          question: input.task,
          waitMs: 0,
        },
        { reads: false },
      );
      return `Started a chat called "${title}" in ${project.title} on ${project.computer ?? "another computer"}.`;
    }
    const run = yield* asChat(yield* readShell(actor.speaksFor));
    yield* run(
      handleProjectChat({
        action: "start",
        projectId: project.projectId,
        task: input.task,
        title,
      }),
    );
    return `Started a chat called "${title}" in ${project.title}.`;
  });

  /** Does one action and says what happened, or fails with why it did not. */
  const act = Effect.fn("voice.act")(function* (
    actor: VoiceActor,
    log: VoiceCallLog,
    requestId: string,
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) {
    const needed = ACTION_AUTHORITY.get(name);
    if (needed === undefined) return yield* refuse(`There is no action called ${name}.`);
    if (!allows(actor.authority, needed))
      return yield* refuse("The person's settings don't allow that by voice.");
    const optional = (key: string) => {
      const value = args[key];
      return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
    };
    const required = (key: string) => {
      const value = optional(key);
      return value === undefined ? refuse(`${name} needs ${key}.`) : Effect.succeed(value);
    };
    switch (name) {
      case "message_chat":
        return yield* message(
          actor,
          requestId,
          yield* required("chat"),
          yield* required("message"),
        );
      case "start_chat":
        return yield* startChat(actor, {
          project: yield* required("project"),
          task: yield* required("task"),
          title: yield* required("title"),
        });
      case "file_ticket": {
        const title = yield* required("title");
        const description = yield* required("description");
        const project = yield* workspace.findBoardProject(
          actor.speaksFor,
          yield* required("project"),
        );
        const run = yield* asChat(yield* readShell(actor.speaksFor));
        const type = TICKET_TYPES.find((known) => known === optional("type"));
        const { detail } = yield* run(
          handleVibeBoard({
            action: "create_item",
            projectId: project.projectId,
            title,
            description,
            ...(type === undefined ? {} : { itemType: type }),
          }),
        );
        return `${detail} It is on the ${project.title} board.`;
      }
      case "set_board": {
        const status = yield* required("status");
        if (status !== "paused" && status !== "running")
          return yield* refuse("A board is either paused or running.");
        const project = yield* workspace.findBoardProject(
          actor.speaksFor,
          yield* required("project"),
        );
        const run = yield* asChat(yield* readShell(actor.speaksFor));
        yield* run(
          handleVibeBoard({ action: "update_board", projectId: project.projectId, status }),
        );
        return status === "paused"
          ? `Paused the ${project.title} board. Work in progress stopped and went back to the queue.`
          : `The ${project.title} board is running.`;
      }
      case "stop_chat":
        return yield* stop(actor, log, requestId, optional("chat"));
      default: {
        const chat = yield* findLocalChat(actor.speaksFor, yield* required("chat"));
        const spoken = yield* required("model");
        const effort = optional("effort")?.toLowerCase();
        const model = findModel(
          yield* providerRegistry.getProviders,
          chat.modelSelection.instanceId,
          spoken,
        );
        if (model === null)
          return yield* refuse(`No account that is signed in here has a model called "${spoken}".`);
        const run = yield* asChat(yield* readShell(actor.speaksFor));
        yield* run(
          handleWorkspaceOrchestration({
            action: "set_thread_model",
            threadId: chat.id,
            instanceId: model.instanceId,
            model: model.model,
            ...(effort === undefined ? {} : { effort }),
            reason: "The person asked for it on a voice call.",
          }),
        );
        return `"${chat.title}" uses ${model.name}${effort === undefined ? "" : ` at ${effort} effort`} from its next turn.`;
      }
    }
  });

  /**
   * Does one action of a call. Once begun it runs to its end and is noted, even
   * when the request it belongs to is dropped, so a retry never does it again.
   */
  const run = (
    actor: VoiceActor,
    log: VoiceCallLog,
    requestId: string,
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) =>
    Effect.suspend(() => {
      const call = `${name} ${encodeArguments(args)}`;
      const before = log.done.find((entry) => entry.requestId === requestId && entry.call === call);
      if (before !== undefined) return Effect.succeed(before.said);
      return act(actor, log, requestId, name, args).pipe(
        Effect.tap((said) => {
          log.done.push({ requestId, call, said, told: false });
          if (log.done.length > MAX_REMEMBERED) log.done.shift();
          return Effect.logInfo("voice action done", { action: name });
        }),
      );
    }).pipe(Effect.uninterruptible);

  return { run };
});
