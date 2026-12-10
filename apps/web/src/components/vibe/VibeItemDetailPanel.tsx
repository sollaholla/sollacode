import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  VIBE_ITEM_PRIORITIES,
  VIBE_ITEM_TYPES,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_MAX_TAGS_PER_ITEM,
  type ChatImageAttachment,
  type EnvironmentId,
  type VibeItem,
  type VibeItemImage,
  type VibeItemPriority,
  type VibeItemType,
  type VibeNote,
  type VibeReview,
  type VibeTag,
  type VibeTagStylesMap,
} from "@t3tools/contracts";
import {
  lowestVibeGrade,
  vibeGradeMeetsTarget,
  vibeItemHoldsAgentSlot,
} from "@t3tools/shared/vibe";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  ArrowLeftToLineIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CompassIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  HammerIcon,
  ImageIcon,
  PaperclipIcon,
  PlusIcon,
  RocketIcon,
  RotateCcwIcon,
  SparklesIcon,
  TagIcon,
  Trash2Icon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";

import { useAssetUrl } from "../../assets/assetUrls";
import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  extractClipboardImages,
  readImageFilesToUploads,
  resolveItemTypePresentation,
  resolvePriorityPresentation,
  vibeCustomTagClassName,
} from "./vibeTags";

function statusMeta(item: VibeItem): { readonly label: string; readonly className: string } {
  if (item.status === "working" && item.advisorThreadId !== null) {
    return {
      label: "Consulting advisor",
      className: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
    };
  }
  switch (item.status) {
    case "queued":
      return { label: "Queued", className: "bg-muted text-muted-foreground" };
    case "working":
      return {
        label: "In progress",
        className: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
    case "reviewing":
      return {
        label: "In review",
        className: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
      };
    case "ready-to-release":
      return {
        label: "Ready to release",
        className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "merging":
      return {
        label: "Shipping",
        className: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
    case "done":
      return {
        label: "Done",
        className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "needs-you":
      return item.attention?.kind === "usage-limit"
        ? {
            label: "Usage paused",
            className: "bg-amber-500/20 text-amber-800 dark:text-amber-300",
          }
        : {
            label: "Needs you",
            className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
          };
  }
}

function VibeAttachmentTile({
  environmentId,
  attachment,
  canRemove,
  removing,
  onOpen,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatImageAttachment;
  readonly canRemove: boolean;
  readonly removing: boolean;
  readonly onOpen: (url: string, title: string) => void;
  readonly onRemove: () => void;
}) {
  const resource = useMemo(
    () => ({ _tag: "attachment" as const, attachmentId: attachment.id }),
    [attachment.id],
  );
  const url = useAssetUrl(environmentId, resource);
  return (
    <div className="group relative overflow-hidden rounded-xl border border-border/80 bg-muted/30">
      <button
        type="button"
        disabled={!url}
        onClick={() => url && onOpen(url, attachment.name)}
        className="block w-full text-left focus-visible:outline-2 focus-visible:outline-ring"
      >
        {url ? (
          <img
            src={url}
            alt={attachment.name}
            loading="lazy"
            className="aspect-video w-full object-cover transition-transform group-hover:scale-[1.02]"
          />
        ) : (
          <div className="flex aspect-video items-center justify-center text-xs text-muted-foreground">
            <ImageIcon className="size-4 opacity-50" />
          </div>
        )}
        <div className="truncate border-t border-border/70 bg-card/95 px-2.5 py-1.5 text-[11px] text-muted-foreground">
          {attachment.name}
        </div>
      </button>
      {canRemove ? (
        <button
          type="button"
          disabled={removing}
          aria-label={`Remove ${attachment.name}`}
          onClick={onRemove}
          className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border/70 transition-colors hover:bg-destructive hover:text-destructive-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

function VibeScreenshotTile({
  environmentId,
  image,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly image: VibeItemImage;
  readonly onOpen: (url: string, title: string) => void;
}) {
  const resource = useMemo(
    () => ({ _tag: "attachment" as const, attachmentId: image.attachmentId }),
    [image.attachmentId],
  );
  const url = useAssetUrl(environmentId, resource);
  if (!url) {
    return (
      <div className="flex aspect-video items-center justify-center rounded-xl border border-border/80 bg-muted/40 text-xs text-muted-foreground">
        <ImageIcon className="size-4 opacity-50" />
      </div>
    );
  }
  const label = image.title ?? "Screenshot";
  return (
    <button
      type="button"
      onClick={() => onOpen(url, label)}
      className="group relative overflow-hidden rounded-xl border border-border/80 bg-muted/30 text-left transition-colors hover:border-primary/40 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <img
        src={url}
        alt={label}
        loading="lazy"
        className="aspect-video w-full object-cover transition-transform group-hover:scale-[1.02]"
      />
      {image.title ? (
        <div className="truncate border-t border-border/70 bg-card/95 px-2.5 py-1.5 text-[11px] text-muted-foreground">
          {image.title}
        </div>
      ) : null}
    </button>
  );
}

function VibeReviewCard({
  environmentId,
  markdownCwd,
  review,
  defaultExpanded,
}: {
  readonly environmentId: EnvironmentId;
  readonly markdownCwd: string | undefined;
  readonly review: VibeReview;
  readonly defaultExpanded: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const lowest = lowestVibeGrade(review.grades);
  const reviewThreadRef = scopeThreadRef(environmentId, review.reviewerThreadId);

  return (
    <div className="flex flex-col rounded-xl border border-border/80 bg-background/70 text-xs">
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          {expanded ? (
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          {review.status === "passed" ? (
            <CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-500" />
          ) : review.status === "failed" || review.status === "invalid" ? (
            <XCircleIcon className="size-3.5 shrink-0 text-destructive" />
          ) : null}
          <span className="truncate">
            Round {review.round} · {review.status}
            {lowest ? ` (min ${lowest} / target ${review.targetGrade})` : ""}
          </span>
        </button>
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(reviewThreadRef)}
          className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary hover:underline"
        >
          Review chat
          <ExternalLinkIcon className="size-3" />
        </Link>
      </div>

      {expanded ? (
        <div className="flex flex-col gap-2.5 border-t border-border/60 p-3">
          {review.summary ? (
            <div className="max-h-36 overflow-y-auto rounded-lg border border-border/50 bg-muted/20 px-2.5 py-2 text-xs leading-relaxed text-muted-foreground">
              <ChatMarkdown
                text={review.summary}
                cwd={markdownCwd}
                threadRef={reviewThreadRef}
                lineBreaks
              />
            </div>
          ) : null}
          {review.grades.length > 0 ? (
            <div className="flex max-h-72 flex-col gap-2 overflow-y-auto pr-0.5">
              {review.grades.map((entry) => {
                const meets = vibeGradeMeetsTarget(entry.grade, review.targetGrade);
                return (
                  <div
                    key={entry.discipline}
                    className="rounded-lg border border-border/60 bg-muted/35 px-2.5 py-2"
                  >
                    <div className="flex items-center justify-between gap-2 font-medium">
                      <span>{entry.discipline}</span>
                      <span
                        className={cn(
                          "rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold",
                          meets
                            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                            : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
                        )}
                      >
                        {entry.grade}
                      </span>
                    </div>
                    {entry.findings ? (
                      <div className="mt-1.5 max-h-36 overflow-y-auto pr-1 text-[11px] leading-relaxed text-muted-foreground">
                        <ChatMarkdown
                          text={entry.findings}
                          cwd={markdownCwd}
                          threadRef={reviewThreadRef}
                          lineBreaks
                        />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const SCREENSHOT_PAGE_SIZE = 8;

export function VibeItemDetailPanel({
  environmentId,
  workspaceRoot,
  item,
  notes,
  reviews,
  tagStyles,
  autoTagRunning,
  onOpenRelease,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot?: string | undefined;
  readonly item: VibeItem;
  readonly notes: ReadonlyArray<VibeNote>;
  readonly reviews: ReadonlyArray<VibeReview>;
  readonly tagStyles?: VibeTagStylesMap | undefined;
  readonly autoTagRunning?: boolean | undefined;
  readonly onOpenRelease?: (() => void) | undefined;
  readonly onClose: () => void;
}) {
  const [title, setTitle] = useState(item.title);
  const [description, setDescription] = useState(item.description);
  const [editingBrief, setEditingBrief] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  const [autoTagging, setAutoTagging] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedImage, setExpandedImage] = useState<{
    readonly url: string;
    readonly title: string;
  } | null>(null);
  const [visibleScreenshotCount, setVisibleScreenshotCount] = useState(SCREENSHOT_PAGE_SIZE);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTitle(item.title);
    setDescription(item.description);
    setEditingBrief(false);
    setTagDraft("");
    setConfirmDelete(false);
    setError(null);
    setVisibleScreenshotCount(SCREENSHOT_PAGE_SIZE);
  }, [item.itemId, item.title, item.description]);

  const updateItem = useAtomCommand(vibeEnvironment.updateItem, { reportFailure: false });
  const moveItem = useAtomCommand(vibeEnvironment.moveItem, { reportFailure: false });
  const deleteItem = useAtomCommand(vibeEnvironment.deleteItem, { reportFailure: false });
  const retryItem = useAtomCommand(vibeEnvironment.retryItem, { reportFailure: false });
  const requeueItem = useAtomCommand(vibeEnvironment.requeueItem, { reportFailure: false });
  const shipRelease = useAtomCommand(vibeEnvironment.shipRelease, { reportFailure: false });
  const rejectReleaseItem = useAtomCommand(vibeEnvironment.rejectReleaseItem, {
    reportFailure: false,
  });
  const autoTag = useAtomCommand(vibeEnvironment.autoTag, { reportFailure: false });

  const imagesAtom = useMemo(
    () => vibeEnvironment.itemImages({ environmentId, input: { itemId: item.itemId } }),
    [environmentId, item.itemId],
  );
  const imagesResult = useAtomValue(imagesAtom);
  const images = useMemo(
    () => Option.getOrNull(AsyncResult.value(imagesResult))?.images ?? [],
    [imagesResult],
  );

  const canEditBrief = item.status === "queued";
  const canReturnToQueue = item.status === "working" || item.status === "reviewing";
  const canEditAttachments = item.status !== "done";
  const canDelete = !vibeItemHoldsAgentSlot(item.status);
  const isDirty = title.trim() !== item.title || description !== item.description;
  const badge = statusMeta(item);
  const itemAttachments = item.attachments ?? [];
  const itemTags = item.tags ?? [];
  const markdownCwd = item.worktreePath ?? workspaceRoot;
  const activeThreadRef = item.workerThreadId
    ? scopeThreadRef(environmentId, item.workerThreadId)
    : undefined;

  async function handleSaveBrief() {
    const trimmed = title.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError(null);
    const result = await updateItem({
      environmentId,
      input: { itemId: item.itemId, title: trimmed, description },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setError("Could not save changes.");
      return;
    }
    setEditingBrief(false);
  }

  async function handleUpdateMetadata(patch: {
    readonly itemType?: VibeItemType | null;
    readonly priority?: VibeItemPriority | null;
    readonly tags?: ReadonlyArray<VibeTag>;
  }) {
    setError(null);
    const result = await updateItem({
      environmentId,
      input: { itemId: item.itemId, ...patch },
    });
    if (result._tag === "Failure") {
      setError("Could not update tags.");
    }
  }

  async function handleAddTag(raw: string) {
    const cleaned = raw.trim();
    if (!cleaned || itemTags.length >= VIBE_MAX_TAGS_PER_ITEM) return;
    if (itemTags.some((existing) => existing.toLowerCase() === cleaned.toLowerCase())) {
      setTagDraft("");
      return;
    }
    setTagDraft("");
    await handleUpdateMetadata({ tags: [...itemTags, cleaned as VibeTag] });
  }

  async function handleAddAttachmentFiles(files: ReadonlyArray<File>) {
    if (!canEditAttachments || files.length === 0 || uploadingAttachments) return;
    const remaining = Math.max(0, VIBE_MAX_ITEM_ATTACHMENTS - itemAttachments.length);
    if (remaining === 0) {
      setError(`At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`);
      return;
    }
    setUploadingAttachments(true);
    setError(null);
    try {
      const { uploads, rejectedReason } = await readImageFilesToUploads(files, remaining);
      if (rejectedReason) setError(rejectedReason);
      if (uploads.length === 0) return;
      const result = await updateItem({
        environmentId,
        input: { itemId: item.itemId, addAttachments: [...uploads] },
      });
      if (result._tag === "Failure") {
        setError("Could not add attachment.");
      }
    } finally {
      setUploadingAttachments(false);
    }
  }

  async function handleRemoveAttachment(attachmentId: string) {
    if (!canEditAttachments || uploadingAttachments) return;
    setUploadingAttachments(true);
    setError(null);
    const result = await updateItem({
      environmentId,
      input: { itemId: item.itemId, removeAttachmentIds: [attachmentId] },
    });
    setUploadingAttachments(false);
    if (result._tag === "Failure") {
      setError("Could not remove attachment.");
    }
  }

  function handlePaste(event: ReactClipboardEvent<HTMLElement>) {
    if (!canEditAttachments) return;
    const files = extractClipboardImages(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    void handleAddAttachmentFiles(files);
  }

  function handleDrop(event: ReactDragEvent<HTMLElement>) {
    if (!canEditAttachments) return;
    const files = Array.from(event.dataTransfer.files).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (files.length === 0) return;
    event.preventDefault();
    void handleAddAttachmentFiles(files);
  }

  async function handleReturnToQueue() {
    setSaving(true);
    setError(null);
    const result = await moveItem({
      environmentId,
      input: { itemId: item.itemId, beforeItemId: null },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setError("Could not return this item to the queue.");
    }
  }

  async function handleRetry() {
    setSaving(true);
    setError(null);
    const result = await retryItem({ environmentId, input: { itemId: item.itemId } });
    setSaving(false);
    if (result._tag === "Failure") {
      setError("Could not retry this item.");
    }
  }

  async function handleRequeue() {
    setSaving(true);
    setError(null);
    const result = await requeueItem({ environmentId, input: { itemId: item.itemId } });
    setSaving(false);
    if (result._tag === "Failure") {
      setError("Could not move this item to the end of the queue.");
    }
  }

  async function handleDelete() {
    setSaving(true);
    setError(null);
    const result = await deleteItem({ environmentId, input: { itemId: item.itemId } });
    setSaving(false);
    if (result._tag === "Failure") {
      setError("Could not delete this item.");
      return;
    }
    onClose();
  }

  const orderedReviews = useMemo(() => [...reviews].sort((a, b) => b.round - a.round), [reviews]);

  return (
    <>
      <aside
        aria-label="Item details"
        onPaste={handlePaste}
        onDragOver={(event) => {
          if (canEditAttachments && Array.from(event.dataTransfer.types).includes("Files")) {
            event.preventDefault();
          }
        }}
        onDrop={handleDrop}
        className="flex h-full w-full flex-col bg-card max-md:fixed max-md:inset-0 max-md:z-40 max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)] md:w-[29rem] md:max-w-lg md:shrink-0 md:border-l md:border-border/80"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border/80 px-4 py-3.5">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold",
                  badge.className,
                )}
              >
                {badge.label}
              </span>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                Round {item.reviewRound}/{item.reviewRoundLimit}
              </span>
            </div>
            <h2 className="line-clamp-2 text-sm font-semibold leading-snug text-foreground">
              {item.title}
            </h2>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 max-md:size-9"
            aria-label="Close"
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
          {error ? (
            <div className="rounded-xl border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          {item.status === "ready-to-release" ? (
            <div className="flex flex-col gap-2.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 text-xs">
              <div className="flex items-start gap-2 font-medium leading-relaxed text-emerald-900 dark:text-emerald-200">
                <RocketIcon className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span>
                  Passed independent review on{" "}
                  <code className="font-mono">{item.branch ?? "worktree"}</code> and staged for
                  release into <code className="font-mono">{item.baseBranch ?? "base branch"}</code>
                  .
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {onOpenRelease ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="border-emerald-500/40 bg-background/80"
                    onClick={onOpenRelease}
                  >
                    Inspect diff in Release
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  disabled={saving}
                  onClick={async () => {
                    setSaving(true);
                    setError(null);
                    try {
                      await shipRelease({
                        environmentId,
                        input: { projectId: item.projectId, itemIds: [item.itemId] },
                      });
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  <RocketIcon className="size-3" />
                  Approve &amp; Ship
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={async () => {
                    setSaving(true);
                    setError(null);
                    try {
                      await rejectReleaseItem({
                        environmentId,
                        input: { itemId: item.itemId },
                      });
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  <RotateCcwIcon className="size-3" />
                  Send back
                </Button>
              </div>
            </div>
          ) : null}

          {item.attention ? (
            <div className="flex flex-col gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs">
              <div className="flex items-start gap-2 font-medium leading-relaxed text-amber-800 dark:text-amber-300">
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                <span>{item.attention.message}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="xs"
                  disabled={saving}
                  onClick={() => void handleRetry()}
                >
                  <RotateCcwIcon className="size-3" />
                  {item.attention.kind === "merge-blocked" ? "Retry merge" : "Retry now"}
                </Button>
                {item.attention.kind !== "merge-blocked" ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={saving}
                    onClick={() => void handleRequeue()}
                  >
                    Move to end of queue
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Workspace / chat links & Return to queue */}
          {item.workerThreadId ||
          item.advisorThreadId ||
          item.branch ||
          item.mergedCommit ||
          canReturnToQueue ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {canReturnToQueue ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={saving}
                  onClick={() => void handleReturnToQueue()}
                >
                  <ArrowLeftToLineIcon className="size-3" />
                  Return to queue
                </Button>
              ) : null}
              {item.workerThreadId ? (
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(
                    scopeThreadRef(environmentId, item.workerThreadId),
                  )}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1.5 font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent"
                >
                  <HammerIcon className="size-3 text-sky-500" />
                  Builder chat
                  <ExternalLinkIcon className="size-3 text-muted-foreground" />
                </Link>
              ) : null}
              {item.advisorThreadId ? (
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(
                    scopeThreadRef(environmentId, item.advisorThreadId),
                  )}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-1.5 font-medium text-violet-700 transition-colors hover:bg-violet-500/15 dark:text-violet-300"
                >
                  <CompassIcon className="size-3" />
                  Advisor chat
                  <ExternalLinkIcon className="size-3 opacity-80" />
                </Link>
              ) : null}
              {item.branch ? (
                <span className="inline-flex items-center gap-1 rounded-lg bg-muted/80 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                  <GitBranchIcon className="size-3" />
                  {item.branch}
                </span>
              ) : null}
              {item.mergedCommit ? (
                <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/12 px-2.5 py-1.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  Merged {item.mergedCommit.slice(0, 7)}
                </span>
              ) : null}
            </div>
          ) : null}

          {/* Tags & priority */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <TagIcon className="size-3 text-muted-foreground" />
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Tags
                </h3>
              </div>
              {!item.itemType || !item.priority || itemTags.length === 0 ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={autoTagging || Boolean(autoTagRunning)}
                        aria-label={
                          autoTagRunning ? "Auto-apply is already running" : "Auto-apply tags"
                        }
                        className="size-6 text-primary hover:bg-primary/10 hover:text-primary"
                        onClick={async () => {
                          if (autoTagRunning) return;
                          setAutoTagging(true);
                          setError(null);
                          try {
                            const result = await autoTag({
                              environmentId,
                              input: { projectId: item.projectId, itemId: item.itemId },
                            });
                            if (result._tag === "Failure") {
                              setError("Could not start AI auto-tagging for this item.");
                            } else {
                              toastManager.add({
                                type: "success",
                                title: "Auto-applying tags",
                                description:
                                  "AI is classifying type, priority, and tags for this item.",
                              });
                            }
                          } finally {
                            setAutoTagging(false);
                          }
                        }}
                      />
                    }
                  >
                    <SparklesIcon className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup>
                    {autoTagRunning ? "Auto-apply is already running…" : "Auto-apply"}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={item.itemType ?? "__none__"}
                onValueChange={(value) =>
                  void handleUpdateMetadata({
                    itemType: value && value !== "__none__" ? (value as VibeItemType) : null,
                  })
                }
              >
                <SelectTrigger size="sm" aria-label="Item type" className="h-7 w-28 text-xs">
                  {item.itemType
                    ? resolveItemTypePresentation(item.itemType, tagStyles).label
                    : "Type…"}
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="__none__">No type</SelectItem>
                  {VIBE_ITEM_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {resolveItemTypePresentation(type, tagStyles).label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>

              <Select
                value={item.priority ?? "__none__"}
                onValueChange={(value) =>
                  void handleUpdateMetadata({
                    priority: value && value !== "__none__" ? (value as VibeItemPriority) : null,
                  })
                }
              >
                <SelectTrigger size="sm" aria-label="Item priority" className="h-7 w-28 text-xs">
                  {item.priority
                    ? resolvePriorityPresentation(item.priority, tagStyles).label
                    : "Priority…"}
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="__none__">No priority</SelectItem>
                  {VIBE_ITEM_PRIORITIES.map((priority) => (
                    <SelectItem key={priority} value={priority}>
                      {resolvePriorityPresentation(priority, tagStyles).label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {item.priority ? (
                <span
                  className={cn(
                    "inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                    resolvePriorityPresentation(item.priority, tagStyles).badgeClassName,
                  )}
                >
                  {resolvePriorityPresentation(item.priority, tagStyles).label}
                </span>
              ) : null}
              {item.itemType ? (
                <span
                  className={cn(
                    "inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                    resolveItemTypePresentation(item.itemType, tagStyles).badgeClassName,
                  )}
                >
                  {resolveItemTypePresentation(item.itemType, tagStyles).label}
                </span>
              ) : null}
              {itemTags.map((tag) => (
                <span
                  key={tag}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                    vibeCustomTagClassName(tag, tagStyles),
                  )}
                >
                  {tag}
                  <button
                    type="button"
                    aria-label={`Remove tag ${tag}`}
                    onClick={() =>
                      void handleUpdateMetadata({
                        tags: itemTags.filter((entry) => entry !== tag),
                      })
                    }
                    className="rounded-full p-0.5 opacity-70 hover:opacity-100"
                  >
                    <XIcon className="size-2.5" />
                  </button>
                </span>
              ))}
              {itemTags.length < VIBE_MAX_TAGS_PER_ITEM ? (
                <input
                  type="text"
                  value={tagDraft}
                  onChange={(event) => setTagDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === ",") {
                      event.preventDefault();
                      void handleAddTag(tagDraft);
                    }
                  }}
                  onBlur={() => {
                    if (tagDraft.trim()) void handleAddTag(tagDraft);
                  }}
                  placeholder="+ Add tag"
                  aria-label="Add custom tag"
                  className="h-6 w-24 rounded-full border border-dashed border-border/80 bg-transparent px-2 text-[11px] text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                />
              ) : null}
            </div>
          </section>

          {/* Brief (Markdown rendered) */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Brief
              </h3>
              {canEditBrief ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setEditingBrief((prev) => !prev)}
                >
                  {editingBrief ? "Preview" : "Edit"}
                </Button>
              ) : null}
            </div>
            {canEditBrief && editingBrief ? (
              <div className="flex flex-col gap-2.5">
                <Input
                  size="sm"
                  value={title}
                  aria-label="Item title"
                  onChange={(event) => setTitle(event.target.value)}
                />
                <Textarea
                  size="sm"
                  value={description}
                  aria-label="Item description"
                  rows={6}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="Supports Markdown — describe what the builder should implement and verify…"
                />
                {isDirty ? (
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => {
                        setTitle(item.title);
                        setDescription(item.description);
                        setEditingBrief(false);
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      disabled={saving || title.trim().length === 0}
                      onClick={() => void handleSaveBrief()}
                    >
                      Save changes
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : item.description.trim().length > 0 ? (
              <div className="max-h-60 overflow-y-auto rounded-xl border border-border/75 bg-background/70 p-3.5 text-xs leading-relaxed text-foreground">
                <ChatMarkdown
                  text={item.description}
                  cwd={markdownCwd}
                  threadRef={activeThreadRef}
                  lineBreaks
                />
              </div>
            ) : (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-center text-xs text-muted-foreground">
                No brief provided.
              </p>
            )}
          </section>

          {/* Item Attachments */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <PaperclipIcon className="size-3 text-muted-foreground" />
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Attachments ({itemAttachments.length})
                </h3>
              </div>
              {canEditAttachments ? (
                <>
                  <input
                    ref={attachmentInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={(event) => {
                      const files = Array.from(event.target.files ?? []);
                      event.target.value = "";
                      void handleAddAttachmentFiles(files);
                    }}
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={
                      uploadingAttachments || itemAttachments.length >= VIBE_MAX_ITEM_ATTACHMENTS
                    }
                    onClick={() => attachmentInputRef.current?.click()}
                  >
                    <PlusIcon className="size-3" />
                    {uploadingAttachments ? "Adding…" : "Add image"}
                  </Button>
                </>
              ) : null}
            </div>
            {vibeItemHoldsAgentSlot(item.status) ? (
              <p className="text-[11px] text-muted-foreground">
                Adding or removing attachments notifies the active agent automatically. You can also
                paste or drop images here.
              </p>
            ) : null}
            {itemAttachments.length > 0 ? (
              <div className="grid grid-cols-2 gap-2.5">
                {itemAttachments.map((attachment) => (
                  <VibeAttachmentTile
                    key={attachment.id}
                    environmentId={environmentId}
                    attachment={attachment}
                    canRemove={canEditAttachments}
                    removing={uploadingAttachments}
                    onOpen={(url, label) => setExpandedImage({ url, title: label })}
                    onRemove={() => void handleRemoveAttachment(attachment.id)}
                  />
                ))}
              </div>
            ) : (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-3 text-center text-xs text-muted-foreground">
                No attachments yet. Paste, drop, or add images for the agents.
              </p>
            )}
          </section>

          {/* Agent Screenshots — bounded height (~4 visible at a time) with scroll-to-load */}
          {images.length > 0 ? (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Verification screenshots ({images.length})
                </h3>
                {images.length > SCREENSHOT_PAGE_SIZE ? (
                  <span className="text-[10px] tabular-nums text-muted-foreground">
                    Showing {Math.min(visibleScreenshotCount, images.length)} of {images.length}
                  </span>
                ) : null}
              </div>
              <div
                onScroll={(event) => {
                  const target = event.currentTarget;
                  if (
                    visibleScreenshotCount < images.length &&
                    target.scrollHeight - target.scrollTop - target.clientHeight < 120
                  ) {
                    setVisibleScreenshotCount((prev) =>
                      Math.min(images.length, prev + SCREENSHOT_PAGE_SIZE),
                    );
                  }
                }}
                className="max-h-[16.5rem] overflow-y-auto rounded-xl border border-border/60 bg-muted/15 p-2"
              >
                <div className="grid grid-cols-2 gap-2">
                  {images.slice(0, visibleScreenshotCount).map((image) => (
                    <VibeScreenshotTile
                      key={`${image.threadId}:${image.attachmentId}`}
                      environmentId={environmentId}
                      image={image}
                      onOpen={(url, label) => setExpandedImage({ url, title: label })}
                    />
                  ))}
                </div>
                {visibleScreenshotCount < images.length ? (
                  <div className="mt-2 flex justify-center">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="h-6 text-[11px] text-muted-foreground hover:text-foreground"
                      onClick={() =>
                        setVisibleScreenshotCount((prev) =>
                          Math.min(images.length, prev + SCREENSHOT_PAGE_SIZE),
                        )
                      }
                    >
                      Load more ({images.length - visibleScreenshotCount} remaining)
                    </Button>
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {/* Review history — bounded & scrollable for long critiques */}
          <section className="flex flex-col gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Reviews ({orderedReviews.length})
            </h3>
            {orderedReviews.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-center text-xs text-muted-foreground">
                No reviews yet.
              </p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {orderedReviews.map((review, index) => (
                  <VibeReviewCard
                    key={review.reviewId}
                    environmentId={environmentId}
                    markdownCwd={markdownCwd}
                    review={review}
                    defaultExpanded={index === 0}
                  />
                ))}
              </div>
            )}
          </section>

          {/* Progress notes — bounded & scrollable */}
          <section className="flex flex-col gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Activity ({notes.length})
            </h3>
            {notes.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-center text-xs text-muted-foreground">
                No activity recorded yet.
              </p>
            ) : (
              <div className="flex max-h-52 flex-col gap-1.5 overflow-y-auto pr-0.5">
                {notes.toReversed().map((note) => (
                  <div
                    key={note.noteId}
                    className={cn(
                      "rounded-lg border border-border/70 px-3 py-2 text-xs leading-relaxed",
                      note.kind === "system"
                        ? "bg-muted/30 text-muted-foreground"
                        : "bg-background/80 text-foreground",
                    )}
                  >
                    <p className="whitespace-pre-wrap">{note.text}</p>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        {canDelete ? (
          <div className="flex items-center justify-between border-t border-border/80 px-4 py-3">
            {confirmDelete ? (
              <div className="flex w-full items-center justify-between gap-2 text-xs">
                <span className="font-medium text-destructive">Delete this item?</span>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => setConfirmDelete(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    disabled={saving}
                    onClick={() => void handleDelete()}
                  >
                    Delete
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2Icon className="size-3.5" />
                Delete item
              </Button>
            )}
          </div>
        ) : null}
      </aside>

      <Dialog
        open={expandedImage !== null}
        onOpenChange={(open) => !open && setExpandedImage(null)}
      >
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>{expandedImage?.title ?? "Screenshot"}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {expandedImage ? (
              <img
                src={expandedImage.url}
                alt={expandedImage.title}
                className="max-h-[75dvh] w-full rounded-lg object-contain"
              />
            ) : null}
          </DialogPanel>
        </DialogContent>
      </Dialog>
    </>
  );
}
