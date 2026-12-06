import { isClaudeNoResponseLine } from "@t3tools/shared/resumePrompt";
import {
  compareActivitiesByOrder,
  derivePendingApprovals,
  derivePendingUserInputs,
  type PendingApproval,
  type PendingUserInput,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  deriveWorkLogEntries,
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workEntryIndicatesToolSuccess,
  workLogEntryIsThought,
  workLogEntryIsToolLike,
  type WorkLogEntry,
  type WorkLogToolLifecycleStatus,
} from "@t3tools/client-runtime/state/work-log-derivation";
import {
  type OrchestrationLatestTurn,
  type OrchestrationThreadActivity,
  ProviderDriverKind,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import {
  newestProposedPlan,
  proposedPlanStatus,
  waitingProposedPlan,
  type ProposedPlanStatus,
} from "@t3tools/shared/proposedPlans";
import { selectCurrentTaskList, TASK_LIST_ACTIVITY_KIND } from "@t3tools/shared/taskLists";

import type {
  ChatMessage,
  ProposedPlan,
  SessionPhase,
  Thread,
  ThreadSession,
  TurnDiffSummary,
} from "./types";

export type ProviderPickerKind = ProviderDriverKind;

export const PROVIDER_OPTIONS: Array<{
  value: ProviderPickerKind;
  label: string;
  available: boolean;
  /** Shown on the model picker sidebar when relevant */
  pickerSidebarBadge?: "new" | "soon";
}> = [
  { value: ProviderDriverKind.make("codex"), label: "Codex", available: true },
  { value: ProviderDriverKind.make("claudeAgent"), label: "Claude", available: true },
  {
    value: ProviderDriverKind.make("opencode"),
    label: "OpenCode",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("cursor"),
    label: "Cursor",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("grok"),
    label: "Grok",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("deepcode"),
    label: "Deep Code",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("muse"),
    label: "Muse Code",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("kimi"),
    label: "Kimi Code",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("mcpBridge"),
    label: "MCP Bridge",
    available: true,
    pickerSidebarBadge: "new",
  },
];

export {
  derivePendingApprovals,
  derivePendingUserInputs,
  deriveWorkLogEntries,
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workEntryIndicatesToolSuccess,
  workLogEntryIsThought,
  workLogEntryIsToolLike,
  type PendingApproval,
  type PendingUserInput,
  type WorkLogEntry,
  type WorkLogToolLifecycleStatus,
};

/**
 * The agent's progress checklist (TodoWrite, Claude Tasks, Codex update_plan,
 * Cursor todos, a refresh) - carried by `turn.plan.updated` despite the name.
 * Not a proposed plan; see {@link PanelProposedPlan}.
 */
export interface TaskListState {
  createdAt: string;
  turnId: TurnId | null;
  explanation?: string | null;
  steps: Array<{
    step: string;
    status: "pending" | "inProgress" | "completed";
  }>;
}

/** A proposed plan with what became of it; see `@t3tools/shared/proposedPlans`. */
export interface PanelProposedPlan {
  plan: ProposedPlan;
  status: ProposedPlanStatus;
}

export type TimelineEntry =
  | {
      id: string;
      kind: "message";
      createdAt: string;
      message: ChatMessage;
    }
  | {
      id: string;
      kind: "proposed-plan";
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      id: string;
      kind: "work";
      createdAt: string;
      entry: WorkLogEntry;
    };

export { formatDuration, formatElapsed } from "@t3tools/shared/orchestrationTiming";

type LatestTurnTiming = Pick<OrchestrationLatestTurn, "turnId" | "startedAt" | "completedAt">;
type SessionActivityState = Pick<NonNullable<Thread["session"]>, "status" | "activeTurnId">;

export function isLatestTurnSettled(
  latestTurn: LatestTurnTiming | null,
  session: SessionActivityState | null,
): boolean {
  if (!latestTurn?.startedAt) return false;
  if (!latestTurn.completedAt) return false;
  if (!session) return true;
  if (session.status === "running") return false;
  return true;
}

export function deriveActiveWorkStartedAt(
  latestTurn: LatestTurnTiming | null,
  session: SessionActivityState | null,
  sendStartedAt: string | null,
): string | null {
  const runningTurnId = session?.status === "running" ? session.activeTurnId : null;
  if (runningTurnId !== null) {
    if (latestTurn?.turnId === runningTurnId) {
      return latestTurn.startedAt ?? sendStartedAt;
    }
    // Agent auto-resume starts a new turn without a local send; fall back to
    // the previous turn's start so the timer keeps counting instead of
    // rendering "Working" with no elapsed time.
    return sendStartedAt ?? latestTurn?.startedAt ?? null;
  }
  if (!isLatestTurnSettled(latestTurn, session)) {
    return latestTurn?.startedAt ?? sendStartedAt;
  }
  return sendStartedAt;
}

export function deriveTaskListState(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  proposedPlans: ReadonlyArray<Pick<ProposedPlan, "id" | "createdAt">> = [],
): TaskListState | null {
  // Only task-list activities can be selected, so only they need ordering.
  const taskListActivities = activities
    .filter((activity) => activity.kind === TASK_LIST_ACTIVITY_KIND)
    .toSorted(compareActivitiesByOrder);
  const latest = selectCurrentTaskList(taskListActivities, {
    newestProposedPlanCreatedAt: newestProposedPlan(proposedPlans)?.createdAt ?? null,
  });
  if (!latest) {
    return null;
  }
  const payload =
    latest.payload && typeof latest.payload === "object"
      ? (latest.payload as Record<string, unknown>)
      : null;
  const rawPlan = payload?.plan;
  if (!Array.isArray(rawPlan)) {
    return null;
  }
  const steps: Array<{
    step: string;
    status: "pending" | "inProgress" | "completed";
  }> = [];
  for (const entry of rawPlan) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.step !== "string") {
      continue;
    }
    const status =
      record.status === "completed" || record.status === "inProgress" ? record.status : "pending";
    steps.push({
      step: record.step,
      status,
    });
  }
  if (steps.length === 0) {
    return null;
  }
  return {
    createdAt: latest.createdAt,
    turnId: latest.turnId,
    ...(payload && "explanation" in payload
      ? { explanation: payload.explanation as string | null }
      : {}),
    steps,
  };
}

