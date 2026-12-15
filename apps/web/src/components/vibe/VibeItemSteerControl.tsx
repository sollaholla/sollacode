import {
  VIBE_STEER_MESSAGE_MAX_LENGTH,
  type VibeItem,
  type VibeItemSteerDelivery,
} from "@t3tools/contracts";
import { isKnownVibeItemStatus } from "@t3tools/shared/vibe";
import { CheckIcon, SendHorizontalIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
  VIBE_DETAIL_ACTION_CONTROL_CLASS,
} from "./vibeCardControls";

export type VibeItemSteerOutcome =
  | { readonly ok: true; readonly delivery: VibeItemSteerDelivery }
  | { readonly ok: false; readonly error: string };

export type VibeItemSteerHandler = (message: string) => Promise<VibeItemSteerOutcome>;

const CONFIRMATION_TIMEOUT_MS = 3_500;

/** Completed, merging, staged-for-release, cancelled, checkout-paused, and unrecognized-status items cannot be steered directly. */
export function canSteerVibeItem(item: VibeItem): boolean {
  return (
    isKnownVibeItemStatus(item.status) &&
    item.status !== "done" &&
    item.status !== "ready-to-release" &&
    item.status !== "merging" &&
    item.attention?.kind !== "reviewer-edit-cancelled" &&
    item.attention?.kind !== "reviewer-edited"
  );
}

/** True when a steering note will be saved on the item until its worker starts/resumes. */
export function vibeItemSteerWillQueue(item: VibeItem): boolean {
  return (
    item.status === "queued" ||
    item.status === "waiting-merge" ||
    item.status === "waiting-resource" ||
    item.workerThreadId === null ||
    (item.status === "working" && item.advisorThreadId !== null && item.reviewRound === 0) ||
    item.attention?.kind === "chat-deleted"
  );
}

export interface VibeItemSteerController {
  readonly eligible: boolean;
  readonly willQueue: boolean;
  readonly open: boolean;
  readonly draft: string;
  readonly sending: boolean;
  readonly error: string | null;
  readonly confirmation: VibeItemSteerDelivery | null;
  readonly composerId: string;
  readonly hintId: string;
  readonly errorId: string;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly setDraft: (next: string) => void;
  readonly toggle: () => void;
  readonly close: (options?: { readonly restoreFocus?: boolean }) => void;
  readonly submit: () => Promise<void>;
}

/**
 * Shared inline steering state machine for Vibe ticket cards and item details.
 * Keeps draft text on error, prevents duplicate submits, and clears transient
 * confirmation banners on unmount or item changes.
 */
export function useVibeItemSteer({
  item,
  onSteer,
}: {
  readonly item: VibeItem;
  readonly onSteer?: VibeItemSteerHandler | undefined;
}): VibeItemSteerController {
  const eligible = Boolean(onSteer) && canSteerVibeItem(item);
  const willQueue = vibeItemSteerWillQueue(item);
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
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const onSteerRef = useRef(onSteer);
  onSteerRef.current = onSteer;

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
    setSending(false);
    setError(null);
    setConfirmation(null);
  }, [clearConfirmTimer, item.itemId]);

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
      triggerRef.current?.focus();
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
    if (trimmed.length === 0) return;

    const submittedItemId = activeItemIdRef.current;
    sendingRef.current = true;
    clearConfirmTimer();
    setSending(true);
    setError(null);
    setConfirmation(null);

    let outcome: VibeItemSteerOutcome;
    try {
      outcome = await handler(trimmed);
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
      textareaRef.current?.focus();
      return;
    }

    flushSync(() => {
      setSending(false);
      setDraftState("");
      setError(null);
      setOpen(false);
      setConfirmation(outcome.delivery);
    });
    triggerRef.current?.focus();
    confirmTimerRef.current = window.setTimeout(() => {
      confirmTimerRef.current = null;
      if (mountedRef.current && activeItemIdRef.current === submittedItemId) {
        setConfirmation(null);
      }
    }, CONFIRMATION_TIMEOUT_MS);
  }, [clearConfirmTimer, eligible]);

  return {
    eligible,
    willQueue,
    open,
    draft,
    sending,
    error,
    confirmation,
    composerId,
    hintId,
    errorId,
    triggerRef,
    textareaRef,
    setDraft,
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
      <SendHorizontalIcon
        className={cn(
          isCard ? "size-2.5" : "size-3 text-sky-600 dark:text-sky-400",
          steer.open && "text-current",
        )}
        aria-hidden="true"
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
          "flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-800 dark:text-emerald-300",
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

  const trimmedEmpty = steer.draft.trim().length === 0;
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
      if (!trimmedEmpty) {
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
      onSubmit={handleSubmit}
      onClick={stopSurfacePropagation}
      onPointerDown={stopSurfacePropagation}
      onMouseDown={stopSurfacePropagation}
      onKeyDown={(event) => event.stopPropagation()}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border border-border/80 bg-muted/30 p-2 dark:bg-muted/20",
        isCard ? "mt-0.5" : "",
        className,
      )}
    >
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
        onKeyDown={handleKeyDown}
        className="w-full resize-none rounded-md border border-border/80 bg-background px-2 py-1.5 text-base leading-snug text-foreground placeholder:text-muted-foreground/75 focus-visible:border-primary/60 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60 md:text-xs"
      />
      {steer.error ? (
        <p id={steer.errorId} role="alert" className="text-[11px] leading-snug text-destructive">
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
        <span id={steer.hintId} className="text-[10px] leading-tight text-muted-foreground">
          {steer.willQueue
            ? "Saved for when work starts · Enter to save"
            : item.status === "reviewing"
              ? "Interrupts review and sends to builder · Enter to send"
              : "Sends to builder chat · Enter to send"}
        </span>
        <div className={cn("flex shrink-0 items-center gap-1", isCard ? "justify-end" : "ml-auto")}>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={steer.sending}
            className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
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
            disabled={steer.sending || trimmedEmpty}
            className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
          >
            <SendHorizontalIcon className="size-2.5" aria-hidden="true" />
            {steer.sending ? (steer.willQueue ? "Saving…" : "Sending…") : "Send"}
          </Button>
        </div>
      </div>
    </form>
  );
}
