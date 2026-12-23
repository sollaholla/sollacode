import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorProjectId, isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import {
  type EnvironmentId,
  type MessageId,
  ORCHESTRATOR_THREAD_TITLE,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { resolveOwningVmAgent } from "../../../vm/owningAgent.ts";
import { CONSULT_DEFAULT_WAIT_MS, CONSULT_MAX_WAIT_MS } from "../../toolWaits.ts";
import { resolveRelatedChats } from "../collaboration/relationships.ts";
import {
  WorkspaceConsultFailedError,
  WorkspaceConsultNotFoundError,
  WorkspaceConsultRefusedError,
  type WorkspaceConsultResult,
} from "./types.ts";

/** Ceiling on how long one `ask` may block before handing back a poll instead. */
export const MAX_WAIT_MS = CONSULT_MAX_WAIT_MS;
export const DEFAULT_WAIT_MS = CONSULT_DEFAULT_WAIT_MS;
export const DEFAULT_MESSAGE_LIMIT = 10;
export const MAX_MESSAGE_LIMIT = 50;
/** Newest messages one reply check reads: the reply is always among the latest. */
export const REPLY_READ_LIMIT = 20;
/** Default character limit per message returned by `ask` / `read_thread`. */
export const DEFAULT_MESSAGE_CHARS = 16_000;
export const MIN_MESSAGE_CHARS = 200;
export const MAX_MESSAGE_CHARS_LIMIT = 120_000;
/** Chats that may be blocked waiting on one request before the next must answer itself. */
export const MAX_RELAY_DEPTH = 3;
/** Longest sender chain walked looking for the person who started a request. */
export const MAX_CHAIN_HOPS = 4;
/** Chats whose own senders one upstream walk may read. */
export const MAX_CHAIN_LOOKUPS = 16;
/** Sliding-window budget of `ask`s per calling chat. */
export const MAX_ASKS_PER_WINDOW = 20;
export const ASK_WINDOW_MS = 10 * 60_000;
/** Unarchived threads one chat may have opened with `ask` + projectId. */
export const MAX_OPEN_CREATED_THREADS = 10;
/** Delegated work runs in these threads; they answer only through agent_collaboration. */
export const DELEGATION_WORKER_THREAD_PREFIX = "delegation-worker:";
/** The sender label for a chat with no usable title of its own. */
export const ANOTHER_CHAT_LABEL = "Another chat";
/** Conversations one `search_threads` page looks through. */
export const SEARCH_THREADS_PER_PAGE = 25;
/** Matches one `search_threads` page returns, and how many one conversation may add. */
export const SEARCH_MATCHES_PER_PAGE = 12;
export const SEARCH_MATCHES_PER_THREAD = 3;
/** The database is read synchronously, so a page stops early rather than hold the server. */
export const SEARCH_BUDGET_MS = 1_500;
export const SEARCH_EXCERPT_CHARS = 400;
/** How long a list waits for each connected computer before reporting it unreachable. */
export const COMPUTER_LIST_TIMEOUT_MS = 6_000;
/** How long a read, or the network around an `ask`'s own wait, may take. */
export const COMPUTER_CALL_TIMEOUT_MS = 15_000;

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

export const directReplyKey = (targetThreadId: ThreadId, askerThreadId: ThreadId): string =>
  `${targetThreadId}\u0000${askerThreadId}`;

export const resolveMaxChars = (value: number | undefined): number =>
  value === undefined || !Number.isFinite(value)
    ? DEFAULT_MESSAGE_CHARS
    : Math.min(MAX_MESSAGE_CHARS_LIMIT, Math.max(MIN_MESSAGE_CHARS, Math.trunc(value)));

export const resolveCharOffset = (value: number | undefined): number =>
  value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, Math.trunc(value));

export const truncationHint = (
  threadId: ThreadId,
  messageId: MessageId | undefined,
  nextCharOffset: number,
  totalChars: number,
): string =>
  messageId !== undefined
    ? `…[truncated at ${nextCharOffset}/${totalChars} chars — call workspace_consult read_thread with threadId "${threadId}", messageId "${messageId}", charOffset ${nextCharOffset} (and optional maxChars up to ${MAX_MESSAGE_CHARS_LIMIT}) to read the rest]`
    : `…[truncated at ${nextCharOffset}/${totalChars} chars — call workspace_consult read_thread with threadId "${threadId}" and maxChars up to ${MAX_MESSAGE_CHARS_LIMIT} to read more]`;

