import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-activity";
import {
  VIBE_STEER_MESSAGE_MAX_LENGTH,
  isVibeIntakeThreadId,
  type EnvironmentId,
  type ThreadId,
  type VibeAutoIntakeRun,
} from "@t3tools/contracts";
import { useRef, useState, type ComponentProps } from "react";
import { Link } from "@tanstack/react-router";
import {
  AlertCircleIcon,
  ExternalLinkIcon,
  PaperclipIcon,
  PencilIcon,
  RotateCcwIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";

import { VibeActionIcon } from "./VibeActionIcon";
import { cn } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { VibeCollapsibleText } from "./VibeCollapsibleText";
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
  cancelled = false,
): { readonly statusLabel: string; readonly summaryText: string } {
  if (cancelled) {
    return {
      statusLabel: "Cancelled",
      summaryText: "Auto-route cancelled.",
    };
  }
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
  run,
  cancelling,
  onCancel,
  onSteer,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: VibeAutoIntakeThread;
  readonly run?: VibeAutoIntakeRun | null | undefined;
  readonly cancelling: boolean;
  readonly onSteer: (turnId: string, message: string) => Promise<void>;
  readonly onCancel: () => void;
}) {
  const cancelled = run?.status === "cancelled";
  const stopping = cancelling || cancelled;
  const displayTitle = run
    ? formatAutoIntakePromptSummary(run.prompt, run.attachments.length)
    : formatAutoIntakeTitle(thread.title);
  const turnId = thread.session?.activeTurnId;
  const trigger = useRef<HTMLButtonElement>(null);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const close = () => {
    setDraft(null);
    setError(null);
    trigger.current?.focus({ preventScroll: true });
  };
  const submit = async () => {
    const message = draft?.trim();
    if (!turnId || stopping || sending.current || !message) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSteer(turnId, message);
      close();
      setSent(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send steering.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const { statusLabel, summaryText } = describeAutoIntakeStatus(thread, cancelling, cancelled);

  return (
    <div
      data-slot="vibe-auto-intake-card"
      data-thread-id={thread.id}
      data-status={cancelled ? "cancelled" : cancelling ? "cancelling" : "active"}
      className={cn(
        "group relative flex min-w-0 flex-col gap-2 rounded-xl border p-3.5 text-left shadow-2xs transition-[border-color,background-color,box-shadow] has-[a:focus-visible]:ring-1 has-[a:focus-visible]:ring-ring",
        stopping
          ? "border-border/80 bg-muted/30 hover:border-border dark:border-border/70 dark:bg-muted/20 dark:hover:border-border"
          : "border-sky-500/35 bg-sky-500/[0.05] hover:border-sky-500/55 dark:border-sky-400/30 dark:bg-sky-400/[0.06] dark:hover:border-sky-400/50",
      )}
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              stopping
                ? "shrink-0 border border-border/70 bg-muted/60 text-muted-foreground"
                : "shrink-0 border border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300",
            )}
          >
            <SparklesIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span>Auto-route</span>
          </span>
          <span
            role="status"
            className={cn(
              "inline-flex h-5 shrink-0 items-center gap-1 text-[10px] leading-none font-medium",
              stopping ? "text-muted-foreground" : "text-sky-700/90 dark:text-sky-300/90",
            )}
          >
            {!stopping ? (
              <span className="size-1.5 rounded-full bg-sky-500" aria-hidden="true" />
            ) : null}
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

      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5 border-t pt-2",
          stopping ? "border-border/60" : "border-sky-500/20",
        )}
      >
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(environmentId, thread.id))}
          aria-label={`Open Auto-route chat: ${displayTitle}`}
          className={cn(
            VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
            stopping
              ? "inline-flex shrink-0 items-center border border-border/80 bg-background/85 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background after:absolute after:inset-0 after:rounded-xl after:content-['']"
              : "inline-flex shrink-0 items-center border border-sky-500/35 bg-sky-500/10 text-sky-700 transition-colors hover:bg-sky-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background dark:text-sky-300 after:absolute after:inset-0 after:rounded-xl after:content-['']",
          )}
        >
          <ExternalLinkIcon className="size-2.5 shrink-0" aria-hidden="true" />
          <span>Open chat</span>
        </Link>
        {!cancelled ? (
          <>
            <Button
              ref={trigger}
              type="button"
              size="xs"
              variant="outline"
              className={cn(VIBE_CARD_INTERACTIVE_CONTROL_CLASS, "relative z-10 shrink-0")}
              aria-expanded={draft !== null}
              aria-label={`Steer Auto-route: ${displayTitle}`}
              disabled={!turnId || stopping}
              onClick={() => {
                if (sending.current) return;
                if (draft !== null) close();
                else {
                  setSent(false);
                  setDraft("");
                }
              }}
            >
              <VibeActionIcon action="steer" size="card" />
              Steer
            </Button>
            <span className="relative z-10 ml-auto inline-flex shrink-0">
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={`Cancel Auto-route: ${displayTitle}`}
                disabled={stopping}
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
          </>
        ) : null}
      </div>
      {draft !== null && !stopping && turnId ? (
        <form
          className="relative z-10 flex flex-col gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void submit();
          }}
        >
          <textarea
            autoFocus
            aria-label={`Steering instruction for ${displayTitle}`}
            className="min-h-16 w-full rounded-md border bg-background p-2 text-sm focus-visible:outline-2 focus-visible:outline-ring"
            placeholder="Clarify this request…"
            maxLength={VIBE_STEER_MESSAGE_MAX_LENGTH}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                event.preventDefault();
                close();
              }
              if (event.key === "Enter" && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              type="button"
              aria-label="Cancel steering"
              disabled={busy}
              onClick={close}
            >
              Cancel
            </Button>
            <Button size="xs" type="submit" disabled={busy || !draft.trim()}>
              {busy ? "Sending…" : "Send"}
            </Button>
          </div>
        </form>
      ) : null}
      {sent ? (
        <span role="status" className="text-xs text-muted-foreground">
          Steering sent
        </span>
      ) : null}
    </div>
  );
}

