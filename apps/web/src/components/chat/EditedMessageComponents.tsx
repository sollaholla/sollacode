import type { MessageId } from "@t3tools/contracts";
import { LoaderCircleIcon, PencilIcon, ReplyIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Button in a user message footer that opens inline follow-up editing. */
export function EditUserMessageButton(props: {
  readonly onClick: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={props.disabled}
            onClick={props.onClick}
            aria-label="Edit message"
            className="max-md:size-7 max-md:px-0 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-7"
          />
        }
      >
        <PencilIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">Edit message</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Subtle clickable text underneath a user message that has one or more
 * edited follow-up messages; clicking scrolls straight to the latest edit.
 */
export function OriginalMessageEditedLink(props: {
  readonly editCount: number;
  readonly latestEditId: MessageId;
  readonly label?: string;
  readonly onScrollToMessage: (messageId: MessageId) => void;
}) {
  const label = props.label ?? (props.editCount === 1 ? "Edited" : `Edited (${props.editCount})`);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="cursor-pointer text-caption text-muted-foreground/85 transition-colors hover:text-foreground hover:underline underline-offset-2"
            data-message-edited-link={props.latestEditId}
            aria-label={`${label}. Jump to edited message.`}
            onClick={() => props.onScrollToMessage(props.latestEditId)}
          />
        }
      >
        {label}
      </TooltipTrigger>
      <TooltipPopup side="top">Jump to edited message</TooltipPopup>
    </Tooltip>
  );
}

/** Subtle clickable text underneath an edited follow-up message to jump back to the original. */
export function EditedMessageOriginalLink(props: {
  readonly originalId: MessageId;
  readonly originalExcerpt: string;
  readonly onScrollToMessage: (messageId: MessageId) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="cursor-pointer text-caption text-muted-foreground/85 transition-colors hover:text-foreground hover:underline underline-offset-2"
            data-edited-message-original-link={props.originalId}
            aria-label="Jump to original message"
            onClick={() => props.onScrollToMessage(props.originalId)}
          />
        }
      >
        View original
      </TooltipTrigger>
      <TooltipPopup side="top">
        {props.originalExcerpt
          ? `Jump to original: “${props.originalExcerpt}”`
          : "Jump to original message"}
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * In-place editor opened from a user message bubble. Submitting sends a new
 * linked follow-up message rather than rewinding the conversation.
 */
export function InlineUserMessageEditor(props: {
  readonly initialText: string;
  readonly onCancel: () => void;
  readonly onSubmit: (editedText: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(props.initialText);
  const [submitting, setSubmitting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 64), 320)}px`;
  }, [draft]);

  const trimmedDraft = draft.trim();
  const unchanged = trimmedDraft === props.initialText.trim();
  const canSubmit = !submitting && trimmedDraft.length > 0 && !unchanged;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const ok = await props.onSubmit(trimmedDraft);
      if (ok) {
        props.onCancel();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (!submitting) props.onCancel();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <div
      className="flex w-[min(42rem,80%)] flex-col gap-2 rounded-[14px] rounded-tr-[5px] border border-[var(--gold-line)] bg-[var(--gold-tint)] p-3"
      data-message-inline-editor="true"
    >
      <textarea
        ref={textareaRef}
        value={draft}
        disabled={submitting}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        rows={2}
        aria-label="Edit message text"
        className="w-full resize-none rounded-lg border border-border/60 bg-background/80 px-2.5 py-2 text-base leading-relaxed text-foreground outline-none focus:border-ring/70 sm:text-sm"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-caption text-muted-foreground">⌘↵ to send</span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={submitting}
            onClick={props.onCancel}
          >
            Cancel
          </Button>
          <Button type="button" size="xs" disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {submitting ? <LoaderCircleIcon className="size-3 animate-spin" aria-hidden /> : null}
            {submitting ? "Sending…" : "Send"}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Right-aligned collapsed pill for a follow-up edited message, matching
 * automatic message chips so the raw agent prompt stays hidden until clicked.
 */
export function EditedMessageChipRow(props: {
  readonly messageId: MessageId;
  readonly isHighlighted: boolean;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly renderEditedBody: ReactNode;
  readonly collapsedMeta: ReactNode;
  readonly expandedFooter: ReactNode;
  readonly deliveryNotice: ReactNode;
}) {
  return (
    <div className="group flex flex-col items-end gap-1" data-edited-message-row={props.messageId}>
      <button
        type="button"
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full border border-border bg-accent/70 px-2.5 py-1 text-xs font-medium text-foreground/80 transition-[background-color,box-shadow] hover:bg-accent",
          !props.expanded &&
            props.isHighlighted &&
            "ring-2 ring-ring/70 ring-offset-1 ring-offset-background",
        )}
        aria-expanded={props.expanded}
        data-edited-message-chip="true"
        onClick={props.onToggleExpanded}
      >
        <span>Edited message</span>
        <ReplyIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </button>

      {props.expanded ? (
        <>
          <div
            className={cn(
              "relative max-w-[80%] rounded-[14px] rounded-tr-[5px] bg-accent px-3.5 py-2.5 transition-shadow",
              props.isHighlighted && "ring-2 ring-ring/70 ring-offset-1 ring-offset-background",
            )}
            data-edited-message-expanded="true"
          >
            {props.renderEditedBody}
          </div>
          {props.expandedFooter}
        </>
      ) : (
        props.collapsedMeta
      )}

      {props.deliveryNotice}
    </div>
  );
}
