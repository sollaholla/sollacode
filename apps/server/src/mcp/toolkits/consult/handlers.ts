import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorProjectId, isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { makeRemoteThreadId, parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ModelSelection,
  ORCHESTRATOR_THREAD_TITLE,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ProviderInteractionMode,
  type RelayedEnvironmentSource,
  type RuntimeMode,
  ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { RelayedEnvironments } from "../../../relay/RelayedEnvironments.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  clampInteractionMode,
  clampRuntimeMode,
  defaultChildInteractionMode,
  isInteractionModeEscalation,
  isRuntimeModeMorePermissive,
  startedChatRuntimeMode,
} from "../../runtimeModeCeiling.ts";
import * as ThreadHistoryQuery from "../history/ThreadHistoryQuery.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { resolveOwningVmAgent } from "../../../vm/owningAgent.ts";
import { threadRenameIdentityFields } from "@t3tools/shared/threadTitleAliases";
import { resolveRelatedChats } from "../collaboration/relationships.ts";
import { callConnectedComputer } from "./remoteClient.ts";
import { beginAskWait, endAskWait, noteAskAnswered } from "../../../spawnedChats/askWaits.ts";
import { WorkspaceConsultToolkit } from "./tools.ts";
import {
  type ConsultMessage,
  type RemoteConsultCaller,
  type RemoteConsultRequest,
  type ConsultSearchMatch,
  WorkspaceConsultFailedError,
  WorkspaceConsultInvalidInputError,
  WorkspaceConsultNotFoundError,
  WorkspaceConsultRefusedError,
  WorkspaceConsultUnavailableError,
  type WorkspaceConsultError,
  type WorkspaceConsultInput,
  type WorkspaceConsultResult,
} from "./types.ts";

/** Ceiling on how long one `ask` may block before handing back a poll instead. */
const MAX_WAIT_MS = 120_000;
const DEFAULT_WAIT_MS = 60_000;
const DEFAULT_MESSAGE_LIMIT = 10;
const MAX_MESSAGE_LIMIT = 50;
/** Newest messages one reply check reads: the reply is always among the latest. */
const REPLY_READ_LIMIT = 20;
/** Default character limit per message returned by `ask` / `read_thread`. */
const DEFAULT_MESSAGE_CHARS = 16_000;
const MIN_MESSAGE_CHARS = 200;
const MAX_MESSAGE_CHARS_LIMIT = 120_000;
/** Chats that may be blocked waiting on one request before the next must answer itself. */
const MAX_RELAY_DEPTH = 3;
/** Longest sender chain walked looking for the person who started a request. */
const MAX_CHAIN_HOPS = 4;
/** Chats whose own senders one upstream walk may read. */
const MAX_CHAIN_LOOKUPS = 16;
/** Sliding-window budget of `ask`s per calling chat. */
const MAX_ASKS_PER_WINDOW = 20;
const ASK_WINDOW_MS = 10 * 60_000;
/** Unarchived threads one chat may have opened with `ask` + projectId. */
const MAX_OPEN_CREATED_THREADS = 10;
/** Delegated work runs in these threads; they answer only through agent_collaboration. */
const DELEGATION_WORKER_THREAD_PREFIX = "delegation-worker:";
/** The sender label for a chat with no usable title of its own. */
const ANOTHER_CHAT_LABEL = "Another chat";
/** Conversations one `search_threads` page looks through. */
const SEARCH_THREADS_PER_PAGE = 25;
/** Matches one `search_threads` page returns, and how many one conversation may add. */
const SEARCH_MATCHES_PER_PAGE = 12;
const SEARCH_MATCHES_PER_THREAD = 3;
/** The database is read synchronously, so a page stops early rather than hold the server. */
const SEARCH_BUDGET_MS = 1_500;
const SEARCH_EXCERPT_CHARS = 400;
/** How long a list waits for each connected computer before reporting it unreachable. */
const COMPUTER_LIST_TIMEOUT_MS = 6_000;
/** How long a read, or the network around an `ask`'s own wait, may take. */
const COMPUTER_CALL_TIMEOUT_MS = 15_000;

/**
 * Recent `ask` times per calling chat, for the sliding-window rate limit. One
 * log lives as long as the handlers layer, shared by every invocation.
 */
export type ConsultAskLog = Map<ThreadId, ReadonlyArray<number>>;

/**
 * Chats currently blocked in a waiting `ask`, by the sender id their message
 * records, counting overlapping waits. A wait blocks the sender's turn inside
 * this very server process (for at most {@link MAX_WAIT_MS}), so being absent
 * here means nobody is waiting: the entry is added before the question is
 * dispatched and removed when the reply lands, the wait runs out, or the
 * asking fiber dies. A send-only ask (`waitMs` 0) never registers.
 */
export type ConsultWaitRegistry = Map<ThreadId, number>;

/**
 * The one registry this server process keeps. Unlike the ask logs, which keep
 * separate budgets per entry point, every entry point must share this: a walk
 * answering a remote or voice call has to see a wait a local chat registered.
 */
export const processConsultWaits: ConsultWaitRegistry = new Map();

export interface ConsultDirectReplyWaiter {
  readonly deferred: Deferred.Deferred<string>;
}

/**
 * Live `ask` calls waiting on a target thread, keyed by `(targetThreadId, askerThreadId)`.
 * When the target thread replies back with `waitMs: 0`, we resolve the asker's
 * live wait directly instead of rejecting it as a loop or interrupting the asker.
 */
export type ConsultDirectReplyRegistry = Map<string, Array<ConsultDirectReplyWaiter>>;

export const processConsultDirectReplies: ConsultDirectReplyRegistry = new Map();

const directReplyKey = (targetThreadId: ThreadId, askerThreadId: ThreadId): string =>
  `${targetThreadId}\u0000${askerThreadId}`;

const resolveMaxChars = (value: number | undefined): number =>
  value === undefined || !Number.isFinite(value)
    ? DEFAULT_MESSAGE_CHARS
    : Math.min(MAX_MESSAGE_CHARS_LIMIT, Math.max(MIN_MESSAGE_CHARS, Math.trunc(value)));

const resolveCharOffset = (value: number | undefined): number =>
  value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, Math.trunc(value));

const truncationHint = (
  threadId: ThreadId,
  messageId: MessageId | undefined,
  nextCharOffset: number,
  totalChars: number,
): string =>
  messageId !== undefined
    ? `…[truncated at ${nextCharOffset}/${totalChars} chars — call workspace_consult read_thread with threadId "${threadId}", messageId "${messageId}", charOffset ${nextCharOffset} (and optional maxChars up to ${MAX_MESSAGE_CHARS_LIMIT}) to read the rest]`
    : `…[truncated at ${nextCharOffset}/${totalChars} chars — call workspace_consult read_thread with threadId "${threadId}" and maxChars up to ${MAX_MESSAGE_CHARS_LIMIT} to read more]`;

const sliceConsultText = (
  fullText: string,
  options: {
    readonly threadId: ThreadId;
    readonly messageId?: MessageId | undefined;
    readonly charOffset: number;
    readonly maxChars: number;
  },
): {
  readonly text: string;
  readonly textChars: number;
  readonly truncated: boolean;
  readonly nextCharOffset?: number;
} => {
  const total = fullText.length;
  const start = Math.min(options.charOffset, total);
  const end = Math.min(total, start + options.maxChars);
  const body = fullText.slice(start, end);
  if (end >= total) {
    return { text: body, textChars: total, truncated: false };
  }
  return {
    text: `${body}${truncationHint(options.threadId, options.messageId, end, total)}`,
    textChars: total,
    truncated: true,
    nextCharOffset: end,
  };
};

const isWorkingThread = (thread: OrchestrationThreadShell): boolean =>
  thread.latestTurn?.state === "running";

