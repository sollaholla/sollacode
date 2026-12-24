import {
  dailyTokenSeries,
  folderUsageNotes,
  formatByteSize,
  formatTokenCount,
  formatUsdAmount,
  projectStorageBytes,
  projectWindowTokens,
  providerUsageRows,
  storageSegments,
  tokenSegments,
  totalTokens,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
import type { OrchestrationProjectStatistics } from "@t3tools/contracts";
import { useMemo, useState } from "react";
import { cn } from "../../../lib/utils";
import { TABLE_HEAD_CLASS } from "../../../lib/typeScale";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { Badge } from "../../ui/badge";
import { ProjectAnalyticsBreakdown } from "../UsageAnalyticsSection";
import { SettingsSection } from "../settingsLayout";
import {
  Card,
  DAY_LABEL,
  Legend,
  plural,
  ShareBar,
  STORAGE_SEGMENT_CLASS,
  TOKEN_SEGMENT_CLASS,
  TrackingNote,
} from "./projectsSettingsShared";

export function TokenUsageSection({
  statistics,
  generatedAt,
  providers,
  trackingSince,
}: {
  statistics: OrchestrationProjectStatistics;
  generatedAt: string | null;
  providers: Parameters<typeof providerUsageRows>[1];
  trackingSince: string | null;
}) {
  const { allTime, last30Days, daily, byProvider } = statistics.tokens;
  const last30DaysTokens = projectWindowTokens(statistics, "last30Days");
  const allTimeTokens = projectWindowTokens(statistics, "allTime");
  const series = useMemo(
    () => (generatedAt === null ? [] : dailyTokenSeries(daily, generatedAt)),
    [daily, generatedAt],
  );
  const providerRows = useMemo(
    () => providerUsageRows(byProvider, providers),
    [byProvider, providers],
  );
  const mix = tokenSegments(allTime);

  return (
    <SettingsSection title="Token usage">
      <Card>
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-2">
          <div>
            <div className="text-xs text-muted-foreground">Last 30 days</div>
            <div className="text-2xl font-semibold tracking-[-0.03em] text-foreground tabular-nums">
              {formatTokenCount(last30DaysTokens.total)}
              <span className="ms-2 text-sm font-normal text-muted-foreground">
                tokens{last30DaysTokens.estimated > 0 ? " (incl. est.)" : ""} ·{" "}
                {plural(last30Days.turns, "turn")}
                {last30Days.costUsd > 0 ? ` · ${formatUsdAmount(last30Days.costUsd)}` : ""}
              </span>
            </div>
          </div>
          <div className="text-right">
            <div className="text-xs text-muted-foreground">All time</div>
            <div className="text-sm font-medium text-foreground tabular-nums">
              {formatTokenCount(allTimeTokens.total)} tokens
              {allTimeTokens.estimated > 0 ? " (incl. est.)" : ""}
              {allTime.costUsd > 0 ? ` · ${formatUsdAmount(allTime.costUsd)}` : ""}
            </div>
          </div>
        </div>

        {series.length > 0 ? <DailyTokenChart series={series} /> : null}

        {totalTokens(allTime) > 0 ? (
          <>
            {statistics.analytics === undefined ? (
              <div className="space-y-3">
                <div className="text-xs font-medium text-muted-foreground">
                  What the tokens were
                </div>
                <ShareBar
                  segments={mix.map((segment) => ({
                    key: segment.key,
                    fraction: segment.fraction,
                    className: TOKEN_SEGMENT_CLASS[segment.key],
                  }))}
                />
                <Legend
                  items={mix.map((segment) => ({
                    key: segment.key,
                    label: segment.label,
                    value: formatTokenCount(segment.value),
                    className: TOKEN_SEGMENT_CLASS[segment.key],
                  }))}
                />
              </div>
            ) : null}
            {allTime.reasoningTokens > 0 ? (
              <p className="text-xs text-muted-foreground">
                Output includes {formatTokenCount(allTime.reasoningTokens)} reasoning tokens.
              </p>
            ) : null}

            <div className="space-y-3">
              <div className="text-xs font-medium text-muted-foreground">By provider</div>
              <ul className="space-y-3">
                {providerRows.map((row) => (
                  <li key={row.key} className="space-y-1.5">
                    <div className="flex items-baseline justify-between gap-4 text-sm">
                      <span className="min-w-0 truncate text-foreground">
                        {row.label}
                        <span className="ms-2 text-xs text-muted-foreground">
                          {plural(row.turns, "turn")}
                        </span>
                      </span>
                      <span className="shrink-0 text-foreground tabular-nums">
                        {formatTokenCount(row.tokens)}
                        {row.costUsd > 0 ? (
                          <span className="text-muted-foreground">
                            {" "}
                            · {formatUsdAmount(row.costUsd)}
                          </span>
                        ) : null}
                      </span>
                    </div>
                    <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--line)]">
                      <div
                        className="h-full rounded-full bg-gold-500"
                        style={{ width: `${row.fraction * 100}%` }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </>
        ) : null}
      </Card>
      {statistics.analytics ? <ProjectAnalyticsBreakdown analytics={statistics.analytics} /> : null}
      <TrackingNote since={trackingSince} />
    </SettingsSection>
  );
}

function DailyTokenChart({
  series,
}: {
  series: ReadonlyArray<{ readonly day: string; readonly tokens: number }>;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const peak = Math.max(0, ...series.map((entry) => entry.tokens));
  const scale = Math.max(1, peak);
  const focus = hovered === null ? null : (series[hovered] ?? null);
  const dayLabel = (day: string) => DAY_LABEL.format(new Date(`${day}T00:00:00.000Z`));

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between text-xs text-muted-foreground">
        <span>{focus ? dayLabel(focus.day) : "Tokens per day"}</span>
        <span className="tabular-nums">
          {focus
            ? `${formatTokenCount(focus.tokens)} tokens`
            : peak > 0
              ? `Busiest day ${formatTokenCount(peak)}`
              : "Nothing yet"}
        </span>
      </div>
      <div
        className="flex h-24 items-end gap-[3px]"
        role="img"
        aria-label={`Tokens per day over the last ${series.length} days, busiest ${formatTokenCount(peak)}`}
        onPointerLeave={() => setHovered(null)}
      >
        {series.map((entry, index) => (
          <div
            key={entry.day}
            className="flex h-full min-w-0 flex-1 items-end"
            onPointerEnter={() => setHovered(index)}
          >
            <div
              className={cn(
                "w-full rounded-[2px]",
                entry.tokens === 0
                  ? "bg-[var(--line-strong)]"
                  : hovered === index
                    ? "bg-gold-400"
                    : "bg-gold-600",
              )}
              style={{
                height:
                  entry.tokens === 0 ? "2px" : `${Math.max(4, (entry.tokens / scale) * 100)}%`,
              }}
            />
          </div>
        ))}
      </div>
      <div className="flex justify-between text-caption text-muted-foreground">
        <span>{series[0] ? dayLabel(series[0].day) : ""}</span>
        <span>Today</span>
      </div>
    </div>
  );
}

export function StorageSection({
  statistics,
  folder,
}: {
  statistics: OrchestrationProjectStatistics;
  folder: ProjectOverview["folder"];
}) {
  const segments = storageSegments(statistics.storage, folder?.bytes ?? null);
  const total = projectStorageBytes({ statistics, folder });
  const notes = folderUsageNotes(folder);
  return (
    <SettingsSection title="Storage">
      <Card>
        <div className="flex items-baseline justify-between gap-4">
          <div className="text-2xl font-semibold tracking-[-0.03em] text-foreground tabular-nums">
            {formatByteSize(total)}
          </div>
          <div className="text-xs text-muted-foreground">
            {folder?.measuring
              ? "Measuring the folder…"
              : folder?.measuredAt
                ? `Folder measured ${formatRelativeTimeLabel(folder.measuredAt)}`
                : "folder and chats"}
          </div>
        </div>
        <ShareBar
          segments={segments.map((segment) => ({
            key: segment.key,
            fraction: segment.fraction,
            className: STORAGE_SEGMENT_CLASS[segment.key],
          }))}
        />
        <Legend
          items={segments.map((segment) => ({
            key: segment.key,
            label: segment.label,
            value: formatByteSize(segment.value),
            className: STORAGE_SEGMENT_CLASS[segment.key],
          }))}
        />
        {notes.map((note) => (
          <p key={note} className="text-xs leading-relaxed text-muted-foreground">
            {note}
          </p>
        ))}
        {statistics.storage.worktrees > 0 ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {plural(statistics.storage.worktrees, "git worktree")} made for these chats{" "}
            {statistics.storage.worktrees === 1 ? "lives" : "live"} outside the folder and{" "}
            {statistics.storage.worktrees === 1 ? "isn't" : "aren't"} counted.
          </p>
        ) : null}
      </Card>
    </SettingsSection>
  );
}

export function ChatsSection({
  statistics,
  onOpenThread,
}: {
  statistics: OrchestrationProjectStatistics;
  onOpenThread: (threadId: OrchestrationProjectStatistics["threads"][number]["threadId"]) => void;
}) {
  const total = statistics.activeThreads + statistics.archivedThreads;
  if (total === 0) return null;
  return (
    <SettingsSection title="Chats">
      <div className="overflow-hidden rounded-xl border border-[var(--line)] bg-card">
        <div
          className={cn(
            TABLE_HEAD_CLASS,
            "hidden grid-cols-[minmax(0,1fr)_5rem_5rem_5rem] gap-4 border-b border-[var(--line)] px-4 py-2 text-muted-foreground sm:grid",
          )}
        >
          <span>Largest first</span>
          <span className="text-right">Turns</span>
          <span className="text-right">Storage</span>
          <span className="text-right">Tokens</span>
        </div>
        <ul className="divide-y divide-[var(--line)]">
          {statistics.threads.map((thread) => (
            <li key={thread.threadId}>
              <button
                type="button"
                onClick={() => onOpenThread(thread.threadId)}
                className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 px-4 py-2.5 text-left transition-colors hover:bg-surface-hover sm:grid-cols-[minmax(0,1fr)_5rem_5rem_5rem]"
              >
                <span className="min-w-0">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm text-foreground">{thread.title}</span>
                    {thread.archived ? <Badge variant="outline">Archived</Badge> : null}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {formatRelativeTimeLabel(thread.lastActivityAt)}
                  </span>
                </span>
                <span className="hidden text-right text-sm text-muted-foreground tabular-nums sm:block">
                  {thread.turns.toLocaleString()}
                </span>
                <span className="text-right text-sm text-foreground tabular-nums">
                  {formatByteSize(thread.historyBytes + thread.fileBytes)}
                </span>
                <span className="hidden text-right text-sm text-muted-foreground tabular-nums sm:block">
                  {thread.tokens > 0 ? formatTokenCount(thread.tokens) : "—"}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {statistics.threads.length < total ? (
          <div className="border-t border-[var(--line)] px-4 py-2 text-xs text-muted-foreground">
            The {statistics.threads.length} largest of {total.toLocaleString()} chats.
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}
