import type { ThreadId } from "@t3tools/contracts";

import {
  buildSideChatAgentContext,
  PROMOTED_CHAT_AGENT_CONTEXT,
  withSideChatAgentContext,
  withSideChatFollowUpNote,
} from "./sideChatContext.ts";
import { buildVmAgentContext, type VmAgentIdentity, withVmAgentContext } from "./vmAgentContext.ts";

/**
 * Standing context for a thread's provider session: who a custom agent is, or
 * that a chat is a side chat.
 *
 * ProviderService sets it before a session starts and before every turn.
 * Adapters that declare `capabilities.sessionAgentContext` put it in their
 * session-level instructions (Claude's system prompt, Codex's collaboration
 * developer instructions), which providers keep through compaction, so the
 * text is not repeated in every user message. Everything else still receives
 * it at the top of each message.
 */
export interface SessionAgentContext {
  readonly kind: "agent" | "side-chat";
  readonly text: string;
}

const currentByThread = new Map<ThreadId, SessionAgentContext>();
const deliveredByThread = new Map<ThreadId, SessionAgentContext>();

export function setSessionAgentContext(
  threadId: ThreadId,
  context: SessionAgentContext | null,
): void {
  if (context) currentByThread.set(threadId, context);
  else currentByThread.delete(threadId);
}

export function readSessionAgentContext(threadId: ThreadId): SessionAgentContext | undefined {
  return currentByThread.get(threadId);
}

/**
 * Called by an adapter whose instructions are fixed when its session starts,
 * with what it actually put there. A later turn whose context differs (an
 * agent was renamed, a side chat was promoted) falls back to the message.
 */
export function recordSessionAgentContextDelivered(
  threadId: ThreadId,
  context: SessionAgentContext | undefined,
): void {
  if (context) deliveredByThread.set(threadId, context);
  else deliveredByThread.delete(threadId);
}

export function readDeliveredSessionAgentContext(
  threadId: ThreadId,
): SessionAgentContext | undefined {
  return deliveredByThread.get(threadId);
}

export function clearSessionAgentContext(threadId: ThreadId): void {
  currentByThread.delete(threadId);
  deliveredByThread.delete(threadId);
}

/** How an adapter carries {@link SessionAgentContext}; see `ProviderAdapterCapabilities`. */
export type SessionAgentContextDelivery = "session-start" | "every-turn";

/**
 * Whether a turn's context already reaches the model without the message
 * carrying it. `every-turn` adapters read the current context on each turn;
 * `session-start` adapters only hold what their session started with.
 */
export function sessionAgentContextReachesModel(
  delivery: SessionAgentContextDelivery | undefined,
  threadId: ThreadId,
  context: SessionAgentContext,
): boolean {
  if (delivery === "every-turn") return true;
  if (delivery !== "session-start") return false;
  const delivered = deliveredByThread.get(threadId);
  return delivered?.kind === context.kind && delivered.text === context.text;
}

/** A side chat's guard, else a custom agent's identity, else nothing. */
export function sessionAgentContextFor(input: {
  readonly isSideChat: boolean;
  readonly vmAgentIdentity: VmAgentIdentity | null;
}): SessionAgentContext | null {
  if (input.isSideChat) return { kind: "side-chat", text: buildSideChatAgentContext() };
  if (input.vmAgentIdentity) {
    return { kind: "agent", text: buildVmAgentContext(input.vmAgentIdentity) };
  }
  return null;
}

/**
 * The message as the routed adapter should receive it: unchanged when its
 * session instructions already carry the context, led by the context when
 * they do not. An empty message always carries it, so the turn has text.
 */
export function withSessionAgentContextForRoute(
  input: string | undefined,
  route: {
    readonly threadId: ThreadId;
    readonly context: SessionAgentContext | null;
    readonly delivery: SessionAgentContextDelivery | undefined;
    readonly vmAgentIdentity: VmAgentIdentity | null;
    readonly includeBrowserPolicy: boolean;
  },
): string | undefined {
  const { context } = route;
  // A promoted side chat whose session started as a side chat still has the
  // side-chat guard in its instructions until the session restarts.
  const staleSideChat =
    context?.kind !== "side-chat" &&
    route.delivery === "session-start" &&
    deliveredByThread.get(route.threadId)?.kind === "side-chat" &&
    !input?.includes(PROMOTED_CHAT_AGENT_CONTEXT);
  const message = staleSideChat
    ? input?.trim()
      ? `${PROMOTED_CHAT_AGENT_CONTEXT}\n\n${input.trim()}`
      : PROMOTED_CHAT_AGENT_CONTEXT
    : context?.kind === "side-chat"
      ? // Said every time, even where the session holds the side-chat context:
        // an automatic resume is when a side chat took the main chat's work.
        withSideChatFollowUpNote(input)
      : input;
  if (context === null) return message;
  if (message?.trim() && sessionAgentContextReachesModel(route.delivery, route.threadId, context)) {
    return message;
  }
  const options = { includeBrowserPolicy: route.includeBrowserPolicy };
  if (context.kind === "side-chat") return withSideChatAgentContext(message, options);
  return route.vmAgentIdentity
    ? withVmAgentContext(message, route.vmAgentIdentity, options)
    : `${context.text}\n\n${message ?? ""}`.trim();
}
