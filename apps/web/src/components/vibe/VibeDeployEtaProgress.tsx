import type { VibeReleaseHistoryEntry } from "@t3tools/contracts";
import { ClockIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "../../lib/utils";
import { computeDeployEtaProgress } from "./vibeDeployEta";

const FAST_TICK_MS = 5_000;
const STANDARD_TICK_MS = 15_000;
const FAST_TICK_THRESHOLD_MS = 2 * 60_000;

export interface VibeDeployEtaProgressProps {
  readonly entry: Pick<
    VibeReleaseHistoryEntry,
    "deployStatus" | "deployStartedAt" | "deployEstimatedCompletionAt"
  >;
  readonly variant?: "banner" | "card" | undefined;
  readonly className?: string | undefined;
  /** Optional clock override for deterministic tests. */
  readonly nowMs?: number | undefined;
  /** Optional IANA timezone override for deterministic tests. */
  readonly timeZone?: string | undefined;
}

export function VibeDeployEtaProgress({
  entry,
  variant = "card",
  className,
  nowMs: nowMsOverride,
  timeZone,
}: VibeDeployEtaProgressProps) {
  const active = entry.deployStatus === "running" && Boolean(entry.deployEstimatedCompletionAt);
  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMsOverride ?? Date.now());

  useEffect(() => {
    if (nowMsOverride !== undefined || !active) return;
    setLiveNowMs(Date.now());
    const etaMs = entry.deployEstimatedCompletionAt
      ? Date.parse(entry.deployEstimatedCompletionAt)
      : NaN;
    const remaining = Number.isFinite(etaMs) ? etaMs - Date.now() : Infinity;
    const intervalMs =
      remaining > 0 && remaining <= FAST_TICK_THRESHOLD_MS ? FAST_TICK_MS : STANDARD_TICK_MS;
    const timer = window.setInterval(() => {
      setLiveNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, entry.deployEstimatedCompletionAt, entry.deployStartedAt, nowMsOverride]);

  const nowMs = nowMsOverride ?? liveNowMs;
  const state = computeDeployEtaProgress(entry, nowMs, timeZone ? { timeZone } : undefined);
  if (state === null) return null;

  const isBanner = variant === "banner";

  return (
    <div
      data-slot="vibe-deploy-eta"
      data-deploy-eta-state={state.overdue ? "overdue" : "tracking"}
      className={cn(
        "flex w-full basis-full min-w-0 flex-col gap-1",
        isBanner ? "pt-1" : "rounded-lg border border-sky-500/20 bg-sky-500/6 px-2.5 py-2",
        state.overdue && !isBanner && "border-amber-500/30 bg-amber-500/8",
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] leading-snug">
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-1 font-medium wrap-anywhere",
            state.overdue
              ? "text-amber-800 dark:text-amber-200"
              : isBanner
                ? "text-current"
                : "text-sky-900 dark:text-sky-100",
          )}
          title={`Estimated completion: ${state.fullFormattedEta}`}
        >
          <ClockIcon aria-hidden="true" className="size-3 shrink-0 opacity-80" />
          <span data-slot="vibe-deploy-eta-label">{state.summaryLabel}</span>
        </span>
        {!state.overdue && (state.remainingLabel || state.percent !== null) ? (
          <span
            data-slot="vibe-deploy-eta-meta"
            className={cn(
              "shrink-0 tabular-nums text-[10px]",
              isBanner ? "opacity-85" : "text-sky-800/85 dark:text-sky-200/85",
            )}
          >
            {[state.remainingLabel, state.percent !== null ? `~${state.percent}% est.` : null]
              .filter(Boolean)
              .join(" · ")}
          </span>
        ) : state.overdue ? (
          <span
            data-slot="vibe-deploy-eta-meta"
            className="shrink-0 text-[10px] font-medium text-amber-700 dark:text-amber-300"
          >
            Estimate expired
          </span>
        ) : null}
      </div>

      <div
        role="progressbar"
        aria-label="Estimated deployment progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={!state.overdue && state.percent !== null ? state.percent : undefined}
        aria-valuetext={state.ariaValueText}
        className={cn(
          "relative h-1.5 w-full overflow-hidden rounded-full",
          state.overdue
            ? "bg-amber-500/20 dark:bg-amber-400/20"
            : isBanner
              ? "bg-current/15"
              : "bg-sky-500/18 dark:bg-sky-400/20",
        )}
      >
        {state.overdue ? (
          <div
            data-slot="vibe-deploy-eta-bar"
            className="h-full w-full animate-pulse rounded-full bg-amber-500/75 dark:bg-amber-400/75"
          />
        ) : state.percent !== null ? (
          <div
            data-slot="vibe-deploy-eta-bar"
            className={cn(
              "h-full rounded-full transition-[width] duration-300 ease-out",
              isBanner ? "bg-emerald-600 dark:bg-emerald-400" : "bg-sky-600 dark:bg-sky-400",
            )}
            style={{ width: `${state.percent}%` }}
          />
        ) : (
          <div
            data-slot="vibe-deploy-eta-bar"
            className={cn(
              "h-full w-1/3 animate-pulse rounded-full",
              isBanner
                ? "bg-emerald-600/80 dark:bg-emerald-400/80"
                : "bg-sky-600/80 dark:bg-sky-400/80",
            )}
          />
        )}
      </div>
    </div>
  );
}
