import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  effectiveSettled,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import { type ContextMenuItem, type ServerConfig } from "@t3tools/contracts";

import { isAutoResumePendingWork } from "../agentMode";

import { sideChatParentActivityKey, type WorkingSideChatActivity } from "../sideChat";
import { parseTimestampDate } from "../timestampFormat";
import {
  hasUnseenCompletion,
  isSidebarListedThread,
  promoteAgentRowStatus,
  promoteIdleRowStatus,
  resolveSidebarV2Status,
  resolveThreadStatusPill,
} from "./Sidebar.logic";

export interface ThreadReadWatermarkEntry {
  readonly threadId: string;
  readonly visitedAt: string;
}

export type ThreadReadMenuActionId = "mark-read" | "mark-unread" | "mark-all-read";

/**
 * Timestamp that clears a thread's unseen-completion checkmark even when the
 * server's clock sits slightly ahead of the browser's.
 */
export function resolveThreadReadVisitedAt(
  thread: {
    readonly updatedAt?: string | undefined;
    readonly latestTurn?: { readonly completedAt?: string | null | undefined } | null | undefined;
  },
  nowMs: number = Date.now(),
): string {
  const timestamps = [
    nowMs,
    thread.updatedAt ? Date.parse(thread.updatedAt) : Number.NaN,
    thread.latestTurn?.completedAt ? Date.parse(thread.latestTurn.completedAt) : Number.NaN,
  ].filter(Number.isFinite);
  return new Date(Math.max(...timestamps)).toISOString();
}

/**
 * Whether an agent row is currently displaying its green completion checkmark.
 * Mirrors the exact condition that draws CircleCheckIcon in AgentSidebarRow.
 */
export function hasAgentThreadCompletedCheckmark(input: {
  readonly thread: Parameters<typeof resolveSidebarV2Status>[0] &
    Parameters<typeof hasUnseenCompletion>[0];
  readonly lastVisitedAt: string | undefined;
  readonly sideChats: Pick<WorkingSideChatActivity, "waitingForSlot"> | null;
  readonly environmentUnreachable?: boolean;
  readonly nowMs?: number;
}): boolean {
  const ownStatus = resolveSidebarV2Status(
    {
      ...input.thread,
      ...(input.environmentUnreachable !== undefined
        ? { environmentUnreachable: input.environmentUnreachable }
        : {}),
    },
    input.nowMs,
  );
  const status = promoteAgentRowStatus({
    ownStatus,
    sideChats: input.sideChats,
  });
  return (
    status !== "working" &&
    status !== "waiting-for-slot" &&
    status !== "approval" &&
    status !== "input" &&
    hasUnseenCompletion({
      ...input.thread,
      ...(input.lastVisitedAt ? { lastVisitedAt: input.lastVisitedAt } : {}),
    })
  );
}

/**
 * Whether an active Sidebar V2 card row is displaying its green "Done"
 * checkmark. Settled/snoozed slim rows and woken rows never draw it.
 */
export function hasSidebarV2ThreadCompletedCheckmark(input: {
  readonly thread: EnvironmentThreadShell;
  readonly lastVisitedAt: string | undefined;
  readonly sideChats: Pick<WorkingSideChatActivity, "waitingForSlot"> | null;
  readonly hasStartupResume: boolean;
  readonly hasWorkingTerminal?: boolean;
  readonly environmentUnreachable?: boolean;
  readonly nowIso: string;
  readonly nowMs?: number;
}): boolean {
  const ownStatus = resolveSidebarV2Status(
    {
      ...input.thread,
      ...(input.environmentUnreachable !== undefined
        ? { environmentUnreachable: input.environmentUnreachable }
        : {}),
    },
    input.nowMs,
  );
  const hasParkedContinuation = input.thread.pendingWork?.kind === "agent-continuation";
  const status = promoteIdleRowStatus(ownStatus, {
    sideChats: input.sideChats,
    hasOtherWork:
      input.hasStartupResume || hasParkedContinuation || input.hasWorkingTerminal === true,
  });
  if (status !== "ready") return false;
  const wokeAt = threadWokeAt(input.thread, { now: input.nowIso });
  const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
  const lastVisitedDate =
    input.lastVisitedAt === undefined ? null : parseTimestampDate(input.lastVisitedAt);
  const isWoke = wokeAtDate !== null && (lastVisitedDate === null || lastVisitedDate < wokeAtDate);
  if (isWoke) return false;
  return hasUnseenCompletion({
    ...input.thread,
    ...(input.lastVisitedAt ? { lastVisitedAt: input.lastVisitedAt } : {}),
  });
}

/**
 * Every sidebar chat and agent row currently displaying a green completion
 * checkmark, paired with the visit timestamp that marks it read.
 */
