import {
  VIBE_MAX_ITEM_ATTACHMENTS,
  type EnvironmentId,
  type UploadChatImageAttachment,
} from "@t3tools/contracts";
import { XIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type RefObject,
} from "react";

import { useLatestRef } from "../../hooks/useLatestRef";
import { extractTransferImages, readClipboardFiles } from "../../lib/clipboardFiles";
import { cn } from "../../lib/utils";
import { readImageFilesToDraftUploads } from "./vibeTags";

export interface VibeSteerDraftAttachment {
  readonly id: string;
  readonly previewUrl: string;
  readonly isObjectUrl: boolean;
  readonly upload: UploadChatImageAttachment;
}

export interface VibeSteerAttachmentsController {
  readonly attachments: ReadonlyArray<VibeSteerDraftAttachment>;
  readonly attachmentsRef: RefObject<ReadonlyArray<VibeSteerDraftAttachment>>;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly isDragOver: boolean;
  readonly statusAnnouncement: string;
  readonly addFiles: (
    files: ReadonlyArray<File>,
    source?: "paste" | "drop" | "pick",
  ) => Promise<void>;
  readonly removeAttachment: (id: string) => void;
  readonly clearAttachments: () => void;
  readonly openFilePicker: () => void;
  readonly handleFileInputChange: (event: ReactChangeEvent<HTMLInputElement>) => void;
  readonly handlePaste: (event: ReactClipboardEvent<HTMLElement>) => void;
  readonly handleDragOver: (event: ReactDragEvent<HTMLElement>) => void;
  readonly handleDragLeave: (event: ReactDragEvent<HTMLElement>) => void;
  readonly handleDrop: (event: ReactDragEvent<HTMLElement>) => void;
}

function createAttachmentPreviewUrl(
  file: File,
  fallbackDataUrl: string,
): { readonly previewUrl: string; readonly isObjectUrl: boolean } {
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      return { previewUrl: URL.createObjectURL(file), isObjectUrl: true };
    } catch {
      // Fall back to the data URL when object URL creation is unavailable.
    }
  }
  return { previewUrl: fallbackDataUrl, isObjectUrl: false };
}

function revokeAttachmentPreviewUrl(attachment: VibeSteerDraftAttachment): void {
  if (
    attachment.isObjectUrl &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    URL.revokeObjectURL(attachment.previewUrl);
  }
}

/**
 * Shared image attachment state for Vibe steer composers (board-level and item-level).
 * Handles clipboard image paste, drag-and-drop, file picking, max-count validation,
 * and deterministic object URL revocation on removal, reset, or unmount.
 */