/** Projects that are app plumbing rather than places to open a conversation. */
const isInternalProject = (projectId: string): boolean =>
  isAgentsProjectId(projectId) || isOrchestratorProjectId(projectId);

/** A title for a thread opened from a question, when the caller gave none. */
const titleFromQuestion = (question: string): string => {
  const firstLine = question.trim().split("\n")[0] ?? question.trim();
  return firstLine.length <= 80 ? firstLine : `${firstLine.slice(0, 79)}…`;
};

/** Events on the asked thread that can settle its reply; streaming deltas cannot. */
const wakesReplyWait = (event: OrchestrationEvent, threadId: ThreadId): boolean =>
  event.aggregateKind === "thread" &&
  event.aggregateId === threadId &&
  !(event.type === "thread.message-sent" && event.payload.streaming);

const failed = (operation: string) => (cause: unknown) =>
  new WorkspaceConsultFailedError({
    operation,
    detail: cause instanceof Error && cause.message ? cause.message : "unexpected failure",
  });

interface ConsultUpstream {
  /** Chats on an unbroken chain of live waits behind the caller's current work. */
  readonly chats: ReadonlySet<ThreadId>;
  /** Every chat the walk saw, waiting or not: who the work answers to. */
  readonly senders: ReadonlySet<ThreadId>;
  /** The longest chain of chats each still waiting on the next one's answer. */
  readonly depth: number;
  /** Whether delegated work reached it. */
  readonly delegated: boolean;
}

/** Who is calling: a chat on this computer, or one another computer's server vouches for. */
type ConsultActor =
  | {
      readonly kind: "local";
      readonly threadId: ThreadId;
      readonly managesAgents: boolean;
      /** A live voice looking things up: reads may reach its own chat and the orchestrator's. */
      readonly readsEverything?: boolean;
    }
  | {
      readonly kind: "remote";
      /** Whether its server says it manages agents, which opens this computer's orchestrator. */
      readonly managesAgents: boolean;
      /** The same across requests, so its asks and opened threads add up. */
      readonly threadId: ThreadId;
      /** What its messages record, carrying how deep the request already is. */
      readonly senderThreadId: ThreadId;
      readonly label: string;
      readonly upstream: ConsultUpstream;
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly interactionMode?: ProviderInteractionMode | undefined;
    };

/**
 * The chats upstream of a chat in the work it is doing now: every chat whose
 * message started or joined that work (steered into a running turn included),
 * the chats upstream of each of those, and so on. The person ends a chain: a
 * message with no sender, or one the orchestrator sent on their behalf. A
 * sender on another computer ends it too, adding how deep the request already
 * was when it left there; chats further back on that computer are not known
 * here, so only the depth limit covers them.
 *
 * Every sender is walked and reported (`senders`, for attribution), but only
 * senders blocked in a live waiting `ask` — reached through an unbroken chain
 * of such waits — count toward `depth` and the ask-back guard (`chats`). A
 * send-only message, and an ask whose wait has since returned, leave their
 * trace in the work's history without holding the chain open, so a
 * long-running chat recovers its right to ask the moment nobody waits on it.
 */
const readLocalUpstream = Effect.fn("WorkspaceConsult.readUpstream")(function* (
  callerThreadId: ThreadId,
  waits: ConsultWaitRegistry,
) {
  const projection = yield* ProjectionSnapshotQuery;
  const getTurnTrigger = projection.getTurnTrigger;
  if (getTurnTrigger === undefined) {
    return yield* new WorkspaceConsultFailedError({
      operation: "checking who started this request",
      detail: "turn provenance is unavailable",
    });
  }
  const readSenders = (threadId: ThreadId) =>
    getTurnTrigger(threadId).pipe(
      Effect.mapError(failed("checking who started this request")),
      Effect.map(
        Option.match({
          onNone: () => ({ senders: [] as ReadonlyArray<ThreadId>, delegated: false }),
          onSome: (trigger) => ({
            senders:
              trigger.senderThreadIds ??
              (trigger.senderThreadId === null ? [] : [trigger.senderThreadId]),
            delegated: trigger.delegationId !== null,
          }),
        }),
      ),
    );
  const isWaiting = (id: ThreadId) => (waits.get(id) ?? 0) > 0;
  const own = yield* readSenders(callerThreadId);
  const seen = new Set<ThreadId>();
  const waiting = new Set<ThreadId>();
  let depth = 0;
  let carriedDepth = 0;
  let level = 0;
  let lookups = 0;
  // Each hop knows whether every hop between it and the caller is a live wait.
  let frontier: ReadonlyArray<{ readonly id: ThreadId; readonly chained: boolean }> =
    own.senders.map((id) => ({ id, chained: true }));
  while (level < MAX_CHAIN_HOPS) {
    const next = new Map<ThreadId, boolean>();
    for (const hop of frontier) {
      if (isOrchestratorThreadId(hop.id) || hop.id === callerThreadId || seen.has(hop.id)) continue;
      next.set(hop.id, (next.get(hop.id) ?? false) || (hop.chained && isWaiting(hop.id)));
    }
    if (next.size === 0) break;
    level += 1;
    const nextFrontier: Array<{ readonly id: ThreadId; readonly chained: boolean }> = [];
    for (const [id, chained] of next) {
      seen.add(id);
      if (chained) {
        waiting.add(id);
        depth = level;
      }
      const remote = parseRemoteThreadId(id);
      if (remote !== null) {
        // Chats further back on the other computer were waiting when it asked;
        // they count only while its own wait here is still open.
        if (chained) carriedDepth = Math.max(carriedDepth, level + remote.upstreamDepth);
        continue;
      }
      if (level >= MAX_CHAIN_HOPS || lookups >= MAX_CHAIN_LOOKUPS) break;
      lookups += 1;
      for (const sender of (yield* readSenders(id)).senders) {
        nextFrontier.push({ id: sender, chained });
      }
    }
    frontier = nextFrontier;
  }
  return {
    chats: waiting,
    senders: seen,
    depth: Math.max(depth, carriedDepth),
    delegated: own.delegated,
  } satisfies ConsultUpstream;
});

/** The sender label a chat shows. Only the orchestrator itself is labelled as the orchestrator. */
const senderLabelOf = (
  threadId: ThreadId,
  thread: OrchestrationThreadShell | undefined,
  agentName: string | undefined,
): string => {
  if (isOrchestratorThreadId(threadId)) return ORCHESTRATOR_THREAD_TITLE;
  const label = agentName?.trim() || thread?.title.trim() || ANOTHER_CHAT_LABEL;
  return label.toLowerCase() === ORCHESTRATOR_THREAD_TITLE.toLowerCase()
    ? ANOTHER_CHAT_LABEL
    : label;
};

const consultResult = (result: WorkspaceConsultResult): WorkspaceConsultResult => result;

