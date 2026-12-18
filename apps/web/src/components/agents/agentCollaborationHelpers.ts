import type {
  VmAgentCollaborationSnapshot,
  VmAgentDelegationId,
  VmAgentDelegationListItem,
  VmAgentDelegationMessage,
  VmAgentDelegationStatus,
  VmAgentDelegationSummary,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";

export const TERMINAL_DELEGATION_STATUSES = new Set<VmAgentDelegationStatus>([
  "completed",
  "failed",
  "cancelled",
  "expired",
]);

export const DELEGATION_STATUS_DISPLAY: Record<
  VmAgentDelegationStatus,
  {
    readonly label: string;
    readonly variant: "secondary" | "success" | "warning" | "error" | "info";
  }
> = {
  "pending-approval": { label: "Needs approval", variant: "warning" },
  queued: { label: "Queued", variant: "secondary" },
  running: { label: "In progress", variant: "info" },
  "waiting-input": { label: "Needs your reply", variant: "warning" },
  completed: { label: "Done", variant: "success" },
  failed: { label: "Failed", variant: "error" },
  cancelled: { label: "Cancelled", variant: "secondary" },
  expired: { label: "Timed out", variant: "error" },
};

const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  "browser.preview": "Browser",
  "workspace.consult": "Consult",
  "workspace.tasks": "Tasks",
};

/** Up to three friendly labels for known capability ids; unknown ids stay hidden. */
export function capabilityChips(capabilities: ReadonlyArray<string>): ReadonlyArray<string> {
  const labels: Array<string> = [];
  for (const capability of capabilities) {
    const label = CAPABILITY_LABELS[capability];
    if (label === undefined || labels.includes(label)) continue;
    labels.push(label);
    if (labels.length >= 3) break;
  }
  return labels;
}

export const commandError = (cause: Cause.Cause<unknown>, fallback: string) => {
  const squashed = Cause.squash(cause);
  return squashed instanceof Error && squashed.message.trim().length > 0
    ? squashed.message
    : fallback;
};

export type DelegationCancellationTarget = Readonly<{
  delegationId: VmAgentDelegationId;
  title: string;
}>;

/** Snapshot the work item the user chose before the confirmation dialog opens. */
export function captureDelegationCancellation(
  summary: Pick<VmAgentDelegationSummary, "delegation">,
): DelegationCancellationTarget {
  return {
    delegationId: summary.delegation.delegationId,
    title: summary.delegation.title,
  };
}

export function agentDelegationsFor(
  snapshot: VmAgentCollaborationSnapshot | null,
  vmAgentId: string,
): ReadonlyArray<VmAgentDelegationSummary> {
  return (snapshot?.delegations ?? []).filter(
    ({ delegation }) =>
      delegation.rootVmAgentId === vmAgentId ||
      delegation.sourceVmAgentId === vmAgentId ||
      delegation.targetVmAgentId === vmAgentId,
  );
}

export function delegationRole(
  delegation: Pick<
    VmAgentDelegationListItem,
    "rootVmAgentId" | "sourceVmAgentId" | "targetVmAgentId"
  >,
  vmAgentId: string,
): string {
  if (delegation.rootVmAgentId === vmAgentId) return "Root agent";
  if (delegation.sourceVmAgentId === vmAgentId) return "Source agent";
  if (delegation.targetVmAgentId === vmAgentId) return "Target agent";
  return "Collaborator";
}

export function targetLabel(summary: VmAgentDelegationSummary): string {
  if (summary.delegation.target.kind === "ephemeral") {
    return summary.delegation.target.label ?? "One-off helper";
  }
  return (
    summary.targetAgent?.name ??
    summary.delegation.targetAgentSnapshot?.name ??
    `Agent ${summary.delegation.target.vmAgentId}`
  );
}

/** "to Scout" when this agent handed work off, "from Scout" when it received it. */
export function delegationDirection(summary: VmAgentDelegationSummary, vmAgentId: string): string {
  if (summary.delegation.targetVmAgentId === vmAgentId) {
    return `from ${summary.sourceAgent?.name ?? summary.delegation.sourceAgentSnapshot.name}`;
  }
  return `to ${targetLabel(summary)}`;
}

export function senderLabel(
  message: Pick<VmAgentDelegationMessage, "sender">,
  summary: VmAgentDelegationSummary,
): string {
  switch (message.sender) {
    case "source-agent":
      return summary.sourceAgent?.name ?? summary.delegation.sourceAgentSnapshot.name;
    case "target-agent":
      return targetLabel(summary);
    case "user":
      return "You";
    case "system":
      return "System";
  }
}

