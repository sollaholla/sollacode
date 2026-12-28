import type { VibeReleaseHistoryEntry } from "@t3tools/contracts";

export interface DeployEtaProgressState {
  readonly etaIso: string;
  readonly etaMs: number;
  readonly startedAtMs: number | null;
  readonly percent: number | null;
  readonly overdue: boolean;
  readonly remainingMs: number;
  readonly formattedEta: string;
  readonly fullFormattedEta: string;
  readonly remainingLabel: string | null;
  readonly summaryLabel: string;
  readonly ariaValueText: string;
}

function isSameLocalCalendarDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

export function formatDeployEtaTimestamp(
  etaMs: number,
  nowMs: number,
  options?: { readonly timeZone?: string | undefined },
): { readonly short: string; readonly full: string } {
  const etaDate = new Date(etaMs);
  const nowDate = new Date(nowMs);
  const tzOption = options?.timeZone ? { timeZone: options.timeZone } : {};
  const sameDay = options?.timeZone
    ? new Intl.DateTimeFormat("en-CA", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        ...tzOption,
      }).format(etaDate) ===
      new Intl.DateTimeFormat("en-CA", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        ...tzOption,
      }).format(nowDate)
    : isSameLocalCalendarDay(etaDate, nowDate);

  const short = new Intl.DateTimeFormat(undefined, {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
    ...tzOption,
  }).format(etaDate);

  const full = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    ...tzOption,
  }).format(etaDate);

  return { short, full };
}

export function formatDeployEtaRemaining(remainingMs: number): string {
  if (remainingMs <= 0) return "0m";
  if (remainingMs < 60_000) return "<1m left";
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (totalMinutes < 60) return `~${totalMinutes}m left`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes > 0 ? `~${hours}h ${minutes}m left` : `~${hours}h left`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `~${days}d ${remHours}h left` : `~${days}d left`;
}

/**
 * Pure calculation for the optional active-deployment ETA & progress bar shared
 * across the Done tab deployment bar and the Deploy tab.
 *
 * Returns `null` when the deployment is not actively running or has no valid
 * estimated completion timestamp so callers preserve their existing status view.
 */
export type DeployEtaEntry = Pick<
  VibeReleaseHistoryEntry,
  "deployStatus" | "deployStartedAt" | "deployEstimatedCompletionAt"
> & {
  readonly deployPaused?: VibeReleaseHistoryEntry["deployPaused"] | undefined;
};

export function computeDeployEtaProgress(
  entry: DeployEtaEntry,
  nowMs: number,
  options?: { readonly timeZone?: string | undefined },
): DeployEtaProgressState | null {
  if (entry.deployStatus !== "running" || entry.deployPaused != null) return null;
  const etaIso = entry.deployEstimatedCompletionAt ?? null;
  if (!etaIso) return null;
  const etaMs = Date.parse(etaIso);
  if (!Number.isFinite(etaMs)) return null;

  const rawStartMs = entry.deployStartedAt ? Date.parse(entry.deployStartedAt) : NaN;
  const startedAtMs = Number.isFinite(rawStartMs) && rawStartMs < etaMs ? rawStartMs : null;

  const overdue = nowMs >= etaMs;
  const remainingMs = Math.max(0, etaMs - nowMs);
  const { short: formattedEta, full: fullFormattedEta } = formatDeployEtaTimestamp(
    etaMs,
    nowMs,
    options,
  );

  let percent: number | null = null;
  if (overdue) {
    percent = 100;
  } else if (startedAtMs !== null) {
    const totalMs = etaMs - startedAtMs;
    const elapsedMs = Math.max(0, nowMs - startedAtMs);
    percent = Math.max(0, Math.min(99, Math.round((elapsedMs / totalMs) * 100)));
  }

  const remainingLabel = overdue ? null : formatDeployEtaRemaining(remainingMs);
  const summaryLabel = overdue
    ? `Still running · Est. finish ${formattedEta} passed`
    : `Est. finish ${formattedEta}`;
  const ariaValueText = overdue
    ? `Deployment is still running; estimated finish ${fullFormattedEta} has passed`
    : percent !== null
      ? `Estimated ${percent}% complete, estimated finish ${fullFormattedEta}`
      : `Estimated finish ${fullFormattedEta}`;

  return {
    etaIso,
    etaMs,
    startedAtMs,
    percent,
    overdue,
    remainingMs,
    formattedEta,
    fullFormattedEta,
    remainingLabel,
    summaryLabel,
    ariaValueText,
  };
}
