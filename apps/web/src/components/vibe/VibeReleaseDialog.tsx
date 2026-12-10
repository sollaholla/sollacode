import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  VibeItemId,
  VibeReleaseApprovalMode,
  VibeReleaseChangedFile,
  VibeReleaseHistoryEntry,
  VibeReleasePreviewItem,
  VibeTagStylesMap,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileDiffIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  RefreshCwIcon,
  RocketIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  resolveItemTypePresentation,
  resolvePriorityPresentation,
  vibeCustomTagClassName,
} from "./vibeTags";

function fileStatusBadge(status: VibeReleaseChangedFile["status"]): {
  readonly code: string;
  readonly className: string;
} {
  switch (status) {
    case "added":
      return {
        code: "A",
        className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "deleted":
      return {
        code: "D",
        className: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
      };
    case "renamed":
      return {
        code: "R",
        className: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
    case "copied":
      return {
        code: "C",
        className: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
      };
    case "modified":
    case "other":
      return {
        code: "M",
        className: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
      };
  }
}

function UnifiedDiffView({
  diff,
  truncated,
}: {
  readonly diff: string;
  readonly truncated: boolean;
}) {
  const lines = useMemo(
    () =>
      diff.length > 0
        ? diff.split("\n").map((text, offset) => ({ id: `${offset}:${text.slice(0, 24)}`, text }))
        : [],
    [diff],
  );
  if (lines.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
        No textual diff available for this branch.
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-xl border border-border/75 bg-background/90">
      <div className="max-h-80 overflow-auto font-mono text-[11px] leading-[1.45]">
        {lines.map((entry) => {
          const line = entry.text;
          const isHeader =
            line.startsWith("diff --git") ||
            line.startsWith("index ") ||
            line.startsWith("--- ") ||
            line.startsWith("+++ ");
          const isHunk = line.startsWith("@@");
          const isAdd = !isHeader && line.startsWith("+");
          const isDel = !isHeader && line.startsWith("-");
          return (
            <div
              key={entry.id}
              className={cn(
                "whitespace-pre px-3 py-[1px]",
                isHeader && "bg-muted/70 font-semibold text-foreground/85",
                isHunk && "bg-sky-500/10 text-sky-700 dark:text-sky-300",
                isAdd && "bg-emerald-500/10 text-emerald-800 dark:text-emerald-200",
                isDel && "bg-rose-500/10 text-rose-800 dark:text-rose-200",
                !isHeader && !isHunk && !isAdd && !isDel && "text-muted-foreground",
              )}
            >
              {line.length > 0 ? line : " "}
            </div>
          );
        })}
      </div>
      {truncated ? (
        <div className="border-t border-border/70 bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
          Diff output truncated for performance. Open the item branch to inspect the full patch.
        </div>
      ) : null}
    </div>
  );
}

function ReleaseItemCard({
  item,
  tagStyles,
  selectable,
  selected,
  onToggleSelected,
  busy,
  onShipSingle,
  onReject,
}: {
  readonly item: VibeReleasePreviewItem;
  readonly tagStyles?: VibeTagStylesMap | undefined;
  readonly selectable: boolean;
  readonly selected: boolean;
  readonly onToggleSelected?: (() => void) | undefined;
  readonly busy: boolean;
  readonly onShipSingle?: (() => void) | undefined;
  readonly onReject?: ((feedback: string) => Promise<void>) | undefined;
}) {
  const [expanded, setExpanded] = useState(selectable);
  const [showDiff, setShowDiff] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectFeedback, setRejectFeedback] = useState("");
  const [submittingReject, setSubmittingReject] = useState(false);

  const isResolvingConflict = item.status === "working" || item.status === "reviewing";

  return (
    <div
      className={cn(
        "rounded-2xl border bg-card/90 shadow-2xs transition-colors",
        item.mergeStatus === "conflict"
          ? "border-amber-500/40"
          : selectable && selected
            ? "border-emerald-500/40"
            : "border-border/80",
      )}
    >
      <div className="flex items-start gap-2.5 p-3.5">
        {selectable && onToggleSelected ? (
          <input
            type="checkbox"
            checked={selected}
            disabled={busy}
            aria-label={`Include ${item.title} in release`}
            onChange={onToggleSelected}
            className="mt-1 size-4 shrink-0 rounded border-border accent-emerald-600"
          />
        ) : null}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
            >
              {expanded ? (
                <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate text-sm font-semibold text-foreground">{item.title}</span>
            </button>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {item.lowestGrade ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <ShieldCheckIcon className="size-2.5" />
                  {item.lowestGrade}
                </span>
              ) : null}
              {!selectable ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                  {isResolvingConflict
                    ? "Auto-resolving conflict & re-verifying…"
                    : `Merging into ${item.baseBranch ?? "base"}…`}
                </span>
              ) : item.mergeStatus === "clean" ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2Icon className="size-2.5" />
                  Clean merge
                </span>
              ) : item.mergeStatus === "conflict" ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                  <AlertTriangleIcon className="size-2.5" />
                  Auto-conflict resolution needed
                </span>
              ) : null}
            </div>
          </div>

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            {item.priority ? (
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-none",
                  resolvePriorityPresentation(item.priority, tagStyles).badgeClassName,
                )}
              >
                {resolvePriorityPresentation(item.priority, tagStyles).label}
              </span>
            ) : null}
            {item.itemType ? (
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-none",
                  resolveItemTypePresentation(item.itemType, tagStyles).badgeClassName,
                )}
              >
                {resolveItemTypePresentation(item.itemType, tagStyles).label}
              </span>
            ) : null}
            {item.tags.map((tag) => (
              <span
                key={tag}
                className={cn(
                  "inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none",
                  vibeCustomTagClassName(tag, tagStyles),
                )}
              >
                {tag}
              </span>
            ))}
            {item.branch ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 font-mono text-[10px]">
                <GitBranchIcon className="size-2.5" />
                {item.branch}
              </span>
            ) : null}
            <span className="tabular-nums">
              {item.files.length} {item.files.length === 1 ? "file" : "files"}
            </span>
            <span className="font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
              +{item.totalAdditions}
            </span>
            <span className="font-mono tabular-nums text-rose-700 dark:text-rose-400">
              -{item.totalDeletions}
            </span>
          </div>

          {expanded ? (
            <div className="mt-3 flex flex-col gap-3 border-t border-border/60 pt-3">
              {item.error ? (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                  Could not inspect git diff: {item.error}
                </div>
              ) : null}

              {item.mergeStatus === "conflict" ? (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                  <div className="font-medium">
                    Conflicts detected against <code className="font-mono">{item.baseBranch}</code>
                  </div>
                  <p className="mt-0.5 text-[11px] opacity-90">
                    When shipped, Solla will automatically hand the conflict back to the Builder to
                    merge, resolve, test, re-review, and finish landing without manual git work.
                  </p>
                  {item.conflictFiles.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {item.conflictFiles.map((filePath) => (
                        <span
                          key={filePath}
                          className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px]"
                        >
                          {filePath}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {item.reviewSummary ? (
                <div className="rounded-xl border border-border/60 bg-muted/25 px-3 py-2 text-xs leading-relaxed text-foreground/90">
                  <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Reviewer verdict
                  </div>
                  {item.reviewSummary}
                </div>
              ) : null}

              {item.commits.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    <GitCommitHorizontalIcon className="size-3" />
                    Commits ({item.commits.length})
                  </div>
                  <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-muted/20 px-2.5 py-2">
                    {item.commits.map((commit) => (
                      <div
                        key={commit.hash}
                        className="flex items-baseline gap-2 text-xs leading-snug"
                      >
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {commit.shortHash}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-foreground/90">
                          {commit.subject}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {item.files.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      <FileDiffIcon className="size-3" />
                      Changed files ({item.files.length})
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => setShowDiff((prev) => !prev)}
                    >
                      {showDiff ? "Hide diff" : "View diff"}
                    </Button>
                  </div>
                  <div className="max-h-44 overflow-y-auto rounded-xl border border-border/60 bg-muted/20 p-1.5">
                    {item.files.map((file) => {
                      const badge = fileStatusBadge(file.status);
                      return (
                        <div
                          key={file.path}
                          className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs hover:bg-muted/50"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={cn(
                                "inline-flex size-4 shrink-0 items-center justify-center rounded font-mono text-[10px] font-semibold",
                                badge.className,
                              )}
                            >
                              {badge.code}
                            </span>
                            <span className="truncate font-mono text-[11px] text-foreground/90">
                              {file.path}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
                            {file.additions > 0 ? (
                              <span className="text-emerald-700 dark:text-emerald-400">
                                +{file.additions}
                              </span>
                            ) : null}
                            {file.deletions > 0 ? (
                              <span className="text-rose-700 dark:text-rose-400">
                                -{file.deletions}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {showDiff ? (
                <UnifiedDiffView diff={item.diff} truncated={item.diffTruncated} />
              ) : null}

              {selectable ? (
                <div className="flex flex-col gap-2 pt-1">
                  {rejecting ? (
                    <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-muted/25 p-2.5">
                      <Textarea
                        size="sm"
                        rows={2}
                        placeholder="Optional feedback for the Builder before sending back…"
                        value={rejectFeedback}
                        onChange={(event) => setRejectFeedback(event.target.value)}
                      />
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={submittingReject}
                          onClick={() => {
                            setRejecting(false);
                            setRejectFeedback("");
                          }}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={submittingReject}
                          onClick={async () => {
                            if (!onReject) return;
                            setSubmittingReject(true);
                            try {
                              await onReject(rejectFeedback);
                              setRejecting(false);
                              setRejectFeedback("");
                            } finally {
                              setSubmittingReject(false);
                            }
                          }}
                        >
                          <RotateCcwIcon className="size-3" />
                          {submittingReject ? "Sending back…" : "Send back to Builder"}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      {onReject ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => setRejecting(true)}
                        >
                          <RotateCcwIcon className="size-3" />
                          Send back
                        </Button>
                      ) : null}
                      {onShipSingle ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={onShipSingle}
                        >
                          <RocketIcon className="size-3" />
                          Ship only this
                        </Button>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ReleaseHistoryRow({ entry }: { readonly entry: VibeReleaseHistoryEntry }) {
  const timestamp = entry.shippedAt ?? entry.createdAt;
  const formattedTime = useMemo(() => {
    const date = new Date(timestamp);
    return Number.isNaN(date.getTime())
      ? timestamp
      : date.toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        });
  }, [timestamp]);

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border/75 bg-card/80 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold",
              entry.status === "shipped"
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                : "bg-sky-500/15 text-sky-700 dark:text-sky-300",
            )}
          >
            {entry.status === "shipped" ? (
              <CheckCircle2Icon className="size-2.5" />
            ) : (
              <RocketIcon className="size-2.5" />
            )}
            {entry.status === "shipped" ? "Shipped" : "Shipping…"}
          </span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
            {entry.autoApproved ? "Auto-approved" : "Approved"}
          </span>
          {entry.baseBranch ? (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
              <GitBranchIcon className="size-3" />
              {entry.baseBranch}
            </span>
          ) : null}
        </div>
        <span className="text-[11px] text-muted-foreground">{formattedTime}</span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {entry.itemTitles.map((title, offset) => (
          <span
            key={`${entry.releaseId}:${entry.itemIds[offset] ?? title}`}
            className="rounded-md border border-border/70 bg-background/70 px-2 py-0.5 text-xs text-foreground/90"
          >
            {title}
          </span>
        ))}
      </div>

      {entry.landedCommits.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
          <span>Commits:</span>
          {entry.landedCommits.map((commit) => (
            <span key={commit} className="rounded bg-muted/70 px-1.5 py-0.5">
              {commit.slice(0, 8)}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function VibeReleaseDialog({
  open,
  onOpenChange,
  environmentId,
  projectId,
  projectTitle,
  releaseApproval,
  tagStyles,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly releaseApproval: VibeReleaseApprovalMode;
  readonly tagStyles?: VibeTagStylesMap | undefined;
}) {
  const previewAtom = useMemo(
    () => vibeEnvironment.releasePreview({ environmentId, input: { projectId } }),
    [environmentId, projectId],
  );
  const previewResult = useAtomValue(previewAtom);
  const refreshPreview = useAtomRefresh(previewAtom);
  const preview = Option.getOrNull(AsyncResult.value(previewResult));
  const loading = AsyncResult.isInitial(previewResult);

  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const shipRelease = useAtomCommand(vibeEnvironment.shipRelease, { reportFailure: false });
  const rejectReleaseItem = useAtomCommand(vibeEnvironment.rejectReleaseItem, {
    reportFailure: false,
  });

  const [tab, setTab] = useState<"current" | "history">("current");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<VibeItemId>>(new Set());
  const [busy, setBusy] = useState(false);

  // Refresh git preview whenever the dialog opens.
  useEffect(() => {
    if (open) {
      refreshPreview();
    }
  }, [open, refreshPreview]);

  // Keep selected staged IDs synced (default to selecting all newly staged items).
  const stagedIdsKey = (preview?.stagedItems ?? []).map((item) => item.itemId).join(",");
  useEffect(() => {
    if (!preview) return;
    setSelectedIds(new Set(preview.stagedItems.map((item) => item.itemId)));
  }, [preview, stagedIdsKey]);

  const effectiveApproval: VibeReleaseApprovalMode = preview?.releaseApproval ?? releaseApproval;
  const stagedItems = preview?.stagedItems ?? [];
  const shippingItems = preview?.shippingItems ?? [];
  const recentReleases = preview?.recentReleases ?? [];
  const overlappingFiles = preview?.overlappingFiles ?? [];

  const handleToggleApproval = async (mode: VibeReleaseApprovalMode) => {
    if (mode === effectiveApproval || busy) return;
    setBusy(true);
    try {
      const result = await updateBoard({
        environmentId,
        input: { projectId, releaseApproval: mode },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not update release mode",
          description: failure instanceof Error ? failure.message : String(failure),
        });
      } else {
        toastManager.add({
          type: "success",
          title:
            mode === "auto" ? "Auto-approve releases enabled" : "Manual release approval enabled",
          description:
            mode === "auto"
              ? "Passed worktree items will merge automatically with auto-conflict resolution."
              : "Passed worktree items will stage here for your inspection before landing.",
        });
        refreshPreview();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleShip = async (itemIds?: ReadonlyArray<VibeItemId>) => {
    const targets = itemIds ?? [...selectedIds];
    if (targets.length === 0 || busy) return;
    setBusy(true);
    try {
      const result = await shipRelease({
        environmentId,
        input: { projectId, itemIds: [...targets] },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not ship release",
          description: failure instanceof Error ? failure.message : String(failure),
        });
      } else {
        toastManager.add({
          type: "success",
          title: `Shipping ${targets.length} ${targets.length === 1 ? "item" : "items"}`,
          description:
            "Merging into the base branch sequentially. Any conflicts will be resolved automatically by the Builder.",
        });
        refreshPreview();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async (itemId: VibeItemId, feedback: string) => {
    const result = await rejectReleaseItem({
      environmentId,
      input: {
        itemId,
        ...(feedback.trim().length > 0 ? { feedback: feedback.trim() } : {}),
      },
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Could not send item back",
        description: failure instanceof Error ? failure.message : String(failure),
      });
    } else {
      toastManager.add({
        type: "info",
        title: "Sent back to Builder",
        description: "The Builder will apply your feedback and resubmit for review.",
      });
      refreshPreview();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader className="gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div className="flex items-center gap-2.5">
              <span className="inline-flex size-8 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300">
                <RocketIcon className="size-4" />
              </span>
              <div>
                <DialogTitle className="text-base">Release · {projectTitle}</DialogTitle>
                <DialogDescription className="text-xs">
                  Inspect staged worktree diffs, approve and ship to{" "}
                  <code className="font-mono">{preview?.baseBranch ?? "base branch"}</code>, or
                  enable auto-approve with automatic conflict resolution.
                </DialogDescription>
              </div>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => refreshPreview()}
            >
              <RefreshCwIcon className="size-3" />
              Refresh diff
            </Button>
          </div>

          {/* Mode + Tabs bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div
              role="tablist"
              aria-label="Release sections"
              className="grid grid-cols-2 gap-1 rounded-xl border border-border/75 bg-muted/45 p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === "current"}
                onClick={() => setTab("current")}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition-colors",
                  tab === "current"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <RocketIcon className="size-3" />
                Current release
                {stagedItems.length + shippingItems.length > 0 ? (
                  <span className="rounded-full bg-emerald-500/15 px-1.5 text-[10px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
                    {stagedItems.length + shippingItems.length}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "history"}
                onClick={() => setTab("history")}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition-colors",
                  tab === "history"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <HistoryIcon className="size-3" />
                History
                {recentReleases.length > 0 ? (
                  <span className="rounded-full bg-muted px-1.5 text-[10px] font-medium tabular-nums text-muted-foreground">
                    {recentReleases.length}
                  </span>
                ) : null}
              </button>
            </div>

            <div className="inline-flex items-center gap-1 rounded-xl border border-border/75 bg-muted/35 p-1 text-xs">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleToggleApproval("manual")}
                className={cn(
                  "rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors",
                  effectiveApproval === "manual"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Approve manually
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleToggleApproval("auto")}
                className={cn(
                  "inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors",
                  effectiveApproval === "auto"
                    ? "bg-emerald-500/15 text-emerald-700 shadow-xs dark:text-emerald-300"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <SparklesIcon className="size-3" />
                Auto-approve
              </button>
            </div>
          </div>
        </DialogHeader>

        <DialogPanel className="flex flex-col gap-3">
          {loading && !preview ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              Inspecting staged worktree branches…
            </div>
          ) : tab === "history" ? (
            recentReleases.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border/70 px-6 py-10 text-center text-xs text-muted-foreground">
                No releases shipped yet. Passed worktree items appear here once approved and merged.
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                {recentReleases.map((entry) => (
                  <ReleaseHistoryRow key={entry.releaseId} entry={entry} />
                ))}
              </div>
            )
          ) : (
            <>
              {/* Release summary strip */}
              {preview ? (
                <div className="grid grid-cols-2 gap-2 rounded-2xl border border-border/75 bg-muted/25 p-3 sm:grid-cols-4">
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Target branch
                    </div>
                    <div className="mt-0.5 flex items-center gap-1 font-mono text-xs font-semibold text-foreground">
                      <GitBranchIcon className="size-3 text-muted-foreground" />
                      {preview.baseBranch ?? "Shared folder"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Ready to ship
                    </div>
                    <div className="mt-0.5 text-xs font-semibold tabular-nums text-foreground">
                      {stagedItems.length} staged
                      {shippingItems.length > 0 ? ` · ${shippingItems.length} shipping` : ""}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Files touched
                    </div>
                    <div className="mt-0.5 text-xs font-semibold tabular-nums text-foreground">
                      {preview.totalFiles} {preview.totalFiles === 1 ? "file" : "files"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Diff size
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-xs font-semibold tabular-nums">
                      <span className="text-emerald-700 dark:text-emerald-400">
                        +{preview.totalAdditions}
                      </span>
                      <span className="text-rose-700 dark:text-rose-400">
                        -{preview.totalDeletions}
                      </span>
                    </div>
                  </div>
                </div>
              ) : null}

              {overlappingFiles.length > 0 ? (
                <div className="flex items-start gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2.5 text-xs text-sky-900 dark:text-sky-200">
                  <SparklesIcon className="mt-0.5 size-3.5 shrink-0" />
                  <div>
                    <div className="font-medium">
                      {overlappingFiles.length}{" "}
                      {overlappingFiles.length === 1 ? "file overlaps" : "files overlap"} across
                      staged branches
                    </div>
                    <p className="mt-0.5 text-[11px] opacity-90">
                      Branches merge sequentially into{" "}
                      <code className="font-mono">{preview?.baseBranch}</code>. If a later branch
                      conflicts with an earlier one, its Builder automatically merges, resolves
                      conflicts, re-verifies, and finishes landing.
                    </p>
                  </div>
                </div>
              ) : null}

              {shippingItems.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-sky-700 dark:text-sky-300">
                    Shipping now ({shippingItems.length})
                  </div>
                  {shippingItems.map((item) => (
                    <ReleaseItemCard
                      key={item.itemId}
                      item={item}
                      tagStyles={tagStyles}
                      selectable={false}
                      selected={false}
                      busy={busy}
                    />
                  ))}
                </div>
              ) : null}

              {stagedItems.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
                      Staged for release ({stagedItems.length})
                    </span>
                    {stagedItems.length > 1 ? (
                      <button
                        type="button"
                        className="text-[11px] font-medium text-muted-foreground hover:text-foreground"
                        onClick={() => {
                          if (selectedIds.size === stagedItems.length) {
                            setSelectedIds(new Set());
                          } else {
                            setSelectedIds(new Set(stagedItems.map((item) => item.itemId)));
                          }
                        }}
                      >
                        {selectedIds.size === stagedItems.length ? "Deselect all" : "Select all"}
                      </button>
                    ) : null}
                  </div>
                  {stagedItems.map((item) => (
                    <ReleaseItemCard
                      key={item.itemId}
                      item={item}
                      tagStyles={tagStyles}
                      selectable
                      selected={selectedIds.has(item.itemId)}
                      onToggleSelected={() => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.itemId)) next.delete(item.itemId);
                          else next.add(item.itemId);
                          return next;
                        });
                      }}
                      busy={busy}
                      onShipSingle={() => void handleShip([item.itemId])}
                      onReject={(feedback) => handleReject(item.itemId, feedback)}
                    />
                  ))}
                </div>
              ) : shippingItems.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-border/70 px-6 py-10 text-center">
                  <div className="mx-auto mb-2 flex size-9 items-center justify-center rounded-full bg-muted/70 text-muted-foreground">
                    <RocketIcon className="size-4" />
                  </div>
                  <div className="text-xs font-semibold text-foreground">
                    {effectiveApproval === "auto"
                      ? "Auto-approve releases is active"
                      : "No items staged for release yet"}
                  </div>
                  <p className="mx-auto mt-1 max-w-md text-[11px] leading-relaxed text-muted-foreground">
                    {effectiveApproval === "auto"
                      ? "Passed worktree items automatically merge into your base branch and resolve any conflicts end-to-end. Switch to Approve manually anytime to review diffs before shipping."
                      : "Once an item passes independent review in its worktree, it lands here so you can inspect commits, files, and diffs before shipping."}
                  </p>
                </div>
              ) : null}
            </>
          )}
        </DialogPanel>

        <DialogFooter className="flex-wrap items-center justify-between gap-2 sm:justify-between">
          <span className="text-[11px] text-muted-foreground">
            {stagedItems.length > 0
              ? `${selectedIds.size} of ${stagedItems.length} staged ${stagedItems.length === 1 ? "item" : "items"} selected`
              : effectiveApproval === "auto"
                ? "Auto-approve enabled"
                : "Manual release approval"}
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            {tab === "current" && stagedItems.length > 0 ? (
              <Button
                type="button"
                disabled={busy || selectedIds.size === 0}
                onClick={() => void handleShip()}
              >
                <RocketIcon className="size-3.5" />
                {busy ? "Shipping…" : `Approve & Ship (${selectedIds.size})`}
              </Button>
            ) : null}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
