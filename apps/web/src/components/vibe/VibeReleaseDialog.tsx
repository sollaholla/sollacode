import { VibeGroupedItemList } from "./VibeMergeGroup";
import { VibeHeldItemList, VibeMergeAnywayDialog } from "./VibeMergeHold";
import { VibeRequiredResourcesSelector } from "./VibeHostResources";
import { VibeSharedProvider } from "./VibeSharedProvider";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ProviderDriverKind,
  VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH,
  VIBE_MAX_DEPLOY_WORKFLOW_FILES,
  VIBE_MAX_DEPLOY_COMPUTERS,
  VIBE_MAX_PRE_INSTALL_DRAIN_MINUTES,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderAccountSwitchState,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
  type VibeBoardSnapshot,
  type VibeDeployMode,
  type VibeDeployQueuePolicy,
  type VibeResourceEstimate,
  type VibeDeployWorkflowFile,
  type VibeItemId,
  type VibeMergeHeldItem,
  type VibeReleaseApprovalMode,
  type VibeReleaseChangedFile,
  type VibeReleaseHistoryEntry,
  type VibeReleaseId,
  type VibeReleasePreviewItem,
  type VibeStopPausedDeployMode,
  type VibeTagStylesMap,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import {
  describeVibeMergeGroup,
  buildLatestActiveDeployByScope,
  buildLatestDeployedByScope,
  findNewerActiveDeployFromMap,
  findSupersedingDeployedReleaseFromMap,
  hasUnacknowledgedDeployFailure,
  isActiveDeploy,
  isVibeReleaseContentCompacted,
  hasVibeDeployConfig,
  resolveVibeItemWorkflowChats,
  resolveVibeReleaseItemChats,
  resolveVibeReleaseLegacyFallbackScope,
  sameVibeWorkspacePath,
  vibeActivationBlocker,
  validateVibeDeployWorkflowPath,
  type VibeWorkflowChatEntry,
} from "@t3tools/shared/vibe";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CloudUploadIcon,
  FileCode2Icon,
  FileDiffIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  LoaderCircleIcon,
  PauseCircleIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RocketIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useIsMobile } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import {
  getCustomModelOptionsByInstance,
  selectAppModelWithHighEffort,
} from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { VibeCollapsibleText } from "./VibeCollapsibleText";
import { VibeSkipReviewBadge } from "./VibeSkipReview";
import { resolveReleaseEntryCarriedProvenance } from "./vibeCarriedReleaseProvenance";
import { VibeMarkDeployedDialog } from "./VibeMarkDeployedDialog";
import { ReleaseHistoryRow, VibeReleaseHistoryPages } from "./VibeReleaseHistory";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { VibeRepositoryPicker } from "./VibeRepositoryPicker";
import { VibeWorkflowChatStrip } from "./VibeWorkflowChatLinks";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_LONG_FORM_TEXTAREA_INNER_CLASS,
  VIBE_TEXTAREA_CLASS,
} from "./vibeFieldStyles";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { RequestProviderAccountAction } from "../chat/providerAccountActions";
import { ProviderAccountSwitcher } from "../chat/ProviderAccountSwitcher";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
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
      <div className="max-h-80 overflow-auto font-mono text-caption leading-[1.45]">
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
        <div className="border-t border-border/70 bg-muted/40 px-3 py-1.5 text-caption text-muted-foreground">
          Diff output truncated for performance. Open the item branch to inspect the full patch.
        </div>
      ) : null}
    </div>
  );
}

/** The tickets that ship when this one does: its whole merge group, or just itself. */
const shippedTogether = (item: VibeReleasePreviewItem): ReadonlyArray<VibeItemId> =>
  item.mergeGroup?.members.map((member) => member.itemId) ?? [item.itemId];