/** The plan the thread is waiting on: its newest plan while still open. */
export function findWaitingProposedPlan(
  proposedPlans: ReadonlyArray<ProposedPlan>,
): ProposedPlan | null {
  return waitingProposedPlan(proposedPlans);
}

/**
 * The plan the plan panel shows: the one the thread is waiting on, else the one
 * its work implements (possibly another thread's, kept after the turn that
 * started the work), else its newest plan as history. Always with its status,
 * so an implemented or superseded plan never reads as the one to approve.
 */
export function findPanelProposedPlan(input: {
  threads: ReadonlyArray<Pick<Thread, "id" | "proposedPlans">>;
  threadId: ThreadId | string | null | undefined;
  sourceProposedPlan: { readonly threadId: ThreadId; readonly planId: string } | undefined;
}): PanelProposedPlan | null {
  const plansOf = (threadId: ThreadId | string | null | undefined) =>
    input.threads.find((thread) => thread.id === threadId)?.proposedPlans ?? [];
  const ownPlans = plansOf(input.threadId);
  const withStatus = (
    plan: ProposedPlan | null | undefined,
    siblings: ReadonlyArray<ProposedPlan>,
  ): PanelProposedPlan | null =>
    plan ? { plan, status: proposedPlanStatus(plan, siblings) } : null;

  const waiting = waitingProposedPlan(ownPlans);
  if (waiting) return { plan: waiting, status: "waiting" };

  const source = input.sourceProposedPlan;
  if (source) {
    const sourcePlans = plansOf(source.threadId);
    const sourcePlan = withStatus(
      sourcePlans.find((plan) => plan.id === source.planId),
      sourcePlans,
    );
    if (sourcePlan) return sourcePlan;
  }

  return withStatus(newestProposedPlan(ownPlans), ownPlans);
}

/**
 * Display order for activities. Callers filter to the kinds they read before
 * sorting: the sort is stable, so the kept activities land in the same order
 * they would have inside the full list, and a long thread has far fewer of any
 * one kind than activities overall.
 */
export function deriveTimelineEntries(
  messages: ReadonlyArray<ChatMessage>,
  proposedPlans: ReadonlyArray<ProposedPlan>,
  workEntries: ReadonlyArray<WorkLogEntry>,
): TimelineEntry[] {
  const messageRows: TimelineEntry[] = messages
    .filter((message) => !isClaudeNoResponseLine(message))
    .map((message) => ({
      id: message.id,
      kind: "message",
      createdAt: message.createdAt,
      message,
    }));
  const proposedPlanRows: TimelineEntry[] = proposedPlans.map((proposedPlan) => ({
    id: proposedPlan.id,
    kind: "proposed-plan",
    createdAt: proposedPlan.createdAt,
    proposedPlan,
  }));
  const workRows: TimelineEntry[] = workEntries.map((entry) => ({
    id: entry.id,
    kind: "work",
    createdAt: entry.createdAt,
    entry,
  }));
  return [...messageRows, ...proposedPlanRows, ...workRows].toSorted((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
}

export function inferCheckpointTurnCountByTurnId(
  summaries: ReadonlyArray<TurnDiffSummary>,
): Record<TurnId, number> {
  const sorted = [...summaries].toSorted((a, b) => a.completedAt.localeCompare(b.completedAt));
  const result: Record<TurnId, number> = {};
  for (let index = 0; index < sorted.length; index += 1) {
    const summary = sorted[index];
    if (!summary) continue;
    result[summary.turnId] = index + 1;
  }
  return result;
}

export function derivePhase(session: ThreadSession | null): SessionPhase {
  if (
    !session ||
    session.status === "stopped" ||
    session.status === "interrupted" ||
    session.status === "error"
  ) {
    return "disconnected";
  }
  if (session.status === "starting") return "connecting";
  if (session.status === "running") return "running";
  return "ready";
}
