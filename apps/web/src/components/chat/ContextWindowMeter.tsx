import { cn } from "~/lib/utils";
import {
  type ContextWindowSnapshot,
  deriveAutoCompactionTokenThreshold,
  formatContextWindowTokens,
} from "~/lib/contextWindow";
import {
  MAX_AUTO_COMPACTION_THRESHOLD_PERCENTAGE,
  MIN_AUTO_COMPACTION_THRESHOLD_PERCENTAGE,
  type AutoCompactionThresholdPercentage,
  type ProviderDriverKind,
  type SharedBackendPoolState,
} from "@t3tools/contracts";
import { GitBranchIcon, LayersIcon, RefreshCwIcon } from "lucide-react";
import { useId, useState } from "react";
import {
  formatSharedBackendCacheHitRate,
  formatSharedBackendWorktreeCount,
} from "~/lib/sharedBackendPresentation";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

export interface SharedBackendContextMeterInfo {
  readonly contextTokens: number | null;
  readonly contextLimitTokens: number | null;
  readonly rotationThresholdTokens: number;
  readonly poolState: SharedBackendPoolState | null;
  readonly activeWorktreeCount: number;
  readonly cacheHitRate: number | null;
  readonly onRotatePool: () => void | Promise<unknown>;
}

const AUTO_COMPACTION_TICKS = [50, 55, 60, 65, 70, 75, 80, 85, 90, 95] as const;

export function providerSupportsConfigurableAutoCompaction(
  driver: ProviderDriverKind | null | undefined,
): boolean {
  return driver === "claudeAgent" || driver === "codex";
}

export function AutoCompactionThresholdControl(props: {
  maxTokens: number;
  providerDisplayName?: string | null;
  thresholdPercentage: AutoCompactionThresholdPercentage;
  onThresholdChange: (value: AutoCompactionThresholdPercentage) => void;
  disabled?: boolean;
  disabledReason?: string | null;
}) {
  const inputId = useId();
  const tokenThreshold = deriveAutoCompactionTokenThreshold(
    props.maxTokens,
    props.thresholdPercentage,
  );
  if (tokenThreshold === null) {
    return null;
  }

  return (
    <div className="mt-1 flex flex-col gap-2 border-border/50 border-t pt-2">
      <div className="flex items-start justify-between gap-3">
        <label htmlFor={inputId} className="text-[11px] font-medium text-muted-foreground">
          Auto-compact at
        </label>
        <span className="text-right text-[11px] tabular-nums text-muted-foreground">
          {props.thresholdPercentage}% · {formatContextWindowTokens(tokenThreshold)} tokens
        </span>
      </div>
      <input
        id={inputId}
        type="range"
        min={MIN_AUTO_COMPACTION_THRESHOLD_PERCENTAGE}
        max={MAX_AUTO_COMPACTION_THRESHOLD_PERCENTAGE}
        step={5}
        value={props.thresholdPercentage}
        disabled={props.disabled}
        onChange={(event) =>
          props.onThresholdChange(
            Number(event.currentTarget.value) as AutoCompactionThresholdPercentage,
          )
        }
        aria-label="Automatic compaction threshold"
        aria-valuetext={`${props.thresholdPercentage}% (${formatContextWindowTokens(tokenThreshold)} tokens)`}
        className="h-4 w-full cursor-pointer accent-foreground disabled:cursor-not-allowed disabled:opacity-50"
      />
      <div
        className="flex items-start justify-between px-0.5 text-[9px] tabular-nums text-muted-foreground"
        aria-hidden="true"
      >
        {AUTO_COMPACTION_TICKS.map((tick) => (
          <span key={tick} className="flex flex-col items-center gap-0.5">
            <span className="h-1 w-px bg-muted-foreground/40" />
            <span>{tick}%</span>
          </span>
        ))}
      </div>
      <div className="text-pretty text-[10px] leading-4 text-muted-foreground">
        {props.disabled && props.disabledReason
          ? props.disabledReason
          : `${props.providerDisplayName ?? "This agent"} compacts before the hard context limit.`}
      </div>
    </div>
  );
}

function formatPercentage(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  if (value < 10) {
    return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  }
  return `${Math.round(value)}%`;
}

