import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-activity";
import {
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_STEER_MESSAGE_MAX_LENGTH,
  type EnvironmentId,
  type UploadChatImageAttachment,
  type VibeBoardSteeringState,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { ExternalLinkIcon, MessageSquareIcon, PaperclipIcon, SquareIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";

import { useLatestRef } from "../../hooks/useLatestRef";
import { VibeActionIcon } from "./VibeActionIcon";
import { cn, isMacPlatform } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { isCoarsePointerDevice } from "../ui/useVisualViewportInsetStyle";
import {
  VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
  VIBE_CARD_LINK_CONTROL_CLASS,
} from "./vibeCardControls";
import { VIBE_TEXTAREA_CLASS } from "./vibeFieldStyles";
import { useVibeSteerAttachments, VibeSteerAttachmentStrip } from "./vibeSteerAttachments";

export type VibeBoardSteerOutcome =
  | { readonly ok: true; readonly steering: VibeBoardSteeringState }
  | { readonly ok: false; readonly error: string };

export type VibeBoardSteerHandler = (
  prompt: string,
  attachments?: ReadonlyArray<UploadChatImageAttachment>,
) => Promise<VibeBoardSteerOutcome>;

export interface VibeBoardSteeringThreadShell {
  readonly archivedAt: string | null;
  readonly session?:
    | {
        readonly status: string;
        readonly activeTurnId?: string | null | undefined;
        readonly updatedAt?: string | null | undefined;
      }
    | null
    | undefined;
  readonly latestTurn?:
    | {
        readonly state?: string | null | undefined;
        readonly requestedAt?: string | null | undefined;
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
}

const STEERING_DISPATCH_GRACE_MS = 15_000;

function latestSteeringShellActivityMs(shell: VibeBoardSteeringThreadShell): number | null {
  const candidates = [
    shell.latestTurn?.completedAt,
    shell.latestTurn?.startedAt,
    shell.latestTurn?.requestedAt,
    shell.session?.updatedAt,
  ];
  let newest: number | null = null;
  for (const raw of candidates) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && (newest === null || ms > newest)) {
      newest = ms;
    }
  }
  return newest;
}

const BOARD_STEER_SUGGESTIONS = [
  "Clean up unneeded or outdated tickets",
  "Reprioritize queued work by urgency",
  "Merge duplicate tickets and refine briefs",
] as const;

/**
 * Reconciles the server-persisted `snapshot.steering` state with the local live
 * thread shell when available, so `"Steering"` clears immediately on completion,
 * error, stop, or archive and lights up immediately on follow-up turns.
 */
export function resolveEffectiveBoardSteering(input: {
  readonly snapshotSteering: VibeBoardSteeringState | null | undefined;
  readonly threadShell: VibeBoardSteeringThreadShell | null | undefined;
  readonly nowMs: number;
}): VibeBoardSteeringState | null {
  const base = input.snapshotSteering ?? null;
  if (base === null) return null;
  const shell = input.threadShell;
  if (!shell) return base;

  if (shell.archivedAt !== null) {
    return base.active ? { ...base, active: false } : base;
  }

  if (isThreadWorking(shell, input.nowMs)) {
    return base.active ? base : { ...base, active: true };
  }

  const sessionStatus = shell.session?.status;
  const latestTurnState = shell.latestTurn?.state ?? null;
  const hasTerminalShellState =
    sessionStatus === "error" ||
    sessionStatus === "stopped" ||
    sessionStatus === "interrupted" ||
    (sessionStatus === "ready" &&
      (shell.latestTurn == null ||
        (latestTurnState !== null && latestTurnState !== "running") ||
        shell.latestTurn.completedAt != null)) ||
    (latestTurnState !== null && latestTurnState !== "running");

  if (hasTerminalShellState && base.active) {
    // On a reused steering chat, the shell may still carry the previous turn's
    // terminal state briefly right after a new steering turn is dispatched.
    const startedAtMs = Date.parse(base.startedAt);
    const withinGrace =
      Number.isFinite(startedAtMs) && input.nowMs - startedAtMs < STEERING_DISPATCH_GRACE_MS;
    const latestActivityMs = latestSteeringShellActivityMs(shell);
    if (withinGrace && latestActivityMs !== null && latestActivityMs < startedAtMs) {
      return base;
    }
    return { ...base, active: false };
  }
  return base;
}

const COMPACT_STEERING_CHAT_LINK_CLASS = cn(
  VIBE_CARD_LINK_CONTROL_CLASS,
  "border-sky-500/35 bg-sky-500/10 text-sky-800 hover:bg-sky-500/18 dark:border-sky-400/35 dark:bg-sky-400/12 dark:text-sky-200 dark:hover:bg-sky-400/20",
);

/**
 * Slim status strip rendered below the Vibe board header while a board-level
 * steering run is actively executing. Displays a clear `"Steering"` status
 * indicator, prompt preview, clickable link to the steering chat for follow-ups,
 * and an optional Stop control. Clears cleanly once steering finishes, errors,
 * or stops.
 */
export function VibeBoardSteeringStrip({
  environmentId,
  steering,
  stopping = false,
  onStop,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly steering: VibeBoardSteeringState | null;
  readonly stopping?: boolean | undefined;
  readonly onStop?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  const activeStopKey =
    steering?.active && onStop
      ? `${environmentId}\0${steering.threadId}\0${steering.startedAt}`
      : null;
  const [confirmStopKey, setConfirmStopKey] = useState<string | null>(null);
  const confirmDispatchedRef = useRef(false);
  const stopButtonRef = useRef<HTMLButtonElement | null>(null);

  const confirmStopOpen = activeStopKey !== null && confirmStopKey === activeStopKey && !stopping;

  useEffect(() => {
    if (
      activeStopKey === null ||
      stopping ||
      (confirmStopKey !== null && confirmStopKey !== activeStopKey)
    ) {
      setConfirmStopKey(null);
    }
  }, [activeStopKey, confirmStopKey, stopping]);

  const handleOpenStopConfirm = useCallback(() => {
    if (activeStopKey === null || stopping) return;
    confirmDispatchedRef.current = false;
    setConfirmStopKey(activeStopKey);
  }, [activeStopKey, stopping]);

  const handleConfirmStopOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        if (activeStopKey !== null && !stopping) {
          confirmDispatchedRef.current = false;
          setConfirmStopKey(activeStopKey);
        }
        return;
      }
      if (!stopping) {
        setConfirmStopKey(null);
      }
    },
    [activeStopKey, stopping],
  );

  const handleConfirmStop = useCallback(() => {
    if (!confirmStopOpen || stopping || !onStop || confirmDispatchedRef.current) return;
    confirmDispatchedRef.current = true;
    setConfirmStopKey(null);
    onStop();
  }, [confirmStopOpen, onStop, stopping]);

  if (!steering?.active) return null;

  const summary = steering.promptSummary?.trim() ?? "";

  return (
    <div
      data-slot="vibe-board-steering-strip"
      data-testid="vibe-board-steering-strip"
      data-thread-id={steering.threadId}
      className={cn(
        "flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 border-b border-sky-500/25 bg-sky-500/[0.06] px-3 py-1.5 md:px-5 dark:border-sky-400/25 dark:bg-sky-400/[0.08]",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span
          role="status"
          aria-live="polite"
          data-testid="vibe-board-steering-status"
          className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/15 px-2 text-[11px] font-medium text-sky-800 dark:border-sky-400/30 dark:bg-sky-400/18 dark:text-sky-200"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-sky-500" aria-hidden="true" />
          <span>Steering</span>
        </span>
        {summary.length > 0 ? (
          <span title={summary} className="min-w-0 truncate text-xs text-foreground/85">
            {summary}
          </span>
        ) : (
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            Updating board tickets and priorities…
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(environmentId, steering.threadId))}
          data-testid="vibe-board-steering-chat-link"
          aria-label="Open steering chat"
          className={COMPACT_STEERING_CHAT_LINK_CLASS}
        >
          <MessageSquareIcon className="size-2.5 shrink-0" aria-hidden="true" />
          <span>Steering chat</span>
          <ExternalLinkIcon className="size-2.5 shrink-0 opacity-70" aria-hidden="true" />
        </Link>
        {onStop ? (
          <>
            <Button
              ref={stopButtonRef}
              type="button"
              size="xs"
              variant="outline"
              disabled={stopping}
              aria-label="Stop board steering"
              className={cn(
                VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                "shrink-0 border-border/80 bg-background/80 text-muted-foreground hover:border-destructive/45 hover:bg-destructive/10 hover:text-destructive dark:hover:text-rose-300",
              )}
              onClick={handleOpenStopConfirm}
            >
              <SquareIcon className="size-2.5 shrink-0" aria-hidden="true" />
              <span>{stopping ? "Stopping…" : "Stop"}</span>
            </Button>
            <AlertDialog open={confirmStopOpen} onOpenChange={handleConfirmStopOpenChange}>
              <AlertDialogPopup
                data-testid="vibe-board-steering-stop-confirm-dialog"
                data-controlled-open={confirmStopOpen ? "true" : "false"}
                finalFocus={() =>
                  stopButtonRef.current?.isConnected && !stopButtonRef.current.disabled
                    ? stopButtonRef.current
                    : false
                }
              >
                <AlertDialogHeader>
                  <AlertDialogTitle>Stop board steering?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Are you sure you want to stop the active board steering chat? Any in-progress
                    board updates will be interrupted.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogClose
                    render={<Button type="button" variant="outline" disabled={stopping} />}
                  >
                    Cancel
                  </AlertDialogClose>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={stopping || !confirmStopOpen}
                    onClick={handleConfirmStop}
                  >
                    {stopping ? "Stopping…" : "Stop steering"}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogPopup>
            </AlertDialog>
          </>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Modal dialog triggered by the board-level Steer button. Lets the user submit
 * a board-wide steering prompt, jump directly to an active or previous steering
 * chat for follow-ups, or stop an active steering run.
 */
export function VibeBoardSteerDialog({
  open,
  onOpenChange,
  environmentId,
  projectTitle,
  steering,
  stopping = false,
  onStop,
  onSteer,
  finalFocus,
}: {
  readonly open: boolean;
  readonly onOpenChange: (nextOpen: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectTitle: string;
  readonly steering: VibeBoardSteeringState | null;
  readonly stopping?: boolean | undefined;
  readonly onStop?: (() => void) | undefined;
  readonly onSteer: VibeBoardSteerHandler;
  /** Where focus goes on close, for when the control that opened the dialog is gone by then. */
  readonly finalFocus?: ComponentProps<typeof DialogContent>["finalFocus"];
}) {
  const baseId = useId();
  const textareaId = `${baseId}-prompt`;
  const hintId = `${baseId}-hint`;
  const errorId = `${baseId}-error`;

  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useLatestRef(draft);
  const onSteerRef = useLatestRef(onSteer);

  const clearError = useCallback(() => {
    setError((current) => (current ? null : current));
  }, []);

  const attachmentState = useVibeSteerAttachments({
    maxAttachments: VIBE_MAX_ITEM_ATTACHMENTS,
    disabled: submitting,
    environmentId,
    limitMessage: `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per steer.`,
    onError: setError,
    onClearError: clearError,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      setError(null);
      // On touch the person taps the field, so the keyboard doesn't cover the dialog as it opens.
      if (!steering?.active && !isCoarsePointerDevice()) {
        const frame = window.requestAnimationFrame(() => {
          textareaRef.current?.focus();
        });
        return () => window.cancelAnimationFrame(frame);
      }
    }
    return undefined;
  }, [open, steering?.active]);

  const handleClose = useCallback(() => {
    if (submittingRef.current) return;
    setError(null);
    onOpenChange(false);
  }, [onOpenChange]);

  const handleSubmit = useCallback(async () => {
    if (submittingRef.current || steering?.active) return;
    const trimmed = draftRef.current.trim();
    const pendingUploads = attachmentState.attachmentsRef.current.map((entry) => entry.upload);
    if (trimmed.length === 0 && pendingUploads.length === 0) return;

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    let outcome: VibeBoardSteerOutcome;
    try {
      outcome =
        pendingUploads.length > 0
          ? await onSteerRef.current(trimmed, pendingUploads)
          : await onSteerRef.current(trimmed);
    } catch (caught) {
      outcome = {
        ok: false,
        error:
          caught instanceof Error && caught.message.trim().length > 0
            ? caught.message
            : "Could not start board steering.",
      };
    }

    submittingRef.current = false;
    if (!mountedRef.current) return;

    if (!outcome.ok) {
      flushSync(() => {
        setSubmitting(false);
        setError(outcome.error || "Could not start board steering.");
      });
      if (!isCoarsePointerDevice()) textareaRef.current?.focus();
      return;
    }

    setSubmitting(false);
    setDraft("");
    attachmentState.clearAttachments();
    setError(null);
    onOpenChange(false);
  }, [
    attachmentState.attachmentsRef,
    attachmentState.clearAttachments,
    onOpenChange,
    steering?.active,
  ]);

  const canSubmit = draft.trim().length > 0 || attachmentState.attachments.length > 0;
  const isActive = Boolean(steering?.active);
  const atAttachmentLimit = attachmentState.attachments.length >= VIBE_MAX_ITEM_ATTACHMENTS;
  const isMac =
    typeof navigator !== "undefined" && isMacPlatform(navigator.platform || navigator.userAgent);
  const pasteShortcutLabel = isMac ? "⌘V" : "Ctrl+V";

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      !event.nativeEvent.isComposing &&
      (!event.shiftKey || event.metaKey || event.ctrlKey)
    ) {
      event.preventDefault();
      if (canSubmit && !submitting) {
        void handleSubmit();
      }
    }
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleSubmit();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submittingRef.current) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-w-lg" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <VibeActionIcon
              action="steer"
              size="heading"
              className="text-sky-600 dark:text-sky-400"
            />
            <span>Steer {projectTitle} board</span>
          </DialogTitle>
          <DialogDescription>
            Launch a dedicated steering chat with board management access to clean up outdated
            tickets, reprioritize queued work, or audit board state.
          </DialogDescription>
        </DialogHeader>

        {isActive && steering ? (
          <>
            <DialogPanel className="space-y-3">
              <div
                role="status"
                aria-live="polite"
                className="flex flex-col gap-2 rounded-xl border border-sky-500/30 bg-sky-500/[0.07] p-3 dark:border-sky-400/30 dark:bg-sky-400/[0.08]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex h-5 items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/15 px-2 text-[11px] font-medium text-sky-800 dark:text-sky-200">
                    <span className="size-1.5 rounded-full bg-sky-500" aria-hidden="true" />
                    <span>Steering</span>
                  </span>
                </div>
                {steering.promptSummary ? (
                  <p className="text-xs leading-relaxed text-foreground">
                    {steering.promptSummary}
                  </p>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  A board steering chat is actively running. Open it to inspect progress or send
                  follow-up instructions.
                </p>
              </div>
            </DialogPanel>
            <DialogFooter className="flex flex-wrap items-center justify-between gap-2">
              {onStop ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={stopping}
                  className="gap-1.5 text-destructive hover:border-destructive/45 hover:bg-destructive/10 hover:text-destructive"
                  onClick={onStop}
                >
                  <SquareIcon className="size-3" aria-hidden="true" />
                  <span>{stopping ? "Stopping…" : "Stop steering"}</span>
                </Button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={handleClose}>
                  Close
                </Button>
                <Button
                  size="sm"
                  render={
                    <Link
                      to="/$environmentId/$threadId"
                      params={buildThreadRouteParams(
                        scopeThreadRef(environmentId, steering.threadId),
                      )}
                      data-testid="vibe-board-steer-dialog-chat-link"
                      onClick={() => onOpenChange(false)}
                    />
                  }
                >
                  <MessageSquareIcon className="size-3.5" aria-hidden="true" />
                  <span>Open steering chat</span>
                  <ExternalLinkIcon className="size-3 opacity-75" aria-hidden="true" />
                </Button>
              </div>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={handleFormSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogPanel className="space-y-3">
              {steering ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/75 bg-muted/30 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      Previous steering chat
                    </div>
                    {steering.promptSummary ? (
                      <div className="truncate text-xs text-foreground">
                        {steering.promptSummary}
                      </div>
                    ) : null}
                  </div>
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(
                      scopeThreadRef(environmentId, steering.threadId),
                    )}
                    data-testid="vibe-board-steer-dialog-chat-link"
                    onClick={() => onOpenChange(false)}
                    className={COMPACT_STEERING_CHAT_LINK_CLASS}
                  >
                    <MessageSquareIcon className="size-2.5 shrink-0" aria-hidden="true" />
                    <span>Open steering chat</span>
                    <ExternalLinkIcon className="size-2.5 shrink-0 opacity-70" aria-hidden="true" />
                  </Link>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label htmlFor={textareaId} className="block text-xs font-medium text-foreground">
                  Board steering request
                </label>
                <div
                  data-slot="vibe-board-steer-composer"
                  data-drag-over={attachmentState.isDragOver ? "true" : undefined}
                  onDragOver={attachmentState.handleDragOver}
                  onDragLeave={attachmentState.handleDragLeave}
                  onDrop={attachmentState.handleDrop}
                  className={cn(
                    "relative flex min-w-0 flex-col overflow-hidden rounded-lg border border-border/80 bg-background transition-shadow focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-ring/25",
                    attachmentState.isDragOver &&
                      "border-primary/70 bg-primary/5 ring-2 ring-ring/30",
                  )}
                >
                  <input
                    ref={attachmentState.fileInputRef}
                    type="file"
                    accept="image/*,.heic,.heif"
                    multiple
                    disabled={submitting}
                    aria-hidden="true"
                    tabIndex={-1}
                    onChange={attachmentState.handleFileInputChange}
                    className="hidden"
                  />
                  <VibeSteerAttachmentStrip
                    attachments={attachmentState.attachments}
                    maxAttachments={VIBE_MAX_ITEM_ATTACHMENTS}
                    disabled={submitting}
                    onRemove={attachmentState.removeAttachment}
                  />
                  <textarea
                    ref={textareaRef}
                    id={textareaId}
                    rows={4}
                    maxLength={VIBE_STEER_MESSAGE_MAX_LENGTH}
                    value={draft}
                    disabled={submitting}
                    placeholder="e.g., Clean up unneeded or outdated tickets, reprioritize queued work, or audit the board…"
                    aria-invalid={error !== null ? true : undefined}
                    aria-describedby={error ? errorId : hintId}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      if (error !== null) setError(null);
                    }}
                    onPaste={attachmentState.handlePaste}
                    onKeyDown={handleKeyDown}
                    className={cn(
                      "w-full resize-none bg-transparent px-3 py-2 text-xs leading-snug text-foreground placeholder:text-muted-foreground/75 focus-visible:outline-none disabled:opacity-60",
                      VIBE_TEXTAREA_CLASS,
                    )}
                  />
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 border-t border-border/60 bg-muted/20 px-2 py-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={submitting || atAttachmentLimit}
                        onClick={attachmentState.openFilePicker}
                        className={cn(
                          VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                          "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <PaperclipIcon className="size-3" aria-hidden="true" />
                        <span>Add images</span>
                      </Button>
                      {attachmentState.attachments.length > 0 ? (
                        <span
                          data-slot="vibe-steer-attachment-count"
                          className="inline-flex shrink-0 items-center rounded-full border border-border/75 bg-background/80 px-2 py-0.5 text-[11px] font-medium text-foreground/85 tabular-nums"
                        >
                          {attachmentState.attachments.length}/{VIBE_MAX_ITEM_ATTACHMENTS}
                        </span>
                      ) : null}
                    </div>
                    <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:pointer-fine:inline">
                      {pasteShortcutLabel} or drop images
                    </span>
                  </div>
                  <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
                    {attachmentState.statusAnnouncement}
                  </span>
                </div>
                {error ? (
                  <p id={errorId} role="alert" className="text-xs leading-snug text-destructive">
                    {error}
                  </p>
                ) : (
                  <p id={hintId} className="text-[11px] text-muted-foreground">
                    Press Enter to start steering · Shift+Enter for a newline
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {BOARD_STEER_SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setDraft(suggestion);
                      setError(null);
                      if (!isCoarsePointerDevice()) textareaRef.current?.focus();
                    }}
                    className="inline-flex h-6 items-center rounded-full border border-border/75 bg-muted/35 px-2.5 text-[11px] text-muted-foreground transition-colors hover:border-sky-500/40 hover:bg-sky-500/10 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </DialogPanel>

            <DialogFooter>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={submitting}
                onClick={handleClose}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={submitting || !canSubmit}
                className="gap-1.5"
              >
                <VibeActionIcon action="steer" size="toolbar" />
                <span>{submitting ? "Starting…" : "Start steering"}</span>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
