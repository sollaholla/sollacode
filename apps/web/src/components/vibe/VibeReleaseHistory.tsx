import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeDeployAttemptsInput,
  VibeDeployDrain,
  VibeItemId,
  VibeReleaseHistoryCursor,
  VibeReleaseHistoryEntry,
  VibeReleaseId,
  VibeStopPausedDeployMode,
} from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import {
  buildLatestActiveDeployByScope,
  buildLatestDeployedByScope,
  hasUnacknowledgedDeployFailure,
  isActiveDeploy,
  isVibeReleaseContentCompacted,
  isVibeReleaseDeployable,
  type VibeReleaseDeployScopeOptions,
} from "@t3tools/shared/vibe";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  CloudUploadIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  HistoryIcon,
  LoaderCircleIcon,
  PauseCircleIcon,
  PlayIcon,
  RocketIcon,
  SkipForwardIcon,
  TagIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { VibeCollapsibleText } from "./VibeCollapsibleText";
import { VibeDeployEtaProgress } from "./VibeDeployEtaProgress";
import type { VibeCarriedReleaseProvenanceSummary } from "./vibeCarriedReleaseProvenance";
import { VibeRoleChatButtonContent } from "./VibeWorkflowChatLinks";

function formatShortTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? timestamp
    : date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}

function deployStatusBadge(
  entry: VibeReleaseHistoryEntry,
  deployConfigured: boolean,
  supersededByDeploy: boolean,
  blockedByNewerDeploy: boolean,
  uncertifiedCarrierLabel: string | null = null,
): {
  readonly label: string;
  readonly className: string;
  readonly icon: "clock" | "upload" | "check" | "alert" | "skip" | "pause";
} | null {
  const deployable = isVibeReleaseDeployable(entry);
  // A versionless release is never deployed, so a hold left on one asks for nothing.
  if (entry.deployApprovalRequired && deployable && !supersededByDeploy && !blockedByNewerDeploy) {
    return {
      label: entry.deployError?.startsWith("Held:") ? "Deploy held" : "Deploy approval required",
      className: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
      icon: "alert",
    };
  }
  switch (entry.deployStatus) {
    case "queued":
      return {
        label: "Deploy queued",
        className: "bg-slate-500/15 text-slate-700 dark:text-slate-300",
        icon: "clock",
      };
    case "running":
      if (entry.deployPaused) {
        return {
          label: "Deploy paused · usage limit",
          className:
            "border border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300",
          icon: "pause",
        };
      }
      return {
        label: "Deploying…",
        className: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
        icon: "upload",
      };
    case "succeeded":
      return {
        label: "Deployed",
        className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
        icon: "check",
      };
    case "failed":
      if (entry.deployAbandonedAt) {
        return {
          label: "Deploy abandoned",
          className: "bg-muted text-muted-foreground",
          icon: "skip",
        };
      }
      if (entry.deployFailureAcknowledgedAt) {
        return {
          label: "Failure acknowledged",
          className: "bg-muted text-muted-foreground",
          icon: "check",
        };
      }
      if (entry.deployFailureSuperseded || supersededByDeploy || blockedByNewerDeploy) {
        return {
          label: "Deploy failed (superseded)",
          className: "bg-muted text-muted-foreground",
          icon: "clock",
        };
      }
      if (entry.deployFailureRepairedAt) {
        return {
          label: "Deploy failed (fix merged)",
          className: "bg-muted text-muted-foreground",
          icon: "check",
        };
      }
      return {
        label: "Deploy failed",
        className: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
        icon: "alert",
      };
    case null:
    case undefined:
      if (uncertifiedCarrierLabel) {
        return {
          label: `Included in ${redactSensitiveTextInline(uncertifiedCarrierLabel)} (uncertified)`,
          className:
            "border border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300",
          icon: "clock",
        };
      }
      if (entry.deploySupersededBy) {
        return {
          label: `Superseded by ${redactSensitiveTextInline(entry.deploySupersededBy)}`,
          className: "bg-muted text-muted-foreground",
          icon: "skip",
        };
      }
      if (entry.pendingAutoDeploy) {
        return {
          label: "Auto-deploy pending",
          className: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
          icon: "clock",
        };
      }
      if (entry.status === "shipped" && deployConfigured && !supersededByDeploy && deployable) {
        if (blockedByNewerDeploy) {
          return {
            label: "Newer deploy in progress",
            className: "border border-border/70 bg-background/60 text-muted-foreground",
            icon: "clock",
          };
        }
        return {
          label: "Awaiting deploy",
          className: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
          icon: "clock",
        };
      }
      return null;
  }
}

