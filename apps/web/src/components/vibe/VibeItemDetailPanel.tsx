import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  VibeItem,
  VibeItemImage,
  VibeNote,
  VibeReview,
} from "@t3tools/contracts";
import { lowestVibeGrade, vibeItemHoldsAgentSlot } from "@t3tools/shared/vibe";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  GitBranchIcon,
  ImageIcon,
  RotateCcwIcon,
  Trash2Icon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { useAssetUrl } from "../../assets/assetUrls";
import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";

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
      <div className="flex aspect-video items-center justify-center rounded-lg border border-border bg-muted/40 text-xs text-muted-foreground">
        <ImageIcon className="size-4 opacity-50" />
      </div>
    );
  }
  const label = image.title ?? "Screenshot";
  return (
    <button
      type="button"
      onClick={() => onOpen(url, label)}
      className="group relative overflow-hidden rounded-lg border border-border bg-muted/30 text-left focus-visible:outline-2 focus-visible:outline-ring"
    >
      <img
        src={url}
        alt={label}
        loading="lazy"
        className="aspect-video w-full object-cover transition-transform group-hover:scale-[1.02]"
      />
      {image.title ? (
        <div className="truncate border-t border-border bg-card/90 px-2 py-1 text-[11px] text-muted-foreground">
          {image.title}
        </div>
      ) : null}
    </button>
  );
}

