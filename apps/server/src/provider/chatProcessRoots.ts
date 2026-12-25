// @effect-diagnostics globalDate:off - Also called from the Claude SDK's synchronous spawn hook.
import * as Effect from "effect/Effect";

import type { ProcessIdentity } from "../process/processTable.ts";

/** Per chat: a new session can start before the old one's process has gone. */
const KEPT_PER_CHAT = 3;
/** Bounds the map over the life of a server; the least recently started go first. */
const KEPT_CHATS = 512;

const rootsByThread = new Map<string, ReadonlyArray<ProcessIdentity>>();

/**
 * Remembers the provider process started for a chat, so the background tasks
 * it runs can be matched to their processes. Call it right after the spawn: the
 * time is what tells this process from a later one given the same number.
 */
export function noteChatProcess(
  threadId: string | undefined,
  pid: number | undefined,
  startedAtMs = Date.now(),
): void {
  if (!threadId || pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return;
  const kept = (rootsByThread.get(threadId) ?? []).filter((root) => root.pid !== pid);
  rootsByThread.delete(threadId);
  rootsByThread.set(threadId, [{ pid, startedAtMs }, ...kept].slice(0, KEPT_PER_CHAT));
  if (rootsByThread.size > KEPT_CHATS) {
    const oldest = rootsByThread.keys().next();
    if (!oldest.done) rootsByThread.delete(oldest.value);
  }
}

/** `noteChatProcess` for a process handle from Effect's spawner; use with `Effect.tap`. */
export const noteSpawnedChatProcess =
  (threadId: string | undefined) =>
  (child: { readonly pid: number }): Effect.Effect<void> =>
    Effect.sync(() => noteChatProcess(threadId, Number(child.pid)));

/** The chat's provider processes, newest first. */
export const chatProcessRoots = (threadId: string): ReadonlyArray<ProcessIdentity> =>
  rootsByThread.get(threadId) ?? [];