export function ReleaseHistoryRow({
  entry,
  environmentId,
  deployConfigured,
  supersededByDeploy = false,
  blockedByNewerDeploy = false,
  uncertifiedCarrierLabel = null,
  carriedProvenance = null,
  afterRemovalFocus,
  busy,
  deployingReleaseId = null,
  optimisticallyQueuedReleaseIds,
  releaseChats,
  onInspectItem,
  onDeployRelease,
  onCancelAutoDeploy,
  onAcknowledgeDeployFailure,
  onMarkDeployed,
  onResumePausedDeploy,
  onStopPausedDeploy,
  onOpenThread,
  onViewDetails,
}: {
  readonly entry: VibeReleaseHistoryEntry;
  readonly environmentId: EnvironmentId;
  readonly afterRemovalFocus?: (() => HTMLElement | null) | undefined;
  readonly deployConfigured: boolean;
  readonly supersededByDeploy?: boolean | undefined;
  readonly blockedByNewerDeploy?: boolean | undefined;
  readonly uncertifiedCarrierLabel?: string | null | undefined;
  readonly carriedProvenance?: VibeCarriedReleaseProvenanceSummary | null | undefined;
  readonly busy: boolean;
  readonly deployingReleaseId?: VibeReleaseId | null | undefined;
  readonly optimisticallyQueuedReleaseIds?: ReadonlySet<VibeReleaseId> | undefined;
  readonly releaseChats?:
    | ReadonlyArray<{
        readonly itemId: VibeItemId;
        readonly itemTitle: string;
        readonly releaseThreadId: ThreadId;
      }>
    | undefined;
  readonly onInspectItem?: ((itemId: VibeItemId) => void) | undefined;
  readonly onAcknowledgeDeployFailure?:
    | ((entry: VibeReleaseHistoryEntry) => Promise<void>)
    | undefined;
  /** Asks the owner to confirm that this failed deploy's release is live. */
  readonly onMarkDeployed?:
    | ((entry: VibeReleaseHistoryEntry, trigger: HTMLElement) => void)
    | undefined;
  readonly onResumePausedDeploy?: ((entry: VibeReleaseHistoryEntry) => Promise<void>) | undefined;
  readonly onStopPausedDeploy?:
    | ((
        entry: VibeReleaseHistoryEntry,
        mode: VibeStopPausedDeployMode,
        trigger?: HTMLElement | null,
      ) => void)
    | undefined;
  readonly onDeployRelease?: ((releaseId: VibeReleaseId) => void) | undefined;
  readonly onCancelAutoDeploy?: ((releaseId: VibeReleaseId) => void) | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
  readonly onViewDetails?: (() => void) | undefined;
}) {
  const timestamp = entry.shippedAt ?? entry.createdAt;
  const formattedTime = useMemo(() => formatShortTimestamp(timestamp), [timestamp]);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [resumingPaused, setResumingPaused] = useState(false);
  const resumingPausedRef = useRef(false);
  const statusRef = useRef<HTMLSpanElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const fallbackRef = useRef(afterRemovalFocus);
  useLayoutEffect(() => {
    fallbackRef.current = afterRemovalFocus;
  }, [afterRemovalFocus]);
  useLayoutEffect(() => {
    const row = rowRef.current;
    return () => {
      if (row?.contains(document.activeElement)) {
        fallbackRef.current?.()?.focus({ preventScroll: true });
      }
    };
  }, []);
  const releaseLabel = entry.releaseVersion
    ? `merge ${entry.releaseVersion}`
    : entry.itemTitles[0]
      ? `merge containing ${redactSensitiveTextInline(entry.itemTitles[0])}`
      : `merge from ${formattedTime}`;

  const clearDeployAlert = async () => {
    if (!onAcknowledgeDeployFailure || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    try {
      await onAcknowledgeDeployFailure(entry);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };
  const resumePausedDeploy = async () => {
    if (!onResumePausedDeploy || resumingPausedRef.current) return;
    resumingPausedRef.current = true;
    setResumingPaused(true);
    try {
      await onResumePausedDeploy(entry);
    } finally {
      resumingPausedRef.current = false;
      setResumingPaused(false);
    }
  };
  const effectiveDeployConfigured = entry.deployConfigured ?? deployConfigured;
  const isWorkspaceDeploy =
    entry.baseBranch === null &&
    entry.releaseVersion === null &&
    entry.itemIds.length === 0 &&
    entry.itemTitles.length === 0;
  // A shipped release without a version says why; releases from before Vibe
  // versioned every landing carry no reason.
  const missingVersionLabel =
    entry.releaseVersion !== null || entry.status !== "shipped" || isWorkspaceDeploy
      ? null
      : entry.releaseVersionSkip === "no-build-changes"
        ? "No build changes"
        : "No version recorded";
  const unacknowledgedFailure =
    !supersededByDeploy && !blockedByNewerDeploy && hasUnacknowledgedDeployFailure(entry);
  const canAcknowledgeFailure = unacknowledgedFailure && onAcknowledgeDeployFailure !== undefined;
  const canMarkDeployed = entry.canMarkDeployed === true && onMarkDeployed !== undefined;
  const isDeployInFlight = deployingReleaseId === entry.releaseId;
  const isPausedDeploy = entry.deployStatus === "running" && entry.deployPaused != null;
  const isSettlingQueuedDeploy = entry.deployStatus === "queued" && Boolean(entry.deployNotBefore);
  const isActiveNonSettlingDeploy =
    (entry.deployStatus === "queued" && !isSettlingQueuedDeploy) ||
    entry.deployStatus === "running";
  const isOptimisticallyQueued =
    !isActiveNonSettlingDeploy && optimisticallyQueuedReleaseIds?.has(entry.releaseId) === true;
  const effectiveEntryForBadge: VibeReleaseHistoryEntry = isOptimisticallyQueued
    ? { ...entry, deployStatus: "queued", deployApprovalRequired: false }
    : entry;
  const deployBadge = deployStatusBadge(
    effectiveEntryForBadge,
    effectiveDeployConfigured,
    supersededByDeploy,
    blockedByNewerDeploy,
    uncertifiedCarrierLabel,
  );
  const bindRemovedOnSuccess = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement === button) statusRef.current?.focus({ preventScroll: true });
    };
  }, []);
  const deployable = isVibeReleaseDeployable(entry);
  const showActiveDeployStatusButton =
    !isPausedDeploy &&
    entry.status === "shipped" &&
    effectiveDeployConfigured &&
    !supersededByDeploy &&
    !blockedByNewerDeploy &&
    deployable &&
    (isDeployInFlight || isOptimisticallyQueued || isActiveNonSettlingDeploy);
  const canResumePausedDeploy = isPausedDeploy && onResumePausedDeploy !== undefined;
  const canStopPausedDeploy = isPausedDeploy && onStopPausedDeploy !== undefined;
  const canTriggerDeploy =
    entry.status === "shipped" &&
    effectiveDeployConfigured &&
    !supersededByDeploy &&
    !blockedByNewerDeploy &&
    deployable &&
    !isDeployInFlight &&
    !isOptimisticallyQueued &&
    (!isActiveDeploy(entry) || isSettlingQueuedDeploy) &&
    onDeployRelease !== undefined;
  const deployButtonLabel = entry.deployApprovalRequired
    ? "Approve deploy"
    : isSettlingQueuedDeploy
      ? "Deploy now"
      : entry.deployStatus === "failed"
        ? "Retry Deploy"
        : entry.deployStatus === "succeeded"
          ? "Redeploy"
          : "Deploy";
  const activeDeployButtonLabel = isDeployInFlight
    ? "Queueing…"
    : entry.deployStatus === "running"
      ? "Deploying…"
      : "Queued…";

  return (
    <div
      ref={rowRef}
      data-slot="release-history-row"
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-2xl border p-3.5 shadow-2xs",
        entry.status === "cancelled"
          ? "border-border/60 bg-muted/25 opacity-75"
          : "border-border/80 bg-card/90",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {entry.releaseVersion ? (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-micro font-semibold",
                entry.status === "cancelled"
                  ? "border-border bg-muted text-muted-foreground"
                  : entry.status === "changes-requested"
                    ? "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                    : "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
              )}
            >
              <TagIcon className="size-2.5" aria-hidden="true" />
              {entry.releaseVersion}
            </span>
          ) : missingVersionLabel ? (
            <span
              data-slot="release-version-missing"
              className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-micro font-semibold text-muted-foreground"
            >
              <TagIcon className="size-2.5" aria-hidden="true" />
              {missingVersionLabel}
            </span>
          ) : null}
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-micro font-semibold",
              entry.status === "shipped"
                ? entry.deployStatus === "succeeded"
                  ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                : entry.status === "cancelled"
                  ? "bg-muted text-muted-foreground"
                  : entry.status === "changes-requested"
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    : "bg-sky-500/15 text-sky-700 dark:text-sky-300",
            )}
          >
            {entry.status === "shipped" ? (
              <CheckCircle2Icon className="size-2.5" aria-hidden="true" />
            ) : entry.status === "cancelled" ? null : entry.status === "changes-requested" ? (
              <AlertTriangleIcon className="size-2.5" aria-hidden="true" />
            ) : (
              <RocketIcon className="size-2.5" aria-hidden="true" />
            )}
            {entry.status === "shipped"
              ? "Merged"
              : entry.status === "cancelled"
                ? "Cancelled (superseded)"
                : entry.status === "changes-requested"
                  ? "Changes requested"
                  : "Merging…"}
          </span>
          {deployBadge ||
          (blockedByNewerDeploy &&
            !supersededByDeploy &&
            effectiveDeployConfigured &&
            entry.status === "shipped" &&
            entry.deployStatus === "failed") ? (
            <span
              ref={statusRef}
              role="status"
              aria-live="polite"
              tabIndex={-1}
              className="inline-flex flex-wrap items-center gap-1.5"
            >
              {deployBadge ? (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-micro font-semibold",
                    deployBadge.className,
                  )}
                >
                  {deployBadge.icon === "clock" ? (
                    <ClockIcon className="size-2.5" aria-hidden="true" />
                  ) : deployBadge.icon === "check" ? (
                    <CheckCircle2Icon className="size-2.5" aria-hidden="true" />
                  ) : deployBadge.icon === "alert" ? (
                    <AlertTriangleIcon className="size-2.5" aria-hidden="true" />
                  ) : deployBadge.icon === "skip" ? (
                    <SkipForwardIcon className="size-2.5" aria-hidden="true" />
                  ) : deployBadge.icon === "pause" ? (
                    <PauseCircleIcon className="size-2.5" aria-hidden="true" />
                  ) : (
                    <CloudUploadIcon className="size-2.5" aria-hidden="true" />
                  )}
                  {unacknowledgedFailure && pending ? "Clearing deploy alert…" : deployBadge.label}
                </span>
              ) : null}
              {blockedByNewerDeploy &&
              !supersededByDeploy &&
              effectiveDeployConfigured &&
              entry.status === "shipped" &&
              entry.deployStatus === "failed" ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/60 px-2 py-0.5 text-micro font-semibold text-muted-foreground">
                  <ClockIcon className="size-2.5" aria-hidden="true" />
                  Newer deploy in progress
                </span>
              ) : null}
            </span>
          ) : null}
          <span className="hidden rounded-full bg-muted px-2 py-0.5 text-micro font-medium text-muted-foreground sm:inline-flex">
            {isWorkspaceDeploy
              ? "Workspace deploy"
              : entry.autoApproved
                ? "Auto-merged"
                : "Manual merge"}
          </span>
          {entry.baseBranch ? (
            <span className="inline-flex max-w-full items-center gap-1 font-mono text-caption text-muted-foreground">
              <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">
                <RedactedInlineText text={entry.baseBranch} />
              </span>
            </span>
          ) : null}
          {entry.workspaceRoot ? (
            <span className="hidden max-w-full items-center gap-1 font-mono text-caption text-muted-foreground sm:inline-flex">
              <span className="min-w-0 truncate">
                <RedactedInlineText text={entry.workspaceRoot} />
              </span>
            </span>
          ) : null}
        </div>
        <span className="shrink-0 text-caption text-muted-foreground">{formattedTime}</span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {entry.itemTitles.map((title, offset) => {
          const itemId = entry.itemIds[offset];
          const redactedTitle = redactSensitiveTextInline(title);
          const outcome = itemId
            ? entry.memberOutcomes?.find((member) => member.itemId === itemId)
            : undefined;
          const label =
            outcome?.status === "cancelled"
              ? `${redactedTitle} (Cancelled)`
              : outcome?.status === "removed"
                ? `${redactedTitle} (Removed)`
                : redactedTitle;
          return itemId && onInspectItem && outcome?.status !== "removed" ? (
            <button
              key={`${entry.releaseId}:${itemId}`}
              type="button"
              onClick={() => onInspectItem(itemId)}
              className="rounded-md border border-border/70 bg-background/70 px-2 py-0.5 text-xs text-foreground/90 transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {label}
            </button>
          ) : (
            <span
              key={`${entry.releaseId}:${itemId ?? title}`}
              className="rounded-md border border-border/70 bg-background/70 px-2 py-0.5 text-xs text-muted-foreground"
            >
              {label}
            </span>
          );
        })}
      </div>

      {entry.landedCommits.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-micro text-muted-foreground">
          <span>Commits:</span>
          {entry.landedCommits.map((commit, index) => (
            <span
              key={commit}
              className={cn("rounded bg-muted/70 px-1.5 py-0.5", index >= 2 && "hidden sm:inline")}
            >
              {commit.slice(0, 8)}
            </span>
          ))}
          {entry.landedCommits.length > 2 ? (
            <span className="rounded bg-muted/50 px-1.5 py-0.5 sm:hidden">
              +{entry.landedCommits.length - 2} more
            </span>
          ) : null}
        </div>
      ) : null}

      {entry.pendingAutoDeploy && onCancelAutoDeploy ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            The approved deployment will queue when this merge finishes.
          </p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => onCancelAutoDeploy(entry.releaseId)}
          >
            Cancel auto-deploy
          </Button>
        </div>
      ) : null}

      {carriedProvenance ? (
        <div
          data-slot="release-carried-provenance"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-amber-500/30 bg-amber-500/8 px-2.5 py-1.5 text-caption leading-snug text-amber-900 dark:text-amber-200"
        >
          <span className="font-medium wrap-anywhere">
            <RedactedInlineText text={carriedProvenance.compactSummary} />
          </span>
          <span className="text-micro text-amber-900/80 dark:text-amber-200/80">
            Earliest uncertified:{" "}
            <span className="font-mono font-medium">
              <RedactedInlineText text={carriedProvenance.earliestUncertifiedLabel} />
            </span>
          </span>
          {carriedProvenance.earliestFailedLabel ? (
            <span className="text-micro text-rose-700 dark:text-rose-300">
              Earliest failed:{" "}
              <span className="font-mono font-medium">
                <RedactedInlineText text={carriedProvenance.earliestFailedLabel} />
              </span>
            </span>
          ) : null}
        </div>
      ) : null}

      {entry.carriedBy &&
      supersededByDeploy &&
      !uncertifiedCarrierLabel &&
      entry.carriedBy !== entry.deploySupersededBy ? (
        <div className="text-caption text-muted-foreground wrap-anywhere">
          Carried by <RedactedInlineText text={entry.carriedBy} />
        </div>
      ) : null}
      {entry.deployStatus === "queued" && entry.deployNotBefore ? (
        <div className="text-caption text-muted-foreground">
          {blockedByNewerDeploy ? (
            "Waiting on a newer queued merge"
          ) : (
            <>
              Eligible after{" "}
              <time dateTime={entry.deployNotBefore}>
                {formatShortTimestamp(entry.deployNotBefore)}
              </time>
            </>
          )}
        </div>
      ) : null}
      <DeployDetails
        entry={entry}
        showAlert={unacknowledgedFailure}
        onOpenThread={onOpenThread}
        hideApprovalDetails={
          entry.deployApprovalRequired === true &&
          entry.deployStatus == null &&
          (supersededByDeploy || blockedByNewerDeploy || !deployable)
        }
      />

      {entry.hasPreviousDeployAttempts ? (
        <PreviousDeployAttempts
          environmentId={environmentId}
          entry={entry}
          onOpenThread={onOpenThread}
        />
      ) : null}

      {canAcknowledgeFailure ||
      canMarkDeployed ||
      canResumePausedDeploy ||
      canStopPausedDeploy ||
      canTriggerDeploy ||
      showActiveDeployStatusButton ||
      (entry.deployThreadId && onOpenThread) ||
      ((releaseChats?.length ?? 0) > 0 && onOpenThread) ||
      onViewDetails ? (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 border-t border-border/50 pt-2">
          {onViewDetails ? (
            <Button type="button" size="xs" variant="outline" onClick={onViewDetails}>
              View merge details
            </Button>
          ) : null}
          {onOpenThread && releaseChats && releaseChats.length > 0
            ? releaseChats.map((chat) => (
                <Button
                  key={chat.releaseThreadId}
                  type="button"
                  size="xs"
                  variant="outline"
                  className="max-w-full min-w-0 shrink"
                  aria-label={
                    releaseChats.length > 1
                      ? `Open Merge chat for ${redactSensitiveTextInline(chat.itemTitle)}`
                      : "Open Merge chat"
                  }
                  onClick={() => onOpenThread(chat.releaseThreadId)}
                >
                  <VibeRoleChatButtonContent role="release">
                    {releaseChats.length > 1
                      ? `Merge chat · ${redactSensitiveTextInline(chat.itemTitle)}`
                      : "Open Merge chat"}
                  </VibeRoleChatButtonContent>
                </Button>
              ))
            : null}
          <DeployChatLink threadId={entry.deployThreadId} onOpenThread={onOpenThread} />
          {canStopPausedDeploy ? (
            <>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || resumingPaused}
                aria-label={`Mark paused deploy failed for ${releaseLabel}`}
                onClick={(event) => onStopPausedDeploy(entry, "fail", event.currentTarget)}
              >
                Mark failed
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="border-rose-500/35 text-rose-700 hover:bg-rose-500/10 dark:text-rose-300"
                disabled={busy || resumingPaused}
                aria-label={`Abandon paused deploy for ${releaseLabel}`}
                onClick={(event) => onStopPausedDeploy(entry, "abandon", event.currentTarget)}
              >
                Abandon deploy
              </Button>
            </>
          ) : null}
          {canResumePausedDeploy ? (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={busy || resumingPaused}
              aria-busy={resumingPaused || undefined}
              aria-label={`Resume deploy for ${releaseLabel}`}
              onClick={() => void resumePausedDeploy()}
            >
              {resumingPaused ? (
                <LoaderCircleIcon className="size-3 animate-spin" aria-hidden="true" />
              ) : (
                <PlayIcon className="size-3" aria-hidden="true" />
              )}
              {resumingPaused ? "Resuming…" : "Resume deploy"}
            </Button>
          ) : null}
          {canAcknowledgeFailure ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              ref={bindRemovedOnSuccess}
              aria-label={`Clear deploy alert for ${releaseLabel}`}
              aria-disabled={pending}
              onClick={() => void clearDeployAlert()}
            >
              {pending ? "Clearing alert…" : "Clear deploy alert"}
            </Button>
          ) : null}
          {canMarkDeployed ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              ref={bindRemovedOnSuccess}
              disabled={busy || pending || isOptimisticallyQueued}
              aria-label={`Mark as deployed: ${releaseLabel}`}
              onClick={(event) => onMarkDeployed(entry, event.currentTarget)}
            >
              Mark as deployed
            </Button>
          ) : null}
          {showActiveDeployStatusButton ? (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled
              aria-busy="true"
              aria-label={`${activeDeployButtonLabel.replace(/…$/u, "")} ${releaseLabel}`}
            >
              <LoaderCircleIcon className="size-3 animate-spin" aria-hidden="true" />
              {activeDeployButtonLabel}
            </Button>
          ) : canTriggerDeploy ? (
            <Button
              type="button"
              size="xs"
              variant={entry.deployStatus === "succeeded" ? "outline" : "default"}
              disabled={busy || pending}
              aria-busy={busy || undefined}
              onClick={() => onDeployRelease(entry.releaseId)}
            >
              <CloudUploadIcon className="size-3" aria-hidden="true" />
              {deployButtonLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type DeployDetailsEntry = Pick<
  VibeReleaseHistoryEntry,
  | "deployedCommit"
  | "deployStartedAt"
  | "deployEstimatedCompletionAt"
  | "deployEtaUpdatedAt"
  | "deployCompletedAt"
  | "deployStatus"
  | "deployError"
  | "deploySummary"
  | "deployDrain"
  | "deployAbandonedAt"
  | "deployAbandonNote"
  | "deployCorrection"
> & {
  readonly deployPaused?: VibeReleaseHistoryEntry["deployPaused"] | undefined;
  readonly deployApprovalRequired?: boolean | undefined;
};

function DeployDetails({
  entry,
  showAlert = false,
  hideApprovalDetails = false,
  onOpenThread,
}: {
  readonly entry: DeployDetailsEntry;
  readonly showAlert?: boolean;
  readonly hideApprovalDetails?: boolean;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  if (hideApprovalDetails) return null;
  const started = entry.deployStartedAt ? formatShortTimestamp(entry.deployStartedAt) : null;
  // A corrected deploy ended when it was marked failed. The record that it is live came later.
  const correction = entry.deployStatus === "succeeded" ? (entry.deployCorrection ?? null) : null;
  const completedAt = correction ? correction.failedAt : entry.deployCompletedAt;
  const completed = completedAt ? formatShortTimestamp(completedAt) : null;
  const completedLabel =
    entry.deployStatus === "succeeded"
      ? correction
        ? "Marked failed"
        : "Completed"
      : entry.deployStatus === "failed"
        ? "Failed"
        : entry.deployApprovalRequired === true
          ? "Interrupted"
          : null;
  const showCompleted = completed !== null && completedLabel !== null;
  const abandoned =
    entry.deployStatus === "failed" && entry.deployAbandonedAt
      ? formatShortTimestamp(entry.deployAbandonedAt)
      : null;
  return (
    <>
      {abandoned ? (
        <p className="text-caption leading-snug text-muted-foreground wrap-anywhere">
          Abandoned {abandoned}
          {entry.deployAbandonNote
            ? `: ${redactSensitiveTextInline(entry.deployAbandonNote)}`
            : ". Nothing was redeployed."}
        </p>
      ) : null}
      {entry.deployedCommit ? (
        <div className="text-caption text-muted-foreground wrap-anywhere">
          Pinned commit <code>{entry.deployedCommit}</code>
        </div>
      ) : null}
      {started || showCompleted ? (
        <div className="flex flex-wrap items-center gap-2 text-micro text-muted-foreground">
          {started ? <span>Deploy started {started}</span> : null}
          {started && showCompleted ? <span aria-hidden="true">·</span> : null}
          {showCompleted ? (
            <span>
              {completedLabel} {completed}
            </span>
          ) : null}
        </div>
      ) : null}
      {entry.deployStatus === "running" && entry.deployPaused ? (
        <div
          data-slot="deploy-paused-banner"
          className="flex flex-col gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-caption leading-snug text-amber-900 dark:text-amber-200"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 font-medium">
            <span className="inline-flex items-center gap-1">
              <PauseCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
              Paused on usage limit
            </span>
            <time dateTime={entry.deployPaused.at} className="text-micro font-normal opacity-80">
              {formatShortTimestamp(entry.deployPaused.at)}
            </time>
          </div>
          <VibeCollapsibleText
            text={entry.deployPaused.message}
            expandLabel="Show full pause details"
            maxExpandedHeightClassName="max-h-56"
          />
          <p className="text-micro opacity-85">
            Switching the Deploy chat model or board Deploy Agent model resumes this same chat where
            it left off. Any queued deploys behind this one stay waiting in line.
          </p>
        </div>
      ) : null}
      {entry.deployStatus === "running" &&
      !entry.deployPaused &&
      entry.deployEstimatedCompletionAt ? (
        <VibeDeployEtaProgress entry={entry} variant="card" />
      ) : null}
      {entry.deployError ? (
        <div
          className={cn(
            "rounded-lg border px-2.5 py-2 text-caption leading-snug wrap-anywhere",
            showAlert
              ? "border-rose-500/30 bg-rose-500/10 text-rose-800 dark:text-rose-200"
              : "border-border/70 bg-muted/35 text-muted-foreground",
          )}
        >
          <VibeCollapsibleText
            text={entry.deployError}
            expandLabel="Show full error"
            maxExpandedHeightClassName="max-h-60"
          />
        </div>
      ) : null}
      {correction ? <DeployCorrectionDetails correction={correction} /> : null}
      {entry.deployDrain ? (
        <DeployDrainDetails drain={entry.deployDrain} onOpenThread={onOpenThread} />
      ) : null}
      {entry.deploySummary &&
      entry.deploySummary.trim() !== (correction?.error ?? entry.deployError)?.trim() ? (
        <div
          className={cn(
            "rounded-lg border px-2.5 py-2 text-caption leading-snug wrap-anywhere text-foreground/90",
            // The owner's word adds no summary, so the one shown is still the failed deploy's.
            entry.deployStatus === "succeeded" && correction?.recordedBy !== "owner"
              ? "border-emerald-500/25 bg-emerald-500/8"
              : "border-border/70 bg-muted/35",
          )}
        >
          <VibeCollapsibleText
            text={entry.deploySummary}
            clampLines={2}
            expandLabel="Show full summary"
            maxExpandedHeightClassName="max-h-48"
          />
        </div>
      ) : null}
    </>
  );
}

/** The failure a deploy was first marked with, then who recorded that it was live after all. */
function DeployCorrectionDetails({
  correction,
}: {
  readonly correction: NonNullable<VibeReleaseHistoryEntry["deployCorrection"]>;
}) {
  return (
    <>
      {correction.error ? (
        <div className="rounded-lg border border-border/70 bg-muted/35 px-2.5 py-2 text-caption leading-snug text-muted-foreground wrap-anywhere">
          <p className="mb-0.5 font-medium">Original failure</p>
          <VibeCollapsibleText
            text={correction.error}
            expandLabel="Show full error"
            maxExpandedHeightClassName="max-h-60"
          />
        </div>
      ) : null}
      <p
        data-slot="deploy-correction"
        className="text-caption leading-snug text-muted-foreground wrap-anywhere"
      >
        Recorded as deployed{" "}
        <time dateTime={correction.recordedAt}>{formatShortTimestamp(correction.recordedAt)}</time>{" "}
        by {correction.recordedBy === "owner" ? "the owner" : "the Deploy Agent"}
        {correction.note ? `: ${redactSensitiveTextInline(correction.note)}` : "."}
      </p>
    </>
  );
}

const DRAIN_ENTRIES_SHOWN = 8;

/** Entries that held the wait; possibly orphaned processes never do. */
const holdingCount = (drain: VibeDeployDrain) =>
  drain.entries.filter((entry) => entry.leftover !== true).length;

const DEPLOYING_COMPUTER = "the deploying computer";

/**
 * Names the computer an entry runs on, or null for a deploy that installs only
 * on the computer that runs it: there is then nothing to tell apart.
 */
const drainEntryComputer = (drain: VibeDeployDrain, entry: VibeDeployDrain["entries"][number]) => {
  if (!drain.computers?.length) return null;
  if (entry.environmentId === undefined) return DEPLOYING_COMPUTER;
  return (
    drain.computers.find((computer) => computer.environmentId === entry.environmentId)?.label ??
    "a connected computer"
  );
};

const nameList = new Intl.ListFormat("en", { type: "conjunction" });

/** " on Studio PC", or "" when the deploy installs on one computer only. */
const holdingComputers = (drain: VibeDeployDrain) => {
  const names = new Set(
    drain.entries.flatMap((entry) =>
      entry.leftover === true ? [] : (drainEntryComputer(drain, entry) ?? []),
    ),
  );
  return names.size === 0 ? "" : ` on ${nameList.format(names)}`;
};

const unavailableComputers = (drain: VibeDeployDrain) =>
  (drain.computers ?? []).filter((computer) => computer.unavailable === true);

/**
 * Says which chosen computers did not answer, or null when all did. One that
 * stopped answering during the wait keeps the last jobs it listed.
 */
const unavailableNote = (drain: VibeDeployDrain) => {
  const listed = new Set(drain.entries.map((entry) => entry.environmentId));
  const [stale, unread] = [true, false].map((hasEntries) =>
    unavailableComputers(drain)
      .filter((computer) => listed.has(computer.environmentId) === hasEntries)
      .map((computer) => computer.label),
  ) as [string[], string[]];
  const sentences = [
    unread.length > 0 ? `Running Vibe work on ${nameList.format(unread)} could not be read.` : null,
    stale.length > 0
      ? `${nameList.format(stale)} stopped answering, so the jobs listed there may be out of date.`
      : null,
  ].filter((sentence) => sentence !== null);
  return sentences.length > 0 ? sentences.join(" ") : null;
};

/**
 * The drain note's opening sentences, or null when it would say nothing the
 * owner can act on. A waiting headline has no full stop: its deadline follows.
 * Counts leave out possibly orphaned processes, which never hold a wait.
 */
const drainHeadline = (drain: VibeDeployDrain) => {
  const count = holdingCount(drain);
  const where = holdingComputers(drain);
  switch (drain.state) {
    case "waiting":
      if (count === 0 && unavailableComputers(drain).length > 0) {
        return `Waiting to hear from ${nameList.format(unavailableComputers(drain).map((computer) => computer.label))} before deploying`;
      }
      return `Waiting for ${count} running Vibe ${count === 1 ? "job" : "jobs"}${where} before deploying (up to ${drain.minutes} min)`;
    case "cleared":
      // Every waiting pass records the chats it told, and a deploy that found
      // nothing running never waited, so there is nothing to report.
      return drain.notifiedThreadIds.length > 0
        ? "Started after running Vibe work finished."
        : null;
    case "bound":
      // A wait only runs out on running work; an old record may list leftovers alone.
      return count > 0
        ? `Started after the ${drain.minutes}-min wait ran out with ${count} Vibe ${count === 1 ? "job" : "jobs"} still running${where}.`
        : `Started after the ${drain.minutes}-min wait ran out.`;
    case "off":
      // The owner chose not to wait, so there is nothing to report.
      return null;
    case "unavailable":
      return "Started without waiting: running Vibe work could not be read.";
  }
};

/** Names a detached process plainly; the server label is a bare PID for unusual executables. */
const drainProcessLabel = (item: VibeDeployDrain["entries"][number]) =>
  item.pid !== undefined && item.label === String(item.pid) ? `PID ${item.label}` : item.label;

/** Stable keys for drain rows. One chat can run two tasks with the same description. */
function drainEntryKeys(entries: ReadonlyArray<VibeDeployDrain["entries"][number]>) {
  const seen = new Map<string, number>();
  return entries.map((item) => {
    const base = `${item.environmentId ?? ""}:${item.threadId}:${item.kind}:${item.pid ?? item.label}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { item, key: count === 0 ? base : `${base}#${count}` };
  });
}

/** What the pre-install wait was held on, or what was still running when it ended. */
function DeployDrainDetails({
  drain,
  onOpenThread,
}: {
  readonly drain: VibeDeployDrain;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const headline = drainHeadline(drain);
  const hearing = drain.state === "waiting" && holdingCount(drain) === 0;
  const unavailable = hearing ? null : unavailableNote(drain);
  if (headline === null && unavailable === null) return null;
  const shown = drain.entries.slice(0, DRAIN_ENTRIES_SHOWN);
  const hidden = drain.entries.length - shown.length;
  // Only a wait that ran out on running work is a warning.
  const warn = drain.state === "bound" && holdingCount(drain) > 0;
  return (
    <div
      className={cn(
        "rounded-lg border px-2.5 py-2 text-caption leading-snug wrap-anywhere",
        warn
          ? "border-amber-500/30 bg-amber-500/8 text-amber-900 dark:text-amber-100"
          : "border-border/70 bg-muted/35 text-muted-foreground",
      )}
    >
      <p>
        {headline === null ? null : <RedactedInlineText text={headline} />}
        {drain.state === "waiting" ? (
          <>
            {drain.until ? (
              <>
                {", until "}
                <time dateTime={drain.until}>{formatShortTimestamp(drain.until)}</time>
              </>
            ) : null}
            .
          </>
        ) : null}
        {unavailable === null ? null : (
          <>
            {headline === null ? null : " "}
            <RedactedInlineText text={unavailable} />
          </>
        )}
      </p>
      {shown.length > 0 ? (
        <ul className="mt-1 flex flex-col gap-0.5" aria-label="Running Vibe work">
          {drainEntryKeys(shown).map(({ item, key }) => (
            <li key={key} className="flex min-w-0 flex-wrap items-baseline gap-x-1">
              {/* A chat on another computer is not in this board's environment. */}
              {onOpenThread && item.environmentId === undefined ? (
                <button
                  type="button"
                  onClick={() => onOpenThread(item.threadId)}
                  className="inline-flex max-w-full min-w-0 items-center gap-1 text-left font-medium text-foreground underline decoration-border underline-offset-2 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="min-w-0 break-words">
                    {item.role} · <RedactedInlineText text={item.itemTitle} />
                  </span>
                  <ExternalLinkIcon className="size-2.5 shrink-0 opacity-75" aria-hidden="true" />
                </button>
              ) : (
                <span>
                  {item.role} · <RedactedInlineText text={item.itemTitle} />
                </span>
              )}
              <span>
                {" · "}
                {item.kind === "process" ? (
                  <>
                    {item.leftover
                      ? "possibly orphaned process: "
                      : "background process left running by this job: "}
                    <RedactedInlineText text={drainProcessLabel(item)} />
                  </>
                ) : (
                  <>
                    {"background task "}
                    <RedactedInlineText text={item.label} />
                  </>
                )}
                {drain.computers?.length ? (
                  <>
                    {" on "}
                    <RedactedInlineText text={drainEntryComputer(drain, item) ?? ""} />
                  </>
                ) : null}
                {item.startedAt ? (
                  <>
                    {" · since "}
                    <time dateTime={item.startedAt}>{formatShortTimestamp(item.startedAt)}</time>
                  </>
                ) : null}
              </span>
            </li>
          ))}
          {hidden > 0 ? <li>and {hidden} more</li> : null}
        </ul>
      ) : null}
    </div>
  );
}

function DeployChatLink({
  threadId,
  onOpenThread,
}: {
  readonly threadId: ThreadId | null;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  return threadId && onOpenThread ? (
    <Button type="button" size="xs" variant="outline" onClick={() => onOpenThread(threadId)}>
      <VibeRoleChatButtonContent role="deploy">Open Deploy chat</VibeRoleChatButtonContent>
    </Button>
  ) : null;
}

function PageNavigation({
  noun,
  newer,
  older,
}: {
  readonly noun: "merges" | "attempts";
  readonly newer?: (() => void) | undefined;
  readonly older?: (() => void) | undefined;
}) {
  return (
    <nav
      aria-label={noun === "merges" ? "Merge history pages" : "Deploy attempt pages"}
      className={cn(
        "flex-wrap justify-end gap-1.5",
        newer || older ? "flex" : "hidden focus-within:flex",
      )}
    >
      <Button
        size="xs"
        variant="outline"
        className="aria-disabled:cursor-default aria-disabled:opacity-64"
        aria-disabled={!newer}
        onClick={newer}
      >
        Newer {noun}
      </Button>
      <Button
        size="xs"
        variant="outline"
        className="aria-disabled:cursor-default aria-disabled:opacity-64"
        aria-disabled={!older}
        onClick={older}
      >
        Older {noun}
      </Button>
    </nav>
  );
}

export function VibeReleaseHistoryPages({
  environmentId,
  projectId,
  failuresOnly,
  fallbackScope,
  fallbackReleases,
  initialReleases,
  renderRelease,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly failuresOnly?: boolean;
  readonly fallbackScope?: VibeReleaseDeployScopeOptions | undefined;
  readonly fallbackReleases?: ReadonlyArray<VibeReleaseHistoryEntry> | undefined;
  readonly initialReleases: ReadonlyArray<VibeReleaseHistoryEntry>;
  readonly renderRelease: (
    entry: VibeReleaseHistoryEntry,
    pageFallback?: {
      readonly latestDeployedByScope?: ReadonlyMap<string, VibeReleaseHistoryEntry>;
      readonly latestActiveByScope?: ReadonlyMap<string, VibeReleaseHistoryEntry>;
    },
  ) => ReactNode;
}) {
  const [cursors, setCursors] = useState<ReadonlyArray<VibeReleaseHistoryCursor>>([]);
  const before = cursors.at(-1);
  const atom = useMemo(
    () =>
      vibeEnvironment.releaseHistory({
        environmentId,
        input: {
          projectId,
          ...(before ? { before } : {}),
          ...(failuresOnly ? { failuresOnly } : {}),
        },
      }),
    [before, environmentId, failuresOnly, projectId],
  );
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const page = Option.getOrNull(AsyncResult.value(result));
  const releases = useMemo(() => {
    const entries = page?.releases ?? (before ? [] : initialReleases);
    if (failuresOnly) {
      const retrying = new Set(
        fallbackReleases?.filter(isActiveDeploy).map((entry) => entry.releaseId),
      );
      return entries.filter(
        (entry) => !retrying.has(entry.releaseId) && hasUnacknowledgedDeployFailure(entry),
      );
    }
    // Pin live deployments without changing the server page or its chronological cursor.
    const pinned = new Map(
      initialReleases.filter(isActiveDeploy).map((entry) => [entry.releaseId, entry]),
    );
    const history: VibeReleaseHistoryEntry[] = [];
    for (const entry of entries) {
      const live = pinned.get(entry.releaseId);
      if (!live) {
        if (!isActiveDeploy(entry)) history.push(entry);
        continue;
      }
      // Overflow snapshots omit release contents (retaining at most one item id).
      // Only restore those fields since the page may describe an earlier attempt.
      if (isVibeReleaseContentCompacted(live)) {
        pinned.set(entry.releaseId, {
          ...live,
          itemIds: entry.itemIds,
          itemTitles: entry.itemTitles,
          landedCommits: entry.landedCommits,
        });
      }
    }
    return [...pinned.values(), ...history];
  }, [before, failuresOnly, fallbackReleases, initialReleases, page]);
  const next = page?.next;
  const pageFallback = useMemo(() => {
    const needsSuperseded = releases.some((entry) => entry.supersededByDeploy === undefined);
    const needsActive = releases.some((entry) => entry.blockedByNewerDeploy === undefined);
    if (!needsSuperseded && !needsActive) return undefined;
    const base = fallbackReleases ?? initialReleases;
    const combined =
      releases === base
        ? releases
        : Array.from(
            new Map([
              ...base.map((entry) => [entry.releaseId, entry] as const),
              ...releases.map((entry) => [entry.releaseId, entry] as const),
            ]).values(),
          );
    const latestDeployedByScope = needsSuperseded
      ? buildLatestDeployedByScope(combined, fallbackScope)
      : undefined;
    const latestActiveByScope = needsActive
      ? buildLatestActiveDeployByScope(combined, fallbackScope)
      : undefined;
    return {
      ...(latestDeployedByScope ? { latestDeployedByScope } : {}),
      ...(latestActiveByScope ? { latestActiveByScope } : {}),
    };
  }, [fallbackScope, fallbackReleases, initialReleases, releases]);
  return (
    <div className="flex flex-col gap-2.5">
      {releases.map((entry) => renderRelease(entry, pageFallback))}
      {AsyncResult.isFailure(result) ? (
        <Button size="xs" variant="outline" onClick={() => refresh()}>
          Reload {failuresOnly ? "deploy failures" : "merge history"}
        </Button>
      ) : releases.length === 0 ? (
        <div
          role="status"
          className="rounded-2xl border border-dashed border-border/70 px-6 py-8 text-center"
        >
          <div className="mx-auto mb-2 flex size-9 items-center justify-center rounded-full bg-muted/70 text-muted-foreground">
            <HistoryIcon className="size-4" aria-hidden="true" />
          </div>
          <div className="text-xs font-semibold text-foreground">
            {!page
              ? "Loading merges…"
              : failuresOnly
                ? "No deploy failures on this page."
                : "No merges yet."}
          </div>
          {page && !failuresOnly ? (
            <p className="mx-auto mt-1 max-w-md text-caption leading-relaxed text-muted-foreground">
              Completed merges and workspace deployments appear here with their deploy status and
              logs.
            </p>
          ) : null}
        </div>
      ) : null}
      <PageNavigation
        noun="merges"
        newer={before ? () => setCursors(cursors.slice(0, -1)) : undefined}
        older={next ? () => setCursors([...cursors, next]) : undefined}
      />
    </div>
  );
}

function PreviousDeployAttempts({
  environmentId,
  entry,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: VibeReleaseHistoryEntry;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <Button
        size="xs"
        variant="ghost"
        aria-expanded={expanded}
        className="self-start"
        onClick={() => setExpanded(!expanded)}
      >
        Previous deploy attempts
      </Button>
      {expanded ? (
        <DeployAttemptPages
          environmentId={environmentId}
          entry={entry}
          onOpenThread={onOpenThread}
        />
      ) : null}
    </div>
  );
}

function DeployAttemptPages({
  environmentId,
  entry,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: VibeReleaseHistoryEntry;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const [cursors, setCursors] = useState<
    ReadonlyArray<NonNullable<VibeDeployAttemptsInput["beforeAttemptId"]>>
  >([]);
  const beforeAttemptId = cursors.at(-1);
  const { projectId, releaseId } = entry;
  const atom = useMemo(
    () =>
      vibeEnvironment.deployAttempts({
        environmentId,
        input: {
          projectId,
          releaseId,
          ...(beforeAttemptId === undefined ? {} : { beforeAttemptId }),
        },
      }),
    [beforeAttemptId, environmentId, projectId, releaseId],
  );
  const refresh = useAtomRefresh(atom);
  const result = useAtomValue(atom);
  const page = Option.getOrNull(AsyncResult.value(result));
  const next = page?.nextBeforeAttemptId;
  const archiveRevision = entry.latestArchivedDeployAttemptId ?? entry.deployStatus;
  const previousRevision = useRef(archiveRevision);
  useEffect(() => {
    if (previousRevision.current !== archiveRevision) {
      previousRevision.current = archiveRevision;
      refresh();
    }
  }, [archiveRevision, refresh]);
  return (
    <div className="flex flex-col gap-2">
      {page?.attempts.map((attempt) => (
        <div
          key={attempt.attemptId}
          className="flex flex-col gap-1.5 rounded-lg border border-border/65 p-2"
        >
          <p className="text-xs font-medium">
            {attempt.deployStatus === "failed"
              ? attempt.deployAbandonedAt
                ? "Deploy abandoned"
                : attempt.deployFailureAcknowledgedAt
                  ? "Failure acknowledged"
                  : "Deploy failed"
              : "Deployed"}
          </p>
          <DeployDetails entry={attempt} />
          {attempt.deployThreadId && onOpenThread ? (
            <div className="self-start">
              <DeployChatLink threadId={attempt.deployThreadId} onOpenThread={onOpenThread} />
            </div>
          ) : null}
        </div>
      ))}
      {AsyncResult.isFailure(result) ? (
        <Button size="xs" variant="outline" onClick={() => refresh()}>
          Reload previous attempts
        </Button>
      ) : !page ? (
        <p role="status" className="text-xs text-muted-foreground">
          Loading previous deploy attempts…
        </p>
      ) : null}
      <PageNavigation
        noun="attempts"
        newer={beforeAttemptId === undefined ? undefined : () => setCursors(cursors.slice(0, -1))}
        older={next == null ? undefined : () => setCursors([...cursors, next])}
      />
    </div>
  );
}
