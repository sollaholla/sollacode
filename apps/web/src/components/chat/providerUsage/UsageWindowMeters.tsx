import { MINUTE_MS } from "@t3tools/shared/providerUsageWindows";
import { useEffect, useState } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import {
  accountMeterWindows,
  formatRemaining,
  providerUsageName,
  resolveUsageWindowElapsedPercent,
  usageProgressClass,
  usageValueClass,
  type ProviderUsageSummary,
  type ProviderUsageWindow,
} from "./providerUsageModel";

/**
 * Re-render on a slow cadence so the elapsed overlay keeps advancing while the
 * app sits idle. Windows run hours to days, so a minute is already far finer
 * than the bar can show and costs a single render.
 */
export function useMinuteTick(): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, []);
  return nowMs;
}

/**
 * The dotted marker showing how much of the quota window has elapsed.
 *
 * It shares the usage track so their endpoints remain directly comparable,
 * while the static dot pattern stays visually distinct from the solid usage
 * fill without continuously repainting the GPU.
 */
export function UsageWindowElapsedOverlay({ elapsedPercent }: { elapsedPercent: number }) {
  return (
    <span
      aria-hidden="true"
      data-usage-window-elapsed-marker="dots"
      className="provider-usage-elapsed-dots pointer-events-none absolute inset-y-0 left-0 rounded-full"
      style={{ width: `${elapsedPercent}%` }}
    />
  );
}

export function UsageWindowProgressLine({
  name,
  window,
  elapsedPercent,
  paceDelta,
  paceDescription,
}: {
  readonly name: string;
  readonly window: ProviderUsageWindow & { readonly usedPercent: number };
  readonly elapsedPercent: number | null;
  readonly paceDelta: string | null;
  readonly paceDescription: string | null;
}) {
  const line = (
    <span
      role="progressbar"
      aria-label={`${name} ${window.label} used`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(window.usedPercent)}
      {...(paceDescription === null
        ? {}
        : // aria-valuetext only — a native `title` here doubles up with the
          // custom Tooltip below and both render at once.
          { "aria-valuetext": paceDescription })}
      className="relative block h-1.5 overflow-hidden rounded-full bg-foreground/8"
    >
      <span
        className={`block h-full rounded-full ${usageProgressClass(window.usedPercent)}`}
        style={{ width: `${window.usedPercent}%` }}
      />
      {elapsedPercent === null ? null : (
        <UsageWindowElapsedOverlay elapsedPercent={elapsedPercent} />
      )}
    </span>
  );

  if (paceDelta === null) return line;

  return (
    <Tooltip>
      <TooltipTrigger render={line} />
      <TooltipPopup side="top" sideOffset={6}>
        {paceDelta}
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * One account's limits as small labelled meters, for a list of accounts where
 * each needs its own reading at a glance. Only limits the provider reported
 * get a meter; an account with none says so in one quiet line.
 */
export function ProviderUsageAccountMeters({
  summary,
}: {
  readonly summary: ProviderUsageSummary;
}) {
  const nowMs = useMinuteTick();
  const name = providerUsageName(summary.provider);
  const windows = accountMeterWindows(summary);
  if (windows.length === 0) {
    return (
      <span
        className="text-caption text-muted-foreground/70"
        data-provider-usage-account-meters="none"
      >
        {summary.state === "unsupported" ? "Usage not reported" : "Usage not read yet"}
      </span>
    );
  }
  return (
    <span
      className="grid w-full grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))] gap-x-3 gap-y-1"
      data-provider-usage-account-meters={windows.length}
    >
      {windows.map((window) => {
        const remaining = formatRemaining(window.resetAt, nowMs);
        const elapsedPercent = resolveUsageWindowElapsedPercent({
          resetAt: window.resetAt,
          windowDurationMs: window.windowDurationMs ?? null,
          nowMs,
        });
        return (
          <span key={window.key} className="flex min-w-0 flex-col gap-1">
            <span className="flex items-baseline justify-between gap-2 text-caption leading-none">
              <span className="truncate text-muted-foreground">{window.label}</span>
              <span className={`font-medium tabular-nums ${usageValueClass(window.usedPercent)}`}>
                {Math.round(window.usedPercent)}%
              </span>
            </span>
            <span
              role="progressbar"
              aria-label={`${name} ${window.label} used`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(window.usedPercent)}
              {...(remaining === null
                ? {}
                : { "aria-valuetext": `${Math.round(window.usedPercent)}% used, ${remaining}` })}
              className="relative block h-1 overflow-hidden rounded-full bg-foreground/8"
            >
              <span
                className={`block h-full rounded-full ${usageProgressClass(window.usedPercent)}`}
                style={{ width: `${window.usedPercent}%` }}
              />
              {elapsedPercent === null ? null : (
                <UsageWindowElapsedOverlay elapsedPercent={elapsedPercent} />
              )}
            </span>
          </span>
        );
      })}
    </span>
  );
}
