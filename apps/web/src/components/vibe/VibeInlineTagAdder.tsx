import { VIBE_TAG_MAX_LENGTH } from "@t3tools/contracts";
import { PlusIcon, XIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";

import { useLatestRef } from "../../hooks/useLatestRef";
import { cn } from "../../lib/utils";

/**
 * Keeps a focused tag input scrolled into view when Safari resizes the
 * surrounding scroll viewport after presenting the on-screen keyboard.
 */
function observeFocusedTagInputVisibility(input: HTMLInputElement | null) {
  const scrollArea = input?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (!input || !scrollArea || typeof ResizeObserver === "undefined") return;

  const observer = new ResizeObserver(() => {
    if (input.ownerDocument.activeElement !== input) return;
    const { top, bottom, height } = scrollArea.getBoundingClientRect();
    const field = input.getBoundingClientRect();
    const inset = Math.min(16, Math.max(0, (height - field.height) / 2));
    if (field.bottom > bottom - inset) {
      scrollArea.scrollTop += field.bottom - bottom + inset;
    } else if (field.top < top + inset) {
      scrollArea.scrollTop += field.top - top - inset;
    }
  });
  observer.observe(scrollArea);
  return () => observer.disconnect();
}

export interface VibeInlineTagAdderProps {
  /** Called with the raw draft value when the user commits a tag. */
  readonly onAddTag: (raw: string) => void | Promise<void>;
  /** Controls the idle chip typography to match adjacent tag pills. */
  readonly pillSize?: "xs" | "sm";
  /** Accessible label for the active text input. */
  readonly inputAriaLabel: string;
  /** Accessible label for the idle trigger chip (defaults to "Add tag"). */
  readonly triggerAriaLabel?: string;
  /** Placeholder text shown inside the active text input. */
  readonly placeholder?: string;
  /** Changing this key resets the editor back to idle and clears any draft. */
  readonly resetKey?: string;
}

/**
 * Compact pill button (`+ Add tag`) when idle that expands into a full-width
 * inline editor row on activation. Keeping the `<input>` at `text-base` (16px)
 * on touch/mobile prevents iOS Safari focus zoom without bloating the idle tag
 * row or inflating visible chrome to 44px.
 */
export function VibeInlineTagAdder({
  onAddTag,
  pillSize = "xs",
  inputAriaLabel,
  triggerAriaLabel = "Add tag",
  placeholder = "Add tag…",
  resetKey,
}: VibeInlineTagAdderProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const draftRef = useLatestRef(draft);
  const onAddTagRef = useLatestRef(onAddTag);
  const suppressBlurCommitRef = useRef(false);
  const outsidePointerActiveRef = useRef(false);
  const pendingOutsideBlurRef = useRef(false);
  const deferredBlurTimerRef = useRef<number | null>(null);
  const cancelPointerGuardTimerRef = useRef<number | null>(null);

  const clearDeferredBlur = useCallback(() => {
    outsidePointerActiveRef.current = false;
    pendingOutsideBlurRef.current = false;
    if (deferredBlurTimerRef.current !== null) {
      window.clearTimeout(deferredBlurTimerRef.current);
      deferredBlurTimerRef.current = null;
    }
    if (cancelPointerGuardTimerRef.current !== null) {
      window.clearTimeout(cancelPointerGuardTimerRef.current);
      cancelPointerGuardTimerRef.current = null;
    }
  }, []);

  const finalizeDeferredBlur = useCallback(() => {
    deferredBlurTimerRef.current = null;
    const hadPendingBlur = pendingOutsideBlurRef.current;
    pendingOutsideBlurRef.current = false;
    outsidePointerActiveRef.current = false;
    if (!hadPendingBlur || suppressBlurCommitRef.current) return;
    const container = containerRef.current;
    if (container && container.contains(container.ownerDocument.activeElement)) return;
    const trimmed = draftRef.current.trim();
    setDraft("");
    setEditing(false);
    if (trimmed) {
      void onAddTagRef.current(trimmed);
    }
  }, []);

  useEffect(() => {
    clearDeferredBlur();
    suppressBlurCommitRef.current = false;
    setEditing(false);
    setDraft("");
  }, [clearDeferredBlur, resetKey]);

  useEffect(() => {
    if (!editing) {
      clearDeferredBlur();
      return;
    }
    const container = containerRef.current;
    const doc = container?.ownerDocument ?? document;
    const win = doc.defaultView ?? window;

    const scheduleDeferredBlur = () => {
      if (!pendingOutsideBlurRef.current) return;
      if (deferredBlurTimerRef.current !== null) {
        win.clearTimeout(deferredBlurTimerRef.current);
      }
      deferredBlurTimerRef.current = win.setTimeout(finalizeDeferredBlur, 0);
    };

    const handlePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (containerRef.current && !containerRef.current.contains(target)) {
        outsidePointerActiveRef.current = true;
      }
    };

    const handlePointerFinish = () => {
      outsidePointerActiveRef.current = false;
      if (pendingOutsideBlurRef.current) {
        scheduleDeferredBlur();
      }
      if (suppressBlurCommitRef.current) {
        if (cancelPointerGuardTimerRef.current !== null) {
          win.clearTimeout(cancelPointerGuardTimerRef.current);
        }
        cancelPointerGuardTimerRef.current = win.setTimeout(() => {
          cancelPointerGuardTimerRef.current = null;
          suppressBlurCommitRef.current = false;
        }, 0);
      }
    };

    const handleDocumentClick = () => {
      if (pendingOutsideBlurRef.current) {
        scheduleDeferredBlur();
      }
    };

    doc.addEventListener("pointerdown", handlePointerDown, true);
    doc.addEventListener("mousedown", handlePointerDown, true);
    win.addEventListener("pointerup", handlePointerFinish, true);
    win.addEventListener("mouseup", handlePointerFinish, true);
    win.addEventListener("pointercancel", handlePointerFinish, true);
    win.addEventListener("blur", handlePointerFinish);
    doc.addEventListener("click", handleDocumentClick);

    return () => {
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      doc.removeEventListener("mousedown", handlePointerDown, true);
      win.removeEventListener("pointerup", handlePointerFinish, true);
      win.removeEventListener("mouseup", handlePointerFinish, true);
      win.removeEventListener("pointercancel", handlePointerFinish, true);
      win.removeEventListener("blur", handlePointerFinish);
      doc.removeEventListener("click", handleDocumentClick);
      clearDeferredBlur();
    };
  }, [clearDeferredBlur, editing, finalizeDeferredBlur]);

  const attachInputRef = useCallback((node: HTMLInputElement | null) => {
    inputRef.current = node;
    const disconnectObserver = observeFocusedTagInputVisibility(node);
    return () => {
      disconnectObserver?.();
      if (inputRef.current === node) {
        inputRef.current = null;
      }
    };
  }, []);

  function openEditor() {
    clearDeferredBlur();
    suppressBlurCommitRef.current = false;
    flushSync(() => {
      setEditing(true);
    });
    inputRef.current?.focus();
  }

  function closeEditor(options?: { readonly returnFocus?: boolean }) {
    clearDeferredBlur();
    suppressBlurCommitRef.current = true;
    flushSync(() => {
      setDraft("");
      setEditing(false);
    });
    if (options?.returnFocus) {
      triggerRef.current?.focus();
    }
    suppressBlurCommitRef.current = false;
  }

  function commitTag(options: { readonly keepOpen: boolean; readonly returnFocus?: boolean }) {
    const trimmed = draft.trim();
    if (!trimmed) {
      if (!options.keepOpen) {
        closeEditor({ returnFocus: options.returnFocus === true });
      }
      return;
    }

    if (options.keepOpen) {
      setDraft("");
      void onAddTag(trimmed);
      inputRef.current?.focus();
      return;
    }

    clearDeferredBlur();
    suppressBlurCommitRef.current = true;
    flushSync(() => {
      setDraft("");
      setEditing(false);
    });
    void onAddTag(trimmed);
    if (options.returnFocus) {
      triggerRef.current?.focus();
    }
    suppressBlurCommitRef.current = false;
  }

  function handleInputChange(nextValue: string) {
    // Mobile soft keyboards often deliver "," via input/change without a "," keydown event.
    if (nextValue.endsWith(",")) {
      const candidate = nextValue.slice(0, -1).trim();
      setDraft("");
      if (candidate) {
        void onAddTag(candidate);
      }
      return;
    }
    setDraft(nextValue);
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      commitTag({ keepOpen: false, returnFocus: true });
      return;
    }
    if (event.key === ",") {
      event.preventDefault();
      commitTag({ keepOpen: true });
    }
  }

  function handleContainerKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation?.();
      closeEditor({ returnFocus: true });
    }
  }

  function handleContainerBlur(event: FocusEvent<HTMLDivElement>) {
    if (suppressBlurCommitRef.current) return;
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (outsidePointerActiveRef.current) {
      // Defer collapsing until pointerup/click finishes so controls below do not shift mid-click.
      pendingOutsideBlurRef.current = true;
      return;
    }
    const trimmed = draft.trim();
    setDraft("");
    setEditing(false);
    if (trimmed) {
      void onAddTag(trimmed);
    }
  }

  if (!editing) {
    return (
      <button
        ref={triggerRef}
        type="button"
        aria-label={triggerAriaLabel}
        onClick={openEditor}
        className={cn(
          "inline-flex shrink-0 items-center gap-0.5 rounded-full border border-dashed border-muted-foreground/40 bg-background/50 px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:border-primary/60 hover:bg-accent/60 hover:text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
          pillSize === "sm" ? "text-caption/4" : "text-micro/4",
        )}
      >
        <PlusIcon className="size-2.5 shrink-0 opacity-75" aria-hidden="true" />
        <span>Add tag</span>
      </button>
    );
  }

  return (
    <div
      ref={containerRef}
      data-vibe-tag-editor=""
      onBlur={handleContainerBlur}
      onKeyDown={handleContainerKeyDown}
      className="flex w-full basis-full items-center gap-1.5"
    >
      <input
        ref={attachInputRef}
        type="text"
        value={draft}
        maxLength={VIBE_TAG_MAX_LENGTH}
        enterKeyHint="done"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => handleInputChange(event.target.value)}
        onKeyDown={handleInputKeyDown}
        placeholder={placeholder}
        aria-label={inputAriaLabel}
        className="h-8 min-w-0 flex-1 rounded-lg border border-primary/55 bg-background/80 px-2.5 text-base text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30 md:pointer-fine:h-7 md:pointer-fine:text-xs"
      />
      <button
        type="button"
        disabled={draft.trim().length === 0}
        onPointerDown={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => commitTag({ keepOpen: false, returnFocus: true })}
        className="inline-flex h-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-secondary px-2.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-secondary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-45 md:pointer-fine:h-7"
      >
        Add
      </button>
      <button
        type="button"
        aria-label="Cancel adding tag"
        onPointerDown={(event) => {
          event.preventDefault();
          suppressBlurCommitRef.current = true;
        }}
        onMouseDown={(event) => {
          event.preventDefault();
          suppressBlurCommitRef.current = true;
        }}
        onPointerCancel={() => {
          suppressBlurCommitRef.current = false;
        }}
        onClick={() => closeEditor({ returnFocus: true })}
        className="grid size-8 shrink-0 place-items-center rounded-lg border border-transparent text-muted-foreground transition-colors hover:border-border/70 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 md:pointer-fine:size-7"
      >
        <XIcon className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