const runConsult = Effect.fn("WorkspaceConsult.run")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry,
  directReplies: ConsultDirectReplyRegistry = processConsultDirectReplies,
) {
  const store = yield* VmAgentStore;
  const projection = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;

  const randomId = crypto.randomUUIDv4.pipe(
    Effect.mapError(() =>
      failed("generating command identifiers")(new Error("id generation failed")),
    ),
  );

  const readShell = () =>
    projection.getShellSnapshot().pipe(Effect.mapError(failed("reading the workspace")));

  /** The custom agent a thread belongs to: its own chat, or one of that chat's side chats. */
  const owningAgentOf = (threadId: ThreadId) =>
    resolveOwningVmAgent({
      threadId,
      getAgentByThreadId: store.getByThreadId,
      getThreadShellById: projection.getThreadShellById,
    });

  /**
   * Who is calling and which threads are its own. An agent's chat, its side
   * chats and its delegated workers speak as the agent; any other chat speaks
   * as itself. The family is the caller's connected side chats, their parent,
   * and the owning agent's chat: that turn may be the one blocked in this
   * very `ask`, so a question into it would deadlock.
   */
  const resolveCaller = Effect.fn("WorkspaceConsult.resolveCaller")(function* (
    threads: ReadonlyArray<OrchestrationThreadShell>,
  ) {
    // A chat on another computer has no family here.
    if (actor.kind === "remote") return { agent: null, family: new Set<ThreadId>() };
    const agent = yield* owningAgentOf(actor.threadId).pipe(
      Effect.mapError(failed("resolving the calling chat")),
    );
    const family = new Set<ThreadId>([actor.threadId]);
    for (const related of resolveRelatedChats(threads, actor.threadId)?.related ?? []) {
      family.add(related.id);
    }
    if (Option.isSome(agent) && agent.value.threadId !== null) family.add(agent.value.threadId);
    return { agent: Option.getOrNull(agent), family };
  });

  /** Why the caller may not address `thread`, or null when it may. */
  const refusalFor = (
    thread: OrchestrationThreadShell,
    family: ReadonlySet<ThreadId>,
  ): string | null => {
    if (actor.kind === "local" && actor.readsEverything === true) return null;
    // One computer's orchestrator has another act there. A chat that may manage
    // agents is sent on its way rather than told the orchestrator is closed.
    if (isOrchestratorThreadId(thread.id) && actor.managesAgents) {
      return actor.kind === "remote"
        ? null
        : "That is this computer's orchestrator. To have another computer's orchestrator act there, pass that computer's environmentId; list_threads shows them.";
    }
    if (family.has(thread.id)) {
      return "That conversation is this chat or part of its own side-chat family (its parent chat, its side chats, or its agent's chat). To message it, use thread_collaboration message_related_chat; to read it, query_related_chat.";
    }
    if (isOrchestratorThreadId(thread.id)) {
      return "The orchestrator does not take questions from other chats.";
    }
    if (isAgentBuilderThreadId(thread.id)) {
      return "Agent Builder chats cannot be messaged from other chats.";
    }
    if (thread.id.startsWith(DELEGATION_WORKER_THREAD_PREFIX)) {
      return "Delegated worker chats answer only the agent that delegated to them.";
    }
    return null;
  };

  /** Threads the caller may list and ask: none of its family, internal chats, or archives. */
  const addressableThreads = (
    threads: ReadonlyArray<OrchestrationThreadShell>,
    family: ReadonlySet<ThreadId>,
  ) =>
    threads.filter((thread) => thread.archivedAt === null && refusalFor(thread, family) === null);

  /** The named thread, or a refusal that says why it is off limits. */
  const requireTarget = Effect.fn("WorkspaceConsult.requireTarget")(function* (
    threads: ReadonlyArray<OrchestrationThreadShell>,
    threadId: ThreadId,
    family: ReadonlySet<ThreadId>,
    options: { readonly allowArchived: boolean },
  ) {
    const target = threads.find((thread) => thread.id === threadId);
    if (!target || (!options.allowArchived && target.archivedAt !== null)) {
      return yield* new WorkspaceConsultNotFoundError({ kind: "conversation", id: threadId });
    }
    const refusal = refusalFor(target, family);
    if (refusal !== null) return yield* new WorkspaceConsultRefusedError({ reason: refusal });
    return target;
  });

  const readUpstream = () =>
    actor.kind === "remote"
      ? Effect.succeed(actor.upstream)
      : readLocalUpstream(actor.threadId, waits);

  switch (input.action) {
    case "list_projects": {
      const shell = yield* readShell();
      const threadCounts = new Map<string, number>();
      for (const thread of shell.threads) {
        if (thread.archivedAt !== null) continue;
        threadCounts.set(thread.projectId, (threadCounts.get(thread.projectId) ?? 0) + 1);
      }
      const projects = shell.projects
        // Agents reach each other by thread, not by opening threads inside the
        // agents project; the orchestrator's project is its own.
        .filter((project) => !isInternalProject(project.id))
        .map((project) => ({
          projectId: project.id,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          threadCount: threadCounts.get(project.id) ?? 0,
        }));
      return consultResult({
        action: "list_projects",
        status: `Found ${projects.length} project(s).`,
        projects,
      });
    }

    case "list_threads": {
      const shell = yield* readShell();
      const { family } = yield* resolveCaller(shell.threads);
      const agentThreadIds = new Set(
        (yield* store.list().pipe(Effect.mapError(failed("listing agents")))).flatMap((agent) =>
          agent.threadId === null ? [] : [agent.threadId],
        ),
      );
      const projectsById = new Map(shell.projects.map((project) => [project.id, project] as const));
      const threads = addressableThreads(shell.threads, family)
        .filter((thread) =>
          input.projectId === undefined ? true : thread.projectId === input.projectId,
        )
        .map((thread) => {
          const project = projectsById.get(thread.projectId);
          return {
            threadId: thread.id,
            title: thread.title,
            ...threadRenameIdentityFields(thread.previousTitles),
            projectId: thread.projectId,
            ...(project ? { projectTitle: project.title } : {}),
            ...(thread.latestTurn ? { state: thread.latestTurn.state } : {}),
            isWorking: isWorkingThread(thread),
            isAgent: agentThreadIds.has(thread.id),
            ...(thread.latestUserMessageAt ? { lastActivityAt: thread.updatedAt } : {}),
          };
        });
      return consultResult({
        action: "list_threads",
        status: `Found ${threads.length} conversation(s).`,
        threads,
      });
    }

    case "read_thread": {
      if (input.threadId === undefined) {
        return yield* new WorkspaceConsultInvalidInputError({
          action: input.action,
          missing: "threadId",
        });
      }
      const requestedThreadId = input.threadId;
      const limit = Math.min(
        MAX_MESSAGE_LIMIT,
        Math.max(1, Math.trunc(input.limit ?? DEFAULT_MESSAGE_LIMIT)),
      );
      const maxChars = resolveMaxChars(input.maxChars);
      const charOffset = resolveCharOffset(input.charOffset);
      const shell = yield* readShell();
      const { family } = yield* resolveCaller(shell.threads);
      // An archived conversation stays readable: the caller may be collecting
      // a reply from a thread it opened and someone has since archived.
      const target = yield* requireTarget(shell.threads, requestedThreadId, family, {
        allowArchived: true,
      });
      if (input.messageId !== undefined) {
        const requestedMessageId = input.messageId;
        const found =
          projection.getThreadMessageById !== undefined
            ? yield* projection
                .getThreadMessageById(target.id, requestedMessageId)
                .pipe(Effect.mapError(failed("reading the message")))
            : yield* projection
                .getThreadDetailById(target.id, { messageLimit: 200, activityLimit: 0 })
                .pipe(
                  Effect.mapError(failed("reading the conversation")),
                  Effect.map(
                    Option.flatMap((detail) =>
                      Option.fromNullishOr(
                        detail.messages.find((message) => message.id === requestedMessageId),
                      ),
                    ),
                  ),
                );
        if (Option.isNone(found)) {
          return yield* new WorkspaceConsultNotFoundError({
            kind: "message",
            id: requestedMessageId,
          });
        }
        const message = found.value;
        const sliced = sliceConsultText(message.text, {
          threadId: requestedThreadId,
          messageId: message.id,
          charOffset,
          maxChars,
        });
        const rangeStart = Math.min(charOffset, sliced.textChars);
        const rangeEnd = sliced.nextCharOffset ?? sliced.textChars;
        const messageEntry: typeof ConsultMessage.Type = {
          messageId: message.id,
          role: message.role,
          text: sliced.text,
          textChars: sliced.textChars,
          truncated: sliced.truncated,
          ...(sliced.nextCharOffset !== undefined ? { nextCharOffset: sliced.nextCharOffset } : {}),
          createdAt: message.createdAt,
        };
        return consultResult({
          action: "read_thread",
          status: sliced.truncated
            ? `Read chars ${rangeStart}-${rangeEnd} of ${sliced.textChars} from message ${message.id}. Pass charOffset ${rangeEnd} to read the rest.`
            : `Read chars ${rangeStart}-${rangeEnd} of ${sliced.textChars} from message ${message.id} (end of message).`,
          threadId: requestedThreadId,
          messages: [messageEntry],
        });
      }
      if (input.paged === true || input.query !== undefined || input.cursor !== undefined) {
        const history = yield* ThreadHistoryQuery.ThreadHistoryQuery;
        const page = yield* history
          .query({
            threadId: target.id,
            resolvedThreadIdFromInvocation: false,
            sources: ["messages"],
            order: "desc",
            pageSize: limit,
            includeAttachments: false,
            maxTextChars: maxChars,
            ...(input.query === undefined ? {} : { query: input.query }),
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          })
          .pipe(Effect.mapError(failed("reading the conversation")));
        const messages: Array<typeof ConsultMessage.Type> = page.entries.flatMap((entry) => {
          if (entry.entryType !== "message" || entry.text.trim().length === 0) return [];
          if (!entry.textTruncated) {
            return [{ role: entry.role, text: entry.text, createdAt: entry.createdAt }];
          }
          const messageId = MessageId.make(entry.id);
          const nextCharOffset = entry.text.length;
          return [
            {
              messageId,
              role: entry.role,
              text: `${entry.text}${truncationHint(requestedThreadId, messageId, nextCharOffset, entry.textChars)}`,
              textChars: entry.textChars,
              truncated: true,
              nextCharOffset,
              createdAt: entry.createdAt,
            },
          ];
        });
        const { nextCursor } = page.pagination;
        return consultResult({
          action: "read_thread",
          status: `Read ${messages.length} message(s), newest first.${nextCursor === null ? " That is the last page." : ""}`,
          threadId: requestedThreadId,
          messages,
          ...(nextCursor === null ? {} : { nextCursor }),
        });
      }
      const detail = yield* projection
        // Twice the limit leaves room for the empty tool-only rows dropped below.
        .getThreadDetailById(target.id, { messageLimit: limit * 2, activityLimit: 0 })
        .pipe(Effect.mapError(failed("reading the conversation")));
      if (Option.isNone(detail)) {
        return yield* new WorkspaceConsultNotFoundError({
          kind: "conversation",
          id: requestedThreadId,
        });
      }
      const selected = detail.value.messages
        .filter((message) => message.text.trim().length > 0)
        .slice(-limit);
      const messages: Array<typeof ConsultMessage.Type> = selected.map((message) => {
        const itemOffset = selected.length === 1 ? charOffset : 0;
        const sliced = sliceConsultText(message.text, {
          threadId: requestedThreadId,
          messageId: message.id,
          charOffset: itemOffset,
          maxChars,
        });
        return {
          ...(sliced.truncated || itemOffset > 0
            ? {
                ...(message.id !== undefined ? { messageId: message.id } : {}),
                textChars: sliced.textChars,
                truncated: sliced.truncated,
                ...(sliced.nextCharOffset !== undefined
                  ? { nextCharOffset: sliced.nextCharOffset }
                  : {}),
              }
            : {}),
          role: message.role,
          text: sliced.text,
          createdAt: message.createdAt,
        };
      });
      return consultResult({
        action: "read_thread",
        status: `Read the last ${messages.length} message(s).`,
        threadId: requestedThreadId,
        messages,
      });
    }

    case "search_threads": {
      const query = input.query?.trim();
      if (!query) {
        return yield* new WorkspaceConsultInvalidInputError({
          action: input.action,
          missing: "query",
        });
      }
      const shell = yield* readShell();
      const { family } = yield* resolveCaller(shell.threads);
      const history = yield* ThreadHistoryQuery.ThreadHistoryQuery;
      const threads = addressableThreads(shell.threads, family).toSorted((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      );
      const start = Math.max(0, Math.trunc(Number(input.cursor ?? 0)) || 0);
      const end = Math.min(threads.length, start + SEARCH_THREADS_PER_PAGE);
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      const matches: Array<typeof ConsultSearchMatch.Type> = [];
      let next = start;
      while (next < end && matches.length < SEARCH_MATCHES_PER_PAGE) {
        const thread = threads[next]!;
        next += 1;
        const queryLower = query.toLowerCase();
        const aliasMatched =
          thread.title.toLowerCase().includes(queryLower) ||
          (thread.previousTitles ?? []).some((alias) => alias.toLowerCase().includes(queryLower));
        const renameIdentity = threadRenameIdentityFields(thread.previousTitles);
        const page = yield* history
          .query({
            threadId: thread.id,
            resolvedThreadIdFromInvocation: false,
            sources: ["messages"],
            order: "desc",
            pageSize: SEARCH_MATCHES_PER_THREAD,
            includeAttachments: false,
            maxTextChars: SEARCH_EXCERPT_CHARS,
            query,
          })
          .pipe(Effect.mapError(failed("searching the conversations")));
        let addedFromThread = 0;
        for (const entry of page.entries) {
          if (entry.entryType !== "message") continue;
          matches.push({
            threadId: thread.id,
            title: thread.title,
            ...renameIdentity,
            role: entry.role,
            text: entry.text,
            createdAt: entry.createdAt,
          });
          addedFromThread += 1;
        }
        if (addedFromThread === 0 && aliasMatched) {
          const aliasSummary =
            renameIdentity.previousTitles && renameIdentity.previousTitles.length > 0
              ? `Matched renamed chat "${thread.title}" (formerly: ${renameIdentity.previousTitles.join(", ")})`
              : `Matched chat title "${thread.title}"`;
          matches.push({
            threadId: thread.id,
            title: thread.title,
            ...renameIdentity,
            role: "system",
            text: aliasSummary,
            createdAt: thread.updatedAt,
          });
        }
        yield* Effect.yieldNow;
        if (DateTime.toEpochMillis(yield* DateTime.now) - startedAt > SEARCH_BUDGET_MS) break;
      }
      return consultResult({
        action: "search_threads",
        status: `Searched ${next - start} of ${threads.length - start} remaining conversation(s).`,
        matches,
        ...(next < threads.length ? { nextCursor: String(next) } : {}),
      });
    }

    case "ask": {
      const question = input.question;
      if (question === undefined || question.trim().length === 0) {
        return yield* new WorkspaceConsultInvalidInputError({
          action: input.action,
          missing: "question",
        });
      }
      const shell = yield* readShell();
      const caller = yield* resolveCaller(shell.threads);
      const callerThread = shell.threads.find((thread) => thread.id === actor.threadId);
      const callerRuntimeMode: RuntimeMode =
        actor.kind === "remote"
          ? (actor.runtimeMode ?? "approval-required")
          : (callerThread?.runtimeMode ?? "approval-required");
      const callerInteractionMode: ProviderInteractionMode =
        actor.kind === "remote"
          ? (actor.interactionMode ?? "default")
          : (callerThread?.interactionMode ?? "default");
      const senderThreadTitle =
        actor.kind === "remote"
          ? actor.label
          : senderLabelOf(actor.threadId, callerThread, caller.agent?.name);
      const upstream = yield* readUpstream();
      // The orchestrator speaks for the person, but not while it is carrying out
      // a request from another computer: its messages keep that sender, so the
      // approval rules treat the work the same as if it had come directly.
      const relayedFrom =
        actor.kind === "local" && isOrchestratorThreadId(actor.threadId)
          ? [...upstream.senders].find((id) => parseRemoteThreadId(id) !== null)
          : undefined;
      const senderThreadId =
        actor.kind === "remote" ? actor.senderThreadId : (relayedFrom ?? actor.threadId);

      // Either continue an existing conversation, or open a fresh thread in a
      // project so the exchange stays self-contained.
      let destination:
        | { readonly kind: "thread"; readonly thread: OrchestrationThreadShell }
        | {
            readonly kind: "project";
            readonly project: OrchestrationProjectShell;
            readonly modelSelection: ModelSelection;
          };
      if (input.threadId !== undefined) {
        const target = yield* requireTarget(shell.threads, input.threadId, caller.family, {
          allowArchived: false,
        });
        // A stopped agent stays idle until the person starts it; a question
        // must not wake it, or one of its side chats, behind their back.
        const targetAgent = yield* owningAgentOf(target.id).pipe(
          Effect.mapError(failed("checking the asked agent")),
        );
        if (
          Option.isSome(targetAgent) &&
          (targetAgent.value.status === "stopped" || targetAgent.value.status === "stopping")
        ) {
          return yield* new WorkspaceConsultRefusedError({
            reason: `${targetAgent.value.name} is stopped, so it cannot answer. The person can start it again from its chat.`,
          });
        }
        destination = { kind: "thread", thread: target };
      } else {
        if (input.projectId === undefined) {
          return yield* new WorkspaceConsultInvalidInputError({
            action: input.action,
            missing: "projectId or threadId",
          });
        }
        const projectId = input.projectId;
        const project = shell.projects.find(
          (candidate) => candidate.id === projectId && !isInternalProject(candidate.id),
        );
        if (!project) {
          return yield* new WorkspaceConsultNotFoundError({ kind: "project", id: projectId });
        }
        // Delegated work stays one generation deep: a worker, or work a
        // delegation reached, may ask existing threads, but opening new ones
        // would let it fan out unbounded work. A named agent's own chat is not
        // delegated work merely because a delegation to it is still queued.
        if (upstream.delegated || actor.threadId.startsWith(DELEGATION_WORKER_THREAD_PREFIX)) {
          return yield* new WorkspaceConsultRefusedError({
            reason:
              "Delegated work cannot open new conversations. Ask an existing thread with threadId instead.",
          });
        }
        // Only threads `ask` itself opens count: side chats and delegated
        // workers also record their creator, but they are not conversations
        // opened in a project.
        const openCreated = shell.threads.filter(
          (thread) =>
            thread.createdByThreadId === actor.threadId &&
            thread.archivedAt === null &&
            thread.isSideChat !== true &&
            !isInternalProject(thread.projectId),
        ).length;
        if (openCreated >= MAX_OPEN_CREATED_THREADS) {
          return yield* new WorkspaceConsultRefusedError({
            reason: `This chat already has ${openCreated} open conversations it opened with ask. Continue one of them with threadId, or ask the person to archive some.`,
          });
        }
        const modelSelection =
          project.defaultModelSelection ?? shell.threads[0]?.modelSelection ?? null;
        if (modelSelection === null) {
          return yield* new WorkspaceConsultFailedError({
            operation: "choosing a model for the new conversation",
            detail: "the project has no default model",
          });
        }
        destination = { kind: "project", project, modelSelection };
      }

      // Wait for the reply, but never indefinitely: the caller gets the thread
      // id either way and can poll `read_thread`.
      const waitMs = Math.min(
        MAX_WAIT_MS,
        Math.max(0, Math.trunc(input.waitMs ?? DEFAULT_WAIT_MS)),
      );

      // Direct-reply handoff: if the target chat is currently blocked in a live
      // waiting `ask` for our answer and we call back with `waitMs: 0`, resolve
      // its live wait directly instead of rejecting with a loop error or
      // interrupting its turn.
      if (destination.kind === "thread" && waitMs === 0) {
        const candidates =
          actor.kind === "local" ? [actor.threadId, ...caller.family] : [actor.threadId];
        const seenCandidates = new Set<ThreadId>();
        for (const candidate of candidates) {
          if (seenCandidates.has(candidate)) continue;
          seenCandidates.add(candidate);
          const key = directReplyKey(candidate, destination.thread.id);
          const waiters = directReplies.get(key);
          if (waiters === undefined) continue;
          while (waiters.length > 0) {
            const waiter = waiters.shift()!;
            if (waiters.length === 0) directReplies.delete(key);
            const delivered = yield* Deferred.succeed(waiter.deferred, question);
            if (delivered) {
              return consultResult({
                action: "ask",
                status: `Delivered your reply directly to "${destination.thread.title}" (it was waiting on your answer).`,
                threadId: destination.thread.id,
                answered: true,
              });
            }
          }
        }
      }

      // Loop guard: at most MAX_RELAY_DEPTH chats may be blocked waiting along
      // one chain, and a chat never asks back one that is waiting on it
      // (A asking B while answering B). Only live waits count: a sender whose
      // ask was send-only, or whose wait has already returned, holds nothing
      // open, so a long-running chat is not locked out by its own history.
      if (destination.kind === "thread" && upstream.chats.has(destination.thread.id)) {
        return yield* new WorkspaceConsultRefusedError({
          reason: `"${destination.thread.title}" is waiting on this chat's answer, so asking it back would loop.${waitMs > 0 ? " Pass waitMs 0 to deliver your answer directly, or reply in this chat instead." : " Reply in this chat instead."}`,
        });
      }
      if (upstream.depth >= MAX_RELAY_DEPTH) {
        return yield* new WorkspaceConsultRefusedError({
          reason: `This request is already ${upstream.depth} chats deep, each waiting on the next. Answer with what you have instead of asking another chat.`,
        });
      }

      // Guard against steering into an already-running higher-privilege turn
      // (a running turn keeps its active session sandbox even if a steered
      // message carries a stricter mode).
      if (
        destination.kind === "thread" &&
        destination.thread.latestTurn?.state === "running" &&
        (isRuntimeModeMorePermissive(destination.thread.runtimeMode, callerRuntimeMode) ||
          isInteractionModeEscalation(destination.thread.interactionMode, callerInteractionMode))
      ) {
        return yield* new WorkspaceConsultRefusedError({
          reason: `"${destination.thread.title}" is currently running a higher-access turn (${destination.thread.runtimeMode}/${destination.thread.interactionMode}) that exceeds this chat's ceiling (${callerRuntimeMode}/${callerInteractionMode}). Wait for it to finish before asking it.`,
        });
      }

      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const recentAsks = (askLog.get(actor.threadId) ?? []).filter(
        (at) => nowMs - at < ASK_WINDOW_MS,
      );
      if (recentAsks.length >= MAX_ASKS_PER_WINDOW) {
        return yield* new WorkspaceConsultRefusedError({
          reason: `This chat has asked other chats ${recentAsks.length} times in the last 10 minutes. Wait a few minutes before asking again; poll read_thread for replies already on their way.`,
        });
      }
      for (const [threadId, times] of askLog) {
        if (times.every((at) => nowMs - at >= ASK_WINDOW_MS)) askLog.delete(threadId);
      }
      askLog.set(actor.threadId, [...recentAsks, nowMs]);

      // A waiting ask blocks this chat's turn right here in this process, so
      // the block is registered where every depth walk can see it, under the
      // sender id the question's message records, and released however the
      // wait ends: a reply, the timeout, or the asking fiber dying. A
      // send-only ask registers nothing.
      const registeredAsWaiting = <A, E, R>(self: Effect.Effect<A, E, R>) =>
        waitMs === 0
          ? self
          : Effect.suspend(() => {
              waits.set(senderThreadId, (waits.get(senderThreadId) ?? 0) + 1);
              return self;
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  const open = waits.get(senderThreadId) ?? 0;
                  if (open > 1) waits.set(senderThreadId, open - 1);
                  else waits.delete(senderThreadId);
                }),
              ),
            );
      type AskReplyOutcome =
        | { readonly kind: "message"; readonly id: MessageId; readonly text: string }
        | { readonly kind: "direct"; readonly text: string }
        | null;
      const askAndAwaitReply = Effect.gen(function* () {
        const askedAt = DateTime.formatIso(now);
        let targetId: ThreadId;
        // The turn already on the thread before we ask. Its reply answered an
        // earlier message, unless it was running and our question joined it.
        let priorTurnId: TurnId | null = null;
        let priorTurnWasRunning = false;
        if (destination.kind === "thread") {
          targetId = destination.thread.id;
        } else {
          targetId = ThreadId.make(yield* randomId);
        }

        const directReplyDeferred = waitMs > 0 ? yield* Deferred.make<string>() : null;
        const directWaiter: ConsultDirectReplyWaiter | null =
          directReplyDeferred === null ? null : { deferred: directReplyDeferred };
        const directKey = directReplyKey(targetId, senderThreadId);
        const withDirectReplyWaiter = <A, E, R>(self: Effect.Effect<A, E, R>) =>
          directWaiter === null
            ? self
            : Effect.suspend(() => {
                const list = directReplies.get(directKey) ?? [];
                list.push(directWaiter);
                directReplies.set(directKey, list);
                return self;
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    const list = directReplies.get(directKey);
                    if (list === undefined) return;
                    const index = list.indexOf(directWaiter);
                    if (index >= 0) list.splice(index, 1);
                    if (list.length === 0) directReplies.delete(directKey);
                  }),
                ),
              );

        return yield* withDirectReplyWaiter(
          Effect.gen(function* () {
            if (destination.kind === "thread") {
              const target = destination.thread;
              priorTurnId = target.latestTurn?.turnId ?? null;
              priorTurnWasRunning = target.latestTurn?.state === "running";
              const dispatchedRuntimeMode = clampRuntimeMode(target.runtimeMode, callerRuntimeMode);
              const dispatchedInteractionMode = clampInteractionMode(
                target.interactionMode,
                callerInteractionMode,
              );
              yield* engine
                .dispatch({
                  type: "thread.turn.start",
                  commandId: CommandId.make(yield* randomId),
                  threadId: targetId,
                  message: {
                    messageId: MessageId.make(yield* randomId),
                    role: "user",
                    senderThreadId,
                    senderThreadTitle,
                    text: question,
                    attachments: [],
                  },
                  runtimeMode: dispatchedRuntimeMode,
                  interactionMode: dispatchedInteractionMode,
                  createdAt: askedAt,
                })
                .pipe(Effect.mapError(failed("asking the conversation")));
            } else {
              const { project, modelSelection } = destination;
              // Clamped to `min(caller.runtimeMode, "auto")`: a consulted
              // thread never widens past its starter and never silently
              // receives `full-access` in another project.
              const consultedRuntimeMode = startedChatRuntimeMode(callerRuntimeMode);
              const consultedInteractionMode = defaultChildInteractionMode(
                callerInteractionMode,
                "default",
              );
              yield* engine
                .dispatch({
                  type: "thread.create",
                  commandId: CommandId.make(yield* randomId),
                  threadId: targetId,
                  projectId: project.id,
                  title: input.title ?? titleFromQuestion(question),
                  createdByThreadId: actor.threadId,
                  // A chat on another computer has no browser here: the project's is used.
                  ...(actor.kind === "local"
                    ? {
                        browserProfileThreadId:
                          callerThread?.browserProfileThreadId ?? actor.threadId,
                      }
                    : {}),
                  modelSelection,
                  interactionMode: consultedInteractionMode,
                  // Clamped to `min(caller.runtimeMode, "auto")`: a consulted
                  // thread never widens past its starter and never silently
                  // receives `full-access` in another project.
                  runtimeMode: consultedRuntimeMode,
                  branch: null,
                  worktreePath: null,
                  createdAt: askedAt,
                })
                .pipe(Effect.mapError(failed("opening a conversation")));
              yield* engine
                .dispatch({
                  type: "thread.turn.start",
                  commandId: CommandId.make(yield* randomId),
                  threadId: targetId,
                  message: {
                    messageId: MessageId.make(yield* randomId),
                    role: "user",
                    senderThreadId,
                    senderThreadTitle,
                    text: question,
                    attachments: [],
                  },
                  modelSelection,
                  titleSeed: input.title ?? titleFromQuestion(question),
                  runtimeMode: consultedRuntimeMode,
                  interactionMode: consultedInteractionMode,
                  createdAt: askedAt,
                })
                .pipe(Effect.mapError(failed("asking the question")));
            }

            /**
             * One look at the asked thread: `some(reply)` once its reply has settled,
             * `some(null)` when it settled with nothing to say, `none` while it is
             * still working. A reply counts once the turn carrying it settles and it
             * was written after the question, so a question steered into a running
             * turn is answered by that turn.
             */
            const checkReply = Effect.gen(function* (): Effect.fn.Return<
              Option.Option<AskReplyOutcome>,
              WorkspaceConsultFailedError
            > {
              const current = yield* projection
                .getThreadShellById(targetId)
                .pipe(Effect.mapError(failed("waiting for the reply")));
              if (Option.isNone(current)) return Option.some(null);
              const latest = current.value.latestTurn;
              if (latest === null || latest.state === "running") return Option.none();
              // The prior turn carries the answer only when it was running when we
              // asked and finished normally; an interrupted one handed our question
              // to a turn of its own.
              const priorTurn = latest.turnId === priorTurnId;
              if (priorTurn && (!priorTurnWasRunning || latest.state !== "completed")) {
                return Option.none();
              }
              const detail = yield* projection
                .getThreadDetailById(targetId, { messageLimit: REPLY_READ_LIMIT, activityLimit: 0 })
                .pipe(Effect.mapError(failed("reading the reply")));
              if (Option.isNone(detail)) return Option.none();
              const replies = detail.value.messages.filter(
                (message) =>
                  message.role === "assistant" &&
                  !message.streaming &&
                  message.text.trim().length > 0 &&
                  message.createdAt >= askedAt,
              );
              const reply =
                replies.findLast((message) => message.turnId === latest.turnId) ?? replies.at(-1);
              if (reply) {
                // The asker has this turn's reply in hand: a "finished" notice for
                // a chat it started would only say so again.
                noteAskAnswered(targetId, actor.threadId, latest.turnId);
                return Option.some({ kind: "message" as const, id: reply.id, text: reply.text });
              }
              // Settled with nothing to say (interrupted, errored): stop waiting.
              if (!priorTurn && (latest.state === "error" || latest.state === "interrupted")) {
                return Option.some(null);
              }
              return Option.none();
            });

            // Each event on the thread wakes one re-check; nothing polls on a timer.
            const awaitReply = Effect.gen(function* () {
              const wake = yield* Queue.sliding<void>(1);
              // Subscribe before the first check so a reply landing in between still wakes us.
              yield* engine.streamDomainEvents.pipe(
                Stream.filter((event) => wakesReplyWait(event, targetId)),
                Stream.runForEach(() => Queue.offer(wake, undefined)),
                Effect.forkScoped({ startImmediately: true }),
              );
              const first = yield* checkReply;
              if (Option.isSome(first)) return first;
              const waitForTurnReply = Effect.gen(function* () {
                while (true) {
                  yield* Queue.take(wake);
                  const next = yield* checkReply;
                  if (Option.isSome(next)) return next.value;
                }
              });
              const waitEffect =
                directReplyDeferred === null
                  ? waitForTurnReply
                  : Effect.raceFirst(
                      waitForTurnReply,
                      Deferred.await(directReplyDeferred).pipe(
                        Effect.map((text): AskReplyOutcome => ({ kind: "direct", text })),
                      ),
                    );
              return yield* waitEffect.pipe(Effect.timeoutOption(Duration.millis(waitMs)));
            }).pipe(Effect.scoped);
            const outcome =
              waitMs === 0
                ? yield* checkReply
                : yield* Effect.suspend(() => {
                    beginAskWait(targetId, actor.threadId);
                    return awaitReply;
                  }).pipe(Effect.ensuring(Effect.sync(() => endAskWait(targetId, actor.threadId))));
            return { targetId, outcome };
          }),
        );
      });
      const { targetId, outcome } = yield* registeredAsWaiting(askAndAwaitReply);
      const resolvedAnswer = Option.getOrNull(outcome);
      const where = destination.kind === "project" ? "a new conversation" : "that conversation";

      if (resolvedAnswer?.kind === "direct") {
        return consultResult({
          action: "ask",
          status: `Asked ${where} and received a reply.`,
          threadId: targetId,
          answered: true,
          answer: resolvedAnswer.text,
        });
      }
      if (resolvedAnswer?.kind === "message") {
        const sliced = sliceConsultText(resolvedAnswer.text, {
          threadId: targetId,
          messageId: resolvedAnswer.id,
          charOffset: 0,
          maxChars: resolveMaxChars(input.maxChars),
        });
        return consultResult({
          action: "ask",
          status: sliced.truncated
            ? `Asked ${where} and received a reply (${sliced.textChars} chars; truncated at ${sliced.nextCharOffset}). Call read_thread with threadId "${targetId}", messageId "${resolvedAnswer.id}", charOffset ${sliced.nextCharOffset} to read the rest.`
            : `Asked ${where} and received a reply.`,
          threadId: targetId,
          answered: true,
          answer: sliced.text,
          ...(sliced.truncated
            ? {
                answerMessageId: resolvedAnswer.id,
                answerTotalChars: sliced.textChars,
                answerTruncated: true,
                ...(sliced.nextCharOffset !== undefined
                  ? { answerNextCharOffset: sliced.nextCharOffset }
                  : {}),
              }
            : {}),
        });
      }

      return consultResult({
        action: "ask",
        status: Option.isSome(outcome)
          ? `Asked ${where}, but it ended without a reply, so it may have failed. read_thread shows how far it got.`
          : `Asked ${where}; it is still working. Poll read_thread with this threadId for the reply.`,
        threadId: targetId,
        answered: false,
      });
    }
  }
});

