import {
  isVibeBackgroundThreadId,
  type OrchestrationThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";

import { DELEGATION_WORKER_THREAD_PREFIX } from "../consult/context.ts";
import type { WorkspaceThreadSummary } from "./types.ts";

/**
 * Why a chat may not settle or un-settle others, or null when it may. The same
 * bar workspace_consult sets for answering another chat's approvals.
 */
export function settleCallerRefusal(
  callerThreadId: ThreadId,
  caller: Pick<OrchestrationThreadShell, "runtimeMode"> | null,
): string | null {
  if (isOrchestratorThreadId(callerThreadId)) return null;
  if (
    isVibeBackgroundThreadId(callerThreadId) ||
    callerThreadId.startsWith(DELEGATION_WORKER_THREAD_PREFIX)
  ) {
    return "Vibe background chats and delegated workers cannot settle or un-settle other chats.";
  }
  return caller?.runtimeMode === "full-access"
    ? null
    : "Only the orchestrator or a Full Access chat can settle or un-settle other chats.";
}

/** Why a chat can never be settled or un-settled from here, whatever its state. */
export function settleTargetRefusal(
  thread: Pick<OrchestrationThreadShell, "id" | "projectId" | "isSideChat">,
  callerThreadId: ThreadId,
): string | null {
  if (thread.id === callerThreadId) return "This is the chat making the call.";
  if (
    isOrchestratorThreadId(thread.id) ||
    isAgentBuilderThreadId(thread.id) ||
    isAgentsProjectId(thread.projectId)
  ) {
    return "This is a permanent chat and is never settled.";
  }
  if (thread.isSideChat === true) {
    return "Side chats are not settled. close_side_chat closes one that is finished with.";
  }
  // Vibe reads a settle after an interrupted turn as "finished, don't recover".
  if (isVibeBackgroundThreadId(thread.id)) {
    return "Vibe manages this chat and settles it when its item is finished.";
  }
  return null;
}

/**
 * Why a chat should stay in the active list right now, or null when it is idle.
 * Wider than the decider's own checks: automatic continuation, recovery and
 * usage-limit resume all skip settled chats, so settling one that still has
 * such work ahead of it would silently drop that work.
 */
export function settleStateRefusal(
  thread: Pick<OrchestrationThreadShell, "pinnedAt" | "settledOverride" | "updatedAt">,
  summary: Pick<WorkspaceThreadSummary, "isWorking" | "waitingOn" | "pausedOnUsageLimit">,
  options: { readonly nowMs: number; readonly minIdleMinutes?: number | undefined },
): string | null {
  if (summary.isWorking) return "It is still working.";
  switch (summary.waitingOn) {
    case "approval":
      return "It is waiting for an approval.";
    case "user-input":
      return "It is waiting for an answer to a question.";
    case "proposed-plan":
      return "It is waiting for a decision on its plan.";
  }
  if (summary.pausedOnUsageLimit === true) {
    return "It is paused on a usage limit, and settling it would stop it resuming.";
  }
  if (thread.pinnedAt != null) return "It is pinned.";
  if (thread.settledOverride === "active") {
    return "It was explicitly marked active, and has had no new activity since.";
  }
  if (options.minIdleMinutes !== undefined) {
    const idleMs = options.nowMs - Date.parse(thread.updatedAt);
    // Negated so that an unreadable timestamp (NaN) refuses.
    if (!(idleMs >= options.minIdleMinutes * 60_000)) {
      return `It was active within the last ${options.minIdleMinutes} minutes.`;
    }
  }
  return null;
}
