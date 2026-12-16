import { useAtomValue } from "@effect/atom-react";
import {
  isSharedBackendChatMode,
  resolveSharedBackendConcurrency,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type EnvironmentId,
  type SharedBackendConcurrency,
  type SharedBackendPoolId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import {
  GitBranchIcon,
  LayersIcon,
  MinusIcon,
  PlusIcon,
  RefreshCwIcon,
  Settings2Icon,
  Undo2Icon,
} from "lucide-react";
import { memo, useMemo, useState } from "react";

import { formatContextWindowTokens } from "~/lib/contextWindow";
import {
  formatSharedBackendCacheHitRate,
  formatSharedBackendAggregateCounts,
  formatSharedBackendHeaderBadge,
  formatSharedBackendHeaderBadgeCompact,
  formatSharedBackendWorktreeCount,
  formatWorktreeLeafLabel,
  summarizeSharedBackendSnapshot,
} from "~/lib/sharedBackendPresentation";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useSharedBackendCommands, useSharedBackendSnapshot } from "../../state/sharedBackend";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ToolbarControl } from "../ui/toolbar-control";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { SharedBackendPoolError } from "./SharedBackendPoolError";

export interface SharedBackendHeaderControlProps {
  readonly environmentId: EnvironmentId;
  readonly className?: string | undefined;
  readonly onOpenSettings?: (() => void) | undefined;
}

/**
 * Reusable Chat Header quick pool-status control for Shared Backend Chat Mode.
 * Parameterized by `environmentId` so it works across main chats, draft chats,
 * side chats, and any future Solla Code surface. Returns `null` in Standard mode.
 */
