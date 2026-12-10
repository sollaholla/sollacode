import { useAtomValue } from "@effect/atom-react";
import {
  dailyTokenSeries,
  formatTokenCount,
  isBuiltInProject,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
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
  BotIcon,
  CheckCircle2Icon,
  KanbanSquareIcon,
  PauseCircleIcon,
  PlayCircleIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useMemo } from "react";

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
      className="flex h-12 items-end gap-[2px] rounded-md bg-muted/40 px-1.5 py-1.5"
      aria-label="30-day token usage chart"
    >
      {series.map((point) => {
        const ratio = max > 0 ? point.tokens / max : 0;
        const heightPct = point.tokens > 0 ? Math.max(10, Math.round(ratio * 100)) : 4;
        return (
          <div
            key={point.day}
            title={`${point.day}: ${formatTokenCount(point.tokens)} tokens`}
            className={cn(
              "min-w-0 flex-1 rounded-t-[2px]",
              point.tokens > 0 ? "bg-primary/75" : "bg-border/50",
            )}
            style={{ height: `${heightPct}%` }}
          />
        );
      })}
    </div>
  );
}

function EnvironmentVibeOverviewSubscriber({
  environmentId,
  environmentLabel,
  showEnvironmentLabel,
  projects,
  statsByProjectId,
  generatedAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentLabel: boolean;
  readonly projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly name: string;
    readonly cwd: string;
  }>;
  readonly statsByProjectId: ReadonlyMap<ProjectId, ProjectOverview>;
  readonly generatedAt: string;
}) {
  const navigate = useNavigate();
  const setLastBoard = useVibeNavigationStore((state) => state.setLastBoard);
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

  if (projects.length === 0) return null;

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
      {projects.map((project) => {
        const board = boards.get(project.id) ?? null;
        const stats = statsByProjectId.get(project.id);
        const activeAgents = board ? board.counts.working + board.counts.reviewing : 0;
        const maxAgents = board?.maxConcurrentAgents ?? 1;
        const series = stats?.statistics
          ? dailyTokenSeries(stats.statistics.tokens.daily, generatedAt, 30)
          : [];
        const tokens30d = series.reduce((sum, entry) => sum + entry.tokens, 0);
        const status = board?.status ?? "paused";

        return (
          <button
            key={`${environmentId}:${project.id}`}
            type="button"
            onClick={() => {
              setLastBoard({ environmentId, projectId: project.id });
              void navigate({
                to: "/vibe/$environmentId/$projectId" as never,
                params: { environmentId, projectId: project.id } as never,
              });
            }}
            className="group flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-primary/40 hover:bg-card/80 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <ProjectFavicon
                  environmentId={environmentId}
                  cwd={project.cwd}
                  projectName={project.name}
                  className="size-4 shrink-0"
                />
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-foreground group-hover:text-primary">
                    {project.name}
                  </div>
                  {showEnvironmentLabel ? (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {environmentLabel}
                    </div>
                  ) : null}
                </div>
              </div>
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                  status === "running"
                    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {status === "running" ? (
                  <PlayCircleIcon className="size-3" />
                ) : (
                  <PauseCircleIcon className="size-3" />
                )}
                {status === "running" ? "Running" : "Paused"}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <BotIcon className="size-3.5" />
                <span className="tabular-nums font-medium text-foreground">{activeAgents}</span>
                <span>/ {maxAgents} agents</span>
              </span>
              <span className="tabular-nums">
                {formatTokenCount(tokens30d)} tokens <span className="opacity-70">(30d)</span>
              </span>
            </div>

            {series.length > 0 ? (
              <MiniTokenSparkline series={series} />
            ) : (
              <div className="flex h-12 items-center justify-center rounded-md bg-muted/30 text-[11px] text-muted-foreground">
                No token activity in the last 30 days
              </div>
            )}

            <div className="grid grid-cols-4 gap-1.5 text-center text-[11px]">
              <div className="rounded-md bg-muted/40 px-1.5 py-1">
                <div className="tabular-nums font-semibold text-foreground">
                  {board?.counts.queued ?? 0}
                </div>
                <div className="text-muted-foreground">Queue</div>
              </div>
              <div className="rounded-md bg-muted/40 px-1.5 py-1">
                <div className="tabular-nums font-semibold text-foreground">
                  {board?.counts.working ?? 0}
                </div>
                <div className="text-muted-foreground">Working</div>
              </div>
              <div className="rounded-md bg-muted/40 px-1.5 py-1">
                <div className="tabular-nums font-semibold text-foreground">
                  {board?.counts.reviewing ?? 0}
                </div>
                <div className="text-muted-foreground">Review</div>
              </div>
              <div className="rounded-md bg-muted/40 px-1.5 py-1">
                <div className="tabular-nums font-semibold text-foreground">
                  {board?.counts.done ?? 0}
                </div>
                <div className="text-muted-foreground">Done</div>
              </div>
            </div>

            {board && board.counts.needsYou > 0 ? (
              <div className="flex items-center gap-1.5 rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-300">
                <AlertCircleIcon className="size-3.5 shrink-0" />
                <span>
                  {board.counts.needsYou}{" "}
                  {board.counts.needsYou === 1 ? "item needs" : "items need"} you
                </span>
              </div>
            ) : board && board.activeTitles.length > 0 ? (
              <div className="truncate text-xs text-muted-foreground">
                Working on: <span className="text-foreground">{board.activeTitles.join(", ")}</span>
              </div>
            ) : board && board.counts.done > 0 ? (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <CheckCircle2Icon className="size-3.5 text-emerald-500" />
                <span>
                  Target {board.targetGrade} · {board.reviewsPassed} passed
                  {board.reviewsFailed > 0 ? ` · ${board.reviewsFailed} revised` : ""}
                </span>
              </div>
            ) : (
              <div className="text-xs text-muted-foreground">
                Open board to queue work items (target {board?.targetGrade ?? "A"}).
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function VibeOverviewPage() {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const allProjects = useProjects();
  const projectOverviews = useProjectOverviews();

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

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-background">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-4 max-md:pt-[max(env(safe-area-inset-top),1rem)] sm:gap-6 sm:px-6 sm:py-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <SidebarTrigger className="shrink-0 md:hidden" aria-label="Toggle sidebar" />
            <KanbanSquareIcon className="size-5 shrink-0 text-primary" />
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-foreground">Vibe</h1>
              <p className="text-xs text-muted-foreground">
                Autonomous Kanban boards with independent expert review per item.
              </p>
            </div>
          </div>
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

        {vibeEnvironments.length === 0 ? (
          <div className="rounded-xl border border-border bg-card p-8 text-center text-sm text-muted-foreground">
            No connected environment currently supports Vibe boards.
          </div>
        ) : totalProjects === 0 ? (
          <div className="rounded-xl border border-border bg-card p-8 text-center text-sm text-muted-foreground">
            Add a project in the sidebar to start a Vibe board.
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            {vibeEnvironments.map((env) => (
              <EnvironmentVibeOverviewSubscriber
                key={env.environmentId}
                environmentId={env.environmentId}
                environmentLabel={env.label}
                showEnvironmentLabel={vibeEnvironments.length > 1}
                projects={projectsByEnv.get(env.environmentId) ?? []}
                statsByProjectId={statsByEnvAndProject.get(env.environmentId) ?? new Map()}
                generatedAt={generatedAt}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