/** A `VibeAutoIntakeCard` that follows its chat, so the board around it doesn't have to. */
export function VibeLiveAutoIntakeCard({
  environmentId,
  threadId,
  ...props
}: Omit<ComponentProps<typeof VibeAutoIntakeCard>, "thread"> & { readonly threadId: ThreadId }) {
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  return thread ? (
    <VibeAutoIntakeCard {...props} environmentId={environmentId} thread={thread} />
  ) : null;
}

/**
 * Selects queued Auto-route requests waiting for the shared Auto-route chat,
 * ordered FIFO (oldest first) with deterministic ID tie-breaking.
 */
export function selectQueuedAutoIntakeRuns(
  runs: ReadonlyArray<VibeAutoIntakeRun> | undefined,
): ReadonlyArray<VibeAutoIntakeRun> {
  if (!runs || runs.length === 0) return [];
  return runs
    .filter((run) => run.status === "queued")
    .toSorted((left, right) => {
      const timeDiff = left.createdAt.localeCompare(right.createdAt);
      if (timeDiff !== 0) return timeDiff;
      return left.intakeId.localeCompare(right.intakeId);
    });
}

/**
 * Selects failed Auto-route requests from the board snapshot, ordered newest
 * failure first with deterministic ID tie-breaking.
 */
export function selectFailedAutoIntakeRuns(
  runs: ReadonlyArray<VibeAutoIntakeRun> | undefined,
): ReadonlyArray<VibeAutoIntakeRun> {
  if (!runs || runs.length === 0) return [];
  return runs
    .filter((run) => run.status === "failed")
    .toSorted((left, right) => {
      const timeDiff = right.updatedAt.localeCompare(left.updatedAt);
      if (timeDiff !== 0) return timeDiff;
      return left.intakeId.localeCompare(right.intakeId);
    });
}

