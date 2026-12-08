import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveCanonicalThreadStatus } from "@t3tools/client-runtime/state/thread-status";
import { isLatestTurnSettled } from "@t3tools/shared/orchestrationTiming";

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
