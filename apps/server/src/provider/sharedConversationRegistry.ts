import {
  DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS,
  type ProviderInstanceId,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import type {
  ActiveSharedRequestRecord,
  SharedContextState,
  SharedRequestReceiptRef,
} from "./sharedContextState.ts";
import { normalizeSharedBackendMaxSubagents } from "./sharedChatPolicy.ts";

let sharedBackendMaxSubagents = DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS;

export function setSharedBackendMaxSubagents(limit: number | undefined): void {
  sharedBackendMaxSubagents = normalizeSharedBackendMaxSubagents(limit);
}

export function getSharedBackendMaxSubagents(): number {
  return sharedBackendMaxSubagents;
}

export type SharedReceiptKind =
  | "recorded_submission"
  | "pending_user_input"
  | "pending_approval"
  | "pending_credential"
  | "pending_ship_it"
  | "pending_blocker"
  | "progress_note"
  | "tool_failed";

/**
 * The request that was running when a tool call began, read with {@link getLiveSharedTurn}. Null
 * when none was, so the call counts for no request. Left out by callers that cannot tell, whose
 * calls count for the chat's current request.
 */
interface SharedToolCallOwner {
  readonly requestId?: TurnId | null | undefined;
}

export type SharedLocalObservation =
  | {
      readonly kind: "process.started";
      readonly processId: string;
      readonly label: string;
      readonly pid?: number | undefined;
      readonly at?: number | undefined;
    }
  | {
      readonly kind: "process.alive";
      readonly processId: string;
      readonly label?: string | undefined;
      readonly pid?: number | undefined;
      readonly at?: number | undefined;
    }
  | {
      readonly kind: "process.exited";
      readonly processId: string;
      readonly label?: string | undefined;
      readonly exitCode: number | null;
      readonly signal?: string | null | undefined;
      readonly at?: number | undefined;
    }
  | {
      readonly kind: "log.advanced";
      readonly sourceId: string;
      readonly bytesAdded: number;
      readonly offset: number;
      readonly rotated?: boolean | undefined;
      readonly meaningful: boolean;
      readonly summary?: string | undefined;
      readonly at?: number | undefined;
    }
  | (SharedToolCallOwner & {
      readonly kind: "tool.started";
      readonly toolName: string;
      readonly callId?: string | undefined;
      readonly at?: number | undefined;
    })
  | (SharedToolCallOwner & {
      readonly kind: "tool.completed";
      readonly toolName: string;
      readonly callId?: string | undefined;
      readonly isError?: boolean | undefined;
      readonly summary?: string | undefined;
      /** The account whose agent made the call, and so already has this result. */
      readonly answeredTo?: ProviderInstanceId | undefined;
      readonly at?: number | undefined;
    })
  | (SharedToolCallOwner & {
      readonly kind: "tool.receipt";
      readonly toolName: string;
      readonly receiptKind: SharedReceiptKind;
      readonly receiptId: string;
      readonly summary: string;
      readonly answeredTo?: ProviderInstanceId | undefined;
      readonly at?: number | undefined;
    })
  | {
      readonly kind: "session.reconnected";
      readonly reason?: string | undefined;
      readonly at?: number | undefined;
    };

export type SharedObservationListener = (
  childThreadId: ThreadId,
  observation: SharedLocalObservation,
) => void;

/**
 * In-memory index of active shared-mode host sessions (`solla-shared:*`) to the
 * logical Solla chat IDs currently hosted on each shared conversation, plus the
 * isolated compact context tracker and host-scoped local observation bus bound
 * to each host session.
 *
 * Used by host tools such as `display_image` when invoked natively on a shared
 * host session so media forwarding targets only a chat actively owned by that
 * exact shared host — preventing cross-chat injection or leakage — by tools
 * recording durable submission receipts or compact context updates, and by
 * process/log/MCP subsystems reporting attributable activity without waking the
 * model on routine progress.
 */
const chatsBySharedHost = new Map<ThreadId, Set<ThreadId>>();
interface LiveSharedTurn {
  readonly turnId: TurnId;
  readonly state: "active" | "working" | "waiting" | "checking";
  readonly startedAt: number;
  readonly workerActivityAt: number | undefined;
}
type ReadLiveTurn = (chatId: ThreadId) => LiveSharedTurn | undefined;
const liveTurnByHost = new Map<ThreadId, ReadLiveTurn>();
const contextBySharedHost = new Map<ThreadId, SharedContextState>();
const sharedHostByChat = new Map<ThreadId, ThreadId>();
const listenersBySharedHost = new Map<ThreadId, Set<SharedObservationListener>>();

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
  readLiveTurn?: ReadLiveTurn,
): void {
  contextBySharedHost.set(hostThreadId, contextState);
  if (readLiveTurn) liveTurnByHost.set(hostThreadId, readLiveTurn);
  else liveTurnByHost.delete(hostThreadId);
}

/** Read only the current host's admitted request. A checkpoint or idle chat is not live. */
export function getLiveSharedTurn(chatId: ThreadId, activeTurnId?: TurnId | null) {
  const host = sharedHostByChat.get(chatId);
  if (!host) return undefined;
  const live = liveTurnByHost.get(host)?.(chatId);
  return activeTurnId && live?.turnId !== activeTurnId ? undefined : live;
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
  listenersBySharedHost.delete(hostThreadId);
  contextBySharedHost.delete(hostThreadId);
  liveTurnByHost.delete(hostThreadId);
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

export function subscribeSharedHostObservations(
  hostThreadId: ThreadId,
  listener: SharedObservationListener,
): () => void {
  let listeners = listenersBySharedHost.get(hostThreadId);
  if (!listeners) {
    listeners = new Set();
    listenersBySharedHost.set(hostThreadId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersBySharedHost.get(hostThreadId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersBySharedHost.delete(hostThreadId);
    }
  };
}

/**
 * Publishes an attributable local observation for a logical chat thread if that
 * thread is currently owned by a shared host. No-op for non-shared chats.
 */
export function publishSharedThreadObservation(
  childThreadId: ThreadId,
  observation: SharedLocalObservation,
): boolean {
  const hostThreadId = sharedHostByChat.get(childThreadId);
  if (!hostThreadId || !sharedHostOwnsChat(hostThreadId, childThreadId)) {
    return false;
  }
  const listeners = listenersBySharedHost.get(hostThreadId);
  if (!listeners || listeners.size === 0) {
    return false;
  }
  for (const listener of Array.from(listeners)) {
    listener(childThreadId, observation);
  }
  return true;
}

/**
 * Publishes a host-wide observation (such as a transport reconnect) to every
 * logical chat currently owned by that shared host.
 */
export function publishSharedHostObservation(
  hostThreadId: ThreadId,
  observation: SharedLocalObservation,
): boolean {
  const owned = chatsBySharedHost.get(hostThreadId);
  const listeners = listenersBySharedHost.get(hostThreadId);
  if (!owned || owned.size === 0 || !listeners || listeners.size === 0) {
    return false;
  }
  for (const childThreadId of Array.from(owned)) {
    for (const listener of Array.from(listeners)) {
      listener(childThreadId, observation);
    }
  }
  return true;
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
