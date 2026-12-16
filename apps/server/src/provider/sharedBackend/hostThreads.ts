/**
 * Hidden "host threads" that adapter-backed Shared Backend pools run through a
 * provider's own adapter.
 *
 * A pool's warm provider session is an ordinary adapter session whose thread id
 * starts with {@link SHARED_BACKEND_HOST_THREAD_PREFIX}. No chat exists for it:
 * ProviderService hands its runtime events to the owning host through
 * {@link deliverSharedBackendHostEvent} instead of ingesting them, and adapters
 * that build session instructions read {@link readSharedBackendHostProfile} to
 * replace Solla's per-chat prompt with the pool's rules.
 *
 * State is module-level, like `McpProviderSession` and `SessionAgentContext`,
 * because adapters read it by thread id at session start.
 *
 * @module provider/sharedBackend/hostThreads
 */
import type { ProviderRuntimeEvent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export const SHARED_BACKEND_HOST_THREAD_PREFIX = "shared-backend-pool:";

/** True for the hidden thread a Shared Backend pool runs its provider session on. */
export function isSharedBackendHostThreadId(threadId: string): boolean {
  return threadId.startsWith(SHARED_BACKEND_HOST_THREAD_PREFIX);
}

/**
 * Account-wide events an adapter may report on whichever session saw them.
 * They still reach ProviderService so usage bars and sign-in state stay
 * current while only pooled chats are running.
 */
const ACCOUNT_EVENT_TYPES: ReadonlySet<ProviderRuntimeEvent["type"]> = new Set([
  "account.rate-limits.updated",
  "account.updated",
  "auth.status",
]);

export function isAccountWideRuntimeEvent(event: ProviderRuntimeEvent): boolean {
  return ACCOUNT_EVENT_TYPES.has(event.type);
}

/**
 * What a provider session needs to know when it hosts a pool instead of a chat.
 * Adapters that assemble their own system prompt (Claude) use `rules` in place
 * of Solla's per-chat guidance, which names tools the pool credential does not
 * grant, and turn off `disallowedTools` natively.
 */
export interface SharedBackendHostSessionProfile {
  readonly rules: string;
  readonly disallowedTools: ReadonlyArray<string>;
}

const profilesByThread = new Map<ThreadId, SharedBackendHostSessionProfile>();

export function setSharedBackendHostProfile(
  threadId: ThreadId,
  profile: SharedBackendHostSessionProfile,
): void {
  profilesByThread.set(threadId, profile);
}

export function readSharedBackendHostProfile(
  threadId: ThreadId,
): SharedBackendHostSessionProfile | undefined {
  return profilesByThread.get(threadId);
}

export function clearSharedBackendHostProfile(threadId: ThreadId): void {
  profilesByThread.delete(threadId);
}

type HostEventSink = (event: ProviderRuntimeEvent) => Effect.Effect<void>;

const sinksByThread = new Map<ThreadId, HostEventSink>();

/** Routes a host thread's runtime events to its host until the returned function runs. */
export function registerSharedBackendHostEventSink(
  threadId: ThreadId,
  sink: HostEventSink,
): () => void {
  sinksByThread.set(threadId, sink);
  return () => {
    if (sinksByThread.get(threadId) === sink) sinksByThread.delete(threadId);
  };
}

/**
 * Hands a host thread's event to its host. Resolves true when the event belongs
 * to a host thread, so the caller must not ingest it as chat output. Events for
 * a host that has already closed are dropped.
 */
export function deliverSharedBackendHostEvent(event: ProviderRuntimeEvent): Effect.Effect<boolean> {
  if (!isSharedBackendHostThreadId(event.threadId)) return Effect.succeed(false);
  const sink = sinksByThread.get(event.threadId);
  return sink === undefined ? Effect.succeed(true) : sink(event).pipe(Effect.as(true));
}
