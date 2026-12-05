import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import {
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "../environment/index.ts";

export interface ChatNavigationThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly isSideChat?: boolean | undefined;
  readonly sideChatParentThreadId?: ThreadId | null | undefined;
}

export interface ResolvedChatNavigation {
  /** The chat the caller asked to open. */
  readonly targetRef: ScopedThreadRef;
  /**
   * The owning top-level thread that should be mounted as the active route.
   * For a live side chat, this is its root live ancestor; otherwise `targetRef`.
   */
  readonly owningRef: ScopedThreadRef;
  /**
   * Non-null when `targetRef` is a live (unarchived, non-promoted) side chat
   * whose parent chain resolves to a live owning thread.
   */
  readonly sideChat: {
    readonly threadId: ThreadId;
    readonly title: string;
  } | null;
  /**
   * Non-null when `owningRef` belongs to a live custom agent (`solla-agents`),
   * allowing web/desktop clients to route directly to the agent screen.
   */
  readonly owningAgentId: string | null;
}

/**
 * Resolves how a client should navigate to `targetRef` without orphaning side
 * chats or landing a custom agent's chat on a bare thread route.
 *
 * - A live side chat walks its `sideChatParentThreadId` chain (cycle-safe) up
 *   to the root live non-side-chat owner so nested side chats also open in
 *   their owning chat's side-chat UI.
 * - An archived or promoted side chat, or one whose parent is gone/archived,
 *   opens as a standalone thread so the link never dead-ends.
 */
export function resolveChatNavigation(input: {
  readonly targetRef: ScopedThreadRef;
  readonly getThread: (ref: ScopedThreadRef) => ChatNavigationThread | null;
  readonly wasSideChatPromoted?: (environmentId: EnvironmentId, threadId: ThreadId) => boolean;
  readonly getOwningAgentId?: (owningThreadId: ThreadId) => string | null;
}): ResolvedChatNavigation {
  const { targetRef, getThread, wasSideChatPromoted, getOwningAgentId } = input;
  const targetThread = getThread(targetRef);

  let owningThread: ChatNavigationThread | null = targetThread;
  let sideChat: ResolvedChatNavigation["sideChat"] = null;

  if (
    targetThread !== null &&
    targetThread.isSideChat === true &&
    targetThread.archivedAt === null &&
    !(wasSideChatPromoted?.(targetRef.environmentId, targetThread.id) ?? false) &&
    targetThread.sideChatParentThreadId != null &&
    targetThread.sideChatParentThreadId !== targetThread.id
  ) {
    const visited = new Set<string>([targetThread.id]);
    let current: ChatNavigationThread = targetThread;
    while (
      current.isSideChat === true &&
      current.sideChatParentThreadId != null &&
      !visited.has(current.sideChatParentThreadId)
    ) {
      const parentId = current.sideChatParentThreadId;
      visited.add(parentId);
      const parent = getThread(scopeThreadRef(targetRef.environmentId, parentId));
      if (parent === null || parent.archivedAt !== null) {
        owningThread = targetThread;
        break;
      }
      current = parent;
      owningThread = parent;
      if (parent.isSideChat !== true) {
        break;
      }
    }

    if (
      owningThread !== null &&
      owningThread.id !== targetThread.id &&
      owningThread.isSideChat !== true &&
      owningThread.archivedAt === null
    ) {
      sideChat = {
        threadId: targetThread.id,
        title: targetThread.title,
      };
    } else {
      owningThread = targetThread;
    }
  }

  const owningRef =
    owningThread !== null && owningThread.id !== targetRef.threadId
      ? scopeThreadRef(targetRef.environmentId, owningThread.id)
      : targetRef;

  const owningAgentId =
    owningThread !== null && isAgentsProjectId(owningThread.projectId)
      ? (getOwningAgentId?.(owningThread.id) ?? null)
      : null;

  return {
    targetRef,
    owningRef,
    sideChat,
    owningAgentId,
  };
}
