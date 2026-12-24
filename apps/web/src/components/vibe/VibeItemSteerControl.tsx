import {
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_STEER_MESSAGE_MAX_LENGTH,
  type EnvironmentId,
  type UploadChatImageAttachment,
  type VibeItem,
  type VibeItemSteerDelivery,
} from "@t3tools/contracts";
import { isKnownVibeItemStatus, vibeRecoveryAwaitsRedeploy } from "@t3tools/shared/vibe";
import { CheckIcon, PaperclipIcon, SendHorizontalIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { useLatestRef } from "../../hooks/useLatestRef";
import { VibeActionIcon } from "./VibeActionIcon";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { isCoarsePointerDevice } from "../ui/useVisualViewportInsetStyle";
import {
  VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
  VIBE_DETAIL_ACTION_CONTROL_CLASS,
} from "./vibeCardControls";
import { VIBE_TEXTAREA_CLASS } from "./vibeFieldStyles";
import {
  useVibeSteerAttachments,
  VibeSteerAttachmentStrip,
  type VibeSteerDraftAttachment,
} from "./vibeSteerAttachments";

export type VibeItemSteerOutcome =
  | { readonly ok: true; readonly delivery: VibeItemSteerDelivery }
  | { readonly ok: false; readonly error: string };

export type VibeItemSteerHandler = (
  message: string,
  attachments?: ReadonlyArray<UploadChatImageAttachment>,
) => Promise<VibeItemSteerOutcome>;

const CONFIRMATION_TIMEOUT_MS = 3_500;

/** Completed, already merged, merging, staged-for-release, cancelled, checkout-paused, and unrecognized-status items cannot be steered directly. */
export function canSteerVibeItem(item: VibeItem): boolean {
  return (
    isKnownVibeItemStatus(item.status) &&
    item.status !== "done" &&
    item.status !== "ready-to-release" &&
    item.status !== "merging" &&
    item.attention?.kind !== "reviewer-edit-cancelled" &&
    item.attention?.kind !== "reviewer-edited" &&
    !vibeRecoveryAwaitsRedeploy(item)
  );
}

/** True when a steering note will be saved on the item until its worker starts/resumes. */
export function vibeItemSteerWillQueue(item: VibeItem): boolean {
  return (
    item.status === "queued" ||
    item.status === "waiting-merge" ||
    item.status === "waiting-resource" ||
    item.workerThreadId === null ||
    item.workspaceKind === null ||
    (item.status === "working" && item.advisorThreadId !== null && item.reviewRound === 0) ||
    item.attention?.kind === "chat-deleted"
  );
}

export interface VibeItemSteerController {
  readonly eligible: boolean;
  readonly willQueue: boolean;
  readonly open: boolean;
  readonly draft: string;
  readonly attachments: ReadonlyArray<VibeSteerDraftAttachment>;
  readonly maxAttachments: number;
  readonly isDragOver: boolean;
  readonly statusAnnouncement: string;
  readonly sending: boolean;
  readonly error: string | null;
  readonly confirmation: VibeItemSteerDelivery | null;
  readonly composerId: string;
  readonly hintId: string;
  readonly errorId: string;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly setDraft: (next: string) => void;
  readonly removeAttachment: (id: string) => void;
  readonly openFilePicker: () => void;
  readonly handleFileInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
  readonly handlePaste: (event: ClipboardEvent<HTMLElement>) => void;
  readonly handleDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly handleDragLeave: (event: DragEvent<HTMLElement>) => void;
  readonly handleDrop: (event: DragEvent<HTMLElement>) => void;
  readonly toggle: () => void;
  readonly close: (options?: { readonly restoreFocus?: boolean }) => void;
  readonly submit: () => Promise<void>;
}

/**
 * Shared inline steering state machine for Vibe ticket cards and item details.
 * Keeps draft text and pending attachments on error, prevents duplicate submits,
 * revokes object URLs on reset/submit/unmount, and clears transient confirmation
 * banners on unmount or item changes.
 */
export function useVibeItemSteer({
  item,
  environmentId,
  onSteer,
}: {
  readonly item: VibeItem;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly onSteer?: VibeItemSteerHandler | undefined;
}): VibeItemSteerController {
  const eligible = Boolean(onSteer) && canSteerVibeItem(item);
  const willQueue = vibeItemSteerWillQueue(item);
  const maxAttachments = willQueue
    ? Math.max(0, VIBE_MAX_ITEM_ATTACHMENTS - (item.attachments?.length ?? 0))
    : VIBE_MAX_ITEM_ATTACHMENTS;
  const limitMessage = willQueue
    ? `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`
    : `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per steer.`;
  const baseId = useId();
  const composerId = `${baseId}-composer`;
  const hintId = `${baseId}-hint`;
  const errorId = `${baseId}-error`;

  const [open, setOpen] = useState(false);
  const [draft, setDraftState] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<VibeItemSteerDelivery | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeItemIdRef = useRef(item.itemId);
  const confirmTimerRef = useRef<number | null>(null);
  const draftRef = useLatestRef(draft);
  const onSteerRef = useLatestRef(onSteer);

  const clearError = useCallback(() => {
    setError((current) => (current ? null : current));
  }, []);

  const attachmentState = useVibeSteerAttachments({
    maxAttachments,
    disabled: sending,
    environmentId,
    limitMessage,
    onError: setError,
    onClearError: clearError,
  });

  const clearConfirmTimer = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearConfirmTimer();
    };
  }, [clearConfirmTimer]);

  // Reset inline state whenever the bound item switches (e.g. inside the detail panel).
  useEffect(() => {
    activeItemIdRef.current = item.itemId;
    clearConfirmTimer();
    sendingRef.current = false;
    setOpen(false);
    setDraftState("");
    attachmentState.clearAttachments();
    setSending(false);
    setError(null);
    setConfirmation(null);
  }, [attachmentState.clearAttachments, clearConfirmTimer, item.itemId]);

  // Close the composer automatically if the item transitions to an unsteerable status.
  useEffect(() => {
    if (!eligible && open) {
      setOpen(false);
      setError(null);
    }
  }, [eligible, open]);

  const setDraft = useCallback((next: string) => {
    setDraftState(next);
    setError((current) => (current ? null : current));
  }, []);

  const close = useCallback((options?: { readonly restoreFocus?: boolean }) => {
    if (sendingRef.current) return;
    setOpen(false);
    setError(null);
    if (options?.restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const toggle = useCallback(() => {
    if (!eligible || sendingRef.current) return;
    if (open) {
      setOpen(false);
      setError(null);
      return;
    }
    clearConfirmTimer();
    setConfirmation(null);
    setError(null);
    flushSync(() => {
      setOpen(true);
    });
    textareaRef.current?.focus();
  }, [clearConfirmTimer, eligible, open]);

  const submit = useCallback(async () => {
    const handler = onSteerRef.current;
    if (!eligible || !handler || sendingRef.current) return;
    const trimmed = draftRef.current.trim();
    const pendingUploads = attachmentState.attachmentsRef.current.map((entry) => entry.upload);
    if (trimmed.length === 0 && pendingUploads.length === 0) return;

    const submittedItemId = activeItemIdRef.current;
    sendingRef.current = true;
    clearConfirmTimer();
    setSending(true);
    setError(null);
    setConfirmation(null);

    let outcome: VibeItemSteerOutcome;
    try {
      outcome =
        pendingUploads.length > 0 ? await handler(trimmed, pendingUploads) : await handler(trimmed);
    } catch (caught) {
      outcome = {
        ok: false,
        error:
          caught instanceof Error && caught.message.trim().length > 0
            ? caught.message
            : "Could not send steering instruction.",
      };
    }

    if (!mountedRef.current || activeItemIdRef.current !== submittedItemId) {
      sendingRef.current = false;
      return;
    }

    sendingRef.current = false;

    if (!outcome.ok) {
      flushSync(() => {
        setSending(false);
        setError(outcome.error || "Could not send steering instruction.");
      });
      // On touch this would bring the keyboard back over the error.
      if (!isCoarsePointerDevice()) textareaRef.current?.focus();
      return;
    }

    flushSync(() => {
      setSending(false);
      setDraftState("");
      attachmentState.clearAttachments();
      setError(null);
      setOpen(false);
      setConfirmation(outcome.delivery);
    });
    triggerRef.current?.focus({ preventScroll: true });
    confirmTimerRef.current = window.setTimeout(() => {
      confirmTimerRef.current = null;
      if (mountedRef.current && activeItemIdRef.current === submittedItemId) {
        setConfirmation(null);
      }
    }, CONFIRMATION_TIMEOUT_MS);
  }, [
    attachmentState.attachmentsRef,
    attachmentState.clearAttachments,
    clearConfirmTimer,
    eligible,
  ]);

  return {
    eligible,
    willQueue,
    open,
    draft,
    attachments: attachmentState.attachments,
    maxAttachments,
    isDragOver: attachmentState.isDragOver,
    statusAnnouncement: attachmentState.statusAnnouncement,
    sending,
    error,
    confirmation,
    composerId,
    hintId,
    errorId,
    triggerRef,
    textareaRef,
    fileInputRef: attachmentState.fileInputRef,
    setDraft,
    removeAttachment: attachmentState.removeAttachment,
    openFilePicker: attachmentState.openFilePicker,
    handleFileInputChange: attachmentState.handleFileInputChange,
    handlePaste: attachmentState.handlePaste,
    handleDragOver: attachmentState.handleDragOver,
    handleDragLeave: attachmentState.handleDragLeave,
    handleDrop: attachmentState.handleDrop,
    toggle,
    close,
    submit,
  };
}

function stopSurfacePropagation(event: MouseEvent | PointerEvent) {
  event.stopPropagation();
}

export function VibeItemSteerTrigger({
  item,
  steer,
  variant = "card",
  disabled,
  className,
}: {
  readonly item: VibeItem;
  readonly steer: VibeItemSteerController;
  readonly variant?: "card" | "detail";
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  if (!steer.eligible) return null;

  const isCard = variant === "card";
  const label = isCard ? `Steer ${item.title}` : "Steer";
  const tooltip = steer.willQueue
    ? "Save a steering note for when this item starts"
    : item.status === "reviewing"
      ? "Interrupt review and steer this item's builder chat"
      : "Send a steering instruction to this item's builder chat";

  return (
    <Button
      ref={steer.triggerRef}
      type="button"
      size="xs"
      variant={isCard ? "outline" : "secondary"}
      aria-label={label}
      aria-expanded={steer.open}
      aria-controls={steer.composerId}
      disabled={disabled || steer.sending}
      title={tooltip}
      className={cn(
        isCard
          ? cn(
              VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
              "shrink-0",
              steer.open
                ? "border-sky-500/50 bg-sky-500/15 text-sky-800 hover:bg-sky-500/20 dark:text-sky-200"
                : "border-border/80 bg-background/80 text-muted-foreground hover:border-sky-500/45 hover:bg-sky-500/10 hover:text-sky-800 dark:hover:text-sky-300",
            )
          : cn(
              VIBE_DETAIL_ACTION_CONTROL_CLASS,
              "transition-[color,background-color,border-color,box-shadow]",
              steer.open
                ? "border-sky-600/25 bg-sky-500/10 text-sky-700 [:hover,[data-pressed]]:border-sky-600/40 [:hover,[data-pressed]]:bg-sky-500/18 dark:border-sky-400/30 dark:bg-sky-400/12 dark:text-sky-300"
                : "border-border/80 bg-secondary text-foreground [:hover,[data-pressed]]:border-border [:hover,[data-pressed]]:bg-accent [:active,[data-pressed]]:bg-accent/80 dark:border-border/65 dark:[:hover,[data-pressed]]:border-border",
            ),
        className,
      )}
      onPointerDown={stopSurfacePropagation}
      onMouseDown={stopSurfacePropagation}
      onClick={(event) => {
        event.stopPropagation();
        steer.toggle();
      }}
    >
      <VibeActionIcon
        action="steer"
        size={isCard ? "card" : "detail"}
        className={!isCard && !steer.open ? "text-sky-600 dark:text-sky-400" : undefined}
      />
      Steer
    </Button>
  );
}

export function VibeItemSteerPanel({
  item,
  steer,
  variant = "card",
  className,
}: {
  readonly item: VibeItem;
  readonly steer: VibeItemSteerController;
  readonly variant?: "card" | "detail";
  readonly className?: string | undefined;
}) {
  if (!steer.open && steer.confirmation === null) {
    return null;
  }

  if (!steer.open && steer.confirmation !== null) {
    return (
      <div
        role="status"
        aria-live="polite"
        onClick={stopSurfacePropagation}
        onPointerDown={stopSurfacePropagation}
        onMouseDown={stopSurfacePropagation}
        className={cn(
          "flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-caption font-medium text-emerald-800 dark:text-emerald-300",
          className,
        )}
      >
        <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
        <span>
          {steer.confirmation === "thread"
            ? "Steering sent to builder"
            : "Steering note saved for start"}
        </span>
      </div>
    );
  }

  const canSubmit = steer.draft.trim().length > 0 || steer.attachments.length > 0;
  const atAttachmentLimit = steer.attachments.length >= steer.maxAttachments;
  const isCard = variant === "card";

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      steer.close({ restoreFocus: true });
      return;
    }
    if (
      event.key === "Enter" &&
      !event.nativeEvent.isComposing &&
      (!event.shiftKey || event.metaKey || event.ctrlKey)
    ) {
      event.preventDefault();
      if (canSubmit && !steer.sending) {
        void steer.submit();
      }
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void steer.submit();
  };

  return (
    <form
      id={steer.composerId}
      data-drag-over={steer.isDragOver ? "true" : undefined}
      onSubmit={handleSubmit}
      onClick={stopSurfacePropagation}
      onPointerDown={stopSurfacePropagation}
      onMouseDown={stopSurfacePropagation}
      onKeyDown={(event) => event.stopPropagation()}
      onDragOver={steer.handleDragOver}
      onDragLeave={steer.handleDragLeave}
      onDrop={steer.handleDrop}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border border-border/80 bg-muted/30 p-2 dark:bg-muted/20",
        steer.isDragOver && "border-primary/70 bg-primary/5 ring-2 ring-ring/25",
        isCard ? "mt-0.5" : "",
        className,
      )}
    >
      <input
        ref={steer.fileInputRef}
        type="file"
        accept="image/*,.heic,.heif"
        multiple
        disabled={steer.sending}
        aria-hidden="true"
        tabIndex={-1}
        onChange={steer.handleFileInputChange}
        className="hidden"
      />
      <VibeSteerAttachmentStrip
        attachments={steer.attachments}
        maxAttachments={steer.maxAttachments}
        disabled={steer.sending}
        compact={isCard}
        onRemove={steer.removeAttachment}
        className={isCard ? undefined : "rounded-md border border-border/60"}
      />
      <textarea
        ref={steer.textareaRef}
        rows={2}
        maxLength={VIBE_STEER_MESSAGE_MAX_LENGTH}
        value={steer.draft}
        disabled={steer.sending}
        placeholder={
          steer.willQueue
            ? "Add steering note for when this starts…"
            : "Send steering instruction to builder…"
        }
        aria-label={`Steering instruction for ${item.title}`}
        aria-invalid={steer.error !== null ? true : undefined}
        aria-describedby={steer.error ? steer.errorId : steer.hintId}
        onChange={(event) => steer.setDraft(event.target.value)}
        onPaste={steer.handlePaste}
        onKeyDown={handleKeyDown}
        className={cn(
          "w-full resize-none rounded-md border border-border/80 bg-background px-2.5 py-1.5 text-xs leading-snug text-foreground placeholder:text-muted-foreground/75 focus-visible:border-primary/60 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60",
          VIBE_TEXTAREA_CLASS,
        )}
      />
      {steer.error ? (
        <p id={steer.errorId} role="alert" className="text-caption leading-snug text-destructive">
          {steer.error}
        </p>
      ) : null}
      <div
        className={cn(
          isCard
            ? "flex flex-col gap-1.5"
            : "flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5",
        )}
      >
        <span id={steer.hintId} className="text-micro leading-tight text-muted-foreground">
          {steer.willQueue
            ? "Saved for when work starts · Paste images · Enter to save"
            : item.status === "reviewing"
              ? "Interrupts review and sends to builder · Paste images · Enter to send"
              : "Sends to builder chat · Paste images · Enter to send"}
        </span>
        <div
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-1",
            isCard ? "w-full justify-between" : "ml-auto shrink-0",
          )}
        >
          <div className="flex min-w-0 items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={steer.sending || atAttachmentLimit}
              aria-label="Attach images"
              title={
                atAttachmentLimit
                  ? `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments allowed`
                  : "Attach images (or paste)"
              }
              className={cn(
                VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                "text-muted-foreground hover:text-foreground",
                isCard && "px-1.5",
              )}
              onClick={(event) => {
                event.stopPropagation();
                steer.openFilePicker();
              }}
            >
              <PaperclipIcon className="size-2.5" aria-hidden="true" />
              {isCard ? (
                steer.attachments.length > 0 ? (
                  <span data-slot="vibe-steer-attachment-count" className="tabular-nums">
                    {steer.attachments.length}/{steer.maxAttachments}
                  </span>
                ) : null
              ) : (
                <span>Image</span>
              )}
            </Button>
            {!isCard && steer.attachments.length > 0 ? (
              <span
                data-slot="vibe-steer-attachment-count"
                className="inline-flex shrink-0 items-center rounded-full border border-border/75 bg-background/80 px-1.5 py-0.5 text-micro font-medium text-foreground/85 tabular-nums"
              >
                {steer.attachments.length}/{steer.maxAttachments}
              </span>
            ) : null}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={steer.sending}
              className={cn(VIBE_CARD_INTERACTIVE_CONTROL_CLASS, isCard && "px-1.5")}
              onClick={(event) => {
                event.stopPropagation();
                steer.close({ restoreFocus: true });
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="xs"
              variant="default"
              disabled={steer.sending || !canSubmit}
              className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
            >
              <SendHorizontalIcon className="size-2.5" aria-hidden="true" />
              {steer.sending ? (steer.willQueue ? "Saving…" : "Sending…") : "Send"}
            </Button>
          </div>
        </div>
      </div>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {steer.statusAnnouncement}
      </span>
    </form>
  );
}
