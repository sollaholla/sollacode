import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  VibeItem,
  VibeItemImage,
  VibeNote,
  VibeReview,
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
  CheckCircle2Icon,
  CompassIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  HammerIcon,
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
import { Dialog, DialogContent, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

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
    case "merging":
      return {
        label: "Merging",
        className: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
    case "done":
      return {
        label: "Done",
        className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "needs-you":
      return {
        label: "Needs you",
        className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
      };
  }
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
  const badge = statusMeta(item);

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
        className="flex h-full w-full flex-col bg-card max-md:fixed max-md:inset-0 max-md:z-40 max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)] md:w-[27rem] md:max-w-md md:shrink-0 md:border-l md:border-border/80"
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

          {/* Workspace / chat links */}
          {item.workerThreadId || item.advisorThreadId || item.branch || item.mergedCommit ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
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

          {/* Description */}
          <section className="flex flex-col gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Brief
            </h3>
            {canEdit ? (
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
                  rows={5}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="Describe what the builder should implement and verify…"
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
                      Save changes
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="whitespace-pre-wrap rounded-xl border border-border/75 bg-background/70 p-3.5 text-xs leading-relaxed text-foreground">
                {item.description || "No description provided."}
              </p>
            )}
          </section>

          {/* Screenshots */}
          {images.length > 0 ? (
            <section className="flex flex-col gap-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Screenshots ({images.length})
              </h3>
              <div className="grid grid-cols-2 gap-2.5">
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
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Reviews ({orderedReviews.length})
            </h3>
            {orderedReviews.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-center text-xs text-muted-foreground">
                No reviews yet.
              </p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {orderedReviews.map((review) => {
                  const lowest = lowestVibeGrade(review.grades);
                  return (
                    <div
                      key={review.reviewId}
                      className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-background/70 p-3.5 text-xs"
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
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                        >
                          Review chat
                          <ExternalLinkIcon className="size-3" />
                        </Link>
                      </div>
                      {review.summary ? (
                        <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">
                          {review.summary}
                        </p>
                      ) : null}
                      {review.grades.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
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
                                  <p className="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-muted-foreground">
                                    {entry.findings}
                                  </p>
                                ) : null}
                              </div>
                            );
                          })}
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
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Activity ({notes.length})
            </h3>
            {notes.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-center text-xs text-muted-foreground">
                No activity recorded yet.
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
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
