import { useAtomValue } from "@effect/atom-react";
import {
  dailyTokenSeries,
  formatTokenCount,
  isBuiltInProject,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
import {
  countActiveVibeAgentsFromSummary,
  formatVibeBoardDisplayStatusTitle,
  resolveVibeBoardDisplayStatus,
  vibeOverviewPriorityRank,
  type VibeBoardDisplayStatus,
} from "@t3tools/client-runtime/state/vibe-board-status";
import type {
  EnvironmentId,
  OrchestrationProjectDailyTokens,
  ProjectId,
  VibeBoardSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckCircle2Icon,
  KanbanSquareIcon,
  PauseCircleIcon,
  PlayCircleIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useProjectOverviews } from "../../lib/projectStatisticsState";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import { vibeEnvironment } from "../../state/vibe";
import { useVibeNavigationStore } from "../../vibeStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SidebarTrigger } from "../ui/sidebar";

function MiniTokenSparkline({
  series,
}: {
  readonly series: ReadonlyArray<OrchestrationProjectDailyTokens>;
}) {
  const max = series.reduce((best, point) => Math.max(best, point.tokens), 0);
  if (series.length === 0) return null;
  return (
    <div
      className="flex h-12 items-end gap-[2.5px] rounded-lg border border-border/50 bg-muted/30 px-2 py-1.5"
      aria-label="30-day token usage chart"
    >
      {series.map((point) => {
        const ratio = max > 0 ? point.tokens / max : 0;
        const heightPct = point.tokens > 0 ? Math.max(12, Math.round(ratio * 100)) : 5;
        return (
          <div
            key={point.day}
            title={`${point.day}: ${formatTokenCount(point.tokens)} tokens`}
            className={cn(
              "min-w-0 flex-1 rounded-t-xs transition-colors",
              point.tokens > 0 ? "bg-primary/75 group-hover:bg-primary" : "bg-border/45",
            )}
            style={{ height: `${heightPct}%` }}
          />
        );
      })}
    </div>
  );
}

function EnvironmentVibeOverviewWatcher({
  environmentId,
  onBoardsChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly onBoardsChange: (
    environmentId: EnvironmentId,
    boards: ReadonlyMap<ProjectId, VibeBoardSummary>,
  ) => void;
}) {
  const overviewAtom = useMemo(
    () => vibeEnvironment.overview({ environmentId, input: {} }),
    [environmentId],
  );
  const overviewResult = useAtomValue(overviewAtom);
  const boards = useMemo<ReadonlyMap<ProjectId, VibeBoardSummary>>(() => {
    const value = Option.getOrNull(AsyncResult.value(overviewResult));
    if (!value) return new Map();
    return new Map(value.boards.map((board) => [board.projectId, board]));
  }, [overviewResult]);

  useEffect(() => {
    onBoardsChange(environmentId, boards);
  }, [boards, environmentId, onBoardsChange]);

  return null;
}

interface OverviewCardEntry {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly project: {
    readonly id: ProjectId;
    readonly name: string;
    readonly cwd: string;
  };
  readonly board: VibeBoardSummary | null;
  readonly series: ReadonlyArray<OrchestrationProjectDailyTokens>;
  readonly tokens30d: number;
  readonly activeAgents: number;
  readonly needsYou: number;
  readonly readyToRelease: number;
  readonly queued: number;
  readonly done: number;
  readonly displayStatus: VibeBoardDisplayStatus;
}

function compareOverviewEntries(left: OverviewCardEntry, right: OverviewCardEntry): number {
  const rankDiff = vibeOverviewPriorityRank(left) - vibeOverviewPriorityRank(right);
  if (rankDiff !== 0) return rankDiff;
  if (right.activeAgents !== left.activeAgents) return right.activeAgents - left.activeAgents;
  if (right.needsYou !== left.needsYou) return right.needsYou - left.needsYou;
  if (right.readyToRelease !== left.readyToRelease) {
    return right.readyToRelease - left.readyToRelease;
  }
  if (right.queued !== left.queued) return right.queued - left.queued;
  if (right.tokens30d !== left.tokens30d) return right.tokens30d - left.tokens30d;
  return left.project.name.localeCompare(right.project.name);
}

function VibeProjectCard({
  entry,
  showEnvironmentLabel,
}: {
  readonly entry: OverviewCardEntry;
  readonly showEnvironmentLabel: boolean;
}) {
  const navigate = useNavigate();
  const setLastBoard = useVibeNavigationStore((state) => state.setLastBoard);
  const {
    environmentId,
    environmentLabel,
    project,
    board,
    series,
    tokens30d,
    activeAgents,
    displayStatus,
  } = entry;
  const maxAgents = board?.maxConcurrentAgents ?? 1;

  return (
    <button
      type="button"
      onClick={() => {
        setLastBoard({ environmentId, projectId: project.id });
        void navigate({
          to: "/vibe/$environmentId/$projectId" as never,
          params: { environmentId, projectId: project.id } as never,
        });
      }}
      className="group flex flex-col gap-3.5 rounded-2xl border border-border/80 bg-card p-4 text-left shadow-2xs transition-[border-color,box-shadow,background-color] hover:border-primary/45 hover:bg-card/90 hover:shadow-sm focus-visible:outline-2 focus-visible:outline-ring"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background/80">
            <ProjectFavicon
              environmentId={environmentId}
              cwd={project.cwd}
              projectName={project.name}
              className="size-4 shrink-0"
            />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1 text-sm font-semibold text-foreground transition-colors group-hover:text-primary">
              <span className="truncate">{project.name}</span>
              <ArrowUpRightIcon className="size-3.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-75" />
            </div>
            {showEnvironmentLabel ? (
              <div className="truncate text-[11px] text-muted-foreground">{environmentLabel}</div>
            ) : (
              <div className="truncate text-[11px] text-muted-foreground">
                Target {board?.targetGrade ?? "A"}
              </div>
            )}
          </div>
        </div>
        <span
          title={formatVibeBoardDisplayStatusTitle(displayStatus)}
          data-testid="vibe-board-status-badge"
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium",
            displayStatus.kind === "running"
              ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
              : displayStatus.kind === "paused"
                ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                : "bg-muted text-muted-foreground",
          )}
        >
          {displayStatus.kind === "running" ? (
            <PlayCircleIcon className="size-3" />
          ) : displayStatus.kind === "paused" ? (
            <PauseCircleIcon className="size-3" />
          ) : (
            <span className="size-1.5 rounded-full bg-muted-foreground/60" />
          )}
          {displayStatus.label}
        </span>
      </div>

      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <BotIcon className="size-3.5" />
          <span className="tabular-nums font-semibold text-foreground">{activeAgents}</span>
          <span>/ {maxAgents} agents</span>
        </span>
        <span className="tabular-nums">
          <span className="font-medium text-foreground">{formatTokenCount(tokens30d)}</span>{" "}
          <span className="opacity-75">tokens · 30d</span>
        </span>
      </div>

      {series.length > 0 ? (
        <MiniTokenSparkline series={series} />
      ) : (
        <div className="flex h-12 items-center justify-center rounded-lg border border-dashed border-border/60 bg-muted/20 text-[11px] text-muted-foreground">
          No token activity in the last 30 days
        </div>
      )}

      <div className="grid grid-cols-4 gap-1.5 text-center text-[11px]">
        <div className="rounded-lg bg-muted/45 px-1.5 py-1.5">
          <div className="tabular-nums font-semibold text-foreground">
            {board?.counts.queued ?? 0}
          </div>
          <div className="text-[10px] text-muted-foreground">Queue</div>
        </div>
        <div
          className={cn(
            "rounded-lg px-1.5 py-1.5",
            (board?.counts.working ?? 0) > 0 ? "bg-sky-500/12" : "bg-muted/45",
          )}
        >
          <div
            className={cn(
              "tabular-nums font-semibold",
              (board?.counts.working ?? 0) > 0
                ? "text-sky-700 dark:text-sky-300"
                : "text-foreground",
            )}
          >
            {board?.counts.working ?? 0}
          </div>
          <div className="text-[10px] text-muted-foreground">Working</div>
        </div>
        <div
          className={cn(
            "rounded-lg px-1.5 py-1.5",
            (board?.counts.reviewing ?? 0) > 0 ? "bg-violet-500/12" : "bg-muted/45",
          )}
        >
          <div
            className={cn(
              "tabular-nums font-semibold",
              (board?.counts.reviewing ?? 0) > 0
                ? "text-violet-700 dark:text-violet-300"
                : "text-foreground",
            )}
          >
            {board?.counts.reviewing ?? 0}
            {(board?.counts.readyToRelease ?? 0) > 0
              ? ` · ${board?.counts.readyToRelease} ready`
              : ""}
          </div>
          <div className="text-[10px] text-muted-foreground">Review</div>
        </div>
        <div
          className={cn(
            "rounded-lg px-1.5 py-1.5",
            (board?.counts.done ?? 0) > 0 ? "bg-emerald-500/12" : "bg-muted/45",
          )}
        >
          <div
            className={cn(
              "tabular-nums font-semibold",
              (board?.counts.done ?? 0) > 0
                ? "text-emerald-700 dark:text-emerald-300"
                : "text-foreground",
            )}
          >
            {board?.counts.done ?? 0}
          </div>
          <div className="text-[10px] text-muted-foreground">Done</div>
        </div>
      </div>

      {board && board.counts.needsYou > 0 ? (
        <div className="flex items-center gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300">
          <AlertCircleIcon className="size-3.5 shrink-0" />
          <span>
            {board.counts.needsYou} {board.counts.needsYou === 1 ? "item needs" : "items need"} your
            attention
          </span>
        </div>
      ) : board && board.activeTitles.length > 0 ? (
        <div className="truncate text-xs text-muted-foreground">
          Active:{" "}
          <span className="font-medium text-foreground">{board.activeTitles.join(", ")}</span>
        </div>
      ) : board && board.counts.done > 0 ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CheckCircle2Icon className="size-3.5 text-emerald-500" />
          <span>
            {board.reviewsPassed} passed
            {board.reviewsFailed > 0 ? ` · ${board.reviewsFailed} revised` : ""}
          </span>
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">
          Open board to queue work items and configure models.
        </div>
      )}
    </button>
  );
}