/** Formats a compact readable per-request summary for an Auto-route card. */
export function formatAutoIntakePromptSummary(prompt: string, attachmentCount: number): string {
  const firstLine = prompt
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) return firstLine;
  if (attachmentCount === 1) return "1 image attachment";
  if (attachmentCount > 1) return `${attachmentCount} image attachments`;
  return "Auto-route request";
}

/** Formats a compact readable title for a failed Auto-route request. */
export const formatAutoIntakeFailureTitle = formatAutoIntakePromptSummary;

/**
 * Compact card representing a queued Auto-route request waiting for the
 * project's shared Auto-route chat to finish its current turn.
 */
export function VibeQueuedAutoIntakeCard({
  environmentId,
  run,
  cancelling,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: VibeAutoIntakeRun;
  readonly cancelling: boolean;
  readonly onCancel: () => void;
}) {
  const displayTitle = formatAutoIntakePromptSummary(run.prompt, run.attachments.length);
  const canOpenChat = run.threadId !== null && run.threadExists !== false;

  return (
    <div
      data-slot="vibe-queued-auto-intake-card"
      data-intake-id={run.intakeId}
      data-thread-id={run.threadId ?? undefined}
      className="group relative flex min-w-0 flex-col gap-2 rounded-xl border border-sky-500/25 bg-sky-500/[0.03] p-3.5 text-left shadow-2xs transition-[border-color,background-color] hover:border-sky-500/45 dark:border-sky-400/25 dark:bg-sky-400/[0.04] dark:hover:border-sky-400/40"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "shrink-0 border border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300",
            )}
          >
            <SparklesIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span>Auto-route</span>
          </span>
          <span
            role="status"
            className="inline-flex h-5 shrink-0 items-center gap-1 text-[10px] leading-none font-medium text-muted-foreground"
          >
            <span>{cancelling ? "Cancelling…" : "Queued"}</span>
          </span>
        </div>
        <div
          title={displayTitle}
          className="line-clamp-2 min-w-0 wrap-anywhere text-[13px] font-medium leading-snug text-foreground"
        >
          {displayTitle}
        </div>
        <p className="line-clamp-2 wrap-anywhere text-xs leading-relaxed text-muted-foreground">
          {cancelling
            ? "Removing queued Auto-route request…"
            : "Waiting for the current Auto-route request to finish…"}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-sky-500/15 pt-2">
        {canOpenChat && run.threadId ? (
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(scopeThreadRef(environmentId, run.threadId))}
            aria-label={`Open Auto-route chat: ${displayTitle}`}
            className={cn(
              VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
              "inline-flex shrink-0 items-center border border-sky-500/30 bg-sky-500/10 text-sky-700 transition-colors hover:bg-sky-500/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background dark:text-sky-300",
            )}
          >
            <ExternalLinkIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span>Open chat</span>
          </Link>
        ) : null}
        <span className="ml-auto inline-flex shrink-0">
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label={`Cancel queued Auto-route: ${displayTitle}`}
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

/** Produces plain-language failure explanation and safe chat availability note. */
export function describeAutoIntakeFailure(run: VibeAutoIntakeRun): {
  readonly reasonText: string;
  readonly chatFallbackNote: string | null;
} {
  const trimmed = run.failureMessage?.trim() ?? "";
  const reasonText =
    trimmed.length > 0
      ? trimmed
      : "Auto-route could not finish routing this request. Retry to try again.";
  if (run.threadId === null) {
    return {
      reasonText,
      chatFallbackNote: "No triage chat was started for this attempt.",
    };
  }
  if (run.threadExists === false) {
    return {
      reasonText,
      chatFallbackNote: "The triage chat is no longer available — retry here to try again.",
    };
  }
  return { reasonText, chatFallbackNote: null };
}

/**
 * Compact, accessible recovery card for a failed Auto-route request displayed
 * in the Vibe board Queue column alongside active Auto-route cards.
 */
