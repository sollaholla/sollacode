import type { UploadChatImageAttachment } from "@t3tools/contracts";
import { CheckIcon, PaperclipIcon, XIcon } from "lucide-react";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { cn, isMacPlatform } from "../../lib/utils";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export interface VibeDraftAttachment {
  readonly id: string;
  readonly upload: UploadChatImageAttachment;
}

export interface VibeAttachmentFeedback {
  readonly id: number;
  readonly message: string;
  readonly addedIds: ReadonlyArray<string>;
}

interface VibeRequestComposerProps {
  readonly id: string;
  readonly ariaLabel: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onSubmitShortcut: () => void;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly textareaClassName?: string;
  readonly rows?: number;
  readonly disabled?: boolean;
  readonly attachments: ReadonlyArray<VibeDraftAttachment>;
  readonly maxAttachments: number;
  readonly onPickFiles: () => void;
  readonly onRemoveAttachment: (id: string) => void;
  readonly attachmentFeedback: VibeAttachmentFeedback | null;
  readonly statusAnnouncement: string;
  readonly isDragOver?: boolean;
}

function supportsFieldSizingContent(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function"
    ? CSS.supports("field-sizing", "content")
    : false;
}

/**
 * Shared composer box for the Auto and Manual New Vibe request forms.
 * Keeps pasted/attached image chips, count/status feedback, and the Add images
 * trigger attached directly to the text box so they remain visible when mobile
 * on-screen keyboards shrink the viewport.
 */