/** Calls one connected computer as the chat behind `invocation`. */
const callComputerAs = Effect.fn("WorkspaceConsult.callComputerAs")(function* (
  callerThreadId: ThreadId,
  callerEnvironmentId: EnvironmentId,
  managesAgents: boolean,
  source: RelayedEnvironmentSource,
  input: WorkspaceConsultInput,
  timeoutMs: number,
  waits: ConsultWaitRegistry,
) {
  const environment = yield* ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  const { environmentId: _here, ...rest } = input;
  const base: RemoteConsultCaller = {
    environmentId: callerEnvironmentId,
    computer: descriptor.label,
    threadId: callerThreadId,
    label: ANOTHER_CHAT_LABEL,
    upstreamDepth: 0,
    waitingThreadIds: [],
    delegated: false,
    managesAgents,
  };
  // Only a question needs to say who is asking and how far it has come.
  if (input.action !== "ask") {
    return yield* callConnectedComputer(source, { input: rest, caller: base }, timeoutMs);
  }
  const projection = yield* ProjectionSnapshotQuery;
  const store = yield* VmAgentStore;
  const thread = yield* projection
    .getThreadShellById(callerThreadId)
    .pipe(Effect.mapError(failed("reading the calling chat")));
  const agent = yield* resolveOwningVmAgent({
    threadId: callerThreadId,
    getAgentByThreadId: store.getByThreadId,
    getThreadShellById: projection.getThreadShellById,
  }).pipe(Effect.mapError(failed("resolving the calling chat")));
  const upstream = yield* readLocalUpstream(callerThreadId, waits);
  const callerThreadShell = Option.getOrUndefined(thread);
  const caller: RemoteConsultCaller = {
    ...base,
    label: senderLabelOf(callerThreadId, callerThreadShell, Option.getOrUndefined(agent)?.name),
    upstreamDepth: upstream.depth,
    waitingThreadIds: [...upstream.chats].flatMap((id) => {
      const remote = parseRemoteThreadId(id);
      return remote?.environmentId === source.environmentId ? [remote.threadId] : [];
    }),
    delegated: upstream.delegated || callerThreadId.startsWith(DELEGATION_WORKER_THREAD_PREFIX),
    runtimeMode: callerThreadShell?.runtimeMode ?? "approval-required",
    interactionMode: callerThreadShell?.interactionMode ?? "default",
  };
  return yield* callConnectedComputer(source, { input: rest, caller }, timeoutMs);
});