export function VibeOverviewPage() {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const allProjects = useProjects();
  const projectOverviews = useProjectOverviews();
  const [boardsByEnv, setBoardsByEnv] = useState<
    ReadonlyMap<EnvironmentId, ReadonlyMap<ProjectId, VibeBoardSummary>>
  >(() => new Map());

  const handleEnvBoardsChange = useCallback(
    (environmentId: EnvironmentId, boards: ReadonlyMap<ProjectId, VibeBoardSummary>) => {
      setBoardsByEnv((prev) => {
        if (prev.get(environmentId) === boards) return prev;
        const next = new Map(prev);
        next.set(environmentId, boards);
        return next;
      });
    },
    [],
  );

  const vibeEnvironments = useMemo(
    () =>
      [...configs.entries()]
        .filter(([, config]) => config.vibeBoards === true)
        .map(([environmentId, config]) => ({
          environmentId,
          label: config.environment.label,
        })),
    [configs],
  );

  const projectsByEnv = useMemo(() => {
    const map = new Map<
      EnvironmentId,
      Array<{ readonly id: ProjectId; readonly name: string; readonly cwd: string }>
    >();
    for (const project of allProjects) {
      if (isBuiltInProject(project)) continue;
      const list = map.get(project.environmentId) ?? [];
      list.push({ id: project.id, name: project.title, cwd: project.workspaceRoot });
      map.set(project.environmentId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.name.localeCompare(b.name));
    }
    return map;
  }, [allProjects]);

  const statsByEnvAndProject = useMemo(() => {
    const map = new Map<EnvironmentId, Map<ProjectId, ProjectOverview>>();
    for (const entry of projectOverviews.overviews) {
      const envId = entry.project.environmentId;
      const inner = map.get(envId) ?? new Map<ProjectId, ProjectOverview>();
      inner.set(entry.project.id, entry);
      map.set(envId, inner);
    }
    return map;
  }, [projectOverviews.overviews]);

  const generatedAt = useMemo(
    () =>
      projectOverviews.environments.find((env) => env.result?.generatedAt !== undefined)?.result
        ?.generatedAt ?? new Date().toISOString(),
    [projectOverviews.environments],
  );

  const totalProjects = vibeEnvironments.reduce(
    (sum, env) => sum + (projectsByEnv.get(env.environmentId)?.length ?? 0),
    0,
  );
  const totalTokens30d = useMemo(() => {
    let sum = 0;
    for (const env of vibeEnvironments) {
      const envStats = statsByEnvAndProject.get(env.environmentId);
      if (!envStats) continue;
      for (const project of projectsByEnv.get(env.environmentId) ?? []) {
        const stats = envStats.get(project.id);
        if (!stats?.statistics) continue;
        for (const day of dailyTokenSeries(stats.statistics.tokens.daily, generatedAt, 30)) {
          sum += day.tokens;
        }
      }
    }
    return sum;
  }, [generatedAt, projectsByEnv, statsByEnvAndProject, vibeEnvironments]);

  const sortedEntries = useMemo(() => {
    const entries: OverviewCardEntry[] = [];
    for (const env of vibeEnvironments) {
      const envBoards = boardsByEnv.get(env.environmentId);
      const envStats = statsByEnvAndProject.get(env.environmentId);
      for (const project of projectsByEnv.get(env.environmentId) ?? []) {
        const board = envBoards?.get(project.id) ?? null;
        const stats = envStats?.get(project.id);
        const series = stats?.statistics
          ? dailyTokenSeries(stats.statistics.tokens.daily, generatedAt, 30)
          : [];
        const tokens30d = series.reduce((sum, point) => sum + point.tokens, 0);
        const activeAgents = board ? countActiveVibeAgentsFromSummary(board.counts) : 0;
        const displayStatus = resolveVibeBoardDisplayStatus({
          boardStatus: board?.status ?? null,
          activeAgents,
        });
        entries.push({
          environmentId: env.environmentId,
          environmentLabel: env.label,
          project,
          board,
          series,
          tokens30d,
          activeAgents,
          needsYou: board?.counts.needsYou ?? 0,
          readyToRelease: board?.counts.readyToRelease ?? 0,
          queued: board?.counts.queued ?? 0,
          done: board?.counts.done ?? 0,
          displayStatus,
        });
      }
    }
    entries.sort(compareOverviewEntries);
    return entries;
  }, [boardsByEnv, generatedAt, projectsByEnv, statsByEnvAndProject, vibeEnvironments]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-background">
      {vibeEnvironments.map((env) => (
        <EnvironmentVibeOverviewWatcher
          key={env.environmentId}
          environmentId={env.environmentId}
          onBoardsChange={handleEnvBoardsChange}
        />
      ))}
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-4 max-md:pt-[max(env(safe-area-inset-top),1rem)] sm:gap-6 sm:px-6 sm:py-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/80 pb-4">
          <div className="flex min-w-0 items-center gap-3">
            <SidebarTrigger className="shrink-0 md:hidden" aria-label="Toggle sidebar" />
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-primary/10 text-primary">
              <KanbanSquareIcon className="size-4.5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold tracking-tight text-foreground">Vibe</h1>
              <p className="text-xs text-muted-foreground">
                Autonomous Kanban boards with Builder, Advisor, and independent Reviewer models.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {totalProjects > 0 ? (
              <div className="hidden items-center gap-3 rounded-xl border border-border/75 bg-card/70 px-3 py-1.5 text-xs sm:flex">
                <span className="text-muted-foreground">
                  <span className="font-semibold tabular-nums text-foreground">
                    {totalProjects}
                  </span>{" "}
                  {totalProjects === 1 ? "project" : "projects"}
                </span>
                <span className="h-3.5 w-px bg-border/80" />
                <span className="text-muted-foreground">
                  <span className="font-semibold tabular-nums text-foreground">
                    {formatTokenCount(totalTokens30d)}
                  </span>{" "}
                  tokens (30d)
                </span>
              </div>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-9"
              onClick={() => projectOverviews.refresh()}
            >
              <RefreshCwIcon className="size-3.5" />
              Refresh stats
            </Button>
          </div>
        </div>

        {vibeEnvironments.length === 0 ? (
          <div className="rounded-2xl border border-border/80 bg-card p-8 text-center text-sm text-muted-foreground">
            No connected environment currently supports Vibe boards.
          </div>
        ) : totalProjects === 0 ? (
          <div className="rounded-2xl border border-border/80 bg-card p-8 text-center text-sm text-muted-foreground">
            Add a project in the sidebar to start a Vibe board.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {sortedEntries.map((entry) => (
              <VibeProjectCard
                key={`${entry.environmentId}:${entry.project.id}`}
                entry={entry}
                showEnvironmentLabel={vibeEnvironments.length > 1}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
