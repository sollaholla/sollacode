import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLatestRef } from "~/hooks/useLatestRef";
import {
  canDropComposerFiles,
  fileFromComposerImageDrop,
  readComposerImageDrop,
} from "~/lib/composerImageDrop";
import { convertHeicImageFile, isHeicImageFile, isSupportedImageFile } from "~/lib/heicImage";
import { randomUUID } from "~/lib/utils";
import {
  type ComposerTrigger,
  classifyComposerFileIntake,
  collapseExpandedComposerCursor,
} from "../../../composer-logic";
import {
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type DraftId,
  type PersistedComposerImageAttachment,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../../composerDraftStore";
import {
  discardComposerTransfer,
  hasPersistedComposerTransfer,
  hasTransferableComposerContent,
  persistComposerTransfer,
  planComposerPaste,
  readClipboardFiles,
  readComposerTransferFromClipboard,
  resolveComposerTransferFromClipboard,
  stageComposerTransfer,
  writeComposerTransferToClipboard,
} from "../../../composerTransferClipboard";
import { resolveOsFilePath } from "../../../lib/terminalFileDrop";
import { type PromptStashEntry, usePromptStashStore } from "../../../promptStashStore";
import { readFileAsDataUrl } from "../../ChatView.logic";
import type {
  ComposerPromptEditorHandle,
  ComposerPromptPasteEvent,
} from "../../ComposerPromptEditor";
import { toastManager } from "../../ui/toast";
import type { ActiveComposerTextTarget } from "../composerInputTarget";
import {
  dataTransferHasComposerMention,
  makeComposerMentionDragHandlers,
} from "../composerMentionDrag";
import { type PendingImageDrop, TEXT_ONLY_REQUEST_NOTICE } from "./composerTypes";

export interface UseComposerAttachmentsAndTransferParams {
  composerDraftTarget: ScopedThreadRef | DraftId;
  environmentId: EnvironmentId;
  draftKey: string;
  activeThreadId: ThreadId | null;
  composerImages: ComposerImageAttachment[];
  composerImagesRef: React.RefObject<ComposerImageAttachment[]>;
  promptRef: React.RefObject<string>;
  composerEditorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  expandMobileComposerRef: React.RefObject<() => void>;
  isComposerCollapsedMobile: boolean;
  hasPendingComposerCard: boolean;
  isManualComposerLocked: boolean;
  canReferenceLocalFiles: boolean;
  setComposerDraftPrompt: (threadRef: ScopedThreadRef | DraftId, prompt: string) => void;
  addComposerDraftImage: (
    threadRef: ScopedThreadRef | DraftId,
    image: ComposerImageAttachment,
  ) => void;
  addComposerDraftImages: (
    threadRef: ScopedThreadRef | DraftId,
    images: ComposerImageAttachment[],
  ) => void;
  removeComposerDraftImage: (threadRef: ScopedThreadRef | DraftId, imageId: string) => void;
  clearComposerDraftPersistedAttachments: (threadRef: ScopedThreadRef | DraftId) => void;
  clearComposerDraftPromptAndImages: (threadRef: ScopedThreadRef | DraftId) => void;
  syncComposerDraftPersistedAttachments: (
    threadRef: ScopedThreadRef | DraftId,
    attachments: PersistedComposerImageAttachment[],
  ) => void;
  getComposerDraft: (target: ScopedThreadRef | DraftId) => ComposerThreadDraftState | null;
  setComposerCursor: React.Dispatch<React.SetStateAction<number>>;
  setComposerTrigger: React.Dispatch<React.SetStateAction<ComposerTrigger | null>>;
  syncEditorTextPresence: (nextPrompt: string) => void;
  resolveTextTarget: () => ActiveComposerTextTarget;
  applyPromptReplacement: (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: { expectedText?: string; focusEditorAfterReplace?: boolean },
  ) => boolean;
  insertComposerTextAtEnd: (text: string, options?: { ensureLeadingBoundary?: boolean }) => boolean;
  scheduleComposerFocus: () => void;
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
}

export interface UseComposerAttachmentsAndTransferResult {
  currentImageDrops: Array<[string, PendingImageDrop]>;
  hasPendingImageDrops: boolean;
  hasPendingImageDropsForDraft: () => boolean;
  isDragOverComposer: boolean;
  isCuttingComposerContents: boolean;
  stashQueue: ReadonlyArray<PromptStashEntry>;
  restoreStashEntry: (entry: PromptStashEntry) => void;
  deleteStashEntry: (entry: PromptStashEntry) => void;
  addComposerFiles: (files: readonly File[], droppedImageId?: string) => void;
  removePendingImageDrop: (id: string) => void;
  removeComposerImage: (imageId: string) => void;
  cutComposerContents: () => Promise<void>;
  onComposerPaste: (
    event: ComposerPromptPasteEvent,
    options?: { readonly fallbackToPlainTextAtEnd?: boolean },
  ) => boolean;
  onComposerDragEnter: (event: React.DragEvent<HTMLDivElement>) => void;
  onComposerDragOver: (event: React.DragEvent<HTMLDivElement>) => void;
  onComposerDragLeave: (event: React.DragEvent<HTMLDivElement>) => void;
  onComposerDrop: (event: React.DragEvent<HTMLDivElement>) => void;
  composerMentionDragHandlers: ReturnType<typeof makeComposerMentionDragHandlers>;
  onComposerMentionDragLeaveCapture: (event: React.DragEvent<HTMLDivElement>) => void;
  resetDragState: () => void;
}

export function useComposerAttachmentsAndTransfer(
  params: UseComposerAttachmentsAndTransferParams,
): UseComposerAttachmentsAndTransferResult {
  const {
    composerDraftTarget,
    environmentId,
    draftKey,
    activeThreadId,
    composerImages,
    composerImagesRef,
    promptRef,
    composerEditorRef,
    expandMobileComposerRef,
    isComposerCollapsedMobile,
    hasPendingComposerCard,
    isManualComposerLocked,
    canReferenceLocalFiles,
    setComposerDraftPrompt,
    addComposerDraftImage,
    addComposerDraftImages,
    removeComposerDraftImage,
    clearComposerDraftPersistedAttachments,
    clearComposerDraftPromptAndImages,
    syncComposerDraftPersistedAttachments,
    getComposerDraft,
    setComposerCursor,
    setComposerTrigger,
    syncEditorTextPresence,
    resolveTextTarget,
    applyPromptReplacement,
    insertComposerTextAtEnd,
    scheduleComposerFocus,
    setThreadError,
  } = params;

  const pendingImageDropsRef = useRef(new Map<string, PendingImageDrop>());
  const currentDraftKeyRef = useLatestRef(draftKey);
  const isMountedRef = useRef(true);
  const [pendingImageDrops, setPendingImageDrops] = useState<ReadonlyMap<string, PendingImageDrop>>(
    () => new Map(),
  );
  const currentImageDrops = [...pendingImageDrops].filter(([, drop]) => drop.draftKey === draftKey);
  const hasPendingImageDrops = currentImageDrops.length > 0;
  useEffect(() => {
    isMountedRef.current = true;
    const drops = pendingImageDropsRef.current;
    return () => {
      isMountedRef.current = false;
      for (const drop of drops.values()) drop.controller.abort();
      drops.clear();
    };
  }, []);

  const [isDragOverComposer, setIsDragOverComposer] = useState(false);
  const [isCuttingComposerContents, setIsCuttingComposerContents] = useState(false);
  const isCuttingComposerContentsRef = useRef(false);
  const dragDepthRef = useRef(0);

  const resetDragState = useCallback(() => {
    dragDepthRef.current = 0;
    setIsDragOverComposer(false);
  }, []);

  useEffect(() => {
    if (isManualComposerLocked) {
      resetDragState();
    }
  }, [isManualComposerLocked, resetDragState]);

  const hasPendingImageDropsForDraft = useCallback(
    () => [...pendingImageDropsRef.current.values()].some((drop) => drop.draftKey === draftKey),
    [draftKey],
  );

  const persistDraftImagesForTarget = useCallback(
    async (
      target: ScopedThreadRef | DraftId,
      images: ReadonlyArray<ComposerImageAttachment>,
      isCancelled?: () => boolean,
    ) => {
      if (images.length === 0) {
        if (!isCancelled?.()) {
          clearComposerDraftPersistedAttachments(target);
        }
        return;
      }
      const getPersistedAttachmentsForThread = () =>
        getComposerDraft(target)?.persistedAttachments ?? [];
      try {
        const currentPersistedAttachments = getPersistedAttachmentsForThread();
        const existingPersistedById = new Map(
          currentPersistedAttachments.map((attachment) => [attachment.id, attachment]),
        );
        const stagedAttachmentById = new Map<string, PersistedComposerImageAttachment>();
        await Promise.all(
          images.map(async (image) => {
            try {
              const dataUrl = await readFileAsDataUrl(image.file);
              stagedAttachmentById.set(image.id, {
                id: image.id,
                type: image.type,
                ...(image.type === "audio" ? { durationMs: image.durationMs } : {}),
                name: image.name,
                mimeType: image.mimeType,
                sizeBytes: image.sizeBytes,
                dataUrl,
              });
            } catch {
              const existingPersisted = existingPersistedById.get(image.id);
              if (existingPersisted) {
                stagedAttachmentById.set(image.id, existingPersisted);
              }
            }
          }),
        );
        const serialized = Array.from(stagedAttachmentById.values());
        if (isCancelled?.()) return;
        syncComposerDraftPersistedAttachments(target, serialized);
      } catch {
        const currentImageIds = new Set(images.map((image) => image.id));
        const fallbackPersistedAttachments = getPersistedAttachmentsForThread();
        const fallbackAttachments = fallbackPersistedAttachments.filter((attachment) =>
          currentImageIds.has(attachment.id),
        );
        if (isCancelled?.()) return;
        syncComposerDraftPersistedAttachments(target, fallbackAttachments);
      }
    },
    [
      clearComposerDraftPersistedAttachments,
      getComposerDraft,
      syncComposerDraftPersistedAttachments,
    ],
  );

  // ------------------------------------------------------------------
  // Image persist effect
  // ------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    void persistDraftImagesForTarget(composerDraftTarget, composerImages, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [composerDraftTarget, composerImages, persistDraftImagesForTarget]);

  const addComposerImage = useCallback(
    (image: ComposerImageAttachment) => {
      addComposerDraftImage(composerDraftTarget, image);
    },
    [composerDraftTarget, addComposerDraftImage],
  );

  const addComposerImagesToDraft = useCallback(
    (images: ComposerImageAttachment[]) => {
      addComposerDraftImages(composerDraftTarget, images);
    },
    [composerDraftTarget, addComposerDraftImages],
  );

  const removeComposerImageFromDraft = useCallback(
    (imageId: string) => {
      removeComposerDraftImage(composerDraftTarget, imageId);
    },
    [composerDraftTarget, removeComposerDraftImage],
  );

  // ------------------------------------------------------------------
  // Recover drafts saved before prompt stashing was removed.
  // ------------------------------------------------------------------
  const stashQueue = usePromptStashStore((state) => state.entries);
  const takeStashEntry = usePromptStashStore((state) => state.takeEntry);

  const restoreStashEntry = useCallback(
    (entry: PromptStashEntry) => {
      if (isManualComposerLocked) return;
      const target = resolveTextTarget();
      if (target.kind !== "draft") return;

      // Remove first so a double activation can't restore twice.
      const { entry: taken, durable } = takeStashEntry(entry.id);
      if (!taken) return;
      if (!durable) {
        toastManager.add({
          type: "warning",
          title: "Restored prompt may reappear in the stash",
          description:
            "Browser storage rejected the update, so this entry could still be there after a reload.",
          data: { hideCopyButton: true },
        });
      }
      const currentPrompt = target.currentText;
      // An image-only stash must not append blank lines to whatever is
      // already in the composer.
      const nextPrompt =
        entry.prompt.length === 0
          ? currentPrompt
          : currentPrompt.trim().length
            ? `${currentPrompt.replace(/\s+$/, "")}\n\n${entry.prompt}`
            : entry.prompt;
      const promptChanged = nextPrompt !== currentPrompt;
      if (promptChanged) {
        const nextExpandedCursor = nextPrompt.length;
        const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextExpandedCursor);
        promptRef.current = nextPrompt;
        setComposerDraftPrompt(composerDraftTarget, nextPrompt);
        setComposerCursor(nextCursor);
        setComposerTrigger(null);
      }

      let unrestoredImageNames: string[] = [];
      if (entry.attachments.length > 0) {
        const existingIds = new Set(composerImagesRef.current.map((image) => image.id));
        // The draft store also dedupes by mimeType+sizeBytes+name, so filter
        // on the same key here. Counting a duplicate against capacity would
        // burn a slot the store then refuses to fill, pushing a genuinely
        // unique image into the overflow list for nothing.
        const existingDedupKeys = new Set(
          composerImagesRef.current.map(
            (image) => `${image.mimeType}\0${image.sizeBytes}\0${image.name}`,
          ),
        );
        const capacity = Math.max(
          0,
          PROVIDER_SEND_TURN_MAX_ATTACHMENTS - composerImagesRef.current.length,
        );
        const pending = entry.attachments.filter(
          (attachment) =>
            !existingIds.has(attachment.id) &&
            !existingDedupKeys.has(
              `${attachment.mimeType}\0${attachment.sizeBytes}\0${attachment.name}`,
            ),
        );
        // Anything past the attachment limit cannot be restored. The entry is
        // already out of the queue, so report the overflow by name instead of
        // discarding it silently.
        unrestoredImageNames = pending.slice(capacity).map((attachment) => attachment.name);
        const restoredImages = hydrateImagesFromPersisted(pending.slice(0, capacity));
        if (restoredImages.length > 0) {
          addComposerDraftImages(composerDraftTarget, restoredImages);
        }
      }

      // Deliberately no model/provider restore: the stash exists to carry a
      // prompt across threads and providers, so whatever the composer has
      // selected right now stays selected.

      // Each cause gets its own sentence so "too large" is never blamed for a
      // file that actually failed to decode, or for one the composer simply
      // had no room to take back.
      const missingImageReasons: string[] = [];
      if (entry.droppedImageNames.length > 0) {
        missingImageReasons.push(
          `${entry.droppedImageNames.join(", ")} exceeded the stash size limit when this prompt was saved.`,
        );
      }
      if (entry.unreadableImageNames && entry.unreadableImageNames.length > 0) {
        missingImageReasons.push(
          `${entry.unreadableImageNames.join(", ")} could not be read when this prompt was saved.`,
        );
      }
      if (unrestoredImageNames.length > 0) {
        missingImageReasons.push(
          `${unrestoredImageNames.join(", ")} could not be restored: the composer is at its ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}-image limit.`,
        );
      }
      if (missingImageReasons.length > 0) {
        toastManager.add({
          type: "warning",
          title: "Some images were not restored",
          description: missingImageReasons.join(" "),
        });
      }

      // Only yank the caret to the end when text was actually inserted;
      // restoring images alone should leave the user where they were typing.
      if (promptChanged) {
        if (isComposerCollapsedMobile) {
          expandMobileComposerRef.current();
        } else {
          window.requestAnimationFrame(() => {
            composerEditorRef.current?.focusAtEnd();
          });
        }
      }
    },
    [
      addComposerDraftImages,
      composerDraftTarget,
      composerEditorRef,
      composerImagesRef,
      expandMobileComposerRef,
      isComposerCollapsedMobile,
      isManualComposerLocked,
      promptRef,
      resolveTextTarget,
      setComposerCursor,
      setComposerDraftPrompt,
      setComposerTrigger,
      takeStashEntry,
    ],
  );

  const deleteStashEntry = useCallback(
    (entry: PromptStashEntry) => {
      if (isManualComposerLocked) return;
      const { durable } = takeStashEntry(entry.id);
      if (!durable) {
        toastManager.add({
          type: "warning",
          title: "Stash entry may come back",
          description:
            "Browser storage rejected the delete, so this prompt could reappear after a reload.",
          data: { hideCopyButton: true },
        });
      }
    },
    [isManualComposerLocked, takeStashEntry],
  );

  // ------------------------------------------------------------------
  // Callbacks: file intake
  // ------------------------------------------------------------------
  const composerImageSlotsUsed = () =>
    (useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.images.length ?? 0) +
    [...pendingImageDropsRef.current.values()].filter((drop) => drop.draftKey === draftKey).length;

  const addComposerFiles = (files: readonly File[], droppedImageId?: string) => {
    if (files.length === 0 || isManualComposerLocked) return;
    if (hasPendingComposerCard) {
      toastManager.add({
        type: "warning",
        title: TEXT_ONLY_REQUEST_NOTICE,
      });
      return;
    }
    const intake = classifyComposerFileIntake(files, {
      resolvePath: canReferenceLocalFiles
        ? (file) => resolveOsFilePath(file, window.desktopBridge?.getPathForFile)
        : () => null,
      imageSlotsUsed: composerImageSlotsUsed(),
      maxImages: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
    });
    let error = intake.error;
    const directFiles: Array<{ readonly file: File; readonly index: number }> = [];
    const heicFiles: Array<{ readonly file: File; readonly index: number }> = [];
    intake.imageFiles.forEach((file, index) => {
      if (isHeicImageFile(file)) {
        heicFiles.push({ file, index });
      } else {
        directFiles.push({ file, index });
      }
    });

    const nextImages: ComposerImageAttachment[] = directFiles.map(({ file, index }) => ({
      type: "image",
      id: index === 0 && droppedImageId ? droppedImageId : randomUUID(),
      name: file.name || "image",
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: URL.createObjectURL(file),
      file,
    }));
    if (nextImages.length === 1 && nextImages[0]) {
      addComposerImage(nextImages[0]);
    } else if (nextImages.length > 1) {
      addComposerImagesToDraft(nextImages);
    }

    if (heicFiles.length > 0) {
      const dropDraftKey = draftKey;
      const dropTarget = composerDraftTarget;
      const dropThreadId = activeThreadId;
      const dropEnvironmentId = environmentId;
      const persistIfSwitchedAway = () => {
        if (currentDraftKeyRef.current !== dropDraftKey) {
          const updatedImages = getComposerDraft(dropTarget)?.images ?? [];
          void persistDraftImagesForTarget(dropTarget, updatedImages);
        }
      };

      const stagedHeic = heicFiles.map(({ file, index }) => {
        const id = index === 0 && droppedImageId ? droppedImageId : randomUUID();
        const controller = new AbortController();
        pendingImageDropsRef.current.set(id, {
          draftKey: dropDraftKey,
          name: file.name || "image.heic",
          previewUrl: undefined,
          controller,
        });
        return { id, file, controller };
      });
      setPendingImageDrops(new Map(pendingImageDropsRef.current));

      for (const { id, file, controller } of stagedHeic) {
        void convertHeicImageFile(file, {
          environmentId: dropEnvironmentId,
          signal: controller.signal,
        }).then((result) => {
          if (controller.signal.aborted) return;
          removePendingImageDrop(id);
          if (result.ok) {
            const convertedFile = result.file;
            const attachment: ComposerImageAttachment = {
              type: "image",
              id,
              name: convertedFile.name || "image.jpg",
              mimeType: convertedFile.type || "image/jpeg",
              sizeBytes: convertedFile.size,
              previewUrl: URL.createObjectURL(convertedFile),
              file: convertedFile,
            };
            addComposerDraftImage(dropTarget, attachment);
            persistIfSwitchedAway();
            return;
          }
          if (result.reason === "aborted") return;
          const displayName = file.name || "image";
          const detail =
            result.reason === "input-too-large"
              ? "exceeds the 25 MiB limit"
              : result.reason === "too-large"
                ? "could not be compressed below 2 MiB"
                : "could not be read or decoded";
          const failureMessage = `Image '${displayName}' ${detail}.`;
          toastManager.add({
            type: "error",
            title: "Could not attach image",
            description: failureMessage,
            data: { hideCopyButton: true },
          });
          if (currentDraftKeyRef.current === dropDraftKey) {
            setThreadError(dropThreadId, failureMessage);
          }
        });
      }
    }
    if (intake.referencedPaths.length > 0) {
      // Trailing space matters: a file link is chipped once a boundary closes
      // it, and every other insertion site writes `link + " "` for the same
      // reason.
      const inserted = insertComposerTextAtEnd(
        intake.referencedPaths.map((path) => `${serializeComposerFileLink(path)} `).join(""),
        { ensureLeadingBoundary: true },
      );
      if (!inserted) {
        error = "The composer is busy; drop the file again once it is ready.";
      }
    }
    if (error !== null) {
      toastManager.add({
        type: "error",
        title: "Could not add file",
        description: error,
        data: { hideCopyButton: true },
      });
    }
    setThreadError(activeThreadId, error);
  };

  const removePendingImageDrop = (id: string) => {
    const drop = pendingImageDropsRef.current.get(id);
    drop?.controller.abort();
    pendingImageDropsRef.current.delete(id);
    setPendingImageDrops(new Map(pendingImageDropsRef.current));
  };

  const removeComposerImage = (imageId: string) => {
    if (isManualComposerLocked) return;
    removeComposerImageFromDraft(imageId);
  };

  const cutComposerContents = async () => {
    if (isManualComposerLocked || isCuttingComposerContentsRef.current) return;
    const cutDraftKey = draftKey;
    const cutTarget = composerDraftTarget;
    const cutPrompt = composerEditorRef.current?.readSnapshot().value ?? promptRef.current;
    const cutImages = composerImagesRef.current.filter((image) => image.type === "image");
    if (!hasTransferableComposerContent(cutPrompt, cutImages.length)) return;

    const cutFiles = cutImages.map((image) =>
      image.file.type.length > 0 || image.mimeType.length === 0
        ? image.file
        : new File([image.file], image.file.name || image.name, {
            type: image.mimeType,
            lastModified: image.file.lastModified,
          }),
    );
    const transfer = stageComposerTransfer(cutPrompt, cutFiles);
    // The clipboard write starts before anything is awaited, while the tap is
    // still being handled; browsers refuse a later one. Saving the images runs
    // alongside, and the draft is cleared only once both have succeeded.
    const copying = writeComposerTransferToClipboard(transfer, cutFiles);
    const persisting = cutFiles.length > 0 ? persistComposerTransfer(transfer) : true;
    isCuttingComposerContentsRef.current = true;
    setIsCuttingComposerContents(true);
    try {
      const [copied, persisted] = await Promise.all([copying, persisting]);
      if (!persisted) {
        discardComposerTransfer(transfer.token);
        if (isMountedRef.current) {
          toastManager.add({
            type: "error",
            title: "Could not safely cut these images",
            description:
              "Browser storage could not preserve every attachment, so the composer was left unchanged.",
            data: { hideCopyButton: true },
          });
        }
        return;
      }
      if (!copied) {
        discardComposerTransfer(transfer.token);
        if (isMountedRef.current) {
          toastManager.add({
            type: "error",
            title: "Could not cut this draft",
            description: "Clipboard access was rejected, so the composer was left unchanged.",
            data: { hideCopyButton: true },
          });
        }
        return;
      }

      const stillOnCutDraft = isMountedRef.current && currentDraftKeyRef.current === cutDraftKey;
      if (!stillOnCutDraft) {
        const storedDraft = getComposerDraft(cutTarget);
        const storedPrompt = storedDraft?.prompt ?? "";
        const storedImages = (storedDraft?.images ?? []).filter((image) => image.type === "image");
        const storedSourceIsUnchanged =
          storedPrompt === cutPrompt &&
          storedImages.length === cutImages.length &&
          storedImages.every((image, index) => image.id === cutImages[index]?.id);
        if (storedSourceIsUnchanged) {
          clearComposerDraftPromptAndImages(cutTarget);
        }
        if (isMountedRef.current) {
          toastManager.add(
            storedSourceIsUnchanged
              ? {
                  type: "success",
                  title: "Draft cut",
                  description: "Paste into another chat to move the text and attachments.",
                  data: { hideCopyButton: true },
                }
              : {
                  type: "info",
                  title: "Draft copied",
                  description:
                    "Newer edits were kept in the original composer. Paste into another chat to transfer the copied snapshot.",
                  data: { hideCopyButton: true },
                },
          );
        }
        return;
      }

      const currentImages = composerImagesRef.current.filter((image) => image.type === "image");
      const currentPrompt = composerEditorRef.current?.readSnapshot().value ?? promptRef.current;
      const sourceIsUnchanged =
        currentPrompt === cutPrompt &&
        currentImages.length === cutImages.length &&
        currentImages.every((image, index) => image.id === cutImages[index]?.id);
      if (!sourceIsUnchanged) {
        toastManager.add({
          type: "info",
          title: "Draft copied",
          description:
            "Newer edits were kept in this composer. Paste into another chat to transfer the copied snapshot.",
          data: { hideCopyButton: true },
        });
        return;
      }

      promptRef.current = "";
      clearComposerDraftPromptAndImages(cutTarget);
      syncEditorTextPresence("");
      setComposerCursor(0);
      setComposerTrigger(null);
      toastManager.add({
        type: "success",
        title: "Draft cut",
        description: "Paste into another chat to move the text and attachments.",
        data: { hideCopyButton: true },
      });
    } finally {
      isCuttingComposerContentsRef.current = false;
      if (isMountedRef.current) {
        setIsCuttingComposerContents(false);
      }
    }
  };

  // ------------------------------------------------------------------
  // Callbacks: paste / drag
  // ------------------------------------------------------------------
  const onComposerPaste = (
    event: ComposerPromptPasteEvent,
    options?: { readonly fallbackToPlainTextAtEnd?: boolean },
  ): boolean => {
    if (isManualComposerLocked) {
      event.preventDefault();
      return false;
    }
    if (hasPendingComposerCard) return false;
    const clipboardData = event.clipboardData;
    if (!clipboardData) return false;
    const clipboardText = clipboardData.getData("text/plain");
    const clipboardFiles = readClipboardFiles(clipboardData);
    const immediateTransfer = readComposerTransferFromClipboard(clipboardData);
    const needsDurableRestore =
      immediateTransfer === null && hasPersistedComposerTransfer(clipboardData, clipboardFiles);
    const applyPastePlan = (plan: ReturnType<typeof planComposerPaste>): boolean => {
      if (!plan.handled) return false;
      if (plan.prompt !== null) {
        if (options?.fallbackToPlainTextAtEnd) {
          insertComposerTextAtEnd(plan.prompt);
        } else {
          // Preventing the default paste also suppresses the browser's own text
          // insertion, so text arriving beside an image has to be inserted here.
          const snapshot = composerEditorRef.current?.readSnapshot();
          if (snapshot && snapshot.value !== promptRef.current) {
            promptRef.current = snapshot.value;
          }
          const cursor = snapshot?.expandedCursor ?? promptRef.current.length;
          const rangeStart = snapshot?.expandedSelectionStart ?? cursor;
          const rangeEnd = snapshot?.expandedSelectionEnd ?? cursor;
          applyPromptReplacement(rangeStart, rangeEnd, plan.prompt);
        }
      }
      if (plan.files.length > 0) {
        addComposerFiles(plan.files);
        if (plan.prompt === null && options?.fallbackToPlainTextAtEnd) {
          if (isComposerCollapsedMobile) {
            expandMobileComposerRef.current();
          } else {
            scheduleComposerFocus();
          }
        }
      }
      return true;
    };

    if (!needsDurableRestore) {
      const plan = planComposerPaste({
        transfer: immediateTransfer,
        clipboardText,
        clipboardFiles,
      });
      if (plan.handled) {
        event.preventDefault();
        applyPastePlan(plan);
        return true;
      }
      if (options?.fallbackToPlainTextAtEnd && clipboardText.length > 0) {
        if (insertComposerTextAtEnd(clipboardText)) {
          event.preventDefault();
          return true;
        }
      }
      return false;
    }

    // Hold the browser's default text insertion while IndexedDB or PNG
    // fingerprint matching resolves every staged image. If storage unexpectedly
    // fails, insert the text ourselves and report the missing images rather
    // than silently delivering half a cut.
    event.preventDefault();
    const pasteDraftKey = draftKey;
    void resolveComposerTransferFromClipboard(clipboardData, clipboardFiles).then((transfer) => {
      if (!isMountedRef.current || currentDraftKeyRef.current !== pasteDraftKey) {
        return;
      }
      const plan = planComposerPaste({ transfer, clipboardText, clipboardFiles });
      if (plan.handled) {
        applyPastePlan(plan);
        return;
      }
      if (clipboardText.length > 0) {
        applyPastePlan({ handled: true, prompt: clipboardText, files: [] });
      }
      toastManager.add({
        type: "error",
        title: "Could not restore cut images",
        description:
          "The prompt text was kept, but browser storage could not read the staged attachments.",
        data: { hideCopyButton: true },
      });
    });
    return true;
  };

  const onComposerDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    if (isManualComposerLocked) return;
    if (!canDropComposerFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOverComposer(true);
  };

  const onComposerDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (isManualComposerLocked) {
      if (canDropComposerFiles(event.dataTransfer)) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      }
      return;
    }
    if (!canDropComposerFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsDragOverComposer(true);
  };

  const onComposerDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (isManualComposerLocked) return;
    if (!canDropComposerFiles(event.dataTransfer)) return;
    event.preventDefault();
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOverComposer(false);
    }
  };

  const onComposerDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (isManualComposerLocked) {
      if (canDropComposerFiles(event.dataTransfer)) {
        event.preventDefault();
        event.stopPropagation();
      }
      resetDragState();
      return;
    }
    if (!canDropComposerFiles(event.dataTransfer)) return;
    dragDepthRef.current = 0;
    setIsDragOverComposer(false);
    const files = Array.from(event.dataTransfer.files);
    const imageDrop = readComposerImageDrop(event.dataTransfer);
    if (imageDrop && (imageDrop.internal || !files.some((file) => isSupportedImageFile(file)))) {
      event.preventDefault();
      event.stopPropagation();
      if (hasPendingComposerCard) {
        toastManager.add({ type: "warning", title: TEXT_ONLY_REQUEST_NOTICE });
        return;
      }
      if (composerImageSlotsUsed() >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        toastManager.add({ type: "error", title: "The draft has reached its image limit" });
        return;
      }
      const id = randomUUID();
      const dropDraftKey = draftKey;
      const dropTarget = composerDraftTarget;
      const controller = new AbortController();
      pendingImageDropsRef.current.set(id, {
        draftKey: dropDraftKey,
        name: imageDrop.name?.trim() || "Dropped image",
        previewUrl: imageDrop.internal ? imageDrop.fallbackSrc : undefined,
        controller,
      });
      setPendingImageDrops(new Map(pendingImageDropsRef.current));
      const persistIfSwitchedAway = () => {
        if (currentDraftKeyRef.current !== dropDraftKey) {
          const updatedImages = getComposerDraft(dropTarget)?.images ?? [];
          void persistDraftImagesForTarget(dropTarget, updatedImages);
        }
      };
      void fileFromComposerImageDrop(imageDrop, controller.signal).then(
        (image) => {
          if (controller.signal.aborted) return;
          removePendingImageDrop(id);
          addComposerFiles([image], id);
          persistIfSwitchedAway();
        },
        () => {
          if (controller.signal.aborted) return;
          removePendingImageDrop(id);
          const imageFiles = files.filter((file) => isSupportedImageFile(file));
          if (imageFiles.length > 0) {
            addComposerFiles(imageFiles, id);
            persistIfSwitchedAway();
            return;
          }
          toastManager.add({
            type: "error",
            title: "Could not attach the dropped image",
            description:
              "The image source could not be read. Drop the saved image or paste it instead.",
          });
        },
      );
      return;
    }
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    addComposerFiles(files);
    // File references update the prompt before Lexical has reconciled. A
    // synchronous focus can make its stale editor state overwrite that new
    // chip, so restore focus only on the next frame.
    scheduleComposerFocus();
  };

  // File-tree drags land as mentions. Handled in the capture phase so the
  // editor never sees the drop; the load-bearing rules (native stop, "move"
  // effect, no eager focus) live in makeComposerMentionDragHandlers.
  const composerMentionDragHandlers = isManualComposerLocked
    ? {
        onDragEnter: (event: React.DragEvent<HTMLDivElement>) => {
          if (!dataTransferHasComposerMention(event.dataTransfer.types)) return;
          event.preventDefault();
        },
        onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
          if (!dataTransferHasComposerMention(event.dataTransfer.types)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "none";
        },
        onDrop: (event: React.DragEvent<HTMLDivElement>) => {
          if (!dataTransferHasComposerMention(event.dataTransfer.types)) return;
          event.preventDefault();
          event.stopPropagation();
          resetDragState();
        },
      }
    : makeComposerMentionDragHandlers({
        insertMentionAtEnd: (text) =>
          insertComposerTextAtEnd(text, { ensureLeadingBoundary: true }),
        setDragActive: setIsDragOverComposer,
        onInsertRejected: () => {
          toastManager.add({
            type: "error",
            title: "Unable to add to chat",
            description: "The composer is busy; try again once it is ready.",
          });
        },
      });

  const onComposerMentionDragLeaveCapture = (event: React.DragEvent<HTMLDivElement>) => {
    if (!dataTransferHasComposerMention(event.dataTransfer.types)) return;
    event.stopPropagation();
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsDragOverComposer(false);
  };

  // A cancelled drag (Escape) can end without a dragleave on the hovered
  // target, which would leave the drop highlight stuck. dragend always fires
  // on the in-page drag source and bubbles to window, so it is the reset of
  // last resort while the highlight is up.
  useEffect(() => {
    if (!isDragOverComposer) return;
    const onWindowDragEnd = () => {
      dragDepthRef.current = 0;
      setIsDragOverComposer(false);
    };
    window.addEventListener("dragend", onWindowDragEnd);
    return () => window.removeEventListener("dragend", onWindowDragEnd);
  }, [isDragOverComposer]);

  return {
    currentImageDrops,
    hasPendingImageDrops,
    hasPendingImageDropsForDraft,
    isDragOverComposer,
    isCuttingComposerContents,
    stashQueue,
    restoreStashEntry,
    deleteStashEntry,
    addComposerFiles,
    removePendingImageDrop,
    removeComposerImage,
    cutComposerContents,
    onComposerPaste,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    composerMentionDragHandlers,
    onComposerMentionDragLeaveCapture,
    resetDragState,
  };
}