export function VibeRequestComposer({
  id,
  ariaLabel,
  placeholder,
  value,
  onChange,
  onSubmitShortcut,
  textareaRef,
  textareaClassName,
  rows = 3,
  disabled = false,
  attachments,
  maxAttachments,
  onPickFiles,
  onRemoveAttachment,
  attachmentFeedback,
  statusAnnouncement,
  isDragOver = false,
}: VibeRequestComposerProps) {
  const composerRef = useRef<HTMLDivElement | null>(null);
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const lastFeedbackIdRef = useRef<number | null>(null);

  const setTextareaRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      internalTextareaRef.current = node;
      if (textareaRef) {
        textareaRef.current = node;
      }
    },
    [textareaRef],
  );

  // Fallback auto-sizing only for browsers that lack CSS `field-sizing: content`.
  useLayoutEffect(() => {
    const textarea = internalTextareaRef.current;
    if (!textarea || supportsFieldSizingContent()) return;
    textarea.style.height = "auto";
    if (textarea.scrollHeight > 0) {
      textarea.style.height = `${textarea.scrollHeight}px`;
    }
  }, [value]);

  // Keep newly added attachments immediately visible in overflowing horizontal or vertical
  // strips and gently bring the composer into view without stealing focus from the active field.
  useLayoutEffect(() => {
    if (!attachmentFeedback || attachmentFeedback.id === lastFeedbackIdRef.current) return;
    lastFeedbackIdRef.current = attachmentFeedback.id;
    const strip = stripRef.current;
    if (strip) {
      if (strip.scrollWidth > strip.clientWidth) {
        strip.scrollLeft = strip.scrollWidth;
      }
      if (strip.scrollHeight > strip.clientHeight) {
        strip.scrollTop = strip.scrollHeight;
      }
    }
    if (typeof composerRef.current?.scrollIntoView === "function") {
      composerRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [attachmentFeedback]);

  const recentIdSet = attachmentFeedback ? new Set(attachmentFeedback.addedIds) : null;
  const isMac =
    typeof navigator !== "undefined" && isMacPlatform(navigator.platform || navigator.userAgent);
  const pasteShortcutLabel = isMac ? "⌘V" : "Ctrl+V";
  const atAttachmentLimit = attachments.length >= maxAttachments;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      onSubmitShortcut();
    }
  };

  return (
    <div
      ref={composerRef}
      data-slot="vibe-request-composer"
      data-drag-over={isDragOver ? "true" : undefined}
      className={cn(
        "relative flex min-w-0 flex-col overflow-hidden rounded-lg border border-zinc-500 bg-background not-dark:bg-clip-padding ring-ring/24 transition-shadow focus-within:border-ring focus-within:ring-[3px] dark:bg-input/32",
        isDragOver && "border-ring bg-primary/5 ring-[3px]",
      )}
    >
      {attachments.length > 0 ? (
        <div
          ref={stripRef}
          data-slot="vibe-composer-attachments"
          aria-label={`Attached images (${attachments.length} of ${maxAttachments})`}
          className="flex items-center gap-1.5 overflow-x-auto border-b border-border/60 bg-muted/25 px-2 py-1.5 sm:max-h-24 sm:flex-wrap sm:overflow-y-auto max-md:[[data-keyboard-open=true]_&]:flex-nowrap max-md:[[data-keyboard-open=true]_&]:overflow-x-auto max-md:[[data-keyboard-open=true]_&]:py-1"
        >
          {attachments.map(({ id: attachmentId, upload }) => {
            const isRecent = recentIdSet?.has(attachmentId) ?? false;
            return (
              <div
                key={attachmentId}
                data-slot="vibe-composer-attachment-chip"
                data-recent={isRecent ? "true" : undefined}
                className={cn(
                  "inline-flex max-w-44 shrink-0 items-center gap-1.5 rounded-md border bg-background/90 py-0.5 pr-1 pl-0.5 text-xs shadow-2xs transition-colors",
                  isRecent ? "border-primary/55 bg-primary/8" : "border-border/80",
                )}
              >
                <img
                  src={upload.dataUrl}
                  alt={upload.name}
                  className="size-7 shrink-0 rounded-[4px] border border-border/60 bg-muted object-cover"
                />
                <span
                  className="min-w-0 truncate text-caption font-medium text-foreground"
                  title={upload.name}
                >
                  {upload.name}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${upload.name}`}
                  disabled={disabled}
                  onClick={() => onRemoveAttachment(attachmentId)}
                  className="relative inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9 hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <Textarea
        ref={setTextareaRef}
        id={id}
        unstyled
        size="lg"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={handleKeyDown}
        onFocus={() => {
          if (typeof composerRef.current?.scrollIntoView === "function") {
            composerRef.current.scrollIntoView({ block: "nearest" });
          }
        }}
        rows={rows}
        enterKeyHint="enter"
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="flex w-full min-w-0 bg-transparent text-base text-foreground sm:text-sm"
        textareaClassName={cn(
          "min-w-0 scroll-my-2 rounded-none overflow-y-auto overscroll-contain resize-none px-3 py-2 sm:pointer-fine:resize-y",
          textareaClassName,
        )}
      />

      <div
        data-slot="vibe-composer-toolbar"
        className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 border-t border-border/60 bg-muted/20 px-2 py-1"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled || atAttachmentLimit}
            onClick={onPickFiles}
            className="text-muted-foreground hover:text-foreground"
          >
            <PaperclipIcon className="size-3" />
            Add images
          </Button>
          {attachments.length > 0 ? (
            <span
              data-slot="vibe-composer-attachment-count"
              className="inline-flex shrink-0 items-center rounded-full border border-border/75 bg-background/80 px-2 py-0.5 text-caption font-medium text-foreground/85 tabular-nums"
            >
              {attachments.length}/{maxAttachments}
            </span>
          ) : null}
          {attachmentFeedback ? (
            <span
              data-slot="vibe-composer-attachment-feedback"
              className="inline-flex min-w-0 max-w-44 items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-caption font-medium text-primary"
            >
              <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{attachmentFeedback.message}</span>
            </span>
          ) : null}
        </div>
        <span
          data-slot="vibe-composer-desktop-hint"
          className="hidden shrink-0 text-caption text-muted-foreground sm:pointer-fine:inline"
        >
          {pasteShortcutLabel} or drop images
        </span>
      </div>

      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {statusAnnouncement}
      </span>
    </div>
  );
}