const located = (source: RelayedEnvironmentSource) => ({
  environmentId: source.environmentId,
  computer: source.label,
});

/** Time for one `ask` on another computer: its own wait, plus the network around it. */
const callTimeoutFor = (input: WorkspaceConsultInput): number =>
  input.action === "ask"
    ? Math.min(MAX_WAIT_MS, Math.max(0, Math.trunc(input.waitMs ?? DEFAULT_WAIT_MS))) +
      COMPUTER_CALL_TIMEOUT_MS
    : COMPUTER_CALL_TIMEOUT_MS;

const failureDetail = (error: WorkspaceConsultError): string => error.message;

/** Who a consult runs as: a chat here. */
export interface ConsultCaller {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly managesAgents: boolean;
  /** See `ConsultActor`. Only ever set for read-only callers. */
  readonly readsEverything?: boolean;
}

/** A search across computers remembers where each one got to, under this key for here. */
const HERE_CURSOR = "here";
const SearchCursor = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeSearchCursorOption = Schema.decodeUnknownOption(SearchCursor);
const decodeSearchCursor = (cursor: string) => Option.getOrNull(decodeSearchCursorOption(cursor));
const encodeSearchCursor = Schema.encodeSync(SearchCursor);

/** Handles a call from a chat on this computer; see `consultAs`. */
export const handleWorkspaceConsult = Effect.fn("WorkspaceConsult.handle")(function* (
  input: WorkspaceConsultInput,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry = processConsultWaits,
  directReplies: ConsultDirectReplyRegistry = processConsultDirectReplies,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("collaboration")) {
    return yield* new WorkspaceConsultUnavailableError({ threadId: invocation.threadId });
  }
  return yield* consultAs(
    {
      threadId: invocation.threadId,
      environmentId: invocation.environmentId,
      managesAgents: invocation.capabilities.has("agent-builder"),
    },
    input,
    askLog,
    waits,
    directReplies,
  );
});