export function collectCompletedCheckmarkTargets(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly threadLastVisitedAtById: Readonly<Record<string, string>>;
  readonly workingSideChatsByParent: ReadonlyMap<string, WorkingSideChatActivity>;
  readonly startupResumePendingByThreadKey: Readonly<Record<string, string>>;
  readonly sidebarV2Enabled: boolean;
  readonly includeAgents: boolean;
  readonly serverConfigs?: ReadonlyMap<
    string,
    { readonly environment: { readonly capabilities: ServerConfig["environment"]["capabilities"] } }
  >;
  readonly autoSettleAfterDays?: number | null;
  /** Optional exact set of snoozed/settled keys already partitioned by SidebarV2. */
  readonly hiddenSidebarV2Keys?: ReadonlySet<string>;
  readonly nowMs?: number;
}): ThreadReadWatermarkEntry[] {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const autoSettleAfterDays = input.autoSettleAfterDays ?? null;
  const entries: ThreadReadWatermarkEntry[] = [];

  for (const thread of input.threads) {
    if (thread.archivedAt !== null || thread.isSideChat === true) continue;
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = input.threadLastVisitedAtById[threadKey];
    const sideChats =
      input.workingSideChatsByParent.get(
        sideChatParentActivityKey(thread.environmentId, thread.id),
      ) ?? null;

    if (isAgentsProjectId(thread.projectId)) {
      if (!input.includeAgents || isAgentBuilderThreadId(thread.id)) continue;
      if (
        hasAgentThreadCompletedCheckmark({
          thread,
          lastVisitedAt,
          sideChats,
          nowMs,
        })
      ) {
        entries.push({
          threadId: threadKey,
          visitedAt: resolveThreadReadVisitedAt(thread, nowMs),
        });
      }
      continue;
    }

    if (!isSidebarListedThread(thread)) continue;

    if (input.sidebarV2Enabled) {
      const hasStartupResume =
        isAutoResumePendingWork(thread.pendingWork, "startup-resume") ||
        input.startupResumePendingByThreadKey[threadKey] !== undefined;
      if (input.hiddenSidebarV2Keys?.has(threadKey)) continue;
      if (
        sideChats === null &&
        !isAutoResumePendingWork(thread.pendingWork) &&
        input.startupResumePendingByThreadKey[threadKey] === undefined
      ) {
        const capabilities = input.serverConfigs?.get(thread.environmentId)?.environment
          .capabilities;
        const supportsSnooze = capabilities?.threadSnooze === true;
        const supportsSettlement = capabilities?.threadSettlement === true;
        if (supportsSnooze && effectiveSnoozed(thread, { now: nowIso })) continue;
        if (
          supportsSettlement &&
          effectiveSettled(thread, {
            now: nowIso,
            autoSettleAfterDays,
            changeRequestState: null,
          })
        ) {
          continue;
        }
      }
      if (
        hasSidebarV2ThreadCompletedCheckmark({
          thread,
          lastVisitedAt,
          sideChats,
          hasStartupResume,
          nowIso,
          nowMs,
        })
      ) {
        entries.push({
          threadId: threadKey,
          visitedAt: resolveThreadReadVisitedAt(thread, nowMs),
        });
      }
    } else {
      const pill = resolveThreadStatusPill({
        thread: {
          ...thread,
          ...(lastVisitedAt ? { lastVisitedAt } : {}),
        },
        nowMs,
      });
      if (pill?.label === "Completed") {
        entries.push({
          threadId: threadKey,
          visitedAt: resolveThreadReadVisitedAt(thread, nowMs),
        });
      }
    }
  }

  return entries;
}

/**
 * Context-menu read actions for a single sidebar chat or agent row:
 * - "Mark as read" appears only when this row is completed with its checkmark.
 * - "Mark all as read" appears only when at least one chat or agent has a
 *   green checkmark.
 * - Otherwise, when allowed, "Mark unread" remains the reverse action.
 */
export function buildSingleThreadReadMenuItems(input: {
  readonly isTargetCompleted: boolean;
  readonly hasAnyCompleted: boolean;
  readonly includeMarkUnread: boolean;
}): ContextMenuItem<ThreadReadMenuActionId>[] {
  const items: ContextMenuItem<ThreadReadMenuActionId>[] = [];
  if (input.isTargetCompleted) {
    items.push({ id: "mark-read", label: "Mark as read" });
  } else if (input.includeMarkUnread) {
    items.push({ id: "mark-unread", label: "Mark unread" });
  }
  if (input.hasAnyCompleted) {
    items.push({ id: "mark-all-read", label: "Mark all as read" });
  }
  return items;
}