export function useVibeSteerAttachments({
  maxAttachments = VIBE_MAX_ITEM_ATTACHMENTS,
  disabled = false,
  environmentId,
  limitMessage,
  onError,
  onClearError,
}: {
  readonly maxAttachments?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly limitMessage?: string | undefined;
  readonly onError: (message: string) => void;
  readonly onClearError?: (() => void) | undefined;
}): VibeSteerAttachmentsController {
  const [attachments, setAttachments] = useState<ReadonlyArray<VibeSteerDraftAttachment>>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");

  const attachmentsRef = useRef<ReadonlyArray<VibeSteerDraftAttachment>>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const nextIdRef = useRef(0);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);

  const maxAttachmentsRef = useLatestRef(maxAttachments);
  const disabledRef = useLatestRef(disabled);
  const environmentIdRef = useLatestRef(environmentId);
  const limitMessageRef = useLatestRef(limitMessage);
  const onErrorRef = useLatestRef(onError);
  const onClearErrorRef = useLatestRef(onClearError);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      for (const entry of attachmentsRef.current) {
        revokeAttachmentPreviewUrl(entry);
      }
      attachmentsRef.current = [];
    };
  }, []);

  const clearAttachments = useCallback(() => {
    generationRef.current += 1;
    for (const entry of attachmentsRef.current) {
      revokeAttachmentPreviewUrl(entry);
    }
    attachmentsRef.current = [];
    setAttachments([]);
    setIsDragOver(false);
    setStatusAnnouncement("");
  }, []);

  const removeAttachment = useCallback((id: string) => {
    if (disabledRef.current) return;
    const current = attachmentsRef.current;
    const removed = current.find((entry) => entry.id === id);
    if (!removed) return;
    revokeAttachmentPreviewUrl(removed);
    const next = current.filter((entry) => entry.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
    setStatusAnnouncement(
      `Removed ${removed.upload.name} (${next.length} of ${maxAttachmentsRef.current} attached)`,
    );
    onClearErrorRef.current?.();
  }, []);

  const addFiles = useCallback(
    async (files: ReadonlyArray<File>, source: "paste" | "drop" | "pick" = "pick") => {
      if (files.length === 0 || disabledRef.current) return;
      const generation = generationRef.current;
      const limit = Math.max(0, maxAttachmentsRef.current);
      const resolvedLimitMessage =
        limitMessageRef.current ?? `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments allowed.`;
      const initialRemaining = Math.max(0, limit - attachmentsRef.current.length);
      if (initialRemaining === 0) {
        onErrorRef.current(resolvedLimitMessage);
        return;
      }

      let entries: ReadonlyArray<{
        readonly upload: UploadChatImageAttachment;
        readonly file: File;
      }>;
      let rejectedReason: string | null;
      try {
        const result = await readImageFilesToDraftUploads(files, initialRemaining, {
          environmentId: environmentIdRef.current,
          limitMessage: resolvedLimitMessage,
        });
        entries = result.entries;
        rejectedReason = result.rejectedReason;
      } catch (caught) {
        if (mountedRef.current && generationRef.current === generation) {
          onErrorRef.current(
            caught instanceof Error && caught.message.trim().length > 0
              ? caught.message
              : "Could not read image file.",
          );
        }
        return;
      }

      if (!mountedRef.current || generationRef.current !== generation || disabledRef.current) {
        return;
      }

      const current = attachmentsRef.current;
      const available = Math.max(0, Math.max(0, maxAttachmentsRef.current) - current.length);
      const accepted = entries.slice(0, available);
      const overflowed = entries.length > available;

      if (accepted.length > 0) {
        const staged: Array<VibeSteerDraftAttachment> = accepted.map(({ file, upload }) => {
          const preview = createAttachmentPreviewUrl(file, upload.dataUrl);
          return {
            id: `vibe-steer-attachment-${(nextIdRef.current += 1)}`,
            previewUrl: preview.previewUrl,
            isObjectUrl: preview.isObjectUrl,
            upload,
          };
        });
        const next = [...current, ...staged];
        attachmentsRef.current = next;
        setAttachments(next);
        const verb = source === "paste" ? "Pasted" : "Attached";
        const summary =
          staged.length === 1
            ? `${verb} ${staged[0]!.upload.name}`
            : `${verb} ${staged.length} images`;
        setStatusAnnouncement(
          `${summary} (${next.length} of ${maxAttachmentsRef.current} attached)`,
        );
      }

      if (rejectedReason) {
        onErrorRef.current(rejectedReason);
      } else if (overflowed) {
        onErrorRef.current(resolvedLimitMessage);
      } else if (accepted.length > 0) {
        onClearErrorRef.current?.();
      }
    },
    [],
  );

  const openFilePicker = useCallback(() => {
    if (disabledRef.current) return;
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(
    (event: ReactChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      if (files.length > 0) {
        void addFiles(files, "pick");
      }
    },
    [addFiles],
  );

  const handlePaste = useCallback(
    (event: ReactClipboardEvent<HTMLElement>) => {
      if (event.defaultPrevented) return;
      const files = extractTransferImages(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (disabledRef.current) return;
      void addFiles(files, "paste");
    },
    [addFiles],
  );

  const handleDragOver = useCallback((event: ReactDragEvent<HTMLElement>) => {
    if (disabledRef.current) return;
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((event: ReactDragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      setIsDragOver(false);
      if (event.defaultPrevented) return;
      const files = readClipboardFiles(event.dataTransfer);
      if (files.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (disabledRef.current) return;
      void addFiles(files, "drop");
    },
    [addFiles],
  );

  return {
    attachments,
    attachmentsRef,
    fileInputRef,
    isDragOver,
    statusAnnouncement,
    addFiles,
    removeAttachment,
    clearAttachments,
    openFilePicker,
    handleFileInputChange,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}

export function VibeSteerAttachmentStrip({
  attachments,
  maxAttachments,
  disabled = false,
  compact = false,
  onRemove,
  className,
}: {
  readonly attachments: ReadonlyArray<VibeSteerDraftAttachment>;
  readonly maxAttachments: number;
  readonly disabled?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly onRemove: (id: string) => void;
  readonly className?: string | undefined;
}) {
  if (attachments.length === 0) return null;

  return (
    <div
      data-slot="vibe-steer-attachments"
      aria-label={`Attached images (${attachments.length} of ${maxAttachments})`}
      className={cn(
        "flex w-full min-w-0 items-center gap-1.5 overflow-x-auto",
        // Cards sit in a scrolling list, so the compact strip leaves out `touch-pan-x` and
        // `overscroll-y-none`: either one stops a vertical swipe that starts here from scrolling it.
        compact
          ? "flex-nowrap overflow-y-hidden overscroll-x-contain py-0.5"
          : "border-b border-border/60 bg-muted/25 px-2 py-1.5 sm:max-h-24 sm:flex-wrap sm:overflow-y-auto",
        className,
      )}
    >
      {attachments.map(({ id, previewUrl, upload }) => (
        <div
          key={id}
          data-slot="vibe-steer-attachment-chip"
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/80 bg-background/90 py-0.5 pr-1 pl-0.5 text-xs shadow-2xs",
            compact ? "max-w-36" : "max-w-44",
          )}
        >
          <img
            src={previewUrl}
            alt={upload.name}
            className={cn(
              "shrink-0 rounded-[4px] border border-border/60 bg-muted object-cover",
              compact ? "size-5" : "size-6",
            )}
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
            onClick={(event) => {
              event.stopPropagation();
              onRemove(id);
            }}
            className="relative inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9 hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          >
            <XIcon className="size-3" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