/**
 * A thread or project is reached the same way wherever it lives: lists and
 * searches cover every connected computer, and a thread or project not found
 * here is looked for on them.
 */
export const consultAs = Effect.fn("WorkspaceConsult.as")(function* (
  invocation: ConsultCaller,
  input: WorkspaceConsultInput,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry = processConsultWaits,
  directReplies: ConsultDirectReplyRegistry = processConsultDirectReplies,
) {
  const relays = yield* RelayedEnvironments;
  const { managesAgents } = invocation;
  const callComputer = (
    source: RelayedEnvironmentSource,
    call: WorkspaceConsultInput,
    timeoutMs: number,
  ) =>
    callComputerAs(
      invocation.threadId,
      invocation.environmentId,
      managesAgents,
      source,
      call,
      timeoutMs,
      waits,
    );
  const tagged = (source: RelayedEnvironmentSource, result: WorkspaceConsultResult) => ({
    ...result,
    ...(result.threadId === undefined ? {} : located(source)),
    ...(result.threads === undefined
      ? {}
      : { threads: result.threads.map((thread) => ({ ...thread, ...located(source) })) }),
    ...(result.matches === undefined
      ? {}
      : { matches: result.matches.map((match) => ({ ...match, ...located(source) })) }),
    ...(result.projects === undefined
      ? {}
      : { projects: result.projects.map((project) => ({ ...project, ...located(source) })) }),
  });

  // Named another computer: that one answers.
  if (input.environmentId !== undefined && input.environmentId !== invocation.environmentId) {
    const source = yield* relays.get(input.environmentId);
    if (Option.isNone(source)) {
      return yield* new WorkspaceConsultNotFoundError({
        kind: "connected computer",
        id: input.environmentId,
      });
    }
    const result = yield* callComputer(source.value, input, callTimeoutFor(input));
    return tagged(source.value, {
      ...result,
      ...(result.threads === undefined && result.projects === undefined
        ? {}
        : { computers: [{ ...located(source.value), reachable: true }] }),
    });
  }

  const actor: ConsultActor = {
    kind: "local",
    threadId: invocation.threadId,
    managesAgents,
    ...(invocation.readsEverything === true ? { readsEverything: true } : {}),
  };
  // Named this one: nothing else is consulted.
  if (input.environmentId !== undefined) {
    return yield* runConsult(actor, input, askLog, waits, directReplies);
  }

  if (input.action === "search_threads") {
    const { cursor, ...search } = input;
    const resuming = cursor === undefined ? null : decodeSearchCursor(cursor);
    const part = (key: string) =>
      resuming === null || resuming[key] === undefined
        ? search
        : { ...search, cursor: resuming[key] };
    const wanted = (key: string) => resuming === null || resuming[key] !== undefined;
    const here: WorkspaceConsultResult = wanted(HERE_CURSOR)
      ? yield* runConsult(actor, part(HERE_CURSOR), askLog, waits)
      : { action: "search_threads", status: "", matches: [] };
    const sources = (yield* relays.sources).filter((source) => wanted(source.environmentId));
    const answers = yield* Effect.forEach(
      sources,
      (source) =>
        callComputer(source, part(source.environmentId), COMPUTER_LIST_TIMEOUT_MS).pipe(
          Effect.map((result) => ({ source, result: tagged(source, result) })),
          Effect.catch(() => Effect.succeed({ source, result: null })),
        ),
      { concurrency: "unbounded" },
    );
    const remaining = {
      ...(here.nextCursor === undefined ? {} : { [HERE_CURSOR]: here.nextCursor }),
      ...Object.fromEntries(
        answers.flatMap(({ source, result }) =>
          result?.nextCursor === undefined ? [] : [[source.environmentId, result.nextCursor]],
        ),
      ),
    };
    const unreachable = answers.flatMap(({ source, result }) =>
      result === null ? [source.label] : [],
    );
    const merged: WorkspaceConsultResult = {
      action: "search_threads",
      status: [
        here.status,
        ...answers.flatMap(({ source, result }) =>
          result === null ? [] : [`${source.label}: ${result.status}`],
        ),
        ...(unreachable.length > 0 ? [`Could not reach ${unreachable.join(", ")}.`] : []),
      ]
        .filter((line) => line.length > 0)
        .join(" "),
      matches: [...(here.matches ?? []), ...answers.flatMap(({ result }) => result?.matches ?? [])],
      ...(Object.keys(remaining).length > 0 ? { nextCursor: encodeSearchCursor(remaining) } : {}),
    };
    return merged;
  }

  if (input.action === "list_threads" || input.action === "list_projects") {
    const here = yield* runConsult(actor, input, askLog, waits);
    const sources = yield* relays.sources;
    if (sources.length === 0) return here;
    const answers = yield* Effect.forEach(
      sources,
      (source) =>
        callComputer(source, input, COMPUTER_LIST_TIMEOUT_MS).pipe(
          Effect.map((result) => ({ source, result: tagged(source, result), error: null })),
          Effect.catch((error) =>
            Effect.succeed({ source, result: null, error: failureDetail(error) }),
          ),
        ),
      { concurrency: "unbounded" },
    );
    const reachedSummary = answers.flatMap(({ source, result }) => {
      if (result === null) return [];
      const count = result.threads?.length ?? result.projects?.length ?? 0;
      return [`${count} on ${source.label}`];
    });
    const unreachable = answers.flatMap(({ source, error }) =>
      error === null ? [] : [source.label],
    );
    return {
      ...here,
      status: [
        here.status,
        ...(reachedSummary.length > 0
          ? [`Connected computers: ${reachedSummary.join(", ")}.`]
          : []),
        ...(unreachable.length > 0 ? [`Could not reach ${unreachable.join(", ")}.`] : []),
      ].join(" "),
      computers: answers.map(({ source, error }) => ({
        ...located(source),
        reachable: error === null,
        ...(error === null ? {} : { detail: error }),
      })),
      ...(input.action === "list_threads"
        ? {
            threads: [
              ...(here.threads ?? []),
              ...answers.flatMap(({ result }) => result?.threads ?? []),
            ],
          }
        : {
            projects: [
              ...(here.projects ?? []),
              ...answers.flatMap(({ result }) => result?.projects ?? []),
            ],
          }),
    };
  }

  return yield* runConsult(actor, input, askLog, waits, directReplies).pipe(
    Effect.catchTag("WorkspaceConsultNotFoundError", (notFound) =>
      Effect.gen(function* () {
        // Not here, so nothing was sent: safe to try the connected computers.
        const unreachable: Array<string> = [];
        for (const source of yield* relays.sources) {
          const answer = yield* callComputer(source, input, callTimeoutFor(input)).pipe(
            Effect.map((result) => tagged(source, result)),
            Effect.map(Option.some),
            Effect.catchTags({
              WorkspaceConsultNotFoundError: () => Effect.succeed(Option.none()),
              WorkspaceConsultFailedError: () => {
                unreachable.push(source.label);
                return Effect.succeed(Option.none());
              },
            }),
          );
          if (Option.isSome(answer)) return answer.value;
        }
        if (unreachable.length > 0) {
          return yield* new WorkspaceConsultFailedError({
            operation: `looking for ${notFound.id}`,
            detail: `it is not on this computer, and ${unreachable.join(", ")} could not be reached`,
          });
        }
        return yield* notFound;
      }),
    ),
  );
});

