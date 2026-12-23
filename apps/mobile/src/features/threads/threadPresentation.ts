import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveCanonicalThreadStatus } from "@t3tools/client-runtime/state/thread-status";
import { isLatestTurnSettled } from "@t3tools/shared/orchestrationTiming";
import { resolveVibeThreadRole, type VibeThreadRole } from "@t3tools/shared/vibe";

import type { StatusTone } from "../../components/StatusPill";

export { isLatestTurnSettled };

export function threadSortValue(thread: EnvironmentThreadShell): number {
  const candidate = Date.parse(thread.updatedAt ?? thread.createdAt);
  return Number.isNaN(candidate) ? 0 : candidate;
}

export type ThreadStatusKind =
  | "pending-approval"
  | "awaiting-input"
  | "paused"
  | "waiting-for-slot"
  | "working"
  | "connecting"
  | "error"
  | "plan-ready";

export interface ThreadStatusPresentation extends StatusTone {
  readonly kind: ThreadStatusKind;
  /** Whether the indicator represents in-flight activity. */
  readonly pulse: boolean;
}

/**
 * Resolves the user-facing status of a thread using the canonical client-runtime
 * state machine shared with web. Returns `null` for quiescent threads so rows
 * stay free of "Idle"-style noise.
 */
export function resolveThreadStatus(
  thread: EnvironmentThreadShell & { readonly hasHeldDownloads?: boolean | undefined },
  nowMs: number = Date.now(),
): ThreadStatusPresentation | null {
  const kind = resolveCanonicalThreadStatus({
    thread,
    nowMs,
    includeError: true,
  });

  switch (kind) {
    case "pending-approval":
      return {
        kind: "pending-approval",
        label: "Needs Approval",
        pillClassName: "bg-amber-500/12 dark:bg-amber-500/16",
        textClassName: "text-amber-800 dark:text-amber-300",
        pulse: false,
      };
    case "awaiting-input":
      return {
        kind: "awaiting-input",
        label: "Awaiting Input",
        pillClassName: "bg-indigo-500/12 dark:bg-indigo-500/16",
        textClassName: "text-indigo-700 dark:text-indigo-300",
        pulse: false,
      };
    case "paused":
      return {
        kind: "paused",
        label: "Paused",
        pillClassName: "bg-amber-500/12 dark:bg-amber-500/16",
        textClassName: "text-amber-800 dark:text-amber-300",
        pulse: false,
      };
    case "waiting-for-slot":
      return {
        kind: "waiting-for-slot",
        label: "Waiting for Slot",
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-muted",
        pulse: false,
      };
    case "working":
      return {
        kind: "working",
        label: "Working",
        pillClassName: "bg-sky-500/12 dark:bg-sky-500/16",
        textClassName: "text-sky-700 dark:text-sky-300",
        pulse: true,
      };
    case "connecting":
      return {
        kind: "connecting",
        label: "Connecting",
        pillClassName: "bg-sky-500/12 dark:bg-sky-500/16",
        textClassName: "text-sky-700 dark:text-sky-300",
        pulse: true,
      };
    case "error":
      return {
        kind: "error",
        label: "Error",
        pillClassName: "bg-rose-500/12 dark:bg-rose-500/16",
        textClassName: "text-rose-800 dark:text-rose-300",
        pulse: false,
      };
    case "plan-ready":
      return {
        kind: "plan-ready",
        label: "Plan Ready",
        pillClassName: "bg-violet-500/12 dark:bg-violet-500/16",
        textClassName: "text-violet-700 dark:text-violet-300",
        pulse: false,
      };
    default:
      return null;
  }
}

export interface VibeWorkflowBadgePresentation {
  readonly role: VibeThreadRole;
  readonly label: string;
  readonly shortLabel: string;
  readonly pillClassName: string;
  readonly textClassName: string;
}

/**
 * Resolves a compact, plain-language workflow badge for Vibe threads (Builder,
 * Advisor, Review, Release, Deploy) so mobile lists and headers distinguish them
 * from ordinary chats at a glance.
 */
export function resolveVibeWorkflowBadge(
  threadId: string | null | undefined,
): VibeWorkflowBadgePresentation | null {
  const info = resolveVibeThreadRole(threadId);
  if (!info) return null;
  switch (info.role) {
    case "builder":
      return {
        ...info,
        pillClassName: "bg-sky-500/12 dark:bg-sky-500/18",
        textClassName: "text-sky-700 dark:text-sky-300",
      };
    case "advisor":
    case "reviewer":
      return {
        ...info,
        pillClassName: "bg-violet-500/12 dark:bg-violet-500/18",
        textClassName: "text-violet-700 dark:text-violet-300",
      };
    case "release":
      return {
        ...info,
        pillClassName: "bg-emerald-500/12 dark:bg-emerald-500/18",
        textClassName: "text-emerald-800 dark:text-emerald-300",
      };
    case "deploy":
    case "steer":
      return {
        ...info,
        pillClassName: "bg-sky-500/12 dark:bg-sky-500/18",
        textClassName: "text-sky-700 dark:text-sky-300",
      };
    case "intake":
    case "tag":
      return {
        ...info,
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-muted",
      };
  }
}

/** Formats the thread header subtitle, leading with the Vibe stage label when present. */
export function formatThreadHeaderSubtitle(input: {
  readonly threadId: string | null | undefined;
  readonly projectTitle: string | null | undefined;
  readonly environmentLabel: string | null | undefined;
}): string {
  const vibeBadge = resolveVibeWorkflowBadge(input.threadId);
  return [
    vibeBadge ? `Vibe · ${vibeBadge.shortLabel}` : null,
    input.projectTitle ?? null,
    input.environmentLabel ?? null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Keeps recency visible alongside active status in Thread List v2 rows. */
export function formatThreadListV2StatusMeta(
  statusLabel: string | null | undefined,
  timeLabel: string,
): string {
  if (!statusLabel) return timeLabel;
  return timeLabel ? `${statusLabel} · ${timeLabel}` : statusLabel;
}
