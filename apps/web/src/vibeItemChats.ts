import {
  isVibeWorkerThreadId,
  isVibeReleaseThreadId,
  isVibeDeployThreadId,
  type OrchestrationThreadShell,
  type ThreadId,
  type VibeBoardSummary,
} from "@t3tools/contracts";
import { vibeItemIdForThread } from "@t3tools/shared/vibe";

type Shell = Pick<OrchestrationThreadShell, "id" | "projectId" | "createdAt" | "archivedAt">;
type Board = Pick<VibeBoardSummary, "projectId" | "itemChatLinks">;
const key = (project: string, item: string) => JSON.stringify([project, item]);

// Derive presentation only. A shared release can appear under several workers
// without changing the owner, history or permissions of its actual thread.
export function groupVibeItemChats(threads: readonly Shell[], boards: readonly Board[]) {
  const workers = new Map<string, Shell>();
  const links = new Map<ThreadId, Set<ThreadId>>();
  const live = new Map<ThreadId, Shell>();
  for (const t of threads) {
    if (t.archivedAt !== null) continue;
    if (!isVibeItemChat(t.id)) continue;
    live.set(t.id, t);
    const item = vibeItemIdForThread(t.id);
    if (!item) continue;
    const k = key(t.projectId, item);
    const prev = workers.get(k);
    // An Advisor can start before the first Builder. Keep one reachable
    // role chat until the Builder arrives, including after an archive.
    if (prev && isVibeWorkerThreadId(prev.id) && !isVibeWorkerThreadId(t.id)) continue;
    if (
      !prev ||
      (isVibeWorkerThreadId(t.id) && !isVibeWorkerThreadId(prev.id)) ||
      t.createdAt > prev.createdAt ||
      (t.createdAt === prev.createdAt && t.id > prev.id)
    )
      workers.set(k, t);
  }
  // Prefer the persisted assignment on replacement, even with tied clocks.
  for (const board of boards)
    for (const { itemId, threadId } of board.itemChatLinks ?? []) {
      const worker = live.get(threadId);
      if (
        worker?.projectId === board.projectId &&
        isVibeWorkerThreadId(threadId) &&
        vibeItemIdForThread(threadId) === itemId
      )
        workers.set(key(worker.projectId, itemId), worker);
    }
  const link = (child: Shell, item: string) => {
    const parent = workers.get(key(child.projectId, item));
    if (!parent || parent.id === child.id) return;
    const owners = links.get(child.id) ?? new Set<ThreadId>();
    owners.add(parent.id);
    links.set(child.id, owners);
  };
  for (const child of live.values()) {
    const item = vibeItemIdForThread(child.id);
    if (item) link(child, item);
    else if (isVibeReleaseThreadId(child.id)) {
      const id = child.id.split(":")[1];
      if (id && id !== child.projectId) link(child, id);
    }
  }
  for (const board of boards)
    for (const { itemId, threadId } of board.itemChatLinks ?? []) {
      const child = live.get(threadId);
      if (
        child?.projectId === board.projectId &&
        (isVibeReleaseThreadId(threadId) || isVibeDeployThreadId(threadId))
      )
        link(child, itemId);
    }
  return links;
}
export function projectVibeChat<T extends { readonly id: ThreadId }>(
  thread: T,
  groups: ReadonlyMap<ThreadId, ReadonlySet<ThreadId>>,
  preferred?: string | null,
) {
  const owners = groups.get(thread.id);
  if (!owners?.size) return thread;
  const parent = [...owners].find((id) => id === preferred) ?? [...owners].sort()[0]!;
  return { ...thread, isSideChat: true, sideChatParentThreadId: parent };
}

export function isVibeItemChat(id: string) {
  return vibeItemIdForThread(id) !== null || isVibeReleaseThreadId(id) || isVibeDeployThreadId(id);
}
