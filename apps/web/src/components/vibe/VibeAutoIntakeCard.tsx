import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-activity";
import { isVibeIntakeThreadId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { ExternalLinkIcon, SparklesIcon, XIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import {
  VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
  VIBE_CARD_STATUS_BADGE_CLASS,
} from "./vibeCardControls";

export interface VibeAutoIntakeThread {
  readonly id: ThreadId;
  readonly title: string;
  readonly createdAt?: string | undefined;
  readonly archivedAt: string | null;
  readonly session?:
    | {
        readonly status: string;
        readonly activeTurnId?: string | null | undefined;
      }
    | null
    | undefined;
  readonly latestTurn?:
    | {
        readonly startedAt?: string | null | undefined;
        readonly completedAt?: string | null | undefined;
      }
    | null
    | undefined;
  readonly pendingWork?: { readonly state: string } | null | undefined;
  readonly backgroundTasks?:
    | {
        readonly count: number;
        readonly startedAt: string;
        readonly lastActivityAt: string;
      }
    | null
    | undefined;
  readonly latestToolSummary?: string | null | undefined;
}

/**
 * Selects non-archived, actively working Auto-route intake threads for a board,
 * ordered newest first with deterministic ID tie-breaking.
 */
export function selectActiveAutoIntakeThreads<T extends VibeAutoIntakeThread>(
  threads: ReadonlyArray<T>,
  nowMs: number,
): ReadonlyArray<T> {
  return threads
    .filter(
      (thread) =>
        isVibeIntakeThreadId(thread.id) &&
        thread.archivedAt === null &&
        isThreadWorking(thread, nowMs),
    )
    .toSorted((left, right) => {
      const createdDiff = (right.createdAt ?? "").localeCompare(left.createdAt ?? "");
      if (createdDiff !== 0) return createdDiff;
      return left.id.localeCompare(right.id);
    });
}

/** Strips the server's redundant `Auto: ` prefix when the card already carries an Auto-route badge. */
export function formatAutoIntakeTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  const stripped = trimmed.replace(/^auto:\s*/iu, "").trim();
  if (stripped.length > 0) return stripped;
  if (trimmed.length > 0) return trimmed;
  return "Auto-route request";
}

/** Derives concise live status copy for an in-flight Auto-route intake card. */
export function describeAutoIntakeStatus(
  thread: Pick<VibeAutoIntakeThread, "session" | "pendingWork" | "latestToolSummary">,
  cancelling: boolean,
): { readonly statusLabel: string; readonly summaryText: string } {
  if (cancelling) {
    return {
      statusLabel: "Cancelling…",
      summaryText: "Stopping Auto-route request…",
    };
  }
  const starting =
    thread.session?.status === "starting" || (thread.session == null && thread.pendingWork != null);
  const toolSummary = thread.latestToolSummary?.trim() ?? "";
  return {
    statusLabel: starting ? "Starting…" : "Routing…",
    summaryText:
      toolSummary.length > 0
        ? toolSummary
        : starting
          ? "Starting triage agent…"
          : "Matching request to active work or creating a queued item…",
  };
}

/**
 * Non-sortable card representing an actively running Auto-route intake chat
 * inside the Vibe board's Queue column.
 */
export function VibeAutoIntakeCard({
  environmentId,
  thread,
  cancelling,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: VibeAutoIntakeThread;
  readonly cancelling: boolean;
  readonly onCancel: () => void;
}) {
  const displayTitle = formatAutoIntakeTitle(thread.title);
  const { statusLabel, summaryText } = describeAutoIntakeStatus(thread, cancelling);

  return (
    <div
      data-slot="vibe-auto-intake-card"
      data-thread-id={thread.id}
      className="group relative flex min-w-0 flex-col gap-2 rounded-xl border border-sky-500/35 bg-sky-500/[0.05] p-3.5 text-left shadow-2xs transition-[border-color,background-color,box-shadow] hover:border-sky-500/55 has-[a:focus-visible]:ring-1 has-[a:focus-visible]:ring-ring dark:border-sky-400/30 dark:bg-sky-400/[0.06] dark:hover:border-sky-400/50"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "shrink-0 border border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300",
            )}
          >
            <SparklesIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span>Auto-route</span>
          </span>
          <span
            role="status"
            className="inline-flex h-5 shrink-0 items-center gap-1 text-[10px] leading-none font-medium text-sky-700/90 dark:text-sky-300/90"
          >
            <span className="size-1.5 rounded-full bg-sky-500" aria-hidden="true" />
            <span>{statusLabel}</span>
          </span>
        </div>
        <div
          title={displayTitle}
          className="line-clamp-2 min-w-0 wrap-anywhere text-[13px] font-medium leading-snug text-foreground"
        >
          {displayTitle}
        </div>
        <p className="line-clamp-2 wrap-anywhere text-xs leading-relaxed text-muted-foreground">
          {summaryText}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-sky-500/20 pt-2">
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(environmentId, thread.id))}
          aria-label={`Open Auto-route chat: ${displayTitle}`}
          className={cn(
            VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
            "inline-flex shrink-0 items-center border border-sky-500/35 bg-sky-500/10 text-sky-700 transition-colors hover:bg-sky-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background dark:text-sky-300 after:absolute after:inset-0 after:rounded-xl after:content-['']",
          )}
        >
          <ExternalLinkIcon className="size-2.5 shrink-0" aria-hidden="true" />
          <span>Open chat</span>
        </Link>
        <span className="relative z-10 ml-auto inline-flex shrink-0">
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label={`Cancel Auto-route: ${displayTitle}`}
            disabled={cancelling}
            className={cn(
              VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
              "shrink-0 border-border/80 bg-background/80 text-muted-foreground hover:border-destructive/45 hover:bg-destructive/10 hover:text-destructive dark:hover:text-rose-300",
            )}
            onClick={(event) => {
              event.stopPropagation();
              onCancel();
            }}
          >
            <XIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span>{cancelling ? "Cancelling…" : "Cancel"}</span>
          </Button>
        </span>
      </div>
    </div>
  );
}