export function VibeFailedAutoIntakeCard({
  environmentId,
  run,
  retrying,
  dismissing,
  onRetry,
  onEditRetry,
  onDismiss,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: VibeAutoIntakeRun;
  readonly retrying: boolean;
  readonly dismissing: boolean;
  readonly onRetry: () => void;
  readonly onEditRetry: () => void;
  readonly onDismiss: () => void;
}) {
  const displayTitle = formatAutoIntakeFailureTitle(run.prompt, run.attachments.length);
  const { reasonText, chatFallbackNote } = describeAutoIntakeFailure(run);
  const busy = retrying || dismissing;
  const canOpenChat = run.threadId !== null && run.threadExists !== false;

  return (
    <div
      role="alert"
      data-slot="vibe-failed-auto-intake-card"
      data-intake-id={run.intakeId}
      data-failure-kind={run.failureKind ?? "unknown"}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-destructive/40 bg-destructive/[0.06] p-3.5 text-left shadow-2xs dark:border-rose-400/35 dark:bg-rose-500/[0.08]"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
          <span
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "shrink-0 border border-destructive/35 bg-destructive/12 text-destructive dark:border-rose-400/35 dark:bg-rose-500/18 dark:text-rose-200",
            )}
          >
            <AlertCircleIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span>Auto-route failed</span>
          </span>
          {run.attachments.length > 0 ? (
            <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background/70 px-1.5 text-[10px] leading-none font-medium text-muted-foreground">
              <PaperclipIcon className="size-2.5 shrink-0" aria-hidden="true" />
              <span>
                {run.attachments.length}{" "}
                {run.attachments.length === 1 ? "attachment" : "attachments"}
              </span>
            </span>
          ) : null}
        </div>
        <div
          title={displayTitle}
          className="line-clamp-2 min-w-0 wrap-anywhere text-[13px] font-medium leading-snug text-foreground"
        >
          {displayTitle}
        </div>
        <div className="min-w-0 text-xs leading-relaxed text-destructive/95 dark:text-rose-200/95">
          <VibeCollapsibleText text={reasonText} expandLabel="Show full error" />
        </div>
        {chatFallbackNote ? (
          <p className="text-[11px] leading-snug text-muted-foreground">{chatFallbackNote}</p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-destructive/20 pt-2 dark:border-rose-400/20">
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={`Retry Auto-route: ${displayTitle}`}
          disabled={busy}
          className={cn(
            VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
            "shrink-0 border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/18 dark:border-rose-400/40 dark:bg-rose-500/15 dark:text-rose-200 dark:hover:bg-rose-500/25",
          )}
          onClick={onRetry}
        >
          <RotateCcwIcon className="size-2.5 shrink-0" aria-hidden="true" />
          <span>{retrying ? "Retrying…" : "Retry"}</span>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={`Edit and retry Auto-route: ${displayTitle}`}
          disabled={busy}
          className={cn(
            VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
            "shrink-0 border-border/80 bg-background/85 text-foreground hover:bg-accent",
          )}
          onClick={onEditRetry}
        >
          <PencilIcon className="size-2.5 shrink-0" aria-hidden="true" />
          <span>Edit &amp; retry</span>
        </Button>
        {canOpenChat && run.threadId ? (
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(scopeThreadRef(environmentId, run.threadId))}
            aria-label={`Open failed Auto-route chat: ${displayTitle}`}
            className={cn(
              VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
              "inline-flex shrink-0 items-center border border-border/80 bg-background/85 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
            )}
          >
            <ExternalLinkIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span>Open chat</span>
          </Link>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Dismiss failed Auto-route: ${displayTitle}`}
          disabled={busy}
          className={cn(
            VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
            "ml-auto shrink-0 text-muted-foreground hover:bg-muted/70 hover:text-foreground",
          )}
          onClick={onDismiss}
        >
          <XIcon className="size-2.5 shrink-0" aria-hidden="true" />
          <span>{dismissing ? "Dismissing…" : "Dismiss"}</span>
        </Button>
      </div>
    </div>
  );
}
