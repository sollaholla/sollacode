import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import {
  isOrchestratorProjectId,
  isOrchestratorThreadId,
  isQuickChatProjectId,
} from "@t3tools/shared/orchestratorIds";
import {
  CommandId,
  isVibeThreadId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { AGENT_STOP_TOKEN } from "@t3tools/shared/agentMode";
import { PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";

export const STORAGE_CLEANUP_PROJECT_TITLE = "Storage cleanup";
export const STORAGE_CLEANUP_THREAD_TITLE = "Free up storage space";
export const STORAGE_CLEANUP_PROMPT =
  "Help me free storage space on the host machine this thread runs on. Inspect current disk usage first, then clear only confirmed disposable caches, obsolete installers or build outputs, and temporary files that are not in use. " +
  "Keep my login cookies, signed-in sessions, saved credentials, browser profile data, personal files, source code, uncommitted work, active processes, and live Solla Code databases. Never delete whole browser profiles; use supported cache-only cleanup where possible. " +
  "Check that each cleanup target is safe and inactive before deleting it. Ask me before removing anything whose purpose or ownership is unclear. Do not modify project code. Report what was removed, how much space was recovered, and the remaining free space.";

export function isProjectStorageCleanupProject(project: {
  readonly id: ProjectId;
  readonly workspaceRoot: string;
}): boolean {
  return (
    !isAgentsProjectId(project.id) &&
    !isOrchestratorProjectId(project.id) &&
    !isQuickChatProjectId(project.id) &&
    !/[\\/]maintenance[\\/]storage-cleanup[\\/]?$/u.test(project.workspaceRoot)
  );
}

export function isThreadActiveForStorageCleanup(
  thread: Pick<OrchestrationThreadShell, "archivedAt" | "settledOverride" | "snoozedUntil">,
  now: string,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    !(thread.snoozedUntil && thread.snoozedUntil > now)
  );
}

function hasActiveSideChatAncestry(
  thread: OrchestrationThreadShell,
  threadsById: ReadonlyMap<ThreadId, OrchestrationThreadShell>,
  projectIds: ReadonlySet<ProjectId>,
  now: string,
): boolean {
  if (thread.isSideChat !== true) return true;
  const visited = new Set<ThreadId>([thread.id]);
  let current: OrchestrationThreadShell = thread;
  while (current.isSideChat === true) {
    const parentId = current.sideChatParentThreadId;
    if (parentId == null || visited.has(parentId)) return false;
    const parent = threadsById.get(parentId);
    if (!parent) return false;
    if (
      !projectIds.has(parent.projectId) ||
      isOrchestratorThreadId(parent.id) ||
      isAgentBuilderThreadId(parent.id) ||
      isVibeThreadId(parent.id) ||
      !isThreadActiveForStorageCleanup(parent, now)
    ) {
      return false;
    }
    visited.add(parentId);
    current = parent;
  }
  return true;
}

/** Only existing conversations with a user project on the machine being cleaned. */
export function projectStorageCleanupRecipients(snapshot: OrchestrationShellSnapshot, now: string) {
  const projectIds = new Set(
    snapshot.projects.filter(isProjectStorageCleanupProject).map(({ id }) => id),
  );
  const threadsById = new Map(snapshot.threads.map((thread) => [thread.id, thread] as const));
  const chats = snapshot.threads.filter(
    (thread) =>
      projectIds.has(thread.projectId) &&
      !isOrchestratorThreadId(thread.id) &&
      !isAgentBuilderThreadId(thread.id) &&
      !isVibeThreadId(thread.id) &&
      thread.latestUserMessageAt !== null,
  );
  const eligible = chats.filter(
    (thread) =>
      isThreadActiveForStorageCleanup(thread, now) &&
      hasActiveSideChatAncestry(thread, threadsById, projectIds, now) &&
      !thread.hasPendingApprovals &&
      !thread.hasPendingUserInput &&
      !thread.hasActionableProposedPlan,
  );
  return { eligible, skipped: chats.length - eligible.length };
}

export function projectStorageCleanupCommand(
  actionId: CommandId,
  thread: OrchestrationThreadShell,
  createdAt: string,
): Extract<OrchestrationCommand, { type: "thread.turn.start" }> {
  const key = `${actionId}:${thread.id}`;
  const prompt = [
    "Review storage used by your work in this project. Check free disk space and inspect storage before deleting anything.",
    "If this request arrives during another task, finish that work before starting this cleanup pass.",
    "Without interrupting current work, remove only confirmed inactive, reproducible caches, obsolete builds, and temporary outputs that your chat produced and no other chat or process needs. Check ownership and activity for each exact path. Leave shared or uncertain paths alone. Use the permissions and interaction mode already set for this chat and do the safe work autonomously within them.",
    "Keep source, worktrees, uncommitted changes, personal files, final deliverables, useful failure evidence, sessions, credentials, browser profiles, and live Solla Code data. Never delete another chat's outputs or change project code. Verify reclaimed disk space and briefly report what was removed, skipped, and how much space is free.",
    `This is a single cleanup pass. If Agent mode is enabled, end the cleanup report with ${AGENT_STOP_TOKEN} on its own line.`,
  ].join("\n\n");
  return {
    type: "thread.turn.start",
    commandId: CommandId.make(`server:project-storage-cleanup:${key}`),
    threadId: thread.id,
    message: {
      messageId: MessageId.make(`${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}${key}`),
      role: "user",
      inputOrigin: "agent-loop",
      text: prompt,
      attachments: [],
    },
    // Dispatch uses the thread's authoritative modes and resolves its model at delivery.
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    createdAt,
  };
}