function ReleaseItemCard({
  environmentId,
  item,
  workspaceRoot,
  tagStyles,
  workflowChats,
  selectable,
  selected,
  onToggleSelected,
  busy,
  onShipSingle,
  onReject,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: VibeReleasePreviewItem;
  readonly workspaceRoot?: string | undefined;
  readonly tagStyles?: VibeTagStylesMap | undefined;
  readonly workflowChats?: ReadonlyArray<VibeWorkflowChatEntry> | undefined;
  readonly selectable: boolean;
  readonly selected: boolean;
  readonly onToggleSelected?: (() => void) | undefined;
  readonly busy: boolean;
  readonly onShipSingle?: (() => void) | undefined;
  readonly onReject?: ((feedback: string) => Promise<void>) | undefined;
  readonly onOpenThread?: ((threadId: ThreadId, parent?: ThreadId) => void) | undefined;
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
            aria-label={`Include ${item.title} in merge`}
            onChange={onToggleSelected}
            className="mt-1 size-4 shrink-0 rounded border-border accent-emerald-600"
          />
        ) : null}

        <div className="min-w-0 flex-1">
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:justify-between sm:gap-2">
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="flex min-w-0 flex-1 items-start gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring sm:items-center"
            >
              {expanded ? (
                <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground sm:mt-0" />
              ) : (
                <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground sm:mt-0" />
              )}
              <span className="max-sm:line-clamp-2 text-sm font-semibold leading-snug text-foreground sm:truncate">
                {item.title}
              </span>
            </button>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {item.lowestGrade ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-micro font-semibold text-emerald-700 dark:text-emerald-300">
                  <ShieldCheckIcon className="size-2.5" />
                  {item.lowestGrade}
                </span>
              ) : item.skipReview ? (
                <VibeSkipReviewBadge label="Review skipped" />
              ) : null}
              {!selectable ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-micro font-medium text-sky-700 dark:text-sky-300">
                  {isResolvingConflict
                    ? "Auto-resolving conflict & re-verifying…"
                    : `Merging into ${redactSensitiveTextInline(item.baseBranch ?? "base")}…`}
                </span>
              ) : item.mergeStatus === "clean" ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-micro font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2Icon className="size-2.5" />
                  Clean merge
                </span>
              ) : item.mergeStatus === "conflict" ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-micro font-medium text-amber-800 dark:text-amber-300">
                  <AlertTriangleIcon className="size-2.5" />
                  Auto-conflict resolution needed
                </span>
              ) : null}
            </div>
          </div>

          {item.mergeGroup ? (
            <p className="mt-1 wrap-anywhere text-xs leading-relaxed text-muted-foreground">
              {describeVibeMergeGroup({ itemId: item.itemId, mergeGroup: item.mergeGroup })}
            </p>
          ) : null}

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground">
            {item.priority ? (
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-1.5 py-0.5 text-micro font-semibold leading-none",
                  resolvePriorityPresentation(item.priority, tagStyles).badgeClassName,
                )}
              >
                {resolvePriorityPresentation(item.priority, tagStyles).label}
              </span>
            ) : null}
            {item.itemType ? (
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-1.5 py-0.5 text-micro font-semibold leading-none",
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
                  "inline-flex rounded-full border px-1.5 py-0.5 text-micro font-medium leading-none",
                  vibeCustomTagClassName(tag, tagStyles),
                )}
              >
                {tag}
              </span>
            ))}
            {item.branch ? (
              <span
                title={redactSensitiveTextInline(item.branch)}
                className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 font-mono text-micro"
              >
                <GitBranchIcon className="size-2.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 truncate">
                  <RedactedInlineText text={item.branch} />
                </span>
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

          {workflowChats && workflowChats.length > 0 && (!selectable || expanded) ? (
            <div className="mt-2">
              <VibeWorkflowChatStrip
                environmentId={environmentId}
                chats={workflowChats}
                onOpenThread={onOpenThread}
                ariaLabel={`Workflow chats for ${item.title}`}
              />
            </div>
          ) : null}

          {expanded ? (
            <div className="mt-3 flex flex-col gap-3 border-t border-border/60 pt-3">
              {item.error ? (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs leading-snug text-amber-800 dark:text-amber-300">
                  <VibeCollapsibleText
                    text={`Could not inspect git diff: ${item.error}`}
                    expandLabel="Show full error"
                  />
                </div>
              ) : null}

              {item.mergeStatus === "conflict" ? (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                  <div className="font-medium">
                    Conflicts detected against{" "}
                    <code className="font-mono">
                      <RedactedInlineText text={item.baseBranch ?? ""} />
                    </code>
                  </div>
                  <p className="mt-0.5 text-caption opacity-90">
                    When merged, Solla will automatically hand the conflict back to the Builder to
                    merge, resolve, test, re-review, and finish landing without manual git work.
                  </p>
                  {item.conflictFiles.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {item.conflictFiles.map((filePath) => (
                        <span
                          key={filePath}
                          className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-micro"
                        >
                          {filePath}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {item.reviewSummary ? (
                <div className="min-w-0 rounded-xl border border-border/60 bg-muted/25 px-3 py-2 text-xs leading-relaxed text-foreground/90">
                  <div className={cn(SECTION_LABEL_CLASS, "mb-1 text-muted-foreground")}>
                    Reviewer verdict
                  </div>
                  <div
                    tabIndex={0}
                    aria-label="Reviewer verdict"
                    className="max-h-40 min-w-0 overflow-x-hidden overflow-y-auto pr-0.5 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <ChatMarkdown
                      text={item.reviewSummary}
                      cwd={workspaceRoot}
                      environmentId={environmentId}
                      lineBreaks
                      minSemanticHeadingLevel={4}
                      className="chat-markdown-compact text-xs leading-relaxed text-foreground/90"
                    />
                  </div>
                </div>
              ) : item.skipReview && !item.lowestGrade ? (
                <div
                  data-slot="vibe-release-skipped-review"
                  className="min-w-0 rounded-xl border border-violet-500/30 bg-violet-500/8 px-3 py-2 text-xs leading-relaxed text-violet-900 dark:text-violet-200"
                >
                  <div
                    className={cn(
                      SECTION_LABEL_CLASS,
                      "mb-0.5 text-violet-700 dark:text-violet-300",
                    )}
                  >
                    Review skipped (no Reviewer grades)
                  </div>
                  <p className="text-caption leading-snug">
                    This ticket bypassed the Reviewer stage on hand-in and has no Reviewer grades.
                    Inspect the diff below before merging.
                  </p>
                </div>
              ) : null}

              {item.commits.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div
                    className={cn(
                      SECTION_LABEL_CLASS,
                      "flex items-center gap-1 text-muted-foreground",
                    )}
                  >
                    <GitCommitHorizontalIcon className="size-3" />
                    Commits ({item.commits.length})
                  </div>
                  <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-muted/20 px-2.5 py-2">
                    {item.commits.map((commit) => (
                      <div
                        key={commit.hash}
                        className="flex items-baseline gap-2 text-xs leading-snug"
                      >
                        <span className="shrink-0 font-mono text-micro text-muted-foreground">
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
                    <span
                      className={cn(
                        SECTION_LABEL_CLASS,
                        "flex items-center gap-1 text-muted-foreground",
                      )}
                    >
                      <FileDiffIcon className="size-3" />
                      Changed files ({item.files.length})
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="h-6 px-2"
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
                                "inline-flex size-4 shrink-0 items-center justify-center rounded font-mono text-micro font-semibold",
                                badge.className,
                              )}
                            >
                              {badge.code}
                            </span>
                            <span className="truncate font-mono text-caption text-foreground/90">
                              {file.path}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5 font-mono text-micro tabular-nums">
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
                        aria-label={`Rejection feedback for ${item.title}`}
                        placeholder="Optional feedback for the Builder before sending back…"
                        value={rejectFeedback}
                        onChange={(event) => setRejectFeedback(event.target.value)}
                        textareaClassName={VIBE_TEXTAREA_CLASS}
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
                          {item.mergeGroup ? "Merge together" : "Merge only this"}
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

const CUSTOM_BRANCH_VALUE = "__custom_branch__";

function TabModeChip({
  mode,
  label,
  className,
}: {
  readonly mode: "auto" | "auto-inactive" | "manual";
  readonly label: string;
  readonly className?: string | undefined;
}) {
  return (
    <span
      data-slot="tab-mode-chip"
      data-mode={mode}
      title={label}
      className={cn(
        "inline-flex h-4 shrink-0 items-center justify-center gap-0.5 rounded-full px-1 text-micro font-semibold leading-none md:px-1.5",
        mode === "auto"
          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
          : mode === "auto-inactive"
            ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
            : "bg-muted text-muted-foreground",
        className,
      )}
    >
      {mode === "manual" ? (
        <PlayIcon className="size-2.5 shrink-0" aria-hidden="true" />
      ) : (
        <SparklesIcon className="size-2.5 shrink-0" aria-hidden="true" />
      )}
      <span className="max-md:sr-only">{label}</span>
    </span>
  );
}

function TabCountChip({
  count,
  tone,
  title,
  srPrefix,
  icon,
}: {
  readonly count: number;
  readonly tone: "emerald" | "sky" | "amber" | "rose" | "muted";
  readonly title: string;
  readonly srPrefix?: string | undefined;
  readonly icon?: "clock" | "alert" | undefined;
}) {
  return (
    <span
      data-slot="tab-count-chip"
      title={title}
      className={cn(
        "inline-flex h-4 shrink-0 items-center justify-center gap-0.5 rounded-full text-micro font-semibold leading-none tabular-nums",
        icon ? "px-1" : "px-1.5",
        tone === "emerald"
          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
          : tone === "sky"
            ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
            : tone === "amber"
              ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
              : tone === "rose"
                ? "bg-rose-500/15 text-rose-700 dark:text-rose-300"
                : "bg-muted text-muted-foreground",
      )}
    >
      {icon === "clock" ? (
        <ClockIcon className="size-2.5 shrink-0" aria-hidden="true" />
      ) : icon === "alert" ? (
        <AlertTriangleIcon className="size-2.5 shrink-0" aria-hidden="true" />
      ) : null}
      {srPrefix ? <span className="sr-only">{srPrefix}</span> : null}
      {count}
    </span>
  );
}

function AutomationModeControl({
  legend,
  groupAriaLabel,
  value,
  autoLabel,
  manualLabel,
  autoTitle,
  manualTitle,
  autoDisabled = false,
  autoInactive = false,
  busy,
  description,
  onChange,
}: {
  readonly legend: string;
  readonly groupAriaLabel: string;
  readonly value: "auto" | "manual";
  readonly autoLabel: string;
  readonly manualLabel: string;
  readonly autoTitle?: string | undefined;
  readonly manualTitle?: string | undefined;
  readonly autoDisabled?: boolean | undefined;
  readonly autoInactive?: boolean | undefined;
  readonly busy: boolean;
  readonly description: string;
  readonly onChange: (mode: "auto" | "manual") => void;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5 border-0 p-0">
      <legend className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>{legend}</legend>
      <div
        role="group"
        aria-label={groupAriaLabel}
        className="grid w-full grid-cols-2 items-center gap-1 rounded-xl border border-border/75 bg-muted/45 p-1 text-xs sm:inline-flex sm:w-fit"
      >
        <button
          type="button"
          disabled={busy || autoDisabled}
          aria-pressed={value === "auto" && !autoInactive}
          title={autoTitle}
          onClick={() => onChange("auto")}
          className={cn(
            "inline-flex min-h-8 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-7",
            value === "auto"
              ? autoInactive
                ? "bg-amber-500/15 text-amber-700 shadow-xs dark:text-amber-300"
                : "bg-emerald-500/15 text-emerald-700 shadow-xs dark:text-emerald-300"
              : autoDisabled
                ? "text-muted-foreground"
                : "text-muted-foreground hover:text-foreground",
          )}
        >
          <SparklesIcon className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{autoLabel}</span>
        </button>
        <button
          type="button"
          disabled={busy}
          aria-pressed={value === "manual"}
          title={manualTitle}
          onClick={() => onChange("manual")}
          className={cn(
            "inline-flex min-h-8 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-7",
            value === "manual"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <PlayIcon className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{manualLabel}</span>
        </button>
      </div>
      <p className="text-caption leading-relaxed text-muted-foreground">{description}</p>
    </fieldset>
  );
}

function TabSectionHeading({
  title,
  tone = "muted",
  aside,
}: {
  readonly title: string;
  readonly tone?: "muted" | "emerald" | "sky" | "rose" | undefined;
  readonly aside?: React.ReactNode | undefined;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <h3
        className={cn(
          SECTION_LABEL_CLASS,
          tone === "emerald"
            ? "text-emerald-700 dark:text-emerald-300"
            : tone === "sky"
              ? "text-sky-700 dark:text-sky-300"
              : tone === "rose"
                ? "text-rose-700 dark:text-rose-300"
                : "text-muted-foreground",
        )}
      >
        {title}
      </h3>
      {aside ? <div className="flex flex-wrap items-center gap-2">{aside}</div> : null}
    </div>
  );
}

function TabEmptyState({
  icon,
  title,
  description,
  role,
}: {
  readonly icon: React.ReactNode;
  readonly title: string;
  readonly description?: string | undefined;
  readonly role?: "status" | undefined;
}) {
  return (
    <div
      role={role}
      className="rounded-2xl border border-dashed border-border/70 px-6 py-8 text-center"
    >
      <div className="mx-auto mb-2 flex size-9 items-center justify-center rounded-full bg-muted/70 text-muted-foreground">
        {icon}
      </div>
      <div className="text-xs font-semibold text-foreground">{title}</div>
      {description ? (
        <p className="mx-auto mt-1 max-w-md text-caption leading-relaxed text-muted-foreground">
          {description}
        </p>
      ) : null}
    </div>
  );
}

const closedPreviewAtom = Atom.make(AsyncResult.initial<never, never>());

export function VibeReleaseDialog({
  open,
  initialTab,
  initialHistoryReleaseId,
  heldReleaseIds,
  canMergeAnyway = false,
  onOpenChange,
  onCloseComplete,
  environmentId,
  projectId,
  projectTitle,
  workspaceRoot,
  repositorySnapshot,
  releaseApproval,
  releaseModelSelection,
  fallbackReleaseSelection,
  deployMode,
  deployQueuePolicy,
  autoDeploySettleMinutes,
  preInstallDrainMinutes,
  deployWorkflowFiles,
  deployPrompt,
  deployModelSelection,
  recentReleases: liveRecentReleases,
  failedDeployTotal,
  activeDeployTotal,
  instanceEntries,
  envProviders,
  environmentSettings,
  tagStyles,
  onInspectItem,
  onOpenThread,
  activeAccountSwitch,
  addingAccount,
  environmentLabel,
  onSwitchReleaseProviderAccount,
  onSwitchDeployProviderAccount,
  onSignInAccount,
  onAddReleaseAccount,
  onAddDeployAccount,
  onRemoveAccount,
  onManageAccounts,
  onShowAccountSwitch,
}: {
  readonly open: boolean;
  readonly initialHistoryReleaseId?: VibeReleaseId | undefined;
  readonly heldReleaseIds?: ReadonlyArray<VibeReleaseId> | undefined;
  readonly initialTab?: "current" | "deploy" | "history" | undefined;
  /** Whether this board's computer can merge a held ticket without waiting. */
  readonly canMergeAnyway?: boolean | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCloseComplete?: (() => void) | undefined;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly workspaceRoot?: string | undefined;
  readonly repositorySnapshot?: VibeBoardSnapshot;
  readonly releaseApproval: VibeReleaseApprovalMode;
  readonly releaseModelSelection?: ModelSelection | null | undefined;
  readonly fallbackReleaseSelection?: ModelSelection | undefined;
  readonly deployQueuePolicy?: VibeDeployQueuePolicy | undefined;
  readonly autoDeploySettleMinutes?: number | undefined;
  readonly preInstallDrainMinutes?: number | undefined;
  readonly deployMode?: VibeDeployMode | undefined;
  readonly deployWorkflowFiles?: ReadonlyArray<string> | undefined;
  readonly deployPrompt?: string | null | undefined;
  readonly deployModelSelection?: ModelSelection | null | undefined;
  readonly recentReleases?: ReadonlyArray<VibeReleaseHistoryEntry> | undefined;
  readonly failedDeployTotal?: number | undefined;
  readonly activeDeployTotal?: number | undefined;
  readonly instanceEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly envProviders?: ReadonlyArray<ServerProvider> | undefined;
  readonly environmentSettings?: UnifiedSettings | undefined;
  readonly tagStyles?: VibeTagStylesMap | undefined;
  readonly onInspectItem?: ((itemId: VibeItemId) => void) | undefined;
  readonly onOpenThread?: ((threadId: ThreadId, parent?: ThreadId) => void) | undefined;
  readonly activeAccountSwitch?: ProviderAccountSwitchState | null | undefined;
  readonly addingAccount?: boolean | undefined;
  readonly environmentLabel?: string | null | undefined;
  readonly onSwitchReleaseProviderAccount?: RequestProviderAccountAction | undefined;
  readonly onSwitchDeployProviderAccount?: RequestProviderAccountAction | undefined;
  readonly onSignInAccount?: ((instanceId: ProviderInstanceId) => void) | undefined;
  readonly onAddReleaseAccount?: ((preferredModel: string) => Promise<boolean>) | undefined;
  readonly onAddDeployAccount?: ((preferredModel: string) => Promise<boolean>) | undefined;
  readonly onRemoveAccount?:
    | ((instanceId: ProviderInstanceId) => void | Promise<unknown>)
    | undefined;
  readonly onManageAccounts?: (() => void) | undefined;
  readonly onShowAccountSwitch?: (() => void) | undefined;
}) {
  const idPrefix = useId();
  const isMobile = useIsMobile();
  const [mobileDeploySettingsExpanded, setMobileDeploySettingsExpanded] = useState(false);
  const [mobileReleaseSettingsExpanded, setMobileReleaseSettingsExpanded] = useState(false);
  const currentTabId = `${idPrefix}-tab-current`;
  const deployTabId = `${idPrefix}-tab-deploy`;
  const historyTabId = `${idPrefix}-tab-history`;
  const panelId = `${idPrefix}-tabpanel`;
  const settleInputId = `${idPrefix}-settle-minutes`;
  const drainInputId = `${idPrefix}-drain-minutes`;
  const drainHelpId = `${idPrefix}-drain-help`;
  const deployComputersLabelId = `${idPrefix}-deploy-computers`;
  const deployComputersHelpId = `${idPrefix}-deploy-computers-help`;
  const fastReleaseLabelId = `${idPrefix}-fast-release`;
  const fastReleaseHelpId = `${idPrefix}-fast-release-help`;
  const fastDeployLabelId = `${idPrefix}-fast-deploy`;
  const fastDeployHelpId = `${idPrefix}-fast-deploy-help`;
  const workflowInputId = `${idPrefix}-workflow-file`;
  const workflowErrorId = `${idPrefix}-workflow-error`;
  const deployPromptId = `${idPrefix}-deploy-prompt`;
  const versionInputId = `${idPrefix}-release-version`;

  const [historyReleaseId, setHistoryReleaseId] = useState(initialHistoryReleaseId);
  const previewAtom = useMemo(
    () =>
      open
        ? vibeEnvironment.releasePreview({
            environmentId,
            input: {
              projectId,
              ...(historyReleaseId === undefined ? {} : { releaseId: historyReleaseId }),
            },
          })
        : closedPreviewAtom,
    [environmentId, open, projectId, historyReleaseId],
  );
  const suggestionsAtom = useMemo(
    () =>
      open
        ? vibeEnvironment.repositorySuggestions({ environmentId, input: { projectId } })
        : closedPreviewAtom,
    [environmentId, open, projectId],
  );
  const suggestions = Option.getOrNull(AsyncResult.value(useAtomValue(suggestionsAtom))) ?? [];
  const previewResult = useAtomValue(previewAtom);
  const refreshPreview = useAtomRefresh(previewAtom);
  const preview = Option.getOrNull(AsyncResult.value(previewResult));
  const loading = AsyncResult.isInitial(previewResult);

  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const shipRelease = useAtomCommand(vibeEnvironment.shipRelease, { reportFailure: false });
  const rejectReleaseItem = useAtomCommand(vibeEnvironment.rejectReleaseItem, {
    reportFailure: false,
  });
  const acknowledgeDeployFailure = useAtomCommand(vibeEnvironment.acknowledgeDeployFailure, {
    reportFailure: false,
  });
  const resumePausedDeploy = useAtomCommand(vibeEnvironment.resumePausedDeploy, {
    reportFailure: false,
  });
  const stopPausedDeploy = useAtomCommand(vibeEnvironment.stopPausedDeploy, {
    reportFailure: false,
  });
  const deployRelease = useAtomCommand(vibeEnvironment.deployRelease, { reportFailure: false });
  const [pendingStopPausedDeploy, setPendingStopPausedDeploy] = useState<{
    readonly entry: VibeReleaseHistoryEntry;
    readonly mode: VibeStopPausedDeployMode;
  } | null>(null);
  const [stopPausedNote, setStopPausedNote] = useState("");
  const [submittingStopPaused, setSubmittingStopPaused] = useState(false);
  const stopPausedTriggerRef = useRef<HTMLElement | null>(null);
  const stopPausedNoteId = `${idPrefix}-stop-paused-note`;
  const [markDeployedEntry, setMarkDeployedEntry] = useState<VibeReleaseHistoryEntry | null>(null);
  const markDeployedTriggerRef = useRef<HTMLElement | null>(null);

  const [tab, setTab] = useState<"current" | "deploy" | "history">(initialTab ?? "current");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<VibeItemId>>(new Set());
  const [busy, setBusy] = useState(false);
  const actionGuard = usePendingActionGuard();
  const [deployingReleaseId, setDeployingReleaseId] = useState<VibeReleaseId | null>(null);
  const [optimisticQueuedReleaseIds, setOptimisticQueuedReleaseIds] = useState<
    ReadonlySet<VibeReleaseId>
  >(() => new Set());
  const optimisticQueuedReleaseSigsRef = useRef<Map<VibeReleaseId, string>>(new Map());
  const [optimisticWorkspaceDeployQueued, setOptimisticWorkspaceDeployQueued] = useState(false);
  const optimisticWorkspaceDeployRef = useRef(false);
  const optimisticTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [checkingRepository, setCheckingRepository] = useState(false);
  const [updatedRepository, setUpdatedRepository] = useState<VibeBoardSnapshot | null>(null);
  const [customBranchMode, setCustomBranchMode] = useState(false);
  const [customBranchInput, setCustomBranchInput] = useState("");
  const [versionInput, setVersionInput] = useState("");
  const [deployDrafts, setDeployDrafts] = useState(
    () =>
      new Map<
        string,
        {
          files: ReadonlyArray<string>;
          prompt: string;
          input: string;
          error: string | null;
        }
      >(),
  );
  const [clearDeployRoot, setClearDeployRoot] = useState<string>();
  const tabButtonRefs = useRef<Record<"current" | "deploy" | "history", HTMLButtonElement | null>>({
    current: null,
    deploy: null,
    history: null,
  });

  // The query mounts on open. Reset transient controls once per opening.
  const prevDialogOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevDialogOpenRef.current;
    prevDialogOpenRef.current = open;
    if (!open) {
      setMobileDeploySettingsExpanded(false);
      setMobileReleaseSettingsExpanded(false);
      setPendingStopPausedDeploy(null);
      setStopPausedNote("");
      setMarkDeployedEntry(null);
      return;
    }
    if (justOpened) {
      setHistoryReleaseId(initialHistoryReleaseId);
      setCustomBranchMode(false);
      setUpdatedRepository(null);
      setClearDeployRoot(undefined);
      if (initialTab) {
        setTab(initialTab);
      }
    }
  }, [open, initialTab, initialHistoryReleaseId]);

  const stagedIdsKey = (preview?.stagedItems ?? []).map((item) => item.itemId).join("\n");
  useEffect(() => {
    setSelectedIds(new Set(stagedIdsKey ? (stagedIdsKey.split("\n") as VibeItemId[]) : []));
  }, [stagedIdsKey]);

  const currentSnapshot =
    updatedRepository &&
    (!repositorySnapshot || updatedRepository.board.updatedAt > repositorySnapshot.board.updatedAt)
      ? updatedRepository
      : repositorySnapshot;
  const previewHasNewerSettings = Boolean(
    preview?.boardUpdatedAt &&
    currentSnapshot &&
    preview.boardUpdatedAt > currentSnapshot.board.updatedAt,
  );
  const previewMatchesUpdate =
    !currentSnapshot ||
    previewHasNewerSettings ||
    (preview != null &&
      (preview.gitRepoPath ?? null) === (currentSnapshot.gitRepoPath ?? null) &&
      (preview.deployWorkspacePath ?? null) === (currentSnapshot.deployWorkspacePath ?? null));
  const repository = preview && previewMatchesUpdate ? preview : currentSnapshot;
  const scopedSnapshot =
    !previewHasNewerSettings &&
    currentSnapshot &&
    ((currentSnapshot.deployWorkspaceRoot == null && repository?.deployWorkspaceRoot == null) ||
      sameVibeWorkspacePath(currentSnapshot.deployWorkspaceRoot, repository?.deployWorkspaceRoot))
      ? currentSnapshot
      : undefined;
  const previewRootKey = JSON.stringify([
    currentSnapshot?.gitRepoPath,
    currentSnapshot?.deployWorkspacePath,
  ]);
  const observedRootKey = useRef(previewRootKey);
  useEffect(() => {
    const previous = observedRootKey.current;
    observedRootKey.current = previewRootKey;
    if (open && previous !== previewRootKey) refreshPreview();
  }, [open, previewRootKey, refreshPreview]);

  const canRelease = preview?.usesWorktrees === true && previewMatchesUpdate;
  const deployRoot = repository?.deployWorkspaceRoot ?? repository?.workspaceRoot ?? workspaceRoot;

  const selectWorkspace = async (
    path: string | null,
    purpose: "git" | "deploy",
  ): Promise<string | null> => {
    setCheckingRepository(true);
    try {
      const result = await updateBoard({
        environmentId,
        input: {
          projectId,
          ...(purpose === "git"
            ? {
                gitRepoPath: path,
                ...(repository ? { expectedGitRepoPath: repository.gitRepoPath ?? null } : {}),
              }
            : {
                deployWorkspacePath: path,
                ...(deployRoot ? { expectedWorkspaceRoot: deployRoot } : {}),
              }),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        return failure instanceof Error ? failure.message : String(failure);
      }
      if (result.value?.board) setUpdatedRepository(result.value);
      setCustomBranchMode(false);
      setVersionInput("");
      return null;
    } finally {
      setCheckingRepository(false);
    }
  };

  const effectiveApproval: VibeReleaseApprovalMode = preview?.releaseApproval ?? releaseApproval;
  const effectiveAutoReleaseReview = preview?.autoReleaseReview ?? true;
  const effectiveFastRelease = preview?.fastRelease ?? currentSnapshot?.board.fastRelease ?? false;
  const effectiveTargetBranch =
    preview && previewMatchesUpdate
      ? (preview.targetBranch ?? preview.baseBranch)
      : (currentSnapshot?.board.targetBranch ?? currentSnapshot?.baseBranch ?? null);
  const availableBranches = preview?.availableBranches ?? [];
  const stagedItems = canRelease ? (preview?.stagedItems ?? []) : [];
  const heldItems = canRelease ? (preview?.heldItems ?? []) : [];
  const groupedItems = canRelease ? (preview?.groupedItems ?? []) : [];
  const [mergeAnywayHeld, setMergeAnywayHeld] = useState<VibeMergeHeldItem | null>(null);
  const mergeAnywayTriggerRef = useRef<HTMLElement | null>(null);
  const boardPaused = currentSnapshot?.board.status === "paused";
  const blockerTitle = useMemo(
    () => vibeActivationBlocker(currentSnapshot?.items ?? [])?.title,
    [currentSnapshot?.items],
  );
  const shippingItems = preview?.shippingItems ?? [];
  const recentReleases = useMemo(() => {
    const entries = liveRecentReleases ?? preview?.recentReleases ?? [];
    const unique = new Map<VibeReleaseId, VibeReleaseHistoryEntry>();
    for (const entry of entries) {
      if (activeDeployTotal === 0 && isActiveDeploy(entry)) continue;
      if (!unique.has(entry.releaseId) || isActiveDeploy(entry)) unique.set(entry.releaseId, entry);
    }
    return [...unique.values()];
  }, [liveRecentReleases, preview?.recentReleases, activeDeployTotal]);
  const liveFocused = recentReleases.find((release) => release.releaseId === historyReleaseId);
  const savedFocused =
    preview?.focusedRelease?.releaseId === historyReleaseId ? preview?.focusedRelease : undefined;
  const liveFocusedCompacted = liveFocused ? isVibeReleaseContentCompacted(liveFocused) : false;
  const focused =
    liveFocused && savedFocused
      ? {
          ...savedFocused,
          ...liveFocused,
          itemIds:
            !liveFocusedCompacted && liveFocused.itemIds.length > 0
              ? liveFocused.itemIds
              : savedFocused.itemIds.length > 0
                ? savedFocused.itemIds
                : liveFocused.itemIds,
          itemTitles:
            !liveFocusedCompacted && liveFocused.itemTitles.length > 0
              ? liveFocused.itemTitles
              : savedFocused.itemTitles,
          landedCommits:
            !liveFocusedCompacted && liveFocused.landedCommits.length > 0
              ? liveFocused.landedCommits
              : savedFocused.landedCommits,
          ...(liveFocused.deployStatus === savedFocused.deployStatus &&
          liveFocused.deployThreadId === savedFocused.deployThreadId
            ? {
                deployError: liveFocused.deployError ?? savedFocused.deployError,
                deploySummary: liveFocused.deploySummary ?? savedFocused.deploySummary,
              }
            : {}),
        }
      : (liveFocused ?? savedFocused);
  const historyEntries =
    historyReleaseId !== undefined
      ? focused
        ? [focused]
        : []
      : heldReleaseIds
        ? recentReleases.filter((entry) => heldReleaseIds.includes(entry.releaseId))
        : recentReleases;
  const overlappingFiles = preview?.overlappingFiles ?? [];

  const scopedPreview = previewMatchesUpdate ? preview : undefined;
  const usePreviewSettings = currentSnapshot != null && scopedSnapshot == null;
  const effectiveDeployMode: VibeDeployMode =
    scopedSnapshot?.board.deployMode ??
    (usePreviewSettings ? scopedPreview?.deployMode : (deployMode ?? scopedPreview?.deployMode)) ??
    "manual";
  const queuePolicy =
    scopedSnapshot?.board.deployQueuePolicy ??
    (usePreviewSettings
      ? scopedPreview?.deployQueuePolicy
      : (deployQueuePolicy ?? scopedPreview?.deployQueuePolicy)) ??
    "every";
  const settleMinutes =
    scopedSnapshot?.board.autoDeploySettleMinutes ??
    (usePreviewSettings
      ? scopedPreview?.autoDeploySettleMinutes
      : (autoDeploySettleMinutes ?? scopedPreview?.autoDeploySettleMinutes)) ??
    0;
  const fastDeploy = scopedSnapshot?.board.fastDeploy ?? scopedPreview?.fastDeploy ?? false;
  const drainMinutes =
    scopedSnapshot?.board.preInstallDrainMinutes ??
    (usePreviewSettings
      ? scopedPreview?.preInstallDrainMinutes
      : (preInstallDrainMinutes ?? scopedPreview?.preInstallDrainMinutes)) ??
    0;
  const alsoInstallsOn =
    scopedSnapshot?.board.deployAlsoInstallsOn ?? scopedPreview?.deployAlsoInstallsOn ?? [];
  // A chosen computer stays listed while it is not connected, so it can be removed.
  const connectedComputerIds = new Set(
    scopedPreview?.connectedComputers?.map((computer) => computer.environmentId),
  );
  const deployComputers = [
    ...(scopedPreview?.connectedComputers ?? []),
    ...alsoInstallsOn.filter((computer) => !connectedComputerIds.has(computer.environmentId)),
  ];
  const savedWorkflowFiles =
    scopedSnapshot?.board.deployWorkflowFiles ??
    (usePreviewSettings
      ? scopedPreview?.deployWorkflowFiles
      : (deployWorkflowFiles ?? scopedPreview?.deployWorkflowFiles)) ??
    [];
  const savedDeployPrompt = scopedSnapshot
    ? (scopedSnapshot.board.deployPrompt ?? "")
    : !usePreviewSettings && deployPrompt !== undefined
      ? (deployPrompt ?? "")
      : (scopedPreview?.deployPrompt ?? "");
  const savedWorkflowFilesKey = savedWorkflowFiles.join("\n");

  const deployConfigured = hasVibeDeployConfig({
    deployWorkflowFiles: savedWorkflowFiles,
    deployPrompt: savedDeployPrompt,
  });
  const savedDraft = {
    files: savedWorkflowFiles,
    prompt: savedDeployPrompt,
    input: "",
    error: null,
  };
  const draft = (deployRoot ? deployDrafts.get(deployRoot) : undefined) ?? savedDraft;
  const {
    files: draftWorkflowFiles,
    prompt: draftDeployPrompt,
    input: workflowFileInput,
    error: workflowFileError,
  } = draft;
  const editDraft = (edit: (current: typeof draft) => typeof draft) => {
    if (!deployRoot) return;
    setDeployDrafts((current) => {
      const next = new Map(current);
      next.set(deployRoot, edit(current.get(deployRoot) ?? savedDraft));
      return next;
    });
  };
  const clearDraft = () => {
    if (!deployRoot) return;
    setDeployDrafts((current) => {
      const next = new Map(current);
      next.delete(deployRoot);
      return next;
    });
  };
  const setDraftWorkflowFiles = (files: React.SetStateAction<ReadonlyArray<string>>) =>
    editDraft((current) => ({
      ...current,
      files: typeof files === "function" ? files(current.files) : files,
    }));
  const setDraftDeployPrompt = (prompt: string) => editDraft((current) => ({ ...current, prompt }));
  const setWorkflowFileInput = (input: string) => editDraft((current) => ({ ...current, input }));
  const setWorkflowFileError = (error: string | null) =>
    editDraft((current) => ({ ...current, error }));
  const deployInstructionsDirty =
    draftWorkflowFiles.join("\n") !== savedWorkflowFilesKey ||
    draftDeployPrompt.trim() !== savedDeployPrompt.trim() ||
    workflowFileInput.trim().length > 0;
  const canAutoDeploy =
    repository?.usesWorktrees === true &&
    sameVibeWorkspacePath(deployRoot, repository.repositoryRoot);
  const activeDeployments = recentReleases.filter(isActiveDeploy);
  const pausedDeployCount = activeDeployments.filter(
    (entry) => entry.deployStatus === "running" && entry.deployPaused != null,
  ).length;
  const activeDeployCount = activeDeployTotal ?? activeDeployments.length;
  const nonPausedActiveDeployCount = Math.max(0, activeDeployCount - pausedDeployCount);
  const hasRunningNonPausedDeploy = activeDeployments.some(
    (entry) => entry.deployStatus === "running" && entry.deployPaused == null,
  );
  const pastReleases = recentReleases.filter((entry) => !isActiveDeploy(entry));
  const recentFailures = recentReleases.filter(hasUnacknowledgedDeployFailure);
  const failedDeployCount = failedDeployTotal ?? recentFailures.length;
  // Board-wide totals, history pagination, and acknowledgment shipped together.
  const supportsHistoryPaging = failedDeployTotal !== undefined;
  const deployHistory = pastReleases.filter(
    (entry) =>
      (entry.status === "shipped" && !hasUnacknowledgedDeployFailure(entry)) ||
      entry.pendingAutoDeploy ||
      entry.deployApprovalRequired,
  );

  const effectiveReleaseSelection = releaseModelSelection ?? fallbackReleaseSelection ?? null;
  const explicitDeployModelSelection = scopedSnapshot
    ? (scopedSnapshot.board.deployModelSelection ?? null)
    : !usePreviewSettings && deployModelSelection !== undefined
      ? deployModelSelection
      : (scopedPreview?.deployModelSelection ?? null);
  const effectiveDeploySelection =
    explicitDeployModelSelection ?? effectiveReleaseSelection ?? null;
  const releaseModelOptionsByInstance = useMemo(() => {
    if (!environmentSettings || !envProviders || !effectiveReleaseSelection) {
      return new Map();
    }
    return getCustomModelOptionsByInstance(
      environmentSettings,
      envProviders,
      effectiveReleaseSelection.instanceId,
      effectiveReleaseSelection.model,
    );
  }, [effectiveReleaseSelection, envProviders, environmentSettings]);
  const activeReleaseEntry = useMemo(
    () =>
      (instanceEntries ?? []).find(
        (entry) => entry.instanceId === effectiveReleaseSelection?.instanceId,
      ) ?? null,
    [effectiveReleaseSelection?.instanceId, instanceEntries],
  );
  const deployModelOptionsByInstance = useMemo(() => {
    if (!environmentSettings || !envProviders || !effectiveDeploySelection) {
      return new Map();
    }
    return getCustomModelOptionsByInstance(
      environmentSettings,
      envProviders,
      effectiveDeploySelection.instanceId,
      effectiveDeploySelection.model,
    );
  }, [effectiveDeploySelection, envProviders, environmentSettings]);
  const activeDeployEntry = useMemo(
    () =>
      (instanceEntries ?? []).find(
        (entry) => entry.instanceId === effectiveDeploySelection?.instanceId,
      ) ?? null,
    [effectiveDeploySelection?.instanceId, instanceEntries],
  );

  const handleSaveTargetBranch = async (branch: string | null) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await updateBoard({
        environmentId,
        input: {
          projectId,
          targetBranch: branch,
          ...(repository?.repositoryRoot
            ? { expectedRepositoryRoot: repository.repositoryRoot }
            : {}),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not update target branch",
          description: redactSensitiveTextInline(
            failure instanceof Error ? failure.message : String(failure),
          ),
        });
      } else {
        setCustomBranchMode(false);
        setCustomBranchInput("");
        toastManager.add({
          type: "success",
          title: `Merge target set to ${redactSensitiveTextInline(branch ?? preview?.baseBranch ?? "default branch")}`,
        });
        refreshPreview();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSaveReleaseModel = async (next: ModelSelection | null) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await updateBoard({
        environmentId,
        input: { projectId, releaseModelSelection: next },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not update Merge Agent model",
          description: redactSensitiveTextInline(
            failure instanceof Error ? failure.message : String(failure),
          ),
        });
      } else {
        toastManager.add({
          type: "success",
          title: next ? "Updated Merge Agent model" : "Merge Agent set to match Reviewer",
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleReleaseReview = async (enabled: boolean) => {
    await actionGuard.run("release-settings", async () => {
      setBusy(true);
      try {
        const result = await updateBoard({
          environmentId,
          input: { projectId, autoReleaseReview: enabled },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not update Merge Agent setting",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        } else {
          refreshPreview();
        }
      } finally {
        setBusy(false);
      }
    });
  };

  const handleToggleFastRelease = async (enabled: boolean) => {
    await actionGuard.run("release-settings", async () => {
      setBusy(true);
      try {
        const result = await updateBoard({
          environmentId,
          input: { projectId, fastRelease: enabled },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not update the merge audit mode",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        } else {
          refreshPreview();
        }
      } finally {
        setBusy(false);
      }
    });
  };

  const handleToggleApproval = async (mode: VibeReleaseApprovalMode) => {
    if (mode === effectiveApproval) return;
    await actionGuard.run("release-settings", async () => {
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
            title: "Could not update merge mode",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        } else {
          toastManager.add({
            type: "success",
            title: mode === "auto" ? "Auto-merge enabled" : "Manual merge enabled",
            description:
              mode === "auto"
                ? "Staged items will automatically enter the Merge workflow and merge."
                : "Staged items stay on their worktrees in the Staged lane until you merge them.",
          });
          refreshPreview();
        }
      } finally {
        setBusy(false);
      }
    });
  };

  const handleShip = async (itemIds?: ReadonlyArray<VibeItemId>) => {
    const targets = itemIds ?? [...selectedIds];
    if (targets.length === 0 || checkingRepository || !canRelease) return;
    await actionGuard.run("ship-release", async () => {
      setBusy(true);
      try {
        const trimmedVersion = versionInput.trim();
        const result = await shipRelease({
          environmentId,
          input: {
            projectId,
            itemIds: [...targets],
            ...(preview?.repositoryRoot ? { repositoryRoot: preview.repositoryRoot } : {}),
            ...(effectiveTargetBranch ? { targetBranch: effectiveTargetBranch } : {}),
            ...(trimmedVersion.length > 0 ? { releaseVersion: trimmedVersion } : {}),
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not start merge",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
          // It may have been refused over a hold set since, which the list then shows.
          refreshPreview();
        } else {
          setVersionInput("");
          toastManager.add({
            type: "success",
            title: `Merging ${targets.length} ${targets.length === 1 ? "item" : "items"} → ${redactSensitiveTextInline(effectiveTargetBranch ?? "base branch")}`,
            description: effectiveAutoReleaseReview
              ? "Merge Agent is auditing each candidate merge, checking conflicts & prior reviews, and assigning the version tag."
              : "Merging directly into the target branch.",
          });
          refreshPreview();
        }
      } finally {
        setBusy(false);
      }
    });
  };

  const handleReject = async (itemId: VibeItemId, feedback: string) => {
    await actionGuard.run(`reject-item:${itemId}`, async () => {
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
          description: redactSensitiveTextInline(
            failure instanceof Error ? failure.message : String(failure),
          ),
        });
      } else {
        toastManager.add({
          type: "info",
          title: "Sent back to Builder",
          description: "The Builder will apply your feedback and resubmit for review.",
        });
        refreshPreview();
      }
    });
  };

  const saveDeploySettings = async (
    change:
      | { deployMode: VibeDeployMode }
      | { deployQueuePolicy: VibeDeployQueuePolicy }
      | { deployRequiredResources: readonly VibeResourceEstimate[] }
      | { autoDeploySettleMinutes: number }
      | { preInstallDrainMinutes: number }
      | { deployAlsoInstallsOn: readonly EnvironmentId[] }
      | { fastDeploy: boolean },
  ) => {
    const mode = "deployMode" in change ? change.deployMode : undefined;
    if ((mode && mode === effectiveDeployMode) || (!mode && !deployRoot)) return;
    await actionGuard.run("deploy-settings", async () => {
      setBusy(true);
      try {
        const result = await updateBoard({
          environmentId,
          input: {
            projectId,
            ...change,
            ...(deployRoot ? { expectedWorkspaceRoot: deployRoot } : {}),
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: mode ? "Could not update deploy mode" : "Could not update deploy queue",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        } else {
          toastManager.add({
            type: "success",
            title: !mode
              ? "fastDeploy" in change
                ? change.fastDeploy
                  ? "Fast deploys on"
                  : "Standard deploys on"
                : "preInstallDrainMinutes" in change
                  ? change.preInstallDrainMinutes > 0
                    ? `Deploys wait up to ${change.preInstallDrainMinutes} min for running Vibe work`
                    : "Deploys start without waiting"
                  : "deployAlsoInstallsOn" in change
                    ? change.deployAlsoInstallsOn.length > 0
                      ? "Computers this deploy installs on saved"
                      : "Deploys install on this computer only"
                    : "autoDeploySettleMinutes" in change
                      ? change.autoDeploySettleMinutes > 0
                        ? `Auto-deploy delay set to ${change.autoDeploySettleMinutes} min`
                        : "Auto-deploy delay removed"
                      : "Deploy queue saved"
              : mode === "auto"
                ? "Auto-deploy enabled"
                : "Manual deploy enabled",
            description: !mode
              ? "fastDeploy" in change
                ? change.fastDeploy
                  ? "The Deploy Agent skips optional tests and verification in this directory."
                  : "The Deploy Agent runs every workflow step, including tests and verification."
                : "deployAlsoInstallsOn" in change
                  ? "The pre-install wait covers running Vibe work on every chosen computer."
                  : "autoDeploySettleMinutes" in change
                    ? change.autoDeploySettleMinutes > 0
                      ? "Updated waiting deploys and future auto-deploys in this directory."
                      : "Waiting deploys in this directory can start immediately."
                    : "deployQueuePolicy" in change && change.deployQueuePolicy === "every"
                      ? "Waiting deploys in this directory can start immediately."
                      : "Applies to future approvals in this directory."
              : mode === "auto"
                ? "Completed merges will automatically launch the Deploy Agent when deploy instructions are configured."
                : "Pending auto-deploys for this directory are disarmed while their merges are still running.",
          });
          refreshPreview();
        }
      } finally {
        setBusy(false);
      }
    });
  };

  const handleSaveDeployModel = async (next: ModelSelection | null) => {
    await actionGuard.run("deploy-settings", async () => {
      setBusy(true);
      try {
        const result = await updateBoard({
          environmentId,
          input: {
            projectId,
            deployModelSelection: next,
            ...(deployRoot ? { expectedWorkspaceRoot: deployRoot } : {}),
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not update Deploy Agent model",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        } else {
          toastManager.add({
            type: "success",
            title: next ? "Updated Deploy Agent model" : "Deploy Agent set to match Merge Agent",
          });
          refreshPreview();
        }
      } finally {
        setBusy(false);
      }
    });
  };

  const handleAddWorkflowFile = () => {
    const checked = validateVibeDeployWorkflowPath(workflowFileInput);
    if (!checked.ok) {
      setWorkflowFileError(checked.detail);
      return;
    }
    if (draftWorkflowFiles.includes(checked.normalized)) {
      setWorkflowFileInput("");
      setWorkflowFileError(null);
      return;
    }
    if (draftWorkflowFiles.length >= VIBE_MAX_DEPLOY_WORKFLOW_FILES) {
      setWorkflowFileError(
        `At most ${VIBE_MAX_DEPLOY_WORKFLOW_FILES} deploy workflow files are allowed.`,
      );
      return;
    }
    setDraftWorkflowFiles((prev) => [...prev, checked.normalized]);
    setWorkflowFileInput("");
    setWorkflowFileError(null);
  };

  const handleMoveWorkflowFile = (index: number, direction: -1 | 1) => {
    setDraftWorkflowFiles((prev) => {
      const targetIndex = index + direction;
      if (targetIndex < 0 || targetIndex >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      if (moved === undefined) return prev;
      next.splice(targetIndex, 0, moved);
      return next;
    });
  };

  const handleSaveDeployInstructions = async () => {
    if (!deployRoot) return;
    await actionGuard.run("deploy-settings", async () => {
      let nextWorkflowFiles = draftWorkflowFiles;
      const pendingPath = workflowFileInput.trim();
      if (pendingPath.length > 0) {
        const checked = validateVibeDeployWorkflowPath(pendingPath);
        if (!checked.ok) {
          setWorkflowFileError(checked.detail);
          return;
        }
        if (!nextWorkflowFiles.includes(checked.normalized)) {
          if (nextWorkflowFiles.length >= VIBE_MAX_DEPLOY_WORKFLOW_FILES) {
            setWorkflowFileError(
              `At most ${VIBE_MAX_DEPLOY_WORKFLOW_FILES} deploy workflow files are allowed.`,
            );
            return;
          }
          nextWorkflowFiles = [...nextWorkflowFiles, checked.normalized];
        }
        setDraftWorkflowFiles(nextWorkflowFiles);
        setWorkflowFileInput("");
        setWorkflowFileError(null);
      }
      setBusy(true);
      try {
        const trimmedPrompt = draftDeployPrompt.trim();
        const result = await updateBoard({
          environmentId,
          input: {
            projectId,
            expectedWorkspaceRoot: deployRoot,
            deployWorkflowFiles: nextWorkflowFiles as ReadonlyArray<VibeDeployWorkflowFile>,
            deployPrompt: trimmedPrompt.length > 0 ? trimmedPrompt : null,
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not save deploy instructions",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        } else {
          if (result.value?.board) setUpdatedRepository(result.value);
          clearDraft();
          setClearDeployRoot(undefined);
          toastManager.add({
            type: "success",
            title: "Saved deploy instructions",
          });
          refreshPreview();
        }
      } finally {
        setBusy(false);
      }
    });
  };

  const handleClearDeployConfig = async () => {
    if (!clearDeployRoot || !sameVibeWorkspacePath(clearDeployRoot, deployRoot)) return;
    const targetRoot = clearDeployRoot;
    await actionGuard.run("deploy-settings", async () => {
      setClearDeployRoot(undefined);
      setBusy(true);
      try {
        const result = await updateBoard({
          environmentId,
          input: {
            projectId,
            expectedWorkspaceRoot: targetRoot,
            deployMode: "manual",
            deployQueuePolicy: "every",
            autoDeploySettleMinutes: 0,
            preInstallDrainMinutes: 0,
            ...(alsoInstallsOn.length > 0 ? { deployAlsoInstallsOn: [] } : {}),
            deployWorkflowFiles: [],
            deployPrompt: null,
            deployModelSelection: null,
            fastDeploy: false,
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not clear deploy configuration",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        } else {
          if (result.value?.board) setUpdatedRepository(result.value);
          clearDraft();
          toastManager.add({
            type: "success",
            title: "Cleared deploy configuration",
          });
          refreshPreview();
        }
      } finally {
        setBusy(false);
      }
    });
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const order: ReadonlyArray<"current" | "deploy" | "history"> = ["current", "deploy", "history"];
    const currentIndex = order.indexOf(tab);
    let nextTab: "current" | "deploy" | "history" | null = null;
    if (event.key === "ArrowRight") {
      nextTab = order[(currentIndex + 1) % order.length] ?? null;
    } else if (event.key === "ArrowLeft") {
      nextTab = order[(currentIndex - 1 + order.length) % order.length] ?? null;
    } else if (event.key === "Home") {
      nextTab = order[0] ?? null;
    } else if (event.key === "End") {
      nextTab = order[order.length - 1] ?? null;
    }
    if (nextTab !== null) {
      event.preventDefault();
      setTab(nextTab);
      tabButtonRefs.current[nextTab]?.focus();
    }
  };

  const releaseDeploySignature = (entry: VibeReleaseHistoryEntry | undefined): string =>
    entry
      ? `${entry.deployStatus ?? "none"}|${entry.deployPaused?.at ?? ""}|${entry.deployNotBefore ?? ""}|${entry.deployStartedAt ?? ""}|${entry.deployCompletedAt ?? ""}|${entry.deployThreadId ?? ""}|${entry.deployApprovalRequired ? "1" : "0"}`
      : "missing";

  const clearOptimisticReleaseQueued = (releaseId: VibeReleaseId) => {
    const timer = optimisticTimersRef.current.get(releaseId);
    if (timer !== undefined) {
      clearTimeout(timer);
      optimisticTimersRef.current.delete(releaseId);
    }
    if (optimisticQueuedReleaseSigsRef.current.delete(releaseId)) {
      setOptimisticQueuedReleaseIds(new Set(optimisticQueuedReleaseSigsRef.current.keys()));
    }
  };

  const latchOptimisticReleaseQueued = (releaseId: VibeReleaseId, baselineSignature: string) => {
    const existingTimer = optimisticTimersRef.current.get(releaseId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }
    optimisticQueuedReleaseSigsRef.current.set(releaseId, baselineSignature);
    setOptimisticQueuedReleaseIds(new Set(optimisticQueuedReleaseSigsRef.current.keys()));
    const timer = setTimeout(() => {
      clearOptimisticReleaseQueued(releaseId);
    }, 20_000);
    optimisticTimersRef.current.set(releaseId, timer);
  };

  const clearOptimisticWorkspaceQueued = () => {
    const timer = optimisticTimersRef.current.get("__workspace__");
    if (timer !== undefined) {
      clearTimeout(timer);
      optimisticTimersRef.current.delete("__workspace__");
    }
    optimisticWorkspaceDeployRef.current = false;
    setOptimisticWorkspaceDeployQueued(false);
  };

  const latchOptimisticWorkspaceQueued = () => {
    const existingTimer = optimisticTimersRef.current.get("__workspace__");
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }
    optimisticWorkspaceDeployRef.current = true;
    setOptimisticWorkspaceDeployQueued(true);
    const timer = setTimeout(() => {
      clearOptimisticWorkspaceQueued();
    }, 20_000);
    optimisticTimersRef.current.set("__workspace__", timer);
  };

  useEffect(() => {
    return () => {
      for (const timer of optimisticTimersRef.current.values()) {
        clearTimeout(timer);
      }
      optimisticTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (optimisticWorkspaceDeployRef.current && activeDeployCount > 0) {
      clearOptimisticWorkspaceQueued();
    }
  }, [activeDeployCount]);

  useEffect(() => {
    if (optimisticQueuedReleaseSigsRef.current.size === 0) return;
    const byId = new Map(recentReleases.map((entry) => [entry.releaseId, entry] as const));
    let changed = false;
    for (const [releaseId, baselineSignature] of Array.from(
      optimisticQueuedReleaseSigsRef.current.entries(),
    )) {
      const entry = byId.get(releaseId);
      const isActiveNonSettling =
        entry !== undefined &&
        ((entry.deployStatus === "queued" && !entry.deployNotBefore) ||
          entry.deployStatus === "running");
      if (!entry || isActiveNonSettling || releaseDeploySignature(entry) !== baselineSignature) {
        const timer = optimisticTimersRef.current.get(releaseId);
        if (timer !== undefined) {
          clearTimeout(timer);
          optimisticTimersRef.current.delete(releaseId);
        }
        optimisticQueuedReleaseSigsRef.current.delete(releaseId);
        changed = true;
      }
    }
    if (changed) {
      setOptimisticQueuedReleaseIds(new Set(optimisticQueuedReleaseSigsRef.current.keys()));
    }
  }, [recentReleases]);

  const handleAcknowledgeDeployFailure = async (entry: VibeReleaseHistoryEntry) => {
    await actionGuard.run(`ack-deploy-failure:${entry.releaseId}`, async () => {
      const result = await acknowledgeDeployFailure({
        environmentId,
        input: {
          projectId,
          releaseId: entry.releaseId,
          deployCompletedAt: entry.deployCompletedAt,
          deployThreadId: entry.deployThreadId,
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not clear deploy alert",
          description: failure instanceof Error ? failure.message : String(failure),
        });
      }
    });
  };

  const handleResumePausedDeploy = async (entry: VibeReleaseHistoryEntry) => {
    await actionGuard.run(`resume-paused-deploy:${entry.releaseId}`, async () => {
      const result = await resumePausedDeploy({
        environmentId,
        input: {
          projectId,
          releaseId: entry.releaseId,
          ...(entry.deployPaused?.at ? { expectedPausedAt: entry.deployPaused.at } : {}),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not resume deploy",
          description: redactSensitiveTextInline(
            failure instanceof Error ? failure.message : String(failure),
          ),
        });
      } else {
        toastManager.add({
          type: "success",
          title: "Resuming Deploy Agent in place",
        });
        refreshPreview();
      }
    });
  };

  const closeStopPausedDialog = () => {
    setPendingStopPausedDeploy(null);
    setStopPausedNote("");
    queueMicrotask(() => {
      if (stopPausedTriggerRef.current?.isConnected) {
        stopPausedTriggerRef.current.focus();
      }
    });
  };

  const handleConfirmStopPausedDeploy = async () => {
    const target = pendingStopPausedDeploy;
    if (!target || submittingStopPaused) return;
    setSubmittingStopPaused(true);
    try {
      const trimmedNote = stopPausedNote.trim();
      const result = await stopPausedDeploy({
        environmentId,
        input: {
          projectId,
          releaseId: target.entry.releaseId,
          ...(target.entry.deployPaused?.at
            ? { expectedPausedAt: target.entry.deployPaused.at }
            : {}),
          mode: target.mode,
          ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title:
            target.mode === "abandon"
              ? "Could not abandon paused deploy"
              : "Could not mark deploy failed",
          description: redactSensitiveTextInline(
            failure instanceof Error ? failure.message : String(failure),
          ),
        });
      } else {
        toastManager.add({
          type: "success",
          title:
            target.mode === "abandon" ? "Paused deploy abandoned" : "Paused deploy marked failed",
        });
        setPendingStopPausedDeploy(null);
        setStopPausedNote("");
        refreshPreview();
      }
    } finally {
      setSubmittingStopPaused(false);
    }
  };

  const handleDeployRelease = async (releaseId?: VibeReleaseId, cancelPending = false) => {
    if (!cancelPending) {
      if (releaseId && optimisticQueuedReleaseSigsRef.current.has(releaseId)) return;
      if (!releaseId && optimisticWorkspaceDeployRef.current) return;
    }
    const baselineSignature = releaseId
      ? releaseDeploySignature(recentReleases.find((entry) => entry.releaseId === releaseId))
      : "";
    const guardKey = cancelPending
      ? `cancel-auto-deploy:${releaseId ?? "workspace"}`
      : `deploy:${releaseId ?? "workspace"}`;
    await actionGuard.run(guardKey, async () => {
      setBusy(true);
      if (!cancelPending && releaseId) {
        setDeployingReleaseId(releaseId);
      }
      try {
        const result = await deployRelease({
          environmentId,
          input: releaseId
            ? { releaseId, ...(cancelPending ? { cancelPending: true as const } : {}) }
            : {
                projectId,
                ...(deployRoot ? { workspaceRoot: deployRoot } : {}),
              },
        });
        if (result._tag === "Failure") {
          if (!cancelPending) {
            if (releaseId) clearOptimisticReleaseQueued(releaseId);
            else clearOptimisticWorkspaceQueued();
          }
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: cancelPending ? "Could not cancel auto-deploy" : "Could not start deployment",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        } else {
          if (!cancelPending) {
            if (releaseId) latchOptimisticReleaseQueued(releaseId, baselineSignature);
            else latchOptimisticWorkspaceQueued();
          }
          toastManager.add({
            type: "success",
            title: cancelPending ? "Auto-deploy canceled" : "Deploy Agent queued",
          });
          refreshPreview();
        }
      } finally {
        if (!cancelPending && releaseId) {
          setDeployingReleaseId((current) => (current === releaseId ? null : current));
        }
        setBusy(false);
      }
    });
  };

  const legacyFallbackScope = useMemo(
    () =>
      resolveVibeReleaseLegacyFallbackScope({
        usesWorktrees: repository?.usesWorktrees === true,
        deployWorkspaceRoot: deployRoot,
        repositoryRoot: repository?.repositoryRoot,
        targetBranch: effectiveTargetBranch,
      }),
    [repository?.usesWorktrees, repository?.repositoryRoot, deployRoot, effectiveTargetBranch],
  );

  const fallbackLatestDeployedByScope = useMemo(() => {
    if (!recentReleases.some((entry) => entry.supersededByDeploy === undefined)) {
      return undefined;
    }
    return buildLatestDeployedByScope(recentReleases, legacyFallbackScope);
  }, [recentReleases, legacyFallbackScope]);

  const fallbackLatestActiveByScope = useMemo(() => {
    if (!recentReleases.some((entry) => entry.blockedByNewerDeploy === undefined)) {
      return undefined;
    }
    return buildLatestActiveDeployByScope(recentReleases, legacyFallbackScope);
  }, [recentReleases, legacyFallbackScope]);

  const snapshotItemsById = useMemo(
    () => new Map((repositorySnapshot?.items ?? []).map((entry) => [entry.itemId, entry])),
    [repositorySnapshot?.items],
  );
  const snapshotReviewsByItemId = useMemo(() => {
    const map = new Map<VibeItemId, Array<VibeBoardSnapshot["reviews"][number]>>();
    for (const review of repositorySnapshot?.reviews ?? []) {
      const list = map.get(review.itemId) ?? [];
      list.push(review);
      map.set(review.itemId, list);
    }
    return map;
  }, [repositorySnapshot?.reviews]);
  const openThreadFromRelease = onOpenThread
    ? (threadId: ThreadId, parent?: ThreadId) => {
        onOpenChange(false);
        if (parent) onOpenThread(threadId, parent);
        else onOpenThread(threadId);
      }
    : undefined;
  const resolveItemChats = (itemId: VibeItemId) => {
    const boardItem = snapshotItemsById.get(itemId);
    if (!boardItem) return [];
    return resolveVibeItemWorkflowChats({
      item: boardItem,
      reviews: snapshotReviewsByItemId.get(itemId),
      recentReleases,
    }).chats;
  };

  const renderRelease = (
    entry: VibeReleaseHistoryEntry,
    pageFallback?: {
      readonly latestDeployedByScope?: ReadonlyMap<string, VibeReleaseHistoryEntry>;
      readonly latestActiveByScope?: ReadonlyMap<string, VibeReleaseHistoryEntry>;
    },
  ) => {
    const latestDeployedMap = pageFallback?.latestDeployedByScope ?? fallbackLatestDeployedByScope;
    const supersededByDeploy =
      entry.supersededByDeploy ??
      (latestDeployedMap
        ? findSupersedingDeployedReleaseFromMap(entry, latestDeployedMap, legacyFallbackScope) !==
          null
        : false);
    const latestActiveMap = pageFallback?.latestActiveByScope ?? fallbackLatestActiveByScope;
    const blockedByNewerDeploy =
      entry.blockedByNewerDeploy ??
      (latestActiveMap
        ? findNewerActiveDeployFromMap(entry, latestActiveMap, legacyFallbackScope) !== null
        : false);
    const carrierEntry =
      !entry.deployStatus &&
      entry.status === "shipped" &&
      (entry.carriedBy || entry.deploySupersededBy || blockedByNewerDeploy)
        ? latestActiveMap
          ? findNewerActiveDeployFromMap(entry, latestActiveMap, legacyFallbackScope)
          : null
        : null;
    const uncertifiedCarrierLabel =
      entry.deployStatus == null && entry.status === "shipped"
        ? carrierEntry &&
          (carrierEntry.deployStatus === "failed" || carrierEntry.deployApprovalRequired === true)
          ? (carrierEntry.releaseVersion ?? carrierEntry.releaseId.slice(0, 8))
          : blockedByNewerDeploy && entry.carriedBy
            ? entry.carriedBy
            : null
        : null;
    const carriedProvenance = resolveReleaseEntryCarriedProvenance(entry, {
      recoveryItems: repositorySnapshot?.items,
      allReleases: recentReleases,
    });
    const isStrippedSummary =
      isVibeReleaseContentCompacted(entry) &&
      entry.deployStatus === "failed" &&
      entry.deployError === null &&
      entry.deploySummary === null;
    const releaseChats = resolveVibeReleaseItemChats({
      itemIds: entry.itemIds,
      itemsById: snapshotItemsById,
    });
    return (
      <ReleaseHistoryRow
        key={entry.releaseId}
        entry={entry}
        environmentId={environmentId}
        deployConfigured={deployConfigured}
        supersededByDeploy={supersededByDeploy}
        blockedByNewerDeploy={blockedByNewerDeploy}
        uncertifiedCarrierLabel={uncertifiedCarrierLabel}
        carriedProvenance={carriedProvenance}
        busy={busy}
        deployingReleaseId={deployingReleaseId}
        optimisticallyQueuedReleaseIds={optimisticQueuedReleaseIds}
        releaseChats={releaseChats}
        afterRemovalFocus={() => tabButtonRefs.current[tab]}
        onViewDetails={
          historyReleaseId === undefined && isStrippedSummary
            ? () => setHistoryReleaseId(entry.releaseId)
            : undefined
        }
        onCancelAutoDeploy={(releaseId) => void handleDeployRelease(releaseId, true)}
        onInspectItem={
          onInspectItem
            ? (itemId) => {
                onOpenChange(false);
                onInspectItem(itemId);
              }
            : undefined
        }
        onDeployRelease={(releaseId) => void handleDeployRelease(releaseId)}
        onAcknowledgeDeployFailure={
          supportsHistoryPaging ? handleAcknowledgeDeployFailure : undefined
        }
        onMarkDeployed={(targetEntry, trigger) => {
          markDeployedTriggerRef.current = trigger;
          setMarkDeployedEntry(targetEntry);
        }}
        onResumePausedDeploy={handleResumePausedDeploy}
        onStopPausedDeploy={(targetEntry, mode, trigger) => {
          stopPausedTriggerRef.current = trigger ?? null;
          setStopPausedNote("");
          setPendingStopPausedDeploy({ entry: targetEntry, mode });
        }}
        onOpenThread={openThreadFromRelease}
      />
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onCloseComplete?.();
      }}
    >
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader className="gap-2.5 max-sm:px-4 max-sm:pt-4 max-sm:pb-3">
          <div className="flex flex-col gap-2.5">
            <div
              data-slot="release-dialog-title-row"
              className="flex items-start justify-between gap-2 pr-8"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
                <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300">
                  <RocketIcon className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <DialogTitle className="text-base leading-snug">
                    Merge &amp; Deploy · {projectTitle}
                  </DialogTitle>
                  <DialogDescription className="text-xs leading-snug">
                    {repository?.usesWorktrees ? (
                      <>
                        Merge reviewed worktree items into{" "}
                        <code className="font-mono">
                          <RedactedInlineText
                            text={effectiveTargetBranch ?? repository.baseBranch ?? ""}
                          />
                        </code>{" "}
                        and manage deployments.
                      </>
                    ) : (
                      "Select a Git repository for worktree merges or configure a workspace deployment."
                    )}
                  </DialogDescription>
                </div>
              </div>

              <Button
                type="button"
                aria-label="Refresh Merge"
                variant="outline"
                size="xs"
                disabled={busy}
                className="h-7 shrink-0 rounded-lg px-2 font-medium sm:h-8 sm:px-2.5"
                onClick={() => refreshPreview()}
              >
                <RefreshCwIcon className="size-3 shrink-0" aria-hidden="true" />
                <span className="max-sm:sr-only">Refresh</span>
              </Button>
            </div>

            <div
              role="tablist"
              aria-label="Merge & Deploy sections"
              onKeyDown={handleTabKeyDown}
              className="grid w-full grid-cols-3 gap-1 rounded-xl border border-border/75 bg-muted/45 p-1 max-md:[&>button]:flex-wrap max-[440px]:[&>button>svg]:hidden max-[440px]:[&>button>span:first-of-type]:basis-full md:inline-flex md:w-auto md:self-start"
            >
              <button
                ref={(el) => {
                  tabButtonRefs.current.current = el;
                }}
                id={currentTabId}
                type="button"
                role="tab"
                aria-selected={tab === "current"}
                aria-controls={panelId}
                tabIndex={tab === "current" ? 0 : -1}
                onClick={() => setTab("current")}
                className={cn(
                  "inline-flex min-h-8 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-7 md:gap-1.5 md:px-3",
                  tab === "current"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <RocketIcon className="size-3 shrink-0" aria-hidden="true" />
                <span>Merge</span>
                {stagedItems.length > 0 ? (
                  <TabCountChip
                    count={stagedItems.length + shippingItems.length}
                    tone="emerald"
                    title={
                      shippingItems.length > 0
                        ? "Staged and merging items"
                        : "Items staged for merge"
                    }
                    srPrefix="Staged: "
                  />
                ) : shippingItems.length > 0 ? (
                  <TabCountChip
                    count={shippingItems.length}
                    tone="sky"
                    icon="clock"
                    title="Items merging"
                    srPrefix="Merging: "
                  />
                ) : null}
                {canRelease ? (
                  <TabModeChip
                    mode={effectiveApproval}
                    label={effectiveApproval === "auto" ? "Auto-merge" : "Manual merge"}
                  />
                ) : null}
              </button>
              <button
                ref={(el) => {
                  tabButtonRefs.current.deploy = el;
                }}
                id={deployTabId}
                type="button"
                role="tab"
                aria-selected={tab === "deploy"}
                aria-controls={panelId}
                tabIndex={tab === "deploy" ? 0 : -1}
                onClick={() => setTab("deploy")}
                className={cn(
                  "inline-flex min-h-8 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-7 md:gap-1.5 md:px-3",
                  tab === "deploy"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <CloudUploadIcon className="size-3 shrink-0" aria-hidden="true" />
                <span>Deploy</span>
                {pausedDeployCount > 0 ? (
                  <TabCountChip
                    count={pausedDeployCount}
                    tone="amber"
                    icon="alert"
                    title="Deploys paused on usage limit"
                    srPrefix="Paused: "
                  />
                ) : null}
                {nonPausedActiveDeployCount > 0 ? (
                  <TabCountChip
                    count={nonPausedActiveDeployCount}
                    tone="sky"
                    icon="clock"
                    title="Deploys in progress"
                    srPrefix="In progress: "
                  />
                ) : null}
                {failedDeployCount > 0 ? (
                  <TabCountChip
                    count={failedDeployCount}
                    tone="rose"
                    icon="alert"
                    title="Failed deploys"
                    srPrefix="Failed: "
                  />
                ) : null}
                {deployConfigured ? (
                  <TabModeChip
                    mode={
                      effectiveDeployMode === "auto"
                        ? canAutoDeploy
                          ? "auto"
                          : "auto-inactive"
                        : "manual"
                    }
                    label={
                      effectiveDeployMode === "auto"
                        ? canAutoDeploy
                          ? "Auto-deploy"
                          : "Auto-deploy inactive"
                        : "Manual deploy"
                    }
                    className={
                      activeDeployCount > 0 || failedDeployCount > 0
                        ? "hidden md:inline-flex"
                        : undefined
                    }
                  />
                ) : null}
              </button>
              <button
                ref={(el) => {
                  tabButtonRefs.current.history = el;
                }}
                id={historyTabId}
                type="button"
                role="tab"
                aria-selected={tab === "history"}
                aria-controls={panelId}
                tabIndex={tab === "history" ? 0 : -1}
                onClick={() => setTab("history")}
                className={cn(
                  "inline-flex min-h-8 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-7 md:gap-1.5 md:px-3",
                  tab === "history"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <HistoryIcon className="size-3 shrink-0" aria-hidden="true" />
                <span>History</span>
                {!supportsHistoryPaging && recentReleases.length > 0 ? (
                  <TabCountChip
                    count={recentReleases.length}
                    tone="muted"
                    title="Merges in history"
                    srPrefix="Merges: "
                  />
                ) : null}
              </button>
            </div>
          </div>
        </DialogHeader>

        <DialogPanel
          id={panelId}
          role="tabpanel"
          aria-labelledby={
            tab === "current" ? currentTabId : tab === "deploy" ? deployTabId : historyTabId
          }
          className="flex flex-col gap-3.5 max-sm:px-4 max-sm:pb-3"
        >
          {tab === "deploy" ? (
            <div className="flex flex-col gap-4">
              {activeDeployments.length > 0 ? (
                <section aria-label="Active deployments" className="flex flex-col gap-2.5">
                  <TabSectionHeading title="Active deployments" />
                  {activeDeployments.map((entry) => renderRelease(entry))}
                </section>
              ) : null}
              {failedDeployCount > 0 ? (
                <section aria-label="Deploy failures" className="flex flex-col gap-2.5">
                  <TabSectionHeading title="Deploy failures" tone="rose" />
                  {supportsHistoryPaging ? (
                    <>
                      <p className="text-xs text-muted-foreground">
                        Clear an alert for everyone on this board. Failure details stay in History.
                      </p>
                      <VibeReleaseHistoryPages
                        environmentId={environmentId}
                        projectId={projectId}
                        failuresOnly
                        fallbackScope={legacyFallbackScope}
                        fallbackReleases={recentReleases}
                        initialReleases={recentFailures}
                        renderRelease={renderRelease}
                      />
                    </>
                  ) : (
                    recentFailures.map((entry) => renderRelease(entry))
                  )}
                </section>
              ) : null}

              {/* Primary standalone deploy action */}
              <div
                data-slot="deploy-primary-action"
                className="flex flex-col gap-3 rounded-2xl border border-border/80 bg-card/95 p-3.5 shadow-2xs sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <CloudUploadIcon
                      className="size-3.5 shrink-0 text-emerald-700 dark:text-emerald-300"
                      aria-hidden="true"
                    />
                    Standalone workspace deployment
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    Deploy workspace starts a standalone job in the selected directory. To deploy a
                    completed merge in its own repository, use its Deploy action in History.
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={
                    actionGuard.isPending("deploy:workspace") ||
                    optimisticWorkspaceDeployQueued ||
                    activeDeployCount > 0
                      ? "secondary"
                      : "default"
                  }
                  className="shrink-0"
                  disabled={
                    busy ||
                    checkingRepository ||
                    !deployConfigured ||
                    deployInstructionsDirty ||
                    activeDeployCount > 0 ||
                    optimisticWorkspaceDeployQueued ||
                    Boolean(
                      repository?.gitRepoPath &&
                      !repository.usesWorktrees &&
                      !repository.deployWorkspacePath,
                    )
                  }
                  aria-busy={
                    actionGuard.isPending("deploy:workspace") ||
                    optimisticWorkspaceDeployQueued ||
                    (activeDeployCount > 0 &&
                      !(pausedDeployCount > 0 && !hasRunningNonPausedDeploy)) ||
                    undefined
                  }
                  onClick={() => void handleDeployRelease()}
                >
                  {actionGuard.isPending("deploy:workspace") ||
                  optimisticWorkspaceDeployQueued ||
                  hasRunningNonPausedDeploy ||
                  (activeDeployCount > 0 && pausedDeployCount === 0) ? (
                    <LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin" />
                  ) : pausedDeployCount > 0 ? (
                    <PauseCircleIcon aria-hidden="true" className="size-4" />
                  ) : (
                    <CloudUploadIcon aria-hidden="true" className="size-4" />
                  )}
                  {actionGuard.isPending("deploy:workspace")
                    ? "Queueing…"
                    : optimisticWorkspaceDeployQueued || activeDeployCount > 0
                      ? hasRunningNonPausedDeploy
                        ? "Deploying…"
                        : pausedDeployCount > 0
                          ? "Deploy paused"
                          : "Queued…"
                      : "Deploy workspace"}
                </Button>
              </div>

              {/* Deploy settings: Mode + Agent, Instructions, and Directory */}
              <section
                data-slot="deploy-settings"
                aria-label="Deploy settings"
                className="flex flex-col gap-3"
              >
                {isMobile && deployConfigured ? (
                  <button
                    type="button"
                    aria-expanded={mobileDeploySettingsExpanded}
                    onClick={() => setMobileDeploySettingsExpanded((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl border border-border/75 bg-muted/25 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {mobileDeploySettingsExpanded ? (
                        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span>Deploy settings</span>
                      <span className="truncate text-caption font-normal text-muted-foreground">
                        · {effectiveDeployMode === "auto" ? "Auto-deploy" : "Manual"}
                      </span>
                    </span>
                    <span className="shrink-0 text-caption text-muted-foreground">
                      {mobileDeploySettingsExpanded ? "Hide" : "Configure"}
                    </span>
                  </button>
                ) : (
                  <TabSectionHeading title="Deploy settings" />
                )}

                {!isMobile || !deployConfigured || mobileDeploySettingsExpanded ? (
                  <>
                    <div className="grid grid-cols-1 gap-3.5 rounded-2xl border border-border/75 bg-muted/25 p-3.5 sm:grid-cols-2">
                      <AutomationModeControl
                        legend="Deploy mode"
                        groupAriaLabel="Deploy trigger mode"
                        value={effectiveDeployMode}
                        autoLabel={
                          effectiveDeployMode === "auto" && !canAutoDeploy
                            ? "Auto-deploy (inactive)"
                            : "Auto-deploy"
                        }
                        manualLabel="Manual deploy"
                        autoTitle={
                          !canAutoDeploy
                            ? "Auto-deploy takes effect when the deployment directory matches the Merge repository."
                            : "Automatically launch the Deploy Agent after a merge completes."
                        }
                        manualTitle="Trigger workspace or merge deployments manually on demand."
                        autoDisabled={!canAutoDeploy}
                        autoInactive={effectiveDeployMode === "auto" && !canAutoDeploy}
                        busy={busy}
                        description={
                          !canAutoDeploy
                            ? "Auto-deploy takes effect when this directory matches the Merge repository. You can still deploy this workspace on demand."
                            : effectiveDeployMode === "auto"
                              ? "Approving a merge also approves its deploy instructions. Switching to Manual deploy or clearing instructions stops pending auto-deploys while the merge is still Merging."
                              : "Run Deploy workspace on demand, or deploy a specific completed merge from History."
                        }
                        onChange={(mode) => void saveDeploySettings({ deployMode: mode })}
                      />

                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
                            {environmentSettings?.chatMode === "shared-backend"
                              ? "Deploy Agent provider"
                              : "Deploy Agent model"}
                          </span>
                          {explicitDeployModelSelection ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSaveDeployModel(null)}
                              className="rounded px-1 py-0.5 text-micro font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              Reset to Merge model
                            </button>
                          ) : null}
                        </div>
                        {effectiveDeploySelection && instanceEntries && envProviders ? (
                          <div className="flex min-w-0 items-center gap-1.5">
                            {environmentSettings?.chatMode === "shared-backend" ? (
                              <VibeSharedProvider
                                settings={environmentSettings}
                                providers={envProviders}
                                assigned={effectiveDeploySelection}
                                label="Deploy Agent"
                                disabled={busy}
                                onSelect={(next) => void handleSaveDeployModel(next)}
                              />
                            ) : (
                              <>
                                <ProviderModelPicker
                                  environmentId={environmentId}
                                  activeInstanceId={effectiveDeploySelection.instanceId}
                                  model={effectiveDeploySelection.model}
                                  lockedProvider={null}
                                  instanceEntries={instanceEntries}
                                  modelOptionsByInstance={deployModelOptionsByInstance}
                                  triggerVariant="outline"
                                  triggerClassName="h-9 min-w-0 flex-1 max-w-none bg-background/80 text-xs pointer-coarse:after:min-h-11 sm:h-8"
                                  triggerAriaLabel="Deploy Agent model"
                                  onSwitchProviderAccount={onSwitchDeployProviderAccount}
                                  onInstanceModelChange={(
                                    instanceId: ProviderInstanceId,
                                    model: string,
                                  ) => {
                                    const nextSelection = selectAppModelWithHighEffort(
                                      effectiveDeploySelection,
                                      createModelSelection(instanceId, model),
                                      envProviders,
                                    );
                                    void handleSaveDeployModel(nextSelection);
                                  }}
                                />
                                <TraitsPicker
                                  provider={
                                    activeDeployEntry?.driverKind ??
                                    ProviderDriverKind.make("codex")
                                  }
                                  models={activeDeployEntry?.models ?? []}
                                  model={effectiveDeploySelection.model}
                                  prompt=""
                                  onPromptChange={() => {}}
                                  modelOptions={effectiveDeploySelection.options}
                                  allowPromptInjectedEffort={false}
                                  triggerVariant="outline"
                                  triggerClassName="h-9 shrink-0 bg-background/80 text-xs pointer-coarse:after:min-h-11 sm:h-8"
                                  onModelOptionsChange={(nextOptions) => {
                                    void handleSaveDeployModel(
                                      createModelSelection(
                                        effectiveDeploySelection.instanceId,
                                        effectiveDeploySelection.model,
                                        nextOptions,
                                      ),
                                    );
                                  }}
                                />
                                {onSwitchDeployProviderAccount ? (
                                  <ProviderAccountSwitcher
                                    providers={envProviders}
                                    activeInstanceId={effectiveDeploySelection.instanceId}
                                    activeSwitch={activeAccountSwitch ?? null}
                                    activeModel={effectiveDeploySelection.model}
                                    environmentId={environmentId}
                                    side="bottom"
                                    triggerLabel="Deploy Agent provider account"
                                    onSwitchUser={onSwitchDeployProviderAccount}
                                    onUseAccount={(instanceId, model) => {
                                      const nextSelection = selectAppModelWithHighEffort(
                                        effectiveDeploySelection,
                                        createModelSelection(instanceId, model),
                                        envProviders,
                                      );
                                      void handleSaveDeployModel(nextSelection);
                                    }}
                                    {...(onSignInAccount ? { onSignInAccount } : {})}
                                    {...(onAddDeployAccount
                                      ? {
                                          addingAccount: addingAccount === true,
                                          onAddAccount: () =>
                                            onAddDeployAccount(effectiveDeploySelection.model),
                                        }
                                      : {})}
                                    selectionContext={`Choose an account for Deploy on ${environmentLabel ? notificationDisplayText(environmentLabel) : "this environment"}. Your selection is saved for this project.`}
                                    {...(onRemoveAccount ? { onRemoveAccount } : {})}
                                    {...(onManageAccounts ? { onManageAccounts } : {})}
                                    {...(onShowAccountSwitch ? { onShowAccountSwitch } : {})}
                                  />
                                ) : null}{" "}
                              </>
                            )}
                          </div>
                        ) : (
                          <div className="flex h-9 items-center rounded-lg border border-border/60 bg-background/60 px-2.5 text-xs text-muted-foreground sm:h-8">
                            Matches Merge Agent model
                          </div>
                        )}
                        <p className="text-caption leading-relaxed text-muted-foreground">
                          Saved for this deployment directory.
                        </p>
                        <VibeRequiredResourcesSelector
                          deployment
                          idPrefix="vibe-deploy-resources"
                          availableResources={currentSnapshot?.board.hostResources ?? []}
                          selected={
                            scopedSnapshot?.board.deployRequiredResources ??
                            scopedPreview?.deployRequiredResources ??
                            []
                          }
                          disabled={busy || !deployRoot}
                          onChange={(deployRequiredResources) =>
                            void saveDeploySettings({ deployRequiredResources })
                          }
                        />
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <label className="flex flex-col gap-1.5">
                          <span className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
                            Deploy queue
                          </span>
                          <select
                            className="h-8 rounded-lg border border-border bg-background px-2 text-xs focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={busy || !deployRoot}
                            value={queuePolicy}
                            onChange={(event) =>
                              void saveDeploySettings({
                                deployQueuePolicy:
                                  event.currentTarget.value === "newest" ? "newest" : "every",
                              })
                            }
                          >
                            <option value="every">Every merge</option>
                            <option value="newest">Newest only</option>
                          </select>
                        </label>
                        <p className="text-caption leading-relaxed text-muted-foreground">
                          {queuePolicy === "newest"
                            ? "Only the newest merge waits in line. Pins the Git commit at dispatch; if a deploy fails, uncovered older merges need approval."
                            : "Only the newest merge waits in line. A newer queued merge retires older queued ones; earlier merges stay deployable until a newer deploy succeeds."}
                        </p>
                      </div>
                      {queuePolicy === "newest" ? (
                        <form
                          key={`${deployRoot}:${settleMinutes}`}
                          className="flex min-w-0 flex-col gap-1.5"
                          onSubmit={(event) => {
                            event.preventDefault();
                            const minutes = Number(
                              new FormData(event.currentTarget).get("minutes"),
                            );
                            if (
                              Number.isInteger(minutes) &&
                              minutes >= 0 &&
                              minutes <= 240 &&
                              minutes !== settleMinutes
                            )
                              void saveDeploySettings({ autoDeploySettleMinutes: minutes });
                          }}
                        >
                          <label
                            className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                            htmlFor={settleInputId}
                          >
                            Auto-deploy delay (minutes)
                          </label>
                          <div className="flex gap-2">
                            <Input
                              id={settleInputId}
                              size="sm"
                              name="minutes"
                              type="number"
                              min={0}
                              max={240}
                              step={1}
                              required
                              defaultValue={settleMinutes}
                              disabled={busy || !deployRoot}
                              className={cn(VIBE_COMPACT_INPUT_CLASS, "min-w-0 flex-1")}
                              inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
                            />
                            <Button
                              type="submit"
                              variant="outline"
                              className="h-8 px-3 text-xs sm:text-xs"
                              disabled={busy || !deployRoot}
                            >
                              Save delay
                            </Button>
                          </div>
                          <p className="text-caption leading-relaxed text-muted-foreground">
                            Wait 0–240 minutes after merging for newer merges. Set to 0 or use
                            Deploy now to start a waiting deploy immediately.
                          </p>
                        </form>
                      ) : null}
                      <form
                        key={`${deployRoot}:drain:${drainMinutes}`}
                        className="flex min-w-0 flex-col gap-1.5"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const minutes = Number(new FormData(event.currentTarget).get("minutes"));
                          if (
                            Number.isInteger(minutes) &&
                            minutes >= 0 &&
                            minutes <= VIBE_MAX_PRE_INSTALL_DRAIN_MINUTES &&
                            minutes !== drainMinutes
                          )
                            void saveDeploySettings({ preInstallDrainMinutes: minutes });
                        }}
                      >
                        <label
                          className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                          htmlFor={drainInputId}
                        >
                          Pre-install wait (minutes)
                        </label>
                        <div className="flex gap-2">
                          <Input
                            id={drainInputId}
                            size="sm"
                            name="minutes"
                            type="number"
                            min={0}
                            max={VIBE_MAX_PRE_INSTALL_DRAIN_MINUTES}
                            step={1}
                            required
                            defaultValue={drainMinutes}
                            disabled={busy || !deployRoot}
                            aria-describedby={drainHelpId}
                            className={cn(VIBE_COMPACT_INPUT_CLASS, "min-w-0 flex-1")}
                            inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
                          />
                          <Button
                            type="submit"
                            variant="outline"
                            className="h-8 px-3 text-xs sm:text-xs"
                            disabled={busy || !deployRoot}
                          >
                            Save wait
                          </Button>
                        </div>
                        <p
                          id={drainHelpId}
                          className="text-caption leading-relaxed text-muted-foreground"
                        >
                          {drainMinutes > 0
                            ? `Before a deploy starts, wait up to ${drainMinutes} min for Vibe background tasks and detached worker processes on this computer${alsoInstallsOn.length > 0 ? " and the ones ticked under Also installs on" : ""} to finish. Their chats are told to finish or park. 0 starts deploys at once.`
                            : `Off: deploys start at once. Set 1–${VIBE_MAX_PRE_INSTALL_DRAIN_MINUTES} to wait for running Vibe work first.`}
                        </p>
                      </form>
                      {deployComputers.length > 0 ? (
                        <div
                          role="group"
                          aria-labelledby={deployComputersLabelId}
                          aria-describedby={deployComputersHelpId}
                          className="flex min-w-0 flex-col gap-1.5"
                        >
                          <span
                            id={deployComputersLabelId}
                            className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                          >
                            Also installs on
                          </span>
                          {deployComputers.map((computer) => {
                            const chosen = alsoInstallsOn.some(
                              ({ environmentId: id }) => id === computer.environmentId,
                            );
                            const connected = connectedComputerIds.has(computer.environmentId);
                            return (
                              <label
                                key={computer.environmentId}
                                className="flex w-fit max-w-full min-w-0 items-center gap-2 text-xs text-foreground has-data-disabled:text-muted-foreground"
                              >
                                {/* Rows sit close together: a taller tap area would cover the next box. */}
                                <Checkbox
                                  className="max-md:after:-inset-y-0.5 pointer-coarse:after:-inset-y-0.5"
                                  checked={chosen}
                                  disabled={
                                    busy ||
                                    !deployRoot ||
                                    (!chosen && alsoInstallsOn.length >= VIBE_MAX_DEPLOY_COMPUTERS)
                                  }
                                  onCheckedChange={(checked) => {
                                    const others = alsoInstallsOn
                                      .map(({ environmentId: id }) => id)
                                      .filter((id) => id !== computer.environmentId);
                                    void saveDeploySettings({
                                      deployAlsoInstallsOn: checked
                                        ? [...others, computer.environmentId]
                                        : others,
                                    });
                                  }}
                                />
                                <span className="min-w-0 wrap-anywhere">
                                  <RedactedInlineText text={computer.label} />
                                  {connected ? null : (
                                    <span className="text-muted-foreground"> (not connected)</span>
                                  )}
                                </span>
                              </label>
                            );
                          })}
                          <p
                            id={deployComputersHelpId}
                            className="text-caption leading-relaxed text-muted-foreground"
                          >
                            {drainMinutes > 0
                              ? "Choose the connected computers this deploy also restarts. The pre-install wait covers running Vibe work there too, and tells its chats. This does not change where the deploy installs."
                              : "Choose the connected computers this deploy also restarts. Their running Vibe work counts once a pre-install wait is set. This does not change where the deploy installs."}
                          </p>
                        </div>
                      ) : null}
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span
                            id={fastDeployLabelId}
                            className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                          >
                            Fast deploy
                          </span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={fastDeploy}
                            aria-labelledby={fastDeployLabelId}
                            aria-describedby={fastDeployHelpId}
                            disabled={busy || !deployRoot}
                            onClick={() => void saveDeploySettings({ fastDeploy: !fastDeploy })}
                            className={cn(
                              "inline-flex h-5 items-center gap-0.5 rounded-full border px-2 text-micro font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                              fastDeploy
                                ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                                : "border-border bg-muted text-muted-foreground",
                            )}
                          >
                            {fastDeploy ? (
                              <ZapIcon aria-hidden="true" className="size-2.5" />
                            ) : null}
                            {fastDeploy ? "Fast" : "Off"}
                          </button>
                        </div>
                        <p
                          id={fastDeployHelpId}
                          className="text-caption leading-relaxed text-muted-foreground"
                        >
                          {fastDeploy
                            ? "The Deploy Agent runs only build, install and publish steps and skips optional tests, smoke checks and extended verification. It still deploys the exact commit."
                            : "Off: the Deploy Agent runs every workflow step, including tests and verification."}
                        </p>
                      </div>
                    </div>

                    {/* Workflow files + custom prompt */}
                    <div className="flex flex-col gap-3 rounded-2xl border border-border/75 bg-muted/25 p-3.5">
                      <div className="flex flex-col gap-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                          <label
                            htmlFor={workflowInputId}
                            className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                          >
                            Workflow file(s)
                          </label>
                          <span className="text-micro text-muted-foreground">
                            Workspace-relative paths executed in order
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Input
                            id={workflowInputId}
                            size="sm"
                            value={workflowFileInput}
                            onChange={(event) => {
                              setWorkflowFileInput(event.target.value);
                              if (workflowFileError) setWorkflowFileError(null);
                            }}
                            placeholder="e.g. .github/workflows/deploy.yml or scripts/deploy.sh"
                            aria-invalid={workflowFileError !== null}
                            aria-describedby={workflowFileError ? workflowErrorId : undefined}
                            className={cn(VIBE_COMPACT_INPUT_CLASS, "min-w-0 flex-1 font-mono")}
                            inputClassName={cn(VIBE_COMPACT_INPUT_INNER_CLASS, "font-mono")}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                handleAddWorkflowFile();
                              }
                            }}
                          />
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={busy || workflowFileInput.trim().length === 0}
                            className="h-9 shrink-0 px-3 sm:h-8 sm:px-2.5"
                            onClick={handleAddWorkflowFile}
                          >
                            <PlusIcon className="size-3" />
                            Add
                          </Button>
                        </div>
                        {workflowFileError ? (
                          <p
                            id={workflowErrorId}
                            role="alert"
                            className="text-caption text-rose-600 dark:text-rose-400"
                          >
                            {workflowFileError}
                          </p>
                        ) : null}
                        {draftWorkflowFiles.length > 0 ? (
                          <ol className="flex flex-col gap-1 pt-0.5">
                            {draftWorkflowFiles.map((filePath, index) => (
                              <li
                                key={filePath}
                                className="flex items-center justify-between gap-2 rounded-lg border border-border/75 bg-background/70 px-2 py-1 font-mono text-caption text-foreground"
                              >
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="inline-flex size-4 shrink-0 items-center justify-center rounded bg-muted/80 font-sans text-micro font-semibold tabular-nums text-muted-foreground">
                                    {index + 1}
                                  </span>
                                  <FileCode2Icon
                                    className="size-3 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                  />
                                  <span className="truncate">{filePath}</span>
                                </div>
                                <div className="flex shrink-0 items-center gap-0.5">
                                  {draftWorkflowFiles.length > 1 ? (
                                    <>
                                      <button
                                        type="button"
                                        disabled={index === 0}
                                        aria-label={`Move ${filePath} up`}
                                        onClick={() => handleMoveWorkflowFile(index, -1)}
                                        className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
                                      >
                                        <ArrowUpIcon className="size-3" aria-hidden="true" />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={index === draftWorkflowFiles.length - 1}
                                        aria-label={`Move ${filePath} down`}
                                        onClick={() => handleMoveWorkflowFile(index, 1)}
                                        className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
                                      >
                                        <ArrowDownIcon className="size-3" aria-hidden="true" />
                                      </button>
                                    </>
                                  ) : null}
                                  <button
                                    type="button"
                                    aria-label={`Remove ${filePath}`}
                                    onClick={() =>
                                      setDraftWorkflowFiles((prev) =>
                                        prev.filter((entry) => entry !== filePath),
                                      )
                                    }
                                    className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  >
                                    <XIcon className="size-3" aria-hidden="true" />
                                  </button>
                                </div>
                              </li>
                            ))}
                          </ol>
                        ) : null}
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={deployPromptId}
                          className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                        >
                          Custom deploy prompt
                        </label>
                        <Textarea
                          id={deployPromptId}
                          value={draftDeployPrompt}
                          onChange={(event) => setDraftDeployPrompt(event.target.value)}
                          placeholder="Optional instructions for the Deploy Agent (e.g. build artifacts, run migrations, smoke-test staging, publish release)…"
                          textareaClassName={VIBE_LONG_FORM_TEXTAREA_INNER_CLASS}
                        />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5">
                        {deployConfigured ||
                        explicitDeployModelSelection !== null ||
                        effectiveDeployMode === "auto" ? (
                          clearDeployRoot && sameVibeWorkspacePath(clearDeployRoot, deployRoot) ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-caption font-medium text-rose-700 dark:text-rose-300">
                                Clear all deploy settings?
                              </span>
                              <Button
                                type="button"
                                size="xs"
                                variant="destructive"
                                disabled={busy}
                                onClick={() => void handleClearDeployConfig()}
                              >
                                Confirm clear
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                onClick={() => setClearDeployRoot(undefined)}
                              >
                                Cancel
                              </Button>
                            </div>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => setClearDeployRoot(deployRoot)}
                              className="text-muted-foreground hover:text-rose-600 dark:hover:text-rose-400"
                            >
                              <Trash2Icon className="size-3" />
                              Clear deploy config
                            </Button>
                          )
                        ) : (
                          <span className="text-caption text-muted-foreground">
                            Add at least one workflow file or custom prompt to enable deployment.
                          </span>
                        )}
                        <Button
                          type="button"
                          size="xs"
                          disabled={busy || !deployInstructionsDirty}
                          onClick={() => void handleSaveDeployInstructions()}
                        >
                          Save deploy instructions
                        </Button>
                      </div>
                    </div>

                    <VibeRepositoryPicker
                      environmentId={environmentId}
                      projectRoot={workspaceRoot}
                      projectTitle={projectTitle}
                      purpose="deploy-workspace"
                      gitRepoPath={repository?.deployWorkspacePath ?? null}
                      repositoryRoot={deployRoot ?? null}
                      baseBranch={null}
                      reason="Choose a directory for workspace deployments."
                      suggestions={[]}
                      stagedElsewhere={0}
                      busy={checkingRepository || busy}
                      onSelect={(path) => selectWorkspace(path, "deploy")}
                    />
                  </>
                ) : null}
              </section>

              {/* Shipped merges deploy status & manual trigger */}
              <section aria-label="Recent deployments and merges" className="flex flex-col gap-2.5">
                <TabSectionHeading
                  title="Recent deployments and merges"
                  aside={
                    !deployConfigured ? (
                      <span className="text-caption text-muted-foreground">
                        Save deploy instructions above to trigger deploys
                      </span>
                    ) : undefined
                  }
                />
                {deployHistory.slice(0, 5).map((entry) => renderRelease(entry))}
                {activeDeployCount === 0 &&
                deployHistory.length === 0 &&
                failedDeployCount === 0 ? (
                  <TabEmptyState
                    icon={<CloudUploadIcon className="size-4" aria-hidden="true" />}
                    title="No deployments yet"
                    description="Deployments and completed merges appear here."
                  />
                ) : null}
                {supportsHistoryPaging || deployHistory.length > 5 ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="self-start"
                    onClick={() => setTab("history")}
                  >
                    View merge history
                  </Button>
                ) : null}
              </section>
            </div>
          ) : tab === "history" ? (
            <div className="flex flex-col gap-3">
              <TabSectionHeading
                title={
                  historyReleaseId !== undefined
                    ? "Merge details"
                    : heldReleaseIds !== undefined
                      ? "Unresolved merges"
                      : "Merge History"
                }
                aside={
                  historyReleaseId !== undefined ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setHistoryReleaseId(undefined)}
                    >
                      {heldReleaseIds ? "Back to unresolved merges" : "Show all merges"}
                    </Button>
                  ) : undefined
                }
              />
              {historyReleaseId !== undefined || heldReleaseIds !== undefined ? (
                <div className="flex flex-col gap-2.5">
                  {historyEntries.length === 0 ? (
                    <TabEmptyState
                      role="status"
                      icon={<HistoryIcon className="size-4" aria-hidden="true" />}
                      title={
                        historyReleaseId !== undefined
                          ? loading
                            ? "Loading merge…"
                            : "This merge is no longer available."
                          : "No unresolved merges remain."
                      }
                    />
                  ) : (
                    historyEntries.map((entry) => renderRelease(entry))
                  )}
                </div>
              ) : supportsHistoryPaging ? (
                <VibeReleaseHistoryPages
                  key="history"
                  environmentId={environmentId}
                  projectId={projectId}
                  fallbackScope={legacyFallbackScope}
                  fallbackReleases={recentReleases}
                  initialReleases={recentReleases}
                  renderRelease={renderRelease}
                />
              ) : recentReleases.length > 0 ? (
                <div className="flex flex-col gap-2.5">
                  {[...activeDeployments, ...pastReleases].map((entry) => renderRelease(entry))}
                </div>
              ) : (
                <TabEmptyState
                  icon={<HistoryIcon className="size-4" aria-hidden="true" />}
                  title="No merges yet."
                  description="Completed merges and workspace deployments appear here with their deploy status and logs."
                />
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {AsyncResult.isFailure(previewResult) ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-destructive/35 bg-destructive/8 px-3.5 py-2.5 text-xs text-destructive"
                >
                  Could not load the repository preview.
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => refreshPreview()}
                  >
                    Retry preview
                  </Button>
                </div>
              ) : null}

              {(loading && !preview) || !previewMatchesUpdate ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  Checking repository and staged changes…
                </div>
              ) : canRelease && preview ? (
                <>
                  {overlappingFiles.length > 0 ? (
                    <div className="flex items-start gap-2 rounded-2xl border border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-900 dark:text-sky-200">
                      <SparklesIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      <div>
                        <div className="font-medium">
                          {overlappingFiles.length}{" "}
                          {overlappingFiles.length === 1 ? "file overlaps" : "files overlap"} across
                          staged branches
                        </div>
                        <p className="mt-0.5 text-caption opacity-90">
                          Branches merge sequentially into{" "}
                          <code className="font-mono">
                            <RedactedInlineText text={preview.baseBranch ?? ""} />
                          </code>
                          . If a later branch conflicts with an earlier one, its Builder
                          automatically merges, resolves conflicts, re-verifies, and finishes
                          landing.
                        </p>
                      </div>
                    </div>
                  ) : null}

                  {shippingItems.length > 0 ? (
                    <section aria-label="Merging now" className="flex flex-col gap-2.5">
                      <TabSectionHeading
                        title={`Merging now (${shippingItems.length})`}
                        tone="sky"
                      />
                      {shippingItems.map((item) => (
                        <ReleaseItemCard
                          key={item.itemId}
                          environmentId={environmentId}
                          item={item}
                          workspaceRoot={
                            item.repositoryRoot ?? preview.repositoryRoot ?? workspaceRoot
                          }
                          tagStyles={tagStyles}
                          workflowChats={resolveItemChats(item.itemId)}
                          selectable={false}
                          selected={false}
                          busy={busy}
                          onOpenThread={openThreadFromRelease}
                        />
                      ))}
                    </section>
                  ) : null}

                  {stagedItems.length > 0 ? (
                    <section aria-label="Staged for merge" className="flex flex-col gap-2.5">
                      <TabSectionHeading
                        title={`Staged for merge (${stagedItems.length})`}
                        tone="emerald"
                        aside={
                          <>
                            <span className="text-caption tabular-nums text-muted-foreground">
                              {preview.totalFiles} {preview.totalFiles === 1 ? "file" : "files"}
                            </span>
                            <span className="flex items-center gap-1 font-mono text-caption font-semibold tabular-nums">
                              <span className="text-emerald-700 dark:text-emerald-400">
                                +{preview.totalAdditions}
                              </span>
                              <span className="text-rose-700 dark:text-rose-400">
                                -{preview.totalDeletions}
                              </span>
                            </span>
                            {stagedItems.length > 1 ? (
                              <button
                                type="button"
                                className="text-caption font-medium text-muted-foreground hover:text-foreground"
                                onClick={() => {
                                  if (selectedIds.size === stagedItems.length) {
                                    setSelectedIds(new Set());
                                  } else {
                                    setSelectedIds(new Set(stagedItems.map((item) => item.itemId)));
                                  }
                                }}
                              >
                                {selectedIds.size === stagedItems.length
                                  ? "Deselect all"
                                  : "Select all"}
                              </button>
                            ) : null}
                          </>
                        }
                      />
                      {stagedItems.map((item) => (
                        <ReleaseItemCard
                          key={item.itemId}
                          environmentId={environmentId}
                          item={item}
                          workspaceRoot={
                            item.repositoryRoot ?? preview.repositoryRoot ?? workspaceRoot
                          }
                          tagStyles={tagStyles}
                          workflowChats={resolveItemChats(item.itemId)}
                          selectable
                          selected={selectedIds.has(item.itemId)}
                          onToggleSelected={() => {
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              const include = !next.has(item.itemId);
                              // Tickets that merge together are only ever chosen together.
                              for (const itemId of shippedTogether(item)) {
                                if (include) next.add(itemId);
                                else next.delete(itemId);
                              }
                              return next;
                            });
                          }}
                          busy={busy}
                          onShipSingle={() => void handleShip(shippedTogether(item))}
                          onReject={(feedback) => handleReject(item.itemId, feedback)}
                          onOpenThread={openThreadFromRelease}
                        />
                      ))}
                    </section>
                  ) : shippingItems.length === 0 &&
                    heldItems.length === 0 &&
                    groupedItems.length === 0 ? (
                    <TabEmptyState
                      icon={<RocketIcon className="size-4" aria-hidden="true" />}
                      title={
                        effectiveApproval === "auto"
                          ? "Auto-merge (default) is active"
                          : "No items staged for merge yet"
                      }
                      description={
                        effectiveApproval === "auto"
                          ? "Passed worktree items automatically enter the Merge workflow, merge into your target branch, and resolve any conflicts end-to-end. Switch to Manual merge anytime to review diffs before merging."
                          : "Once an item passes independent review in its worktree, it lands here so you can inspect commits, files, and diffs before merging."
                      }
                    />
                  ) : null}

                  {heldItems.length > 0 ? (
                    <section aria-label="Held on purpose" className="flex flex-col gap-2.5">
                      <TabSectionHeading title={`Held on purpose (${heldItems.length})`} />
                      <VibeHeldItemList
                        heldItems={heldItems}
                        blockerTitle={boardPaused ? undefined : blockerTitle}
                        onMergeAnyway={
                          canMergeAnyway
                            ? (held, trigger) => {
                                mergeAnywayTriggerRef.current = trigger;
                                setMergeAnywayHeld(held);
                              }
                            : undefined
                        }
                      />
                      <p className="text-caption leading-relaxed text-muted-foreground">
                        {canMergeAnyway && heldItems.some((held) => held.mergeGroup === undefined)
                          ? "Merging leaves these out. Merge anyway approves one and merges it without waiting. Change or lift a hold from the ticket on the board."
                          : "Merging leaves these out. Change or lift a hold from the ticket on the board."}
                      </p>
                    </section>
                  ) : null}

                  {groupedItems.length > 0 ? (
                    <section aria-label="Waiting for their group" className="flex flex-col gap-2.5">
                      <TabSectionHeading
                        title={`Waiting for their group (${groupedItems.length})`}
                      />
                      <VibeGroupedItemList groupedItems={groupedItems} />
                      <p className="text-caption leading-relaxed text-muted-foreground">
                        These merge together once the whole group is ready. Change or undo a group
                        from the ticket on the board.
                      </p>
                    </section>
                  ) : null}
                </>
              ) : null}

              <section
                data-slot="release-settings"
                aria-label="Merge settings"
                className="flex flex-col gap-3"
              >
                {preview && canRelease ? (
                  isMobile && (stagedItems.length > 0 || shippingItems.length > 0) ? (
                    <button
                      type="button"
                      aria-expanded={mobileReleaseSettingsExpanded}
                      onClick={() => setMobileReleaseSettingsExpanded((prev) => !prev)}
                      className="flex w-full items-center justify-between gap-2 rounded-xl border border-border/75 bg-muted/25 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        {mobileReleaseSettingsExpanded ? (
                          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span>Merge settings</span>
                        <span className="truncate text-caption font-normal text-muted-foreground">
                          · {effectiveApproval === "auto" ? "Auto-merge" : "Manual"}
                          {effectiveTargetBranch
                            ? ` · ${redactSensitiveTextInline(effectiveTargetBranch)}`
                            : ""}
                        </span>
                      </span>
                      <span className="shrink-0 text-caption text-muted-foreground">
                        {mobileReleaseSettingsExpanded ? "Hide" : "Configure"}
                      </span>
                    </button>
                  ) : (
                    <TabSectionHeading title="Merge settings" />
                  )
                ) : null}
                {!isMobile ||
                (stagedItems.length === 0 && shippingItems.length === 0) ||
                !preview ||
                !canRelease ||
                mobileReleaseSettingsExpanded ? (
                  <>
                    {preview && canRelease ? (
                      <div className="grid grid-cols-1 gap-3.5 rounded-2xl border border-border/75 bg-muted/25 p-3.5 sm:grid-cols-2">
                        <AutomationModeControl
                          legend="Merge mode"
                          groupAriaLabel="Merge approval mode"
                          value={effectiveApproval}
                          autoLabel="Auto-merge"
                          manualLabel="Manual merge"
                          autoTitle="Default: passed worktree items enter the Merge workflow automatically."
                          manualTitle="Hold passed worktree items in Merge until you approve and merge them."
                          busy={busy}
                          description={
                            effectiveApproval === "auto"
                              ? "Passed worktree items automatically enter the Merge workflow and merge into your target branch."
                              : "Passed worktree items stay staged here on their worktrees until you approve and merge them."
                          }
                          onChange={(mode) => void handleToggleApproval(mode)}
                        />

                        {/* Merge Agent model + audit toggle */}
                        <div className="flex flex-col gap-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
                              Merge Agent
                            </span>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={effectiveAutoReleaseReview}
                              disabled={busy}
                              onClick={() =>
                                void handleToggleReleaseReview(!effectiveAutoReleaseReview)
                              }
                              className={cn(
                                "inline-flex h-5 items-center rounded-full border px-2 text-micro font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                effectiveAutoReleaseReview
                                  ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                  : "border-border bg-muted text-muted-foreground",
                              )}
                            >
                              {effectiveAutoReleaseReview ? "Audit On" : "Direct Merge"}
                            </button>
                          </div>
                          {effectiveAutoReleaseReview &&
                          effectiveReleaseSelection &&
                          instanceEntries &&
                          envProviders ? (
                            <div className="flex min-w-0 items-center gap-1.5">
                              {environmentSettings?.chatMode === "shared-backend" ? (
                                <VibeSharedProvider
                                  settings={environmentSettings}
                                  providers={envProviders}
                                  assigned={effectiveReleaseSelection}
                                  label="Merge Agent"
                                  disabled={busy}
                                  onSelect={(next) => void handleSaveReleaseModel(next)}
                                />
                              ) : (
                                <>
                                  <ProviderModelPicker
                                    environmentId={environmentId}
                                    activeInstanceId={effectiveReleaseSelection.instanceId}
                                    model={effectiveReleaseSelection.model}
                                    lockedProvider={null}
                                    instanceEntries={instanceEntries}
                                    modelOptionsByInstance={releaseModelOptionsByInstance}
                                    triggerVariant="outline"
                                    triggerClassName="h-9 min-w-0 flex-1 max-w-none bg-background/80 text-xs pointer-coarse:after:min-h-11 sm:h-8"
                                    triggerAriaLabel="Merge Agent model"
                                    onSwitchProviderAccount={onSwitchReleaseProviderAccount}
                                    onInstanceModelChange={(
                                      instanceId: ProviderInstanceId,
                                      model: string,
                                    ) => {
                                      const nextSelection = selectAppModelWithHighEffort(
                                        effectiveReleaseSelection,
                                        createModelSelection(instanceId, model),
                                        envProviders,
                                      );
                                      void handleSaveReleaseModel(nextSelection);
                                    }}
                                  />
                                  <TraitsPicker
                                    provider={
                                      activeReleaseEntry?.driverKind ??
                                      ProviderDriverKind.make("codex")
                                    }
                                    models={activeReleaseEntry?.models ?? []}
                                    model={effectiveReleaseSelection.model}
                                    prompt=""
                                    onPromptChange={() => {}}
                                    modelOptions={effectiveReleaseSelection.options}
                                    allowPromptInjectedEffort={false}
                                    triggerVariant="outline"
                                    triggerClassName="h-9 shrink-0 bg-background/80 text-xs pointer-coarse:after:min-h-11 sm:h-8"
                                    onModelOptionsChange={(nextOptions) => {
                                      void handleSaveReleaseModel(
                                        createModelSelection(
                                          effectiveReleaseSelection.instanceId,
                                          effectiveReleaseSelection.model,
                                          nextOptions,
                                        ),
                                      );
                                    }}
                                  />
                                  {onSwitchReleaseProviderAccount ? (
                                    <ProviderAccountSwitcher
                                      providers={envProviders}
                                      activeInstanceId={effectiveReleaseSelection.instanceId}
                                      activeSwitch={activeAccountSwitch ?? null}
                                      activeModel={effectiveReleaseSelection.model}
                                      environmentId={environmentId}
                                      side="bottom"
                                      triggerLabel="Merge Agent provider account"
                                      onSwitchUser={onSwitchReleaseProviderAccount}
                                      onUseAccount={(instanceId, model) => {
                                        const nextSelection = selectAppModelWithHighEffort(
                                          effectiveReleaseSelection,
                                          createModelSelection(instanceId, model),
                                          envProviders,
                                        );
                                        void handleSaveReleaseModel(nextSelection);
                                      }}
                                      {...(onSignInAccount ? { onSignInAccount } : {})}
                                      {...(onAddReleaseAccount
                                        ? {
                                            addingAccount: addingAccount === true,
                                            onAddAccount: () =>
                                              onAddReleaseAccount(effectiveReleaseSelection.model),
                                          }
                                        : {})}
                                      selectionContext={`Choose an account for Merge on ${environmentLabel ? notificationDisplayText(environmentLabel) : "this environment"}. Your selection is saved for this project.`}
                                      {...(onRemoveAccount ? { onRemoveAccount } : {})}
                                      {...(onManageAccounts ? { onManageAccounts } : {})}
                                      {...(onShowAccountSwitch ? { onShowAccountSwitch } : {})}
                                    />
                                  ) : null}{" "}
                                </>
                              )}
                            </div>
                          ) : (
                            <div className="flex h-9 items-center rounded-lg border border-border/60 bg-background/60 px-2.5 text-xs text-muted-foreground sm:h-8">
                              {effectiveAutoReleaseReview
                                ? "Matches Reviewer model"
                                : "Direct git merge (skips Merge Agent audit)"}
                            </div>
                          )}
                          <p className="text-caption leading-relaxed text-muted-foreground">
                            {effectiveAutoReleaseReview
                              ? "Audits merges, checks conflicts, and assigns the version tag."
                              : "Merges directly into the target branch without an extra audit pass."}
                          </p>
                          {effectiveAutoReleaseReview ? (
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center justify-between gap-2">
                                <span
                                  id={fastReleaseLabelId}
                                  className="text-caption font-medium text-foreground"
                                >
                                  Fast merge audit
                                </span>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={effectiveFastRelease}
                                  aria-labelledby={fastReleaseLabelId}
                                  aria-describedby={fastReleaseHelpId}
                                  disabled={busy}
                                  onClick={() =>
                                    void handleToggleFastRelease(!effectiveFastRelease)
                                  }
                                  className={cn(
                                    "inline-flex h-5 items-center gap-0.5 rounded-full border px-2 text-micro font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                    effectiveFastRelease
                                      ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                                      : "border-border bg-muted text-muted-foreground",
                                  )}
                                >
                                  {effectiveFastRelease ? (
                                    <ZapIcon aria-hidden="true" className="size-2.5" />
                                  ) : null}
                                  {effectiveFastRelease ? "Fast" : "Off"}
                                </button>
                              </div>
                              <p
                                id={fastReleaseHelpId}
                                className="text-caption leading-relaxed text-muted-foreground"
                              >
                                {effectiveFastRelease
                                  ? "The Merge Agent reads the merge statically and runs no tests. Conflicts and regressions still block."
                                  : "Off: the Merge Agent may run targeted tests on the merged result."}
                              </p>
                            </div>
                          ) : null}
                        </div>

                        {/* Target merge branch selector */}
                        <div className="flex flex-col gap-1.5 border-t border-border/50 pt-3">
                          <span className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
                            Merge target branch
                          </span>
                          {customBranchMode ? (
                            <div className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
                              <Input
                                size="sm"
                                value={customBranchInput}
                                onChange={(event) => setCustomBranchInput(event.target.value)}
                                aria-label="Custom target merge branch"
                                placeholder="e.g. dev or release/v2"
                                className={cn(
                                  VIBE_COMPACT_INPUT_CLASS,
                                  "min-w-44 flex-1 font-mono sm:min-w-0",
                                )}
                                inputClassName={cn(VIBE_COMPACT_INPUT_INNER_CLASS, "font-mono")}
                                onKeyDown={(event) => {
                                  if (
                                    event.key === "Enter" &&
                                    customBranchInput.trim().length > 0
                                  ) {
                                    event.preventDefault();
                                    void handleSaveTargetBranch(customBranchInput.trim());
                                  } else if (event.key === "Escape") {
                                    setCustomBranchMode(false);
                                  }
                                }}
                              />
                              <div className="flex shrink-0 items-center gap-1.5">
                                <Button
                                  type="button"
                                  size="xs"
                                  disabled={busy || customBranchInput.trim().length === 0}
                                  className="h-9 shrink-0 px-3 sm:h-8 sm:px-2.5"
                                  onClick={() =>
                                    void handleSaveTargetBranch(customBranchInput.trim())
                                  }
                                >
                                  Use
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  className="h-9 shrink-0 px-3 sm:h-8 sm:px-2.5"
                                  onClick={() => setCustomBranchMode(false)}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <Select
                              value={effectiveTargetBranch ?? ""}
                              onValueChange={(value) => {
                                if (value === CUSTOM_BRANCH_VALUE) {
                                  setCustomBranchInput(effectiveTargetBranch ?? "");
                                  setCustomBranchMode(true);
                                  return;
                                }
                                if (value) {
                                  void handleSaveTargetBranch(
                                    value === preview.baseBranch ? null : value,
                                  );
                                }
                              }}
                            >
                              <SelectTrigger
                                size="sm"
                                aria-label="Target merge branch"
                                className="h-9 w-full font-mono sm:h-8"
                              >
                                <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                                  <GitBranchIcon className="size-3 shrink-0 text-muted-foreground" />
                                  <span className="truncate">
                                    {redactSensitiveTextInline(
                                      effectiveTargetBranch ?? "Shared folder",
                                    )}
                                  </span>
                                  {effectiveTargetBranch &&
                                  !availableBranches.includes(effectiveTargetBranch) ? (
                                    <span className="rounded bg-primary/15 px-1 text-micro text-primary">
                                      new
                                    </span>
                                  ) : null}
                                </span>
                              </SelectTrigger>
                              <SelectPopup>
                                {availableBranches.map((branch) => (
                                  <SelectItem key={branch} value={branch}>
                                    {redactSensitiveTextInline(branch)}
                                    {branch === preview.baseBranch ? " (current)" : ""}
                                  </SelectItem>
                                ))}
                                {effectiveTargetBranch &&
                                !availableBranches.includes(effectiveTargetBranch) ? (
                                  <SelectItem value={effectiveTargetBranch}>
                                    {redactSensitiveTextInline(effectiveTargetBranch)} (will be
                                    created)
                                  </SelectItem>
                                ) : null}
                                <SelectItem value={CUSTOM_BRANCH_VALUE}>
                                  Other / new branch…
                                </SelectItem>
                              </SelectPopup>
                            </Select>
                          )}
                        </div>

                        {/* Optional release version override */}
                        <div className="flex flex-col gap-1.5 border-t border-border/50 pt-3">
                          <label
                            htmlFor={versionInputId}
                            className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                          >
                            Version:
                          </label>
                          <Input
                            id={versionInputId}
                            size="sm"
                            value={versionInput}
                            onChange={(event) => setVersionInput(event.target.value)}
                            placeholder="Auto (agent decides)"
                            className={cn(
                              VIBE_COMPACT_INPUT_CLASS,
                              "min-w-0 flex-1 font-mono sm:w-48 sm:flex-none sm:pointer-coarse:w-60",
                            )}
                            inputClassName={cn(VIBE_COMPACT_INPUT_INNER_CLASS, "font-mono")}
                          />
                        </div>
                      </div>
                    ) : null}

                    {open ? (
                      <VibeRepositoryPicker
                        key="git-repository-picker"
                        environmentId={environmentId}
                        projectRoot={workspaceRoot}
                        projectTitle={projectTitle}
                        gitRepoPath={repository?.gitRepoPath ?? null}
                        repositoryRoot={repository?.repositoryRoot ?? null}
                        baseBranch={repository?.baseBranch ?? null}
                        reason={repository?.gitDetectionReason ?? null}
                        suggestions={[
                          ...new Set([...(preview?.repositorySuggestions ?? []), ...suggestions]),
                        ].filter(
                          (path) => !sameVibeWorkspacePath(path, repository?.repositoryRoot),
                        )}
                        stagedElsewhere={
                          previewMatchesUpdate ? (preview?.stagedInOtherRepositories ?? 0) : 0
                        }
                        busy={checkingRepository || busy}
                        onSelect={(path) => selectWorkspace(path, "git")}
                      />
                    ) : null}
                  </>
                ) : null}
              </section>
            </div>
          )}
        </DialogPanel>

        <DialogFooter className="flex-row flex-wrap items-center justify-between gap-2 max-sm:px-4 max-sm:py-3 sm:justify-between">
          <span className="min-w-0 text-caption text-muted-foreground">
            {tab === "deploy"
              ? !deployConfigured
                ? "Deploy instructions not configured"
                : effectiveDeployMode === "auto"
                  ? canAutoDeploy
                    ? "Auto-deploy enabled"
                    : "Auto-deploy inactive"
                  : "Manual deploy"
              : tab === "history"
                ? supportsHistoryPaging
                  ? null
                  : `${recentReleases.length} ${recentReleases.length === 1 ? "merge" : "merges"} in history`
                : !canRelease
                  ? null
                  : stagedItems.length > 0
                    ? `${selectedIds.size} of ${stagedItems.length} staged ${stagedItems.length === 1 ? "item" : "items"} selected`
                    : effectiveApproval === "auto"
                      ? "Auto-merge (default)"
                      : "Manual merge"}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            {tab === "current" && stagedItems.length > 0 ? (
              <Button
                type="button"
                disabled={busy || checkingRepository || selectedIds.size === 0}
                onClick={() => void handleShip()}
              >
                <RocketIcon className="size-3.5" />
                {busy ? "Merging…" : `Approve & Merge (${selectedIds.size})`}
              </Button>
            ) : null}
          </div>
        </DialogFooter>
        {mergeAnywayHeld ? (
          <VibeMergeAnywayDialog
            key={mergeAnywayHeld.itemId}
            environmentId={environmentId}
            held={mergeAnywayHeld}
            live={currentSnapshot?.items.find((item) => item.itemId === mergeAnywayHeld.itemId)}
            boardPaused={boardPaused}
            blockerTitle={blockerTitle}
            finalFocus={() =>
              mergeAnywayTriggerRef.current?.isConnected ? mergeAnywayTriggerRef.current : null
            }
            onClose={() => setMergeAnywayHeld(null)}
            onSettled={refreshPreview}
          />
        ) : null}
        {markDeployedEntry ? (
          <VibeMarkDeployedDialog
            environmentId={environmentId}
            entry={markDeployedEntry}
            finalFocus={() =>
              markDeployedTriggerRef.current?.isConnected
                ? markDeployedTriggerRef.current
                : tabButtonRefs.current[tab]
            }
            onClose={() => setMarkDeployedEntry(null)}
            onSettled={refreshPreview}
          />
        ) : null}
        {pendingStopPausedDeploy ? (
          <Dialog
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen && !submittingStopPaused) {
                closeStopPausedDialog();
              }
            }}
          >
            <DialogContent className="sm:max-w-md">
              {(() => {
                const { entry, mode } = pendingStopPausedDeploy;
                const label = entry.releaseVersion ?? entry.releaseId.slice(0, 8);
                const isAbandon = mode === "abandon";
                return (
                  <>
                    <DialogHeader>
                      <DialogTitle className="flex items-center gap-2 pr-8 text-base">
                        <AlertTriangleIcon
                          className={cn(
                            "size-4 shrink-0",
                            isAbandon ? "text-rose-500" : "text-amber-500",
                          )}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 wrap-anywhere">
                          {isAbandon
                            ? `Abandon paused deploy ${label}?`
                            : `Mark paused deploy ${label} failed?`}
                        </span>
                      </DialogTitle>
                      <DialogDescription className="text-xs leading-relaxed">
                        {isAbandon
                          ? "This ends the paused deploy without redeploying, records it as Deploy abandoned in Merge History with no red alert, spawns no recovery blocker, and unblocks any queued deploys waiting behind it."
                          : "This ends the paused deploy and marks it as Deploy failed in Merge History so you can use Retry Deploy or clear the alert later. It does not spawn a source-defect hold or pause other items, and unblocks any queued deploys waiting behind it."}
                      </DialogDescription>
                    </DialogHeader>
                    <DialogPanel className="flex flex-col gap-2">
                      <label
                        htmlFor={stopPausedNoteId}
                        className="text-xs font-medium text-foreground"
                      >
                        Reason (optional)
                      </label>
                      <Textarea
                        id={stopPausedNoteId}
                        value={stopPausedNote}
                        onChange={(event) => setStopPausedNote(event.target.value)}
                        maxLength={VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH}
                        rows={3}
                        placeholder={
                          isAbandon
                            ? "Why this deploy is being abandoned…"
                            : "Optional note recorded with the failed deploy…"
                        }
                        className={VIBE_TEXTAREA_CLASS}
                        textareaClassName={VIBE_LONG_FORM_TEXTAREA_INNER_CLASS}
                      />
                    </DialogPanel>
                    <DialogFooter className="flex-row items-center justify-end gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={submittingStopPaused}
                        onClick={closeStopPausedDialog}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={isAbandon ? "destructive" : "default"}
                        disabled={submittingStopPaused}
                        aria-busy={submittingStopPaused || undefined}
                        onClick={() => void handleConfirmStopPausedDeploy()}
                      >
                        {submittingStopPaused
                          ? isAbandon
                            ? "Abandoning…"
                            : "Marking failed…"
                          : isAbandon
                            ? "Abandon deploy"
                            : "Mark deploy failed"}
                      </Button>
                    </DialogFooter>
                  </>
                );
              })()}
            </DialogContent>
          </Dialog>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