/**
 * Handles a call from a chat on another computer, under every limit a chat here
 * has. It only ever answers from this computer, so a call goes one hop.
 */
export const handleRemoteConsult = Effect.fn("WorkspaceConsult.handleRemote")(function* (
  request: RemoteConsultRequest,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry = processConsultWaits,
  directReplies: ConsultDirectReplyRegistry = processConsultDirectReplies,
) {
  const environment = yield* ServerEnvironment;
  const { caller, input } = request;
  if (caller.environmentId === (yield* environment.getEnvironmentId)) {
    return yield* new WorkspaceConsultRefusedError({
      reason: "That connection leads back to the same computer.",
    });
  }
  const { environmentId: _here, ...local } = input;
  return yield* runConsult(
    {
      kind: "remote",
      managesAgents: caller.managesAgents === true,
      threadId: makeRemoteThreadId(caller.environmentId, caller.threadId),
      senderThreadId: makeRemoteThreadId(
        caller.environmentId,
        caller.threadId,
        caller.upstreamDepth,
      ),
      label: `${caller.label.trim() || ANOTHER_CHAT_LABEL} (${caller.computer})`,
      upstream: {
        chats: new Set(caller.waitingThreadIds),
        senders: new Set(caller.waitingThreadIds),
        depth: caller.upstreamDepth,
        delegated: caller.delegated,
      },
      runtimeMode: caller.runtimeMode,
      interactionMode: caller.interactionMode,
    },
    local,
    askLog,
    waits,
    directReplies,
  );
});

export const WorkspaceConsultToolkitHandlersLive = WorkspaceConsultToolkit.toLayer(
  Effect.gen(function* () {
    const history = yield* ThreadHistoryQuery.ThreadHistoryQuery;
    const askLog: ConsultAskLog = new Map();
    return {
      workspace_consult: (input: WorkspaceConsultInput) =>
        handleWorkspaceConsult(input, askLog).pipe(
          Effect.provideService(ThreadHistoryQuery.ThreadHistoryQuery, history),
        ),
    } satisfies Parameters<typeof WorkspaceConsultToolkit.toLayer>[0];
  }),
);