const normalizedCollaborationText = (value: string): string =>
  value.replaceAll(/\s+/gu, " ").trim();

/** The durable brief is already rendered above the activity stream. */
export function delegationActivityMessages(
  messages: ReadonlyArray<VmAgentDelegationMessage>,
  brief: string,
): ReadonlyArray<VmAgentDelegationMessage> {
  const normalizedBrief = normalizedCollaborationText(brief);
  return messages.filter(
    (message, index) =>
      !(
        index === 0 &&
        message.sender === "source-agent" &&
        normalizedCollaborationText(message.text) === normalizedBrief
      ),
  );
}

export function delegationStatusActivity(status: VmAgentDelegationStatus): {
  readonly title: string;
  readonly detail: string;
  readonly tone: "neutral" | "info" | "warning" | "success" | "error";
} {
  switch (status) {
    case "pending-approval":
      return {
        title: "Waiting for approval",
        detail: "This handoff will start after it is approved in the root chat.",
        tone: "warning",
      };
    case "queued":
      return {
        title: "Waiting for collaborator",
        detail: "The task is queued and will start when capacity is available.",
        tone: "neutral",
      };
    case "running":
      return {
        title: "Work in progress",
        detail: "The collaborator is actively working through the brief.",
        tone: "info",
      };
    case "waiting-input":
      return {
        title: "Waiting for your reply",
        detail: "The collaborator needs an answer before work can continue.",
        tone: "warning",
      };
    case "completed":
      return {
        title: "Handoff completed",
        detail: "The collaborator finished this bounded task.",
        tone: "success",
      };
    case "failed":
      return {
        title: "Handoff failed",
        detail: "The collaborator could not complete this task.",
        tone: "error",
      };
    case "cancelled":
      return {
        title: "Handoff stopped",
        detail: "This delegated task was cancelled.",
        tone: "neutral",
      };
    case "expired":
      return {
        title: "Handoff timed out",
        detail: "The delegated task reached its time limit.",
        tone: "error",
      };
  }
}

export function mergeDelegationMessages(
  ...pages: ReadonlyArray<ReadonlyArray<VmAgentDelegationMessage>>
): ReadonlyArray<VmAgentDelegationMessage> {
  const bySequence = new Map<number, VmAgentDelegationMessage>();
  for (const page of pages) {
    for (const message of page) bySequence.set(message.sequence, message);
  }
  return Array.from(bySequence.values()).sort((left, right) => left.sequence - right.sequence);
}

export function hasEarlierAfterDelegationPage(input: {
  readonly beforeSequence: number;
  readonly page: ReadonlyArray<VmAgentDelegationMessage>;
  readonly mergedMessageCount: number;
  readonly totalMessageCount: number;
  readonly serverValue: boolean | undefined;
}): boolean {
  // Pre-pagination hosts strip `beforeSequence` and return the newest page
  // again. Treat a page with no sequence below the requested cursor as terminal
  // so the UI cannot offer a permanently ineffective "Show earlier" action.
  const cursorAdvanced = input.page.some((message) => message.sequence < input.beforeSequence);
  if (!cursorAdvanced) return false;
  return input.serverValue ?? input.totalMessageCount > input.mergedMessageCount;
}

export interface LoadedDelegationHistory {
  readonly messages: ReadonlyArray<VmAgentDelegationMessage>;
  readonly hasEarlierMessages: boolean;
}

export interface DelegationHistoryRequest {
  readonly delegationId: VmAgentDelegationId;
  readonly beforeSequence: number;
}

export function delegationHistoryLoadState(
  request: Pick<DelegationHistoryRequest, "delegationId"> | null,
  selectedDelegationId: string | null,
  query: { readonly isPending: boolean; readonly hasError: boolean },
): { readonly selectedRequest: boolean; readonly isLoading: boolean; readonly hasError: boolean } {
  const selectedRequest = request?.delegationId === selectedDelegationId;
  return {
    selectedRequest,
    isLoading: selectedRequest && query.isPending,
    hasError: selectedRequest && query.hasError,
  };
}

export function emptyDelegationListCopy(hasMoreDelegations: boolean): {
  readonly title: string;
  readonly detail: string;
} {
  return hasMoreDelegations
    ? {
        title: "Handoff history is bounded",
        detail: "Some older handoffs are outside this live view.",
      }
    : {
        title: "No handoffs yet",
        detail: "Delegated work, questions, and results will appear here.",
      };
}
