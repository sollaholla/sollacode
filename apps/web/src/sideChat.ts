import { isThreadWaitingForSlot } from "@t3tools/client-runtime/state/slot-wait";

export function sideChatDisplayTitle(title: string): string {
  return title.replace(/ \(side chat\)$/i, "");
}

/** Asked before "Promote to thread" runs, because promotion cannot be undone. */
export const SIDE_CHAT_PROMOTION_CONFIRMATION =
  "Promote this side chat to its own thread? It moves to the project sidebar as a main chat and leaves this thread's side chats. This can't be undone.";

/**
 * The main chat a side chat belongs to, or null for a main chat. A promoted
 * side chat is a main chat: promotion clears both the flag and the parent.
 */
export function sideChatParentThreadIdOf(thread: {
  readonly id: string;
  readonly isSideChat?: boolean;
  readonly sideChatParentThreadId?: string | null;
}): string | null {
  const parentThreadId = thread.sideChatParentThreadId;
  if (thread.isSideChat !== true || !parentThreadId || parentThreadId === thread.id) {
    return null;
  }
  return parentThreadId;
}

const MAX_PROMOTED_HERE_ENTRIES = 512;
const promotedHere = new Set<string>();

/**
 * Remembers a side chat this client just promoted. The promote request
 * resolves before the shell update arrives, so for a moment the shell still
 * calls the chat a side chat; without this, opening the promoted chat would
 * bounce it back into its old parent's panel. Promotion is one-way, so the
 * entry never goes stale.
 */
export function markSideChatPromoted(environmentId: string, threadId: string): void {
  const key = `${environmentId}:${threadId}`;
  promotedHere.delete(key);
  promotedHere.add(key);
  while (promotedHere.size > MAX_PROMOTED_HERE_ENTRIES) {
    const oldest = promotedHere.values().next().value;
    if (oldest === undefined) break;
    promotedHere.delete(oldest);
  }
}

export function wasSideChatPromotedHere(environmentId: string, threadId: string): boolean {
  return promotedHere.has(`${environmentId}:${threadId}`);
}

interface SideChatActivityThread {
  readonly id: string;
  readonly environmentId: string;
  readonly title?: string | undefined;
  readonly isSideChat?: boolean | undefined;
  readonly sideChatParentThreadId?: string | null | undefined;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
  readonly latestUserMessageAt?: string | null | undefined;
  readonly latestToolSummary?: string | null | undefined;
  readonly latestTurn: {
    readonly requestedAt: string;
    readonly startedAt: string | null;
  } | null;
  readonly modelSelection?: { readonly instanceId: string } | null | undefined;
  readonly session: {
    readonly status: string;
    readonly updatedAt: string;
    readonly providerInstanceId?: string | null | undefined;
    readonly providerName?: string | null | undefined;
  } | null;
  /** Server-reported queued work; absent on shells from older servers. */
  readonly pendingWork?:
    | {
        readonly kind: string;
        readonly state: string;
        readonly since: string;
        readonly waitingFor?: string | undefined;
      }
    | null
    | undefined;
  readonly backgroundTasks?: Parameters<typeof isThreadWaitingForSlot>[0]["backgroundTasks"];
}

export const MAX_RECENT_WORKING_SIDE_CHATS = 3;

export interface WorkingSideChatRequestSummary {
  readonly id: string;
  readonly title: string;
  readonly latestToolSummary: string | null;
  readonly activityAt: string | null;
  readonly providerInstanceId: string | null;
  readonly providerName: string | null;
}

export interface WorkingSideChatActivity {
  readonly count: number;
  readonly threadIds: readonly string[];
  readonly startedAt: string | null;
  /** Every one of them only waits for a provider slot. */
  readonly waitingForSlot: boolean;
  /** Up to the 3 most recent working side-chat requests, newest first. */
  readonly recentRequests: readonly WorkingSideChatRequestSummary[];
}

export function sideChatParentActivityKey(environmentId: string, parentThreadId: string): string {
  return `${environmentId}:${parentThreadId}`;
}

export function isSideChatActivelyWorking(thread: SideChatActivityThread): boolean {
  return thread.session?.status === "starting" || thread.session?.status === "running";
}

/**
 * Server-reported queued work in a state the scheduler will act on by itself.
 * Mirrors isAutoResumePendingWork in agentMode.ts: executing work is already
 * visible as a running session, and blocked/waiting states are the user's.
 */