export const SharedBackendHeaderControl = memo(function SharedBackendHeaderControl({
  environmentId,
  className,
  onOpenSettings,
}: SharedBackendHeaderControlProps) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings = config?.settings ?? null;
  const isSharedBackend = isSharedBackendChatMode(settings);
  const snapshot = useSharedBackendSnapshot(environmentId, isSharedBackend);
  const commands = useSharedBackendCommands(environmentId);
  // Settings only edit the primary environment; a remote pool has no settings page to open.
  const isPrimaryEnvironment = usePrimaryEnvironmentId() === environmentId;

  const [open, setOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const providersById = useMemo(
    () => new Map((config?.providers ?? []).map((provider) => [provider.instanceId, provider])),
    [config?.providers],
  );
  const aggregateSummary = useMemo(() => summarizeSharedBackendSnapshot(snapshot), [snapshot]);
  const maxActiveThreads = resolveSharedBackendConcurrency(settings);
  const triggerBadge = formatSharedBackendHeaderBadge(aggregateSummary, maxActiveThreads);
  const cacheHitLabel = formatSharedBackendCacheHitRate(aggregateSummary.cacheHitRate);
  const worktreeCountLabel = formatSharedBackendWorktreeCount(aggregateSummary.activeWorktreeCount);

  const activeWorktreeLabels = useMemo(() => {
    if (!snapshot) return [];
    const seen = new Set<string>();
    const items: Array<{
      readonly key: string;
      readonly label: string;
      readonly branch: string | null;
    }> = [];
    for (const thread of snapshot.threads) {
      if (thread.phase !== "active" && thread.phase !== "draining") continue;
      const dir = thread.worktreePath ?? thread.workingDirectory ?? null;
      const key = dir ?? thread.branch ?? null;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const leaf = formatWorktreeLeafLabel(dir);
      items.push({
        key,
        label: leaf ?? thread.branch ?? "workspace",
        branch: thread.branch ?? null,
      });
    }
    return items;
  }, [snapshot]);

  if (!isSharedBackend) {
    return null;
  }

  const handleStepConcurrency = async (delta: number) => {
    const next = Math.min(
      MAX_SHARED_BACKEND_CONCURRENCY,
      Math.max(MIN_SHARED_BACKEND_CONCURRENCY, maxActiveThreads + delta),
    ) as SharedBackendConcurrency;
    if (next === maxActiveThreads || busyAction !== null) return;
    setBusyAction("concurrency");
    try {
      await commands.setConcurrency({ maxActiveThreads: next });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRotatePool = async (poolId?: SharedBackendPoolId) => {
    if (busyAction !== null) return;
    setBusyAction(poolId ? `rotate:${poolId}` : "rotate:all");
    try {
      await commands.rotatePool(poolId ? { poolId } : {});
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchToStandard = async () => {
    if (busyAction !== null) return;
    setBusyAction("mode");
    try {
      await commands.setChatMode("standard");
      setOpen(false);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <ToolbarControl
            data-shared-backend-header-control="true"
            aria-label={`Shared Backend status: ${triggerBadge}`}
            className={cn(
              "h-7 gap-1.5 border-primary/30 bg-primary/8 px-2 text-xs font-medium text-foreground hover:bg-primary/14",
              className,
            )}
          />
        }
      >
        <LayersIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        {/* Phone headers collapse to the icon plus counts, like the other header labels. */}
        <span
          className="truncate tabular-nums @md/header-actions:hidden"
          data-shared-backend-header-badge="compact"
        >
          {formatSharedBackendHeaderBadgeCompact(triggerBadge)}
        </span>
        <span
          className="hidden truncate tabular-nums @md/header-actions:inline"
          data-shared-backend-header-badge="full"
        >
          {triggerBadge}
        </span>
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        side="bottom"
        className="w-80 max-w-[calc(100vw-1.5rem)] p-0"
        data-shared-backend-header-popover="true"
      >
        <div className="flex flex-col divide-y divide-border/60">
          {/* Header */}
          <div className="flex items-center justify-between gap-2 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <LayersIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <div className="min-w-0">
                <div className="font-semibold text-foreground text-xs">Shared Backend</div>
                <div className="text-[11px] tabular-nums text-muted-foreground">
                  {formatSharedBackendAggregateCounts(aggregateSummary)}
                  {cacheHitLabel ? ` · ${cacheHitLabel} cache` : ""}
                </div>
              </div>
            </div>
            {onOpenSettings ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings();
                }}
                aria-label="Open Shared Backend settings"
                className="gap-1 text-muted-foreground hover:text-foreground"
              >
                <Settings2Icon className="size-3.5" aria-hidden="true" />
                Settings
              </Button>
            ) : isPrimaryEnvironment ? (
              <Button
                render={
                  <Link
                    to="/settings/providers"
                    hash="setting-chat-mode"
                    onClick={() => setOpen(false)}
                  />
                }
                size="xs"
                variant="ghost"
                aria-label="Open Shared Backend settings"
                className="gap-1 text-muted-foreground hover:text-foreground"
              >
                <Settings2Icon className="size-3.5" aria-hidden="true" />
                Settings
              </Button>
            ) : null}
          </div>

          {/* Live Concurrency Stepper */}
          <div className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0">
              <div className="font-medium text-foreground text-xs">Slots per pool</div>
              <div className="text-[11px] text-muted-foreground">
                Default for each provider pool; per-provider overrides in Settings win.
              </div>
            </div>
            <div
              className="inline-flex shrink-0 items-center rounded-md border border-border bg-background"
              role="group"
              aria-label="Default slots per pool"
            >
              <button
                type="button"
                aria-label="Decrease backend concurrency"
                disabled={busyAction !== null || maxActiveThreads <= MIN_SHARED_BACKEND_CONCURRENCY}
                onClick={() => void handleStepConcurrency(-1)}
                className="relative inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-l-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
              >
                <MinusIcon className="size-3.5" aria-hidden="true" />
              </button>
              <span
                data-shared-backend-concurrency-value="true"
                className="min-w-8 px-1.5 text-center font-mono text-xs font-semibold tabular-nums text-foreground"
              >
                {maxActiveThreads}
              </span>
              <button
                type="button"
                aria-label="Increase backend concurrency"
                disabled={busyAction !== null || maxActiveThreads >= MAX_SHARED_BACKEND_CONCURRENCY}
                onClick={() => void handleStepConcurrency(1)}
                className="relative inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-r-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
              >
                <PlusIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Multi-worktree pool status */}
          {worktreeCountLabel || activeWorktreeLabels.length > 0 ? (
            <div className="px-3 py-2" data-shared-backend-worktree-status="true">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="inline-flex items-center gap-1 font-medium text-foreground/85">
                  <GitBranchIcon
                    className="size-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  {aggregateSummary.activeWorktreeCount > 1
                    ? `Multi-worktree pool · ${worktreeCountLabel}`
                    : `Active workspace · ${worktreeCountLabel ?? "1 worktree"}`}
                </span>
              </div>
              {activeWorktreeLabels.length > 0 ? (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {activeWorktreeLabels.slice(0, 6).map((item) => (
                    <Badge
                      key={item.key}
                      variant="outline"
                      className="h-4 max-w-full gap-1 border-border/70 bg-muted/50 px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
                    >
                      <span className="truncate">{item.branch ?? item.label}</span>
                    </Badge>
                  ))}
                  {activeWorktreeLabels.length > 6 ? (
                    <span className="text-[10px] text-muted-foreground">
                      +{activeWorktreeLabels.length - 6} more
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Live pools list */}
          <div className="px-3 py-2">
            {aggregateSummary.pools.length === 0 ? (
              <div className="flex items-center justify-between gap-2 py-1 text-xs text-muted-foreground">
                <span>Pools warm automatically on the next turn.</span>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {aggregateSummary.pools.map((pool) => {
                  const provider = providersById.get(pool.instanceId);
                  const poolCache = formatSharedBackendCacheHitRate(pool.cacheHitRate);
                  const poolWorktrees =
                    (pool.activeWorktreeCount ?? 0) > 1
                      ? formatSharedBackendWorktreeCount(pool.activeWorktreeCount)
                      : null;
                  const contextSummary =
                    pool.contextTokens !== null
                      ? pool.contextLimitTokens !== null
                        ? `${formatContextWindowTokens(pool.contextTokens)}/${formatContextWindowTokens(pool.contextLimitTokens)}`
                        : `${formatContextWindowTokens(pool.contextTokens)} tok`
                      : null;

                  return (
                    <div
                      key={pool.poolId}
                      data-shared-backend-pool-row={pool.poolId}
                      className="flex items-start justify-between gap-2 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2"
                    >
                      <div className="flex min-w-0 items-start gap-2">
                        {provider ? (
                          <ProviderInstanceIcon
                            driverKind={provider.driver}
                            displayName={provider.displayName ?? String(pool.instanceId)}
                            className="mt-0.5 size-4 shrink-0"
                            iconClassName="size-4"
                          />
                        ) : null}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-foreground text-xs">
                              {provider?.displayName ?? String(pool.instanceId)}
                            </span>
                            <span className="text-[10px] capitalize text-muted-foreground">
                              {pool.state}
                            </span>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                            <span>
                              {pool.activeThreadIds.length}/{pool.maxActiveThreads} active
                            </span>
                            {pool.queuedThreadIds.length > 0 ? (
                              <span>· {pool.queuedThreadIds.length} queued</span>
                            ) : null}
                            {contextSummary ? <span>· {contextSummary}</span> : null}
                            {poolCache ? <span>· {poolCache} cache</span> : null}
                            {poolWorktrees ? <span>· {poolWorktrees}</span> : null}
                          </div>
                          <SharedBackendPoolError error={pool.lastError} className="text-[11px]" />
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busyAction !== null || pool.state === "rotating"}
                        onClick={() => void handleRotatePool(pool.poolId)}
                        aria-label={`Rotate ${provider?.displayName ?? String(pool.instanceId)} pool`}
                        className="shrink-0 gap-1"
                      >
                        <RefreshCwIcon className="size-3" aria-hidden="true" />
                        Rotate
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Footer actions (Rotate all + Reverse state: Switch to Standard) */}
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            {aggregateSummary.pools.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busyAction !== null}
                onClick={() => void handleRotatePool()}
                className="gap-1 text-muted-foreground hover:text-foreground"
              >
                <RefreshCwIcon className="size-3" aria-hidden="true" />
                Rotate all
              </Button>
            ) : (
              <span />
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busyAction !== null}
              data-shared-backend-switch-standard="true"
              onClick={() => void handleSwitchToStandard()}
              className="gap-1"
            >
              <Undo2Icon className="size-3" aria-hidden="true" />
              Switch to Standard
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
});