export const sliceConsultText = (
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

export const isWorkingThread = (thread: OrchestrationThreadShell): boolean =>
  thread.latestTurn?.state === "running";

/** Projects that are app plumbing rather than places to open a conversation. */
export const isInternalProject = (projectId: string): boolean =>
  isAgentsProjectId(projectId) || isOrchestratorProjectId(projectId);

/** A title for a thread opened from a question, when the caller gave none. */
export const titleFromQuestion = (question: string): string => {
  const firstLine = question.trim().split("\n")[0] ?? question.trim();
  return firstLine.length <= 80 ? firstLine : `${firstLine.slice(0, 79)}…`;
};

/** Events on the asked thread that can settle its reply; streaming deltas cannot. */
export const wakesReplyWait = (event: OrchestrationEvent, threadId: ThreadId): boolean =>
  event.aggregateKind === "thread" &&
  event.aggregateId === threadId &&
  !(event.type === "thread.message-sent" && event.payload.streaming);

export const failed = (operation: string) => (cause: unknown) =>
  new WorkspaceConsultFailedError({
    operation,
    detail: cause instanceof Error && cause.message ? cause.message : "unexpected failure",
  });

export interface ConsultUpstream {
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
export type ConsultActor =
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

/** Who a consult runs as: a chat here. */
export interface ConsultCaller {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly managesAgents: boolean;
  /** See `ConsultActor`. Only ever set for read-only callers. */
  readonly readsEverything?: boolean;
}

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
export const readLocalUpstream = Effect.fn("WorkspaceConsult.readUpstream")(function* (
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
export const senderLabelOf = (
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

export const consultResult = (result: WorkspaceConsultResult): WorkspaceConsultResult => result;

export const readConsultShell = Effect.gen(function* () {
  const projection = yield* ProjectionSnapshotQuery;
  return yield* projection
    .getShellSnapshot()
    .pipe(Effect.mapError(failed("reading the workspace")));
});

/** The custom agent a thread belongs to: its own chat, or one of that chat's side chats. */
export const owningAgentOf = Effect.fn("WorkspaceConsult.owningAgentOf")(function* (
  threadId: ThreadId,
) {
  const store = yield* VmAgentStore;
  const projection = yield* ProjectionSnapshotQuery;
  return yield* resolveOwningVmAgent({
    threadId,
    getAgentByThreadId: store.getByThreadId,
    getThreadShellById: projection.getThreadShellById,
  });
});

/**
 * Who is calling and which threads are its own. An agent's chat, its side
 * chats and its delegated workers speak as the agent; any other chat speaks
 * as itself. The family is the caller's connected side chats, their parent,
 * and the owning agent's chat: that turn may be the one blocked in this
 * very `ask`, so a question into it would deadlock.
 */
export const resolveCaller = Effect.fn("WorkspaceConsult.resolveCaller")(function* (
  actor: ConsultActor,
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
export const refusalFor = (
  actor: ConsultActor,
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
export const addressableThreads = (
  actor: ConsultActor,
  threads: ReadonlyArray<OrchestrationThreadShell>,
  family: ReadonlySet<ThreadId>,
) =>
  threads.filter(
    (thread) => thread.archivedAt === null && refusalFor(actor, thread, family) === null,
  );

/** The named thread, or a refusal that says why it is off limits. */
export const requireTarget = Effect.fn("WorkspaceConsult.requireTarget")(function* (
  actor: ConsultActor,
  threads: ReadonlyArray<OrchestrationThreadShell>,
  threadId: ThreadId,
  family: ReadonlySet<ThreadId>,
  options: { readonly allowArchived: boolean },
) {
  const target = threads.find((thread) => thread.id === threadId);
  if (!target || (!options.allowArchived && target.archivedAt !== null)) {
    return yield* new WorkspaceConsultNotFoundError({ kind: "conversation", id: threadId });
  }
  const refusal = refusalFor(actor, target, family);
  if (refusal !== null) return yield* new WorkspaceConsultRefusedError({ reason: refusal });
  return target;
});

export const readActorUpstream = (actor: ConsultActor, waits: ConsultWaitRegistry) =>
  actor.kind === "remote"
    ? Effect.succeed(actor.upstream)
    : readLocalUpstream(actor.threadId, waits);