export function ContextWindowMeter(props: {
  usage?: ContextWindowSnapshot | null;
  providerDisplayName?: string | null;
  configurableAutoCompaction: boolean;
  autoCompactionThresholdPercentage: AutoCompactionThresholdPercentage;
  onAutoCompactionThresholdChange: (value: AutoCompactionThresholdPercentage) => void;
  autoCompactionDisabledReason?: string | null;
  /** When set, adapts the meter to Shared Backend pool context and manual rotation. */
  sharedBackendContext?: SharedBackendContextMeterInfo | null | undefined;
  /** Which edge of the trigger the popover lines up with; matches the cluster the meter sits in. */
  align?: "start" | "end";
}) {
  const {
    usage,
    providerDisplayName,
    configurableAutoCompaction,
    autoCompactionThresholdPercentage,
    onAutoCompactionThresholdChange,
    autoCompactionDisabledReason,
    sharedBackendContext,
    align = "end",
  } = props;
  const [rotating, setRotating] = useState(false);

  const isSharedBackend = sharedBackendContext != null;
  const effectiveUsedTokens = isSharedBackend
    ? (sharedBackendContext.contextTokens ?? usage?.usedTokens ?? 0)
    : (usage?.usedTokens ?? 0);
  const effectiveMaxTokens = isSharedBackend
    ? (sharedBackendContext.contextLimitTokens ?? sharedBackendContext.rotationThresholdTokens)
    : (usage?.maxTokens ?? null);
  const effectiveUsedPercentage =
    isSharedBackend && effectiveMaxTokens !== null && effectiveMaxTokens > 0
      ? Math.min(100, (effectiveUsedTokens / effectiveMaxTokens) * 100)
      : (usage?.usedPercentage ?? null);
  const usedPercentage = formatPercentage(effectiveUsedPercentage);
  const normalizedPercentage = Math.max(0, Math.min(100, effectiveUsedPercentage ?? 0));
  const radius = 9.75;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (normalizedPercentage / 100) * circumference;
  const totalProcessedTokens = isSharedBackend ? null : (usage?.totalProcessedTokens ?? null);
  const showTotalProcessed = totalProcessedTokens !== null && totalProcessedTokens > 0;
  const isOverloaded = normalizedPercentage > 90;
  const usageColor = isOverloaded
    ? "var(--color-red-500)"
    : "color-mix(in oklab, var(--color-muted-foreground) 72%, transparent)";
  const cacheHitLabel = isSharedBackend
    ? formatSharedBackendCacheHitRate(sharedBackendContext.cacheHitRate)
    : null;
  const worktreeLabel =
    isSharedBackend && sharedBackendContext.activeWorktreeCount > 1
      ? formatSharedBackendWorktreeCount(sharedBackendContext.activeWorktreeCount)
      : null;
  const isPoolRotating = rotating || sharedBackendContext?.poolState === "rotating";

  const handleRotateSharedSession = async () => {
    if (!sharedBackendContext || isPoolRotating) return;
    setRotating(true);
    try {
      await sharedBackendContext.onRotatePool();
    } finally {
      setRotating(false);
    }
  };

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={0}
        render={
          <button
            type="button"
            data-chat-composer-context-meter="true"
            data-shared-backend-context-meter={isSharedBackend ? "true" : undefined}
            className={cn(
              "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-transparent text-muted-foreground outline-none transition-colors",
              "hover:bg-accent data-[pressed]:bg-accent",
              "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
            )}
            aria-label={
              effectiveMaxTokens !== null && usedPercentage
                ? `${isSharedBackend ? "Shared Backend context" : "Context window"} ${usedPercentage} used`
                : `${isSharedBackend ? "Shared Backend context" : "Context window"} ${formatContextWindowTokens(effectiveUsedTokens)} tokens used`
            }
          >
            <span className="relative flex size-5 items-center justify-center">
              <svg
                viewBox="0 0 24 24"
                className="-rotate-90 absolute inset-0 size-full transform-gpu mx-0!"
                aria-hidden="true"
              >
                <circle
                  cx="12"
                  cy="12"
                  r={radius}
                  fill="none"
                  stroke="color-mix(in oklab, var(--color-muted-foreground) 24%, transparent)"
                  strokeWidth="3"
                />
                <circle
                  cx="12"
                  cy="12"
                  r={radius}
                  fill="none"
                  stroke={usageColor}
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                  className="transition-[stroke-dashoffset] duration-500 ease-out motion-reduce:transition-none"
                />
              </svg>
            </span>
          </button>
        }
      />
      <PopoverPopup
        tooltipStyle
        side="top"
        align={align}
        className="dropdown-glass w-72 max-w-none border-0! bg-secondary! p-0 shadow-none! before:hidden"
      >
        <div className="flex flex-col gap-2 p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-1.5 font-medium text-muted-foreground text-xs">
              {isSharedBackend ? (
                <LayersIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              ) : null}
              <span>{isSharedBackend ? "Shared Backend Context" : "Context Window"}</span>
            </div>
            {effectiveMaxTokens !== null && usedPercentage ? (
              <div className="text-[11px] tabular-nums text-muted-foreground">
                <span>{usedPercentage}</span>
                <span className="mx-1">·</span>
                <span>
                  {formatContextWindowTokens(effectiveUsedTokens)}/
                  {formatContextWindowTokens(effectiveMaxTokens)}
                </span>
              </div>
            ) : (
              <div className="text-[11px] tabular-nums text-muted-foreground">
                {formatContextWindowTokens(effectiveUsedTokens)}
              </div>
            )}
          </div>
          {effectiveMaxTokens !== null ? (
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted/60"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(normalizedPercentage)}
              aria-label={isSharedBackend ? "Shared Backend context usage" : "Context window usage"}
            >
              <div
                className="h-full rounded-full transition-[width,background-color] duration-500 ease-out motion-reduce:transition-none"
                style={{ width: `${normalizedPercentage}%`, backgroundColor: usageColor }}
              />
            </div>
          ) : null}
          {isSharedBackend ? (
            <div className="flex flex-col gap-1.5 border-border/50 border-t pt-2">
              <div className="flex items-center justify-between gap-2 text-[11px] leading-4">
                <span className="text-muted-foreground">Rolling rotation threshold</span>
                <span className="font-medium tabular-nums text-foreground/85">
                  {formatContextWindowTokens(sharedBackendContext.rotationThresholdTokens)} tokens
                </span>
              </div>
              {cacheHitLabel ? (
                <div className="flex items-center justify-between gap-2 text-[11px] leading-4">
                  <span className="text-muted-foreground">Prompt cache hit</span>
                  <span className="font-medium tabular-nums text-foreground/85">
                    {cacheHitLabel}
                  </span>
                </div>
              ) : null}
              {worktreeLabel ? (
                <div className="flex items-center justify-between gap-2 text-[11px] leading-4">
                  <span className="text-muted-foreground">Active workspaces</span>
                  <span className="inline-flex items-center gap-1 font-medium tabular-nums text-foreground/85">
                    <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
                    {worktreeLabel}
                  </span>
                </div>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isPoolRotating}
                data-shared-backend-rotate-pool="true"
                onClick={() => void handleRotateSharedSession()}
                className="mt-0.5 w-full justify-center gap-1.5 text-xs"
              >
                <RefreshCwIcon className="size-3 shrink-0" aria-hidden="true" />
                {isPoolRotating ? "Rotating shared session…" : "Rotate shared session"}
              </Button>
            </div>
          ) : (
            <>
              {showTotalProcessed ? (
                <div className="flex items-center justify-between gap-3 text-[11px] leading-4">
                  <span className="text-muted-foreground">Total processed</span>
                  <span className="font-medium tabular-nums text-muted-foreground">
                    {formatContextWindowTokens(totalProcessedTokens)}
                  </span>
                </div>
              ) : null}
              {configurableAutoCompaction &&
              effectiveMaxTokens !== null &&
              effectiveMaxTokens !== undefined ? (
                <AutoCompactionThresholdControl
                  maxTokens={effectiveMaxTokens}
                  {...(providerDisplayName !== undefined ? { providerDisplayName } : {})}
                  thresholdPercentage={autoCompactionThresholdPercentage}
                  onThresholdChange={onAutoCompactionThresholdChange}
                  disabled={Boolean(autoCompactionDisabledReason)}
                  {...(autoCompactionDisabledReason !== undefined
                    ? { disabledReason: autoCompactionDisabledReason }
                    : {})}
                />
              ) : usage?.compactsAutomatically ? (
                <div className="mt-1 text-pretty text-[11px] font-medium text-muted-foreground/70">
                  {providerDisplayName ?? "It"} automatically compacts its context when needed.
                </div>
              ) : null}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