export function VibeItemDetailPanel({
  environmentId,
  item,
  notes,
  reviews,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: VibeItem;
  readonly notes: ReadonlyArray<VibeNote>;
  readonly reviews: ReadonlyArray<VibeReview>;
  readonly onClose: () => void;
}) {
  const [title, setTitle] = useState(item.title);
  const [description, setDescription] = useState(item.description);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedImage, setExpandedImage] = useState<{
    readonly url: string;
    readonly title: string;
  } | null>(null);

  useEffect(() => {
    setTitle(item.title);
    setDescription(item.description);
    setConfirmDelete(false);
    setError(null);
  }, [item.itemId, item.title, item.description]);

  const updateItem = useAtomCommand(vibeEnvironment.updateItem, { reportFailure: false });
  const deleteItem = useAtomCommand(vibeEnvironment.deleteItem, { reportFailure: false });
  const retryItem = useAtomCommand(vibeEnvironment.retryItem, { reportFailure: false });
  const requeueItem = useAtomCommand(vibeEnvironment.requeueItem, { reportFailure: false });

  const imagesAtom = useMemo(
    () => vibeEnvironment.itemImages({ environmentId, input: { itemId: item.itemId } }),
    [environmentId, item.itemId],
  );
  const imagesResult = useAtomValue(imagesAtom);
  const images = useMemo(
    () => Option.getOrNull(AsyncResult.value(imagesResult))?.images ?? [],
    [imagesResult],
  );

  const canEdit = item.status === "queued";
  const canDelete = !vibeItemHoldsAgentSlot(item.status);
  const isDirty = title.trim() !== item.title || description !== item.description;

  async function handleSave() {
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
        className="flex h-full w-full flex-col bg-card max-md:fixed max-md:inset-0 max-md:z-40 max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)] md:w-[26rem] md:max-w-md md:shrink-0 md:border-l md:border-border"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {item.status.replace("-", " ")} · Round {item.reviewRound}/{item.reviewRoundLimit}
            </div>
            <h2 className="truncate text-sm font-semibold text-foreground">{item.title}</h2>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="max-md:size-9"
            aria-label="Close"
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
          {error ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          {item.attention ? (
            <div className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
              <div className="flex items-start gap-2 font-medium text-amber-800 dark:text-amber-300">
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

          {/* Workspace / chat links */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {item.workerThreadId ? (
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(scopeThreadRef(environmentId, item.workerThreadId))}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 font-medium text-primary hover:bg-accent"
              >
                Open worker chat
                <ExternalLinkIcon className="size-3" />
              </Link>
            ) : null}
            {item.branch ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-1 font-mono text-[11px] text-muted-foreground">
                <GitBranchIcon className="size-3" />
                {item.branch}
              </span>
            ) : null}
            {item.mergedCommit ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-2 py-1 font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                Merged {item.mergedCommit.slice(0, 7)}
              </span>
            ) : null}
          </div>

          {/* Description */}
          <section className="flex flex-col gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Details
            </h3>
            {canEdit ? (
              <div className="flex flex-col gap-2">
                <Input
                  size="sm"
                  value={title}
                  aria-label="Item title"
                  className="text-base sm:text-xs"
                  onChange={(event) => setTitle(event.target.value)}
                />
                <textarea
                  value={description}
                  aria-label="Item description"
                  rows={5}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="Describe what the agent should build and verify…"
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring sm:text-xs"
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
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      disabled={saving || title.trim().length === 0}
                      onClick={() => void handleSave()}
                    >
                      Save
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="whitespace-pre-wrap rounded-lg border border-border bg-background/60 p-3 text-xs leading-relaxed text-foreground">
                {item.description || "No description provided."}
              </p>
            )}
          </section>

          {/* Screenshots */}
          {images.length > 0 ? (
            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Screenshots ({images.length})
              </h3>
              <div className="grid grid-cols-2 gap-2">
                {images.map((image) => (
                  <VibeScreenshotTile
                    key={`${image.threadId}:${image.attachmentId}`}
                    environmentId={environmentId}
                    image={image}
                    onOpen={(url, label) => setExpandedImage({ url, title: label })}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {/* Review history */}
          <section className="flex flex-col gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Reviews ({orderedReviews.length})
            </h3>
            {orderedReviews.length === 0 ? (
              <p className="text-xs text-muted-foreground">No reviews yet.</p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {orderedReviews.map((review) => {
                  const lowest = lowestVibeGrade(review.grades);
                  return (
                    <div
                      key={review.reviewId}
                      className="flex flex-col gap-2 rounded-lg border border-border bg-background/60 p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          {review.status === "passed" ? (
                            <CheckCircle2Icon className="size-3.5 text-emerald-500" />
                          ) : review.status === "failed" || review.status === "invalid" ? (
                            <XCircleIcon className="size-3.5 text-destructive" />
                          ) : null}
                          Round {review.round} · {review.status}
                          {lowest ? ` (min ${lowest} / target ${review.targetGrade})` : ""}
                        </span>
                        <Link
                          to="/$environmentId/$threadId"
                          params={buildThreadRouteParams(
                            scopeThreadRef(environmentId, review.reviewerThreadId),
                          )}
                          className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                        >
                          Review chat
                          <ExternalLinkIcon className="size-3" />
                        </Link>
                      </div>
                      {review.summary ? (
                        <p className="whitespace-pre-wrap text-muted-foreground">
                          {review.summary}
                        </p>
                      ) : null}
                      {review.grades.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
                          {review.grades.map((entry) => (
                            <div
                              key={entry.discipline}
                              className="rounded-md bg-muted/40 px-2.5 py-1.5"
                            >
                              <div className="flex items-center justify-between gap-2 font-medium">
                                <span>{entry.discipline}</span>
                                <span
                                  className={cn(
                                    "rounded px-1.5 py-0.5 font-mono text-[11px]",
                                    review.status === "passed"
                                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                      : "bg-muted text-foreground",
                                  )}
                                >
                                  {entry.grade}
                                </span>
                              </div>
                              {entry.findings ? (
                                <p className="mt-1 whitespace-pre-wrap text-[11px] text-muted-foreground">
                                  {entry.findings}
                                </p>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Progress notes */}
          <section className="flex flex-col gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Progress notes ({notes.length})
            </h3>
            {notes.length === 0 ? (
              <p className="text-xs text-muted-foreground">No progress notes yet.</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {notes.toReversed().map((note) => (
                  <div
                    key={note.noteId}
                    className={cn(
                      "rounded-lg border border-border px-2.5 py-2 text-xs",
                      note.kind === "system"
                        ? "bg-muted/30 text-muted-foreground"
                        : "bg-background",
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
          <div className="flex items-center justify-between border-t border-border px-4 py-2.5">
            {confirmDelete ? (
              <div className="flex w-full items-center justify-between gap-2 text-xs">
                <span className="text-destructive">Delete this item?</span>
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
          {expandedImage ? (
            <img
              src={expandedImage.url}
              alt={expandedImage.title}
              className="max-h-[75dvh] w-full rounded-lg object-contain"
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
