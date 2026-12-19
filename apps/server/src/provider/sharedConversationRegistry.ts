import type { ThreadId, TurnId } from "@t3tools/contracts";
import type {
  ActiveSharedRequestRecord,
  SharedContextState,
  SharedRequestReceiptRef,
} from "./sharedContextState.ts";

/**
 * In-memory index of active shared-mode host sessions (`solla-shared:*`) to the
 * logical Solla chat IDs currently hosted on each shared conversation, plus the
 * isolated compact context tracker bound to each host session.
 *
 * Used by host tools such as `display_image` when invoked natively on a shared
 * host session so media forwarding targets only a chat actively owned by that
 * exact shared host — preventing cross-chat injection or leakage — and by tools
 * recording durable submission receipts or compact context updates.
 */
const chatsBySharedHost = new Map<ThreadId, Set<ThreadId>>();
const contextBySharedHost = new Map<ThreadId, SharedContextState>();
const sharedHostByChat = new Map<ThreadId, ThreadId>();

export function registerSharedHostChat(hostThreadId: ThreadId, childThreadId: ThreadId): void {
  const previousHost = sharedHostByChat.get(childThreadId);
  if (previousHost && previousHost !== hostThreadId) {
    chatsBySharedHost.get(previousHost)?.delete(childThreadId);
  }
  let owned = chatsBySharedHost.get(hostThreadId);
  if (!owned) {
    owned = new Set();
    chatsBySharedHost.set(hostThreadId, owned);
  }
  owned.add(childThreadId);
  sharedHostByChat.set(childThreadId, hostThreadId);
}

export function registerSharedHostContext(
  hostThreadId: ThreadId,
  contextState: SharedContextState,
): void {
  contextBySharedHost.set(hostThreadId, contextState);
}

export function unregisterSharedHostChat(hostThreadId: ThreadId, childThreadId: ThreadId): void {
  const owned = chatsBySharedHost.get(hostThreadId);
  if (!owned) return;
  owned.delete(childThreadId);
  if (sharedHostByChat.get(childThreadId) === hostThreadId) {
    sharedHostByChat.delete(childThreadId);
  }
  if (owned.size === 0) {
    chatsBySharedHost.delete(hostThreadId);
  }
}

export function clearSharedHost(hostThreadId: ThreadId): void {
  const owned = chatsBySharedHost.get(hostThreadId);
  if (owned) {
    for (const childThreadId of owned) {
      if (sharedHostByChat.get(childThreadId) === hostThreadId) {
        sharedHostByChat.delete(childThreadId);
      }
    }
  }
  chatsBySharedHost.delete(hostThreadId);
  contextBySharedHost.delete(hostThreadId);
}

export function sharedHostOwnsChat(hostThreadId: ThreadId, targetThreadId: ThreadId): boolean {
  const owned = chatsBySharedHost.get(hostThreadId);
  return owned !== undefined && owned.has(targetThreadId);
}

export function getSharedHostForChat(childThreadId: ThreadId): ThreadId | undefined {
  return sharedHostByChat.get(childThreadId);
}

export function isChatInSharedMode(threadId: ThreadId): boolean {
  return sharedHostByChat.has(threadId) || chatsBySharedHost.has(threadId);
}

export function listSharedHostChats(hostThreadId: ThreadId): ReadonlyArray<ThreadId> {
  const owned = chatsBySharedHost.get(hostThreadId);
  return owned ? [...owned] : [];
}

function findContextForChat(chatId: ThreadId): SharedContextState | undefined {
  for (const [hostThreadId, owned] of chatsBySharedHost) {
    if (owned.has(chatId)) {
      return contextBySharedHost.get(hostThreadId);
    }
  }
  return undefined;
}

export function recordSharedRequestReceipt(
  chatId: ThreadId,
  requestId: TurnId,
  receipt: SharedRequestReceiptRef,
): boolean {
  const contextState = findContextForChat(chatId);
  if (!contextState) return false;
  return contextState.applyCompactUpdate({
    chatId,
    requestId,
    receipt,
    timestamp: receipt.recordedAt,
  });
}

export function updateSharedRequestContext(
  chatId: ThreadId,
  requestId: TurnId,
  update: {
    readonly expectedSeq?: number | undefined;
    readonly decision?: string | undefined;
    readonly constraint?: string | undefined;
    readonly pendingWork?: string | null | undefined;
    readonly timestamp: number;
  },
): boolean {
  const contextState = findContextForChat(chatId);
  if (!contextState) return false;
  return contextState.applyCompactUpdate({
    chatId,
    requestId,
    ...update,
  });
}

export function getSharedRequestContext(
  chatId: ThreadId,
  requestId?: TurnId,
): ActiveSharedRequestRecord | undefined {
  const contextState = findContextForChat(chatId);
  return contextState?.getActiveRecord(chatId, requestId);
}
