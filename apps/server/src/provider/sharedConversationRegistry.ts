import type { ThreadId } from "@t3tools/contracts";

/**
 * In-memory index of active shared-mode host sessions (`solla-shared:*`) to the
 * logical Solla chat IDs currently hosted on each shared conversation.
 *
 * Used by host tools such as `display_image` when invoked natively on a shared
 * host session so media forwarding targets only a chat actively owned by that
 * exact shared host — preventing cross-chat injection or leakage.
 */
const chatsBySharedHost = new Map<ThreadId, Set<ThreadId>>();

export function registerSharedHostChat(hostThreadId: ThreadId, childThreadId: ThreadId): void {
  let owned = chatsBySharedHost.get(hostThreadId);
  if (!owned) {
    owned = new Set();
    chatsBySharedHost.set(hostThreadId, owned);
  }
  owned.add(childThreadId);
}

export function unregisterSharedHostChat(hostThreadId: ThreadId, childThreadId: ThreadId): void {
  const owned = chatsBySharedHost.get(hostThreadId);
  if (!owned) return;
  owned.delete(childThreadId);
  if (owned.size === 0) {
    chatsBySharedHost.delete(hostThreadId);
  }
}

export function clearSharedHost(hostThreadId: ThreadId): void {
  chatsBySharedHost.delete(hostThreadId);
}

export function sharedHostOwnsChat(hostThreadId: ThreadId, targetThreadId: ThreadId): boolean {
  const owned = chatsBySharedHost.get(hostThreadId);
  return owned !== undefined && owned.has(targetThreadId);
}

export function listSharedHostChats(hostThreadId: ThreadId): ReadonlyArray<ThreadId> {
  const owned = chatsBySharedHost.get(hostThreadId);
  return owned ? [...owned] : [];
}