function hasAutoResumePendingWork(thread: SideChatActivityThread): boolean {
  const state = thread.pendingWork?.state;
  return state === "pending" || state === "sleeping" || state === "claimed";
}

function firstValidIso(...candidates: ReadonlyArray<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && !Number.isNaN(Date.parse(candidate))) {
      return candidate;
    }
  }
  return null;
}

/**
 * Aggregates live child work by durable parent identity. Promoted side chats
 * disappear automatically because promotion clears their side-chat relation.
 */
export function deriveWorkingSideChatsByParent(
  threads: ReadonlyArray<SideChatActivityThread>,
  pendingStartedAtByThreadKey: Readonly<Record<string, string>> = {},
): ReadonlyMap<string, WorkingSideChatActivity> {
  const mutable = new Map<
    string,
    {
      count: number;
      threadIds: string[];
      startedAt: string | null;
      waitingForSlot: boolean;
      requests: WorkingSideChatRequestSummary[];
    }
  >();
  for (const thread of threads) {
    const parentThreadId = thread.sideChatParentThreadId;
    const pendingStartedAt =
      pendingStartedAtByThreadKey[sideChatParentActivityKey(thread.environmentId, thread.id)] ??
      null;
    const serverPendingWork = hasAutoResumePendingWork(thread);
    if (
      thread.isSideChat !== true ||
      parentThreadId === null ||
      parentThreadId === undefined ||
      thread.archivedAt !== null ||
      (!isSideChatActivelyWorking(thread) && !serverPendingWork && pendingStartedAt === null)
    ) {
      continue;
    }
    const key = sideChatParentActivityKey(thread.environmentId, parentThreadId);
    const runtimeStartedAt = firstValidIso(
      thread.latestTurn?.startedAt,
      thread.latestTurn?.requestedAt,
      thread.session?.updatedAt,
      thread.updatedAt,
    );
    const startedAt =
      [
        runtimeStartedAt,
        pendingStartedAt,
        serverPendingWork ? (thread.pendingWork?.since ?? null) : null,
      ]
        .filter((value): value is string => value !== null && !Number.isNaN(Date.parse(value)))
        .toSorted((left, right) => Date.parse(left) - Date.parse(right))[0] ?? null;
    const activityAt = firstValidIso(
      thread.latestTurn?.requestedAt,
      thread.latestUserMessageAt,
      thread.latestTurn?.startedAt,
      pendingStartedAt,
      serverPendingWork ? (thread.pendingWork?.since ?? null) : null,
      thread.session?.updatedAt,
      thread.updatedAt,
    );
    const requestSummary: WorkingSideChatRequestSummary = {
      id: thread.id,
      title: sideChatDisplayTitle(thread.title?.trim() || "Side chat"),
      latestToolSummary: thread.latestToolSummary?.trim() || null,
      activityAt,
      providerInstanceId:
        thread.session?.providerInstanceId ?? thread.modelSelection?.instanceId ?? null,
      providerName: thread.session?.providerName ?? null,
    };
    const waitingForSlot = isThreadWaitingForSlot(thread);
    const existing = mutable.get(key);
    if (!existing) {
      mutable.set(key, {
        count: 1,
        threadIds: [thread.id],
        startedAt,
        waitingForSlot,
        requests: [requestSummary],
      });
      continue;
    }
    existing.count += 1;
    existing.waitingForSlot &&= waitingForSlot;
    existing.threadIds.push(thread.id);
    existing.requests.push(requestSummary);
    if (
      startedAt !== null &&
      (existing.startedAt === null || Date.parse(startedAt) < Date.parse(existing.startedAt))
    ) {
      existing.startedAt = startedAt;
    }
  }
  const result = new Map<string, WorkingSideChatActivity>();
  for (const [key, entry] of mutable) {
    const recentRequests = entry.requests
      .toSorted((left, right) => {
        const leftMs =
          left.activityAt !== null ? Date.parse(left.activityAt) : Number.NEGATIVE_INFINITY;
        const rightMs =
          right.activityAt !== null ? Date.parse(right.activityAt) : Number.NEGATIVE_INFINITY;
        if (leftMs !== rightMs) return rightMs - leftMs;
        return right.id.localeCompare(left.id);
      })
      .slice(0, MAX_RECENT_WORKING_SIDE_CHATS);
    result.set(key, {
      count: entry.count,
      threadIds: entry.threadIds,
      startedAt: entry.startedAt,
      waitingForSlot: entry.waitingForSlot,
      recentRequests,
    });
  }
  return result;
}
