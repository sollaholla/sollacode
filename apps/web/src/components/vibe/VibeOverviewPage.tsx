import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  dailyTokenSeries,
  formatTokenCount,
  isBuiltInProject,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
import {
  countActiveVibeAgentsFromSummary,
  resolveVibeBoardDisplayStatus,
  vibeOverviewPriorityRank,
  type VibeBoardDisplayStatus,
} from "@t3tools/client-runtime/state/vibe-board-status";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { formatAssignmentProviderName } from "@t3tools/client-runtime/state/thread-provider-assignments";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import type {
  ServerProvider,
  ProviderInstanceId,
  EnvironmentId,
  OrchestrationProjectDailyTokens,
  ProjectId,
  VibeBoardSummary,
  VibeSchedulerStall,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlarmClockIcon,
  AlertCircleIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CloudUploadIcon,
  ClockIcon,
  EllipsisIcon,
  KanbanSquareIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SparklesIcon,
  WifiOffIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { isElectron } from "../../env";
import { VibeProjectSettingsDialog } from "./VibeProjectSettingsDialog";
import { VibeSchedulerStallBanner } from "./VibeSchedulerStallBanner";
import { DEFAULT_TIMESTAMP_FORMAT } from "@t3tools/contracts/settings";
import { vibeHeaderLayout } from "./vibeHeaderLayout";
import { useNowMinuteValue } from "../../hooks/useNowMinute";
import { useTouchLongPress } from "../../hooks/useTouchLongPress";
import { useProjectOverviews } from "../../lib/projectStatisticsState";
import { cn } from "../../lib/utils";
import {
  useActiveEnvironmentId,
  useProjects,
  useThreadShellsForProjectRefs,
} from "../../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { environmentServerConfigsAtom } from "../../state/server";
import { vibeEnvironment } from "../../state/vibe";
import { useVibeNavigationStore } from "../../vibeStore";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS } from "../../workspaceTitlebar";
import { HostVitalsChip } from "../chat/HostVitalsChip";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveSnoozePresets, snoozeWakeDescription, type SnoozePreset } from "../Sidebar.snooze";
import { Button } from "../ui/button";
import { SidebarTrigger } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { VibeDeployEtaProgress } from "./VibeDeployEtaProgress";
import { VibeBoardStatusBadge } from "./VibeBoardStatusBadge";
import { describeVibeWorkingCount, VibeWorkingCount } from "./VibeWorkingCount";
import {
  useVibeConnectionRetry,
  VibeConnectionNotice,
  vibeConnectionCopy,
} from "./VibeLiveConnection";
import { useVibeLiveDataStatus, type VibeLiveDataStatus } from "./useVibeLiveDataStatus";
import {
  useOpenVibeBoard,
  useVibeProjectQuickActions,
  useVibeProjectUnavailable,
  VibeProjectQuickActionsMenu,
  type VibeProjectMenuRequest,
} from "./VibeProjectQuickActions";
import { useSnoozedVibeProjects, vibeProjectKey } from "./vibeProjectSnooze";

const PROJECT_GRID_CLASS =
  "grid grid-cols-1 gap-4 @xl/overview:grid-cols-2 @5xl/overview:grid-cols-3";

type RefreshAnnouncementPhase = "idle" | "requested" | "refreshing" | "completed";
const REFRESH_START_FALLBACK_MS = 500;
const REFRESH_COMPLETE_CLEAR_MS = 4000;

export interface VibeOverviewEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * Orders Vibe-capable environments so the most relevant host leads the header:
 * last visited Vibe board first, then active environment, then primary
 * environment, then any remaining connected environments in discovery order.
 */
export function orderVibeOverviewEnvironments(input: {
  readonly environments: ReadonlyArray<VibeOverviewEnvironment>;
  readonly lastBoardEnvironmentId: EnvironmentId | null;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
}): ReadonlyArray<VibeOverviewEnvironment> {
  if (input.environments.length <= 1) {
    return input.environments;
  }
  const preferredOrder = [
    input.lastBoardEnvironmentId,
    input.activeEnvironmentId,
    input.primaryEnvironmentId,
  ].filter((id): id is EnvironmentId => id !== null);
  const rank = (environmentId: EnvironmentId) => {
    const index = preferredOrder.indexOf(environmentId);
    return index === -1 ? preferredOrder.length : index;
  };
  return input.environments
    .map((env, index) => ({ env, index, priority: rank(env.environmentId) }))
    .toSorted((left, right) =>
      left.priority !== right.priority ? left.priority - right.priority : left.index - right.index,
    )
    .map((entry) => entry.env);
}

export function getVibeOverviewHeaderClassName(electron: boolean) {
  return cn(
    "workspace-topbar border-b border-border/70 transition-[padding-left] duration-200 ease-linear motion-reduce:transition-none",
    "pr-[var(--vibe-header-pad-right)] [--vibe-header-pad-right:calc(env(safe-area-inset-right)+0.5rem)] sm:[--vibe-header-pad-right:calc(env(safe-area-inset-right)+1.5rem)]",
    electron
      ? "drag-region pl-[var(--workspace-controls-left)] md:pl-[calc(env(safe-area-inset-left)+1.5rem)] wco:[--vibe-header-pad-right:var(--workspace-native-controls-inset)]"
      : "max-md:h-12 max-md:min-h-12 pl-[calc(env(safe-area-inset-left)+0.5rem)] sm:pl-[calc(env(safe-area-inset-left)+1rem)] md:pl-[calc(env(safe-area-inset-left)+1.5rem)]",
    COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
  );
}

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

function sameStall(left: VibeSchedulerStall | null, right: VibeSchedulerStall | null) {
  if (left === null || right === null) return left === right;
  return (
    left.since === right.since &&
    left.phase === right.phase &&
    left.itemId === right.itemId &&
    left.releaseId === right.releaseId
  );
}

/**
 * Follows one environment's Vibe overview: reports its boards and stall, and
 * shows a one-line notice while its connection keeps the statuses missing or
 * out of date.
 */
function EnvironmentVibeOverviewWatcher({
  environmentId,
  hostLabel,
  onBoardsChange,
  onStallChange,
  onLiveDataChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly hostLabel: string;
  readonly onLiveDataChange: (environmentId: EnvironmentId, status: VibeLiveDataStatus) => void;
  readonly onBoardsChange: (
    environmentId: EnvironmentId,
    boards: ReadonlyMap<ProjectId, VibeBoardSummary>,
  ) => void;
  readonly onStallChange: (environmentId: EnvironmentId, stall: VibeSchedulerStall | null) => void;
}) {
  const overviewAtom = useMemo(
    () => vibeEnvironment.overview({ environmentId, input: {} }),
    [environmentId],
  );
  const overviewResult = useAtomValue(overviewAtom);
  const refreshOverview = useAtomRefresh(overviewAtom);
  const overview = Option.getOrNull(AsyncResult.value(overviewResult));
  const connection = useEnvironment(environmentId)?.connection ?? null;
  const liveData = useVibeLiveDataStatus({ key: environmentId, value: overview, connection });
  const retry = useVibeConnectionRetry(environmentId, connection?.phase ?? null, refreshOverview);
  const boards = useMemo<ReadonlyMap<ProjectId, VibeBoardSummary> | null>(() => {
    const value = Option.getOrNull(AsyncResult.value(overviewResult));
    if (!value) return null;
    return new Map(value.boards.map((board) => [board.projectId, board]));
  }, [overviewResult]);

  useEffect(() => {
    if (boards !== null) {
      onBoardsChange(environmentId, boards);
    }
  }, [boards, environmentId, onBoardsChange]);

  // A failed result keeps its last value; a computer that dropped off must not
  // keep reporting the stall it had then.
  const stall = useMemo(
    () =>
      AsyncResult.isSuccess(overviewResult) ? (overviewResult.value.schedulerStall ?? null) : null,
    [overviewResult],
  );
  useEffect(() => {
    onStallChange(environmentId, stall);
  }, [environmentId, onStallChange, stall]);

  useEffect(() => {
    onLiveDataChange(environmentId, liveData.status);
  }, [environmentId, liveData.status, onLiveDataChange]);

  if (liveData.status === "loading" || liveData.status === "live") return null;
  const copy = vibeConnectionCopy({
    status: liveData.status,
    phase: connection?.phase ?? null,
    hostLabel,
    keepsDropping: liveData.keepsDropping,
    view: "overview",
  });
  return <VibeConnectionNotice status={liveData.status} copy={copy} onRetry={retry} />;
}

interface OverviewCardEntry {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly project: {
    readonly id: ProjectId;
    readonly name: string;
    readonly cwd: string;
    readonly defaultInstanceId: ProviderInstanceId | null;
  };
  readonly board: VibeBoardSummary | null;
  readonly series: ReadonlyArray<OrchestrationProjectDailyTokens>;
  readonly tokens30d: number;
  readonly needsYou: number;
  readonly readyToRelease: number;
  readonly queued: number;
  readonly done: number;
  /** `null` until the environment's Vibe overview snapshot has hydrated. */
  readonly displayStatus: VibeBoardDisplayStatus | null;
  /** Whether the environment's connection leaves the status missing or out of date. */
  readonly liveData: VibeLiveDataStatus;
}

function compareOverviewEntries(left: OverviewCardEntry, right: OverviewCardEntry): number {
  const rankDiff = vibeOverviewPriorityRank(left) - vibeOverviewPriorityRank(right);
  if (rankDiff !== 0) return rankDiff;
  const leftActiveAgents = left.displayStatus?.activeAgents ?? 0;
  const rightActiveAgents = right.displayStatus?.activeAgents ?? 0;
  if (rightActiveAgents !== leftActiveAgents) return rightActiveAgents - leftActiveAgents;
  const leftActiveDeploys = left.displayStatus?.activeDeployCount ?? 0;
  const rightActiveDeploys = right.displayStatus?.activeDeployCount ?? 0;
  if (rightActiveDeploys !== leftActiveDeploys) return rightActiveDeploys - leftActiveDeploys;
  if (right.needsYou !== left.needsYou) return right.needsYou - left.needsYou;
  if (right.readyToRelease !== left.readyToRelease) {
    return right.readyToRelease - left.readyToRelease;
  }
  if (right.queued !== left.queued) return right.queued - left.queued;
  if (right.tokens30d !== left.tokens30d) return right.tokens30d - left.tokens30d;
  return left.project.name.localeCompare(right.project.name);
}

function ProjectProviders({
  entry,
  providers,
}: {
  readonly entry: OverviewCardEntry;
  readonly providers: readonly ServerProvider[];
}) {
  const usage = entry.board?.providerUsage;
  const active = usage?.source === "active";
  const refs = useMemo(
    () => (active ? [scopeProjectRef(entry.environmentId, entry.project.id)] : []),
    [active, entry.environmentId, entry.project.id],
  );
  const threads = useThreadShellsForProjectRefs(refs);
  if (!usage) return null;
  const ids = new Set<ProviderInstanceId>();
  if (usage.source === "active") {
    // An assigned chat can switch providers without a board change. Never guess
    // from the defaults while its shell or provider configuration is loading.
    const assigned = new Set(usage.threadIds);
    for (const thread of threads) {
      if (thread.archivedAt !== null || !assigned.has(thread.id)) continue;
      const session = thread.session;
      ids.add(
        (session?.status === "running" ? session.providerInstanceId : null) ??
          thread.modelSelection.instanceId,
      );
    }
  } else {
    for (const id of usage.instanceIds) ids.add(id);
    if (usage.useProjectDefault && entry.project.defaultInstanceId)
      ids.add(entry.project.defaultInstanceId);
  }
  const drivers = [...new Set(providers.filter((p) => ids.has(p.instanceId)).map((p) => p.driver))];
  if (!drivers.length) return null;
  const names = drivers.map(formatAssignmentProviderName);
  const label = (active ? "Active providers" : "Selected providers") + ": " + names.join(", ");
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span />}
        data-slot="vibe-project-providers"
        className="relative z-10 inline-flex shrink-0 items-center text-foreground"
      >
        <span className="sr-only">{label}</span>
        <span aria-hidden="true" className="inline-flex items-center gap-1">
          {drivers.slice(0, 3).map((driver, index) => (
            <ProviderInstanceIcon
              key={driver}
              driverKind={driver}
              displayName={names[index]!}
              iconClassName="size-3.5"
              className="size-3.5"
            />
          ))}
          {drivers.length > 3 ? <span className="text-caption">+{drivers.length - 3}</span> : null}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

/** A snoozed card's last row: when the project comes back, and the way to bring it back now. */
function VibeSnoozedCardFooter({
  entry,
  pending,
  onUnsnooze,
}: {
  readonly entry: OverviewCardEntry;
  readonly pending: boolean;
  readonly onUnsnooze: (entry: OverviewCardEntry) => void;
}) {
  const unavailable = useVibeProjectUnavailable(entry);
  const snoozedUntil = entry.board?.snoozedUntil ?? "";
  // "tomorrow 9:00" turns into "9:00" at midnight.
  const wakes = useNowMinuteValue(() => snoozeWakeDescription(snoozedUntil, new Date()));
  return (
    <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <AlarmClockIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0">Wakes {wakes}</span>
      </span>
      <Button
        type="button"
        size="xs"
        variant="outline"
        className="relative z-10"
        aria-label={`Unsnooze ${entry.project.name}`}
        disabled={unavailable !== null || pending}
        onClick={() => onUnsnooze(entry)}
      >
        Unsnooze
      </Button>
    </div>
  );
}

function VibeProjectCard({
  providers,
  entry,
  showEnvironmentLabel,
  menuOpen,
  onOpenMenu,
  snoozedFooter,
}: {
  readonly entry: OverviewCardEntry;
  readonly providers: readonly ServerProvider[];
  readonly showEnvironmentLabel: boolean;
  readonly menuOpen: boolean;
  readonly onOpenMenu: (request: VibeProjectMenuRequest) => void;
  readonly snoozedFooter?: ReactNode;
}) {
  const openBoard = useOpenVibeBoard();
  const cardButtonRef = useRef<HTMLButtonElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const {
    environmentId,
    environmentLabel,
    project,
    board,
    series,
    tokens30d,
    displayStatus,
    liveData,
  } = entry;
  const activeAgents = displayStatus?.activeAgents ?? 0;
  const maxAgents = board?.maxConcurrentAgents ?? 1;
  const active = board?.counts.working ?? 0;
  const waiting = (board?.counts.waitingResource ?? 0) + (board?.counts.waitingMerge ?? 0);
  const hasWork = active + waiting > 0;
  const workingId = useId();
  const [workingOpen, setWorkingOpen] = useState(false);
  const workingLabel = describeVibeWorkingCount({
    working: active,
    waiting,
    slotsInUse: activeAgents,
    slotLimit: maxAgents,
  });
  const scheduled = board?.counts.scheduled ?? 0;
  const routing = board?.counts.routing ?? 0;
  // Future and paused schedules are a subset of the server's queued rows.
  const ready = Math.max(0, (board?.counts.queued ?? 0) - scheduled);
  const needsYou = board?.counts.needsYou ?? 0;
  const queueLabel = `${ready} queued. ${needsYou} ${needsYou === 1 ? "item needs" : "items need"} your attention.`;

  const openMenuAt = (point: { readonly x: number; readonly y: number }) => {
    const opener = cardButtonRef.current;
    if (opener === null) return;
    // A keyboard's menu key can report no position at all.
    const anchor = point.x === 0 && point.y === 0 ? (menuButtonRef.current ?? opener) : point;
    onOpenMenu({ environmentId, projectId: project.id, anchor, opener });
  };
  const longPress = useTouchLongPress(openMenuAt);

  const deploy = board?.activeDeployCount ? board.activeDeploy : null;
  // The `after:` overlay stretches this button over the whole card. A press transform would make
  // the button its containing block and shrink it mid-tap, so the padding would lose the click.
  // `after:-inset-px` takes in the card's border, so their rounded corners line up. `after:z-1`
  // lifts it over the deploy progress bar; the card's own controls sit at z-10.
  const projectButton = (
    <button
      ref={cardButtonRef}
      type="button"
      data-no-press-scale=""
      onFocus={(event) => setWorkingOpen(event.currentTarget.matches(":focus-visible"))}
      onBlur={() => setWorkingOpen(false)}
      onClick={() => openBoard(environmentId, project.id)}
      className="flex min-w-0 flex-1 flex-col gap-3.5 text-left text-foreground after:absolute after:-inset-px after:z-1 after:rounded-2xl focus-visible:outline-none"
    >
      {/* The right padding keeps the status badge clear of the quick-actions button. */}
      <div className="flex w-full flex-wrap items-start justify-between gap-2 pr-7">
        <div className="flex min-w-0 flex-[1_1_10rem] items-center gap-2.5">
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
              <span data-testid="vibe-overview-project-title" className="min-w-0 wrap-anywhere">
                {project.name}
              </span>
              <ArrowUpRightIcon className="size-3.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-75" />
            </div>
            {showEnvironmentLabel ? (
              <div className="wrap-anywhere text-caption text-muted-foreground">
                {environmentLabel}
              </div>
            ) : (
              <div className="wrap-anywhere text-caption text-muted-foreground">
                Target {board?.targetGrade ?? "A"}
              </div>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {board?.steering?.active ? (
            <span
              data-testid="vibe-overview-steering-badge"
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-500/12 px-2 py-0.5 text-caption font-medium text-sky-700 dark:text-sky-300"
            >
              <span className="size-1.5 shrink-0 rounded-full bg-sky-500" aria-hidden="true" />
              <span>Steering</span>
            </span>
          ) : null}
          {liveData === "stale" && displayStatus !== null ? (
            <span
              data-testid="vibe-overview-stale-badge"
              title="Status may be out of date"
              className="inline-flex shrink-0 items-center rounded-full bg-amber-500/12 px-1.5 py-0.5 text-amber-700 dark:text-amber-300"
            >
              <WifiOffIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="sr-only">Status may be out of date</span>
            </span>
          ) : null}
          <VibeBoardStatusBadge
            status={displayStatus}
            interactiveTooltip={false}
            unreachable={liveData === "unreachable"}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <BotIcon className="size-3.5" />
          <span className="tabular-nums font-semibold text-foreground">{activeAgents}</span>
          <span>/ {maxAgents} agents</span>
          <ProjectProviders entry={entry} providers={providers} />
        </span>
        {(scheduled > 0 || routing > 0) && (
          <span
            data-slot="vibe-overview-status-chips"
            className="inline-flex flex-wrap items-center gap-1.5"
          >
            {scheduled > 0 && (
              <span
                data-slot="vibe-overview-scheduled-chip"
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-caption font-medium tabular-nums text-foreground"
              >
                <ClockIcon className="size-3 shrink-0" aria-hidden />
                {scheduled} scheduled
              </span>
            )}
            {routing > 0 && (
              <span
                data-slot="vibe-overview-routing-chip"
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-sky-500/12 px-2 py-0.5 text-caption font-medium tabular-nums text-sky-700 dark:text-sky-300"
              >
                <SparklesIcon className="size-3 shrink-0" aria-hidden />
                {routing} routing
              </span>
            )}
          </span>
        )}
        <span className="tabular-nums">
          <span className="font-medium text-foreground">{formatTokenCount(tokens30d)}</span>{" "}
          <span className="opacity-75">tokens · 30d</span>
        </span>
      </div>

      {series.length > 0 ? (
        <MiniTokenSparkline series={series} />
      ) : (
        <div className="hidden h-12 items-center justify-center rounded-lg border border-dashed border-border/60 bg-muted/20 text-caption text-muted-foreground sm:flex">
          No token activity in the last 30 days
        </div>
      )}

      <div className="grid grid-cols-[repeat(4,minmax(max-content,1fr))] gap-1.5 wrap-anywhere text-center text-caption">
        <Tooltip>
          <TooltipTrigger
            render={<div />}
            data-slot="vibe-overview-queue-tile"
            className="relative z-10 rounded-lg bg-muted/45 px-0.5 py-1.5"
          >
            <div
              aria-hidden="true"
              className="whitespace-nowrap tabular-nums font-semibold text-foreground"
            >
              <span className="dark:text-white">{ready}</span>
              {needsYou > 0 && (
                <>
                  {" • "}
                  <span className="text-yellow-800 dark:text-yellow-300">{needsYou}</span>
                </>
              )}
            </div>
            <div aria-hidden="true" className="text-micro text-muted-foreground">
              Queue
            </div>
            <span className="sr-only">{queueLabel}</span>
          </TooltipTrigger>
          <TooltipPopup>{queueLabel}</TooltipPopup>
        </Tooltip>
        <Tooltip open={workingOpen} onOpenChange={setWorkingOpen} triggerId={workingId}>
          <TooltipTrigger
            id={workingId}
            render={<div />}
            data-slot="vibe-overview-working-tile"
            className={cn(
              "relative z-10 rounded-lg px-1 py-1.5",
              hasWork ? "bg-sky-500/12" : "bg-muted/45",
            )}
          >
            <div
              className={cn(
                "whitespace-nowrap tabular-nums font-semibold",
                hasWork ? "text-sky-700 dark:text-sky-300" : "text-foreground",
              )}
            >
              <VibeWorkingCount working={active} waiting={waiting} />
              <span className="sr-only">{workingLabel}</span>
            </div>
            <div aria-hidden="true" className="text-micro text-muted-foreground">
              Working
            </div>
          </TooltipTrigger>
          <TooltipPopup>{workingLabel}</TooltipPopup>
        </Tooltip>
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
          </div>
          <div className="text-micro text-muted-foreground">Review</div>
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
          <div className="text-micro text-muted-foreground">Staged</div>
        </div>
      </div>

      {board && (board.deployFailures?.length ?? 0) > 0 ? (
        <div className="flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-800 dark:text-rose-200">
          <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {board.deployFailures!.length === 1
              ? "1 deploy failed"
              : `${board.deployFailures!.length} deploys failed`}
            {(board.pausedDeploys?.length ?? 0) > 0
              ? ` · ${board.pausedDeploys!.length} deploy paused`
              : ""}
            {board.counts.needsYou > 0 ? ` · ${board.counts.needsYou} needs you` : ""}
          </span>
        </div>
      ) : board && (board.pausedDeploys?.length ?? 0) > 0 ? (
        <div
          data-slot="vibe-overview-paused-deploy"
          className="flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/12 px-2.5 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300"
        >
          <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {board.pausedDeploys!.length === 1
              ? "Deploy paused on usage limit"
              : `${board.pausedDeploys!.length} deploys paused on usage limit`}
            {board.counts.needsYou > 0 ? ` · ${board.counts.needsYou} needs you` : ""}
          </span>
        </div>
      ) : board && board.counts.needsYou > 0 ? (
        <div className="flex items-center gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300">
          <AlertCircleIcon className="size-3.5 shrink-0" />
          <span>
            {board.counts.needsYou} {board.counts.needsYou === 1 ? "item needs" : "items need"} your
            attention
          </span>
        </div>
      ) : board && board.activeTitles.length > 0 ? (
        <div className="max-w-full truncate text-xs text-muted-foreground">
          Active:{" "}
          <span className="font-medium text-foreground">{board.activeTitles.join(", ")}</span>
        </div>
      ) : displayStatus?.kind === "deploying" ? null : board && board.reviewsPassed > 0 ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-500" aria-hidden="true" />
          <span>
            {board.reviewsPassed} passed
            {board.reviewsFailed > 0 ? ` · ${board.reviewsFailed} revised` : ""}
          </span>
        </div>
      ) : board && board.reviewsFailed > 0 ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <RotateCcwIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>{board.reviewsFailed} revised</span>
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">
          Open board to queue work items and configure models.
        </div>
      )}
      {displayStatus?.kind === "deploying" ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CloudUploadIcon
            className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400"
            aria-hidden="true"
          />
          <span>
            {displayStatus.activeDeployCount}{" "}
            {displayStatus.activeDeployCount === 1 ? "deployment" : "deployments"} in progress
            {!displayStatus.isSchedulerEnabled ? " · Scheduler paused" : ""}
          </span>
        </div>
      ) : null}
    </button>
  );
  // Keep the progressbar outside the button so its role is exposed to assistive technology.
  return (
    <div
      data-slot="vibe-project-card"
      data-project-key={vibeProjectKey(environmentId, project.id)}
      onPointerDown={longPress.onPointerDown}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onKeyDownCapture={longPress.onKeyDownCapture}
      onClickCapture={longPress.onClickCapture}
      onContextMenu={(event) => {
        event.preventDefault();
        if (longPress.claimContextMenu()) return;
        openMenuAt({ x: event.clientX, y: event.clientY });
      }}
      className="group relative select-none [-webkit-touch-callout:none] flex min-w-0 flex-col gap-2 rounded-2xl border border-border/80 bg-card p-4 text-left shadow-2xs transition-[border-color,box-shadow,background-color] hover:border-primary/45 hover:bg-card/90 hover:shadow-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring"
    >
      {projectButton}
      {deploy ? (
        <VibeDeployEtaProgress
          key={deploy.releaseId}
          entry={deploy}
          variant="banner"
          className="basis-auto text-sky-800 dark:text-sky-200"
        />
      ) : null}
      {snoozedFooter}
      <Button
        ref={menuButtonRef}
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={`Quick actions for ${project.name}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        data-slot="vibe-project-menu-button"
        data-pressed={menuOpen ? "" : undefined}
        className="absolute top-3.5 right-2.5 z-10 text-muted-foreground hover:text-foreground sm:top-4"
        onClick={(event) =>
          onOpenMenu({
            environmentId,
            projectId: project.id,
            anchor: event.currentTarget,
            opener: event.currentTarget,
          })
        }
      >
        <EllipsisIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

export function VibeOverviewPage() {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const allProjects = useProjects();
  const activeEnvironmentId = useActiveEnvironmentId();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const lastBoardEnvironmentId = useVibeNavigationStore(
    (state) => state.lastBoard?.environmentId ?? null,
  );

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

  const [stallsByEnv, setStallsByEnv] = useState<ReadonlyMap<EnvironmentId, VibeSchedulerStall>>(
    () => new Map(),
  );
  const handleEnvStallChange = useCallback(
    (environmentId: EnvironmentId, stall: VibeSchedulerStall | null) => {
      setStallsByEnv((prev) => {
        // Every push is a new object; keep state unless the stuck step changed.
        if (sameStall(prev.get(environmentId) ?? null, stall)) return prev;
        const next = new Map(prev);
        if (stall) next.set(environmentId, stall);
        else next.delete(environmentId);
        return next;
      });
    },
    [],
  );

  const [liveDataByEnv, setLiveDataByEnv] = useState<
    ReadonlyMap<EnvironmentId, VibeLiveDataStatus>
  >(() => new Map());
  const handleEnvLiveDataChange = useCallback(
    (environmentId: EnvironmentId, status: VibeLiveDataStatus) => {
      setLiveDataByEnv((prev) => {
        if (prev.get(environmentId) === status) return prev;
        const next = new Map(prev);
        next.set(environmentId, status);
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
  const orderedStorageEnvironments = useMemo(
    () =>
      orderVibeOverviewEnvironments({
        environments: vibeEnvironments,
        lastBoardEnvironmentId,
        activeEnvironmentId,
        primaryEnvironmentId,
      }),
    [activeEnvironmentId, lastBoardEnvironmentId, primaryEnvironmentId, vibeEnvironments],
  );
  const isMultiEnvironment = orderedStorageEnvironments.length > 1;
  const headerRow = useRef<HTMLDivElement>(null);
  const hostCount = orderedStorageEnvironments.length;
  const [layout, setLayout] = useState(() => vibeHeaderLayout(680, hostCount));
  useLayoutEffect(() => {
    const row = headerRow.current;
    if (!row) return;
    const measure = (width: number) => {
      if (width === 0) return;
      const next = vibeHeaderLayout(width, hostCount);
      setLayout((prev) =>
        prev.storageSlots === next.storageSlots && prev.inlineSummary === next.inlineSummary
          ? prev
          : next,
      );
    };
    measure(row.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [hostCount]);
  const headerStorageEnvironments = orderedStorageEnvironments.slice(0, layout.storageSlots);
  const overflowStorageEnvironments = orderedStorageEnvironments.slice(layout.storageSlots);

  const projectsByEnv = useMemo(() => {
    const map = new Map<EnvironmentId, Array<OverviewCardEntry["project"]>>();
    for (const project of allProjects) {
      if (isBuiltInProject(project)) continue;
      const list = map.get(project.environmentId) ?? [];
      list.push({
        id: project.id,
        name: project.title,
        cwd: project.workspaceRoot,
        defaultInstanceId: project.defaultModelSelection?.instanceId ?? null,
      });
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
        const isBoardLoaded = envBoards !== undefined;
        const board = envBoards?.get(project.id) ?? null;
        const stats = envStats?.get(project.id);
        const series = stats?.statistics
          ? dailyTokenSeries(stats.statistics.tokens.daily, generatedAt, 30)
          : [];
        const tokens30d = series.reduce((sum, point) => sum + point.tokens, 0);
        const displayStatus = isBoardLoaded
          ? resolveVibeBoardDisplayStatus({
              boardStatus: board?.status ?? null,
              activeAgents: board ? countActiveVibeAgentsFromSummary(board.counts) : 0,
              counts: board?.counts,
              failedDeployCount: board?.deployFailures?.length,
              activeDeployCount: board?.activeDeployCount,
              pausedDeployCount: board?.pausedDeploys?.length,
            })
          : null;
        entries.push({
          environmentId: env.environmentId,
          environmentLabel: env.label,
          project,
          board,
          series,
          tokens30d,
          needsYou: board?.counts.needsYou ?? 0,
          readyToRelease: board?.counts.readyToRelease ?? 0,
          queued: board?.counts.queued ?? 0,
          done: board?.counts.done ?? 0,
          displayStatus,
          liveData: liveDataByEnv.get(env.environmentId) ?? "loading",
        });
      }
    }
    entries.sort(compareOverviewEntries);
    return entries;
  }, [
    boardsByEnv,
    generatedAt,
    liveDataByEnv,
    projectsByEnv,
    statsByEnvAndProject,
    vibeEnvironments,
  ]);

  const { active: activeEntries, snoozed: snoozedEntries } = useSnoozedVibeProjects(sortedEntries);
  const shelfExpanded = useVibeNavigationStore((state) => state.snoozedShelfExpanded);
  const setShelfExpanded = useVibeNavigationStore((state) => state.setSnoozedShelfExpanded);
  const shelfToggleRef = useRef<HTMLButtonElement>(null);
  const shelfId = useId();
  const scrollportRef = useRef<HTMLDivElement>(null);

  // A snooze or wake moves the card, which drops any focus inside it. The card
  // that had focus is remembered, because removing it sends no blur.
  const focusedProjectRef = useRef<string | null>(null);
  const moveRef = useRef<{ readonly key: string; readonly to: "snoozed" | "active" } | null>(null);
  const focusAfterMove = useCallback(
    (key: string): HTMLElement | null =>
      [...(scrollportRef.current?.querySelectorAll<HTMLElement>("[data-project-key]") ?? [])]
        .find((card) => card.dataset.projectKey === key)
        ?.querySelector<HTMLElement>('[data-slot="vibe-project-menu-button"]') ??
      shelfToggleRef.current,
    [],
  );
  useLayoutEffect(() => {
    const move = moveRef.current;
    if (move === null) return;
    const section = move.to === "snoozed" ? snoozedEntries : activeEntries;
    const arrived = section.some(
      (entry) => vibeProjectKey(entry.environmentId, entry.project.id) === move.key,
    );
    if (!arrived) return;
    moveRef.current = null;
    if (focusedProjectRef.current !== move.key) return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    (move.to === "snoozed" ? shelfToggleRef.current : focusAfterMove(move.key))?.focus({
      preventScroll: true,
    });
  }, [activeEntries, focusAfterMove, snoozedEntries]);
  const quickActions = useVibeProjectQuickActions(
    useCallback((move) => {
      moveRef.current = move;
    }, []),
  );

  const [menu, setMenu] = useState<{
    readonly request: VibeProjectMenuRequest;
    readonly presets: ReadonlyArray<SnoozePreset>;
  } | null>(null);
  // `menu` outlives `menuOpen` so the popup keeps its content while it closes, and
  // so the Project settings dialog it opened knows its project and opener.
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const openMenu = useCallback((request: VibeProjectMenuRequest) => {
    setMenu({ request, presets: resolveSnoozePresets(new Date()) });
    setMenuOpen(true);
  }, []);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const isMenuFor = (entry: OverviewCardEntry) =>
    menu !== null &&
    entry.environmentId === menu.request.environmentId &&
    entry.project.id === menu.request.projectId;
  const menuEntry = sortedEntries.find(isMenuFor) ?? null;
  // The project was removed, or its computer went away, while one of these was open.
  if (menuOpen && menuEntry === null) setMenuOpen(false);
  if (settingsOpen && menuEntry === null) setSettingsOpen(false);
  /** Where focus goes when the menu, or the dialog it opened, closes. */
  const focusMenuOpener = (closedBy: string) => {
    if (menu === null) return false;
    const { environmentId, projectId, anchor, opener } = menu.request;
    // A hold or right-click never focused the card. Focusing it afterwards
    // would flash its focus ring and tooltip at someone not using a keyboard.
    if (closedBy !== "keyboard" && !(anchor instanceof HTMLElement)) return false;
    return opener.isConnected ? opener : focusAfterMove(vibeProjectKey(environmentId, projectId));
  };

  const renderCard = (entry: OverviewCardEntry, snoozed: boolean) => (
    <VibeProjectCard
      key={vibeProjectKey(entry.environmentId, entry.project.id)}
      entry={entry}
      providers={configs.get(entry.environmentId)?.providers ?? []}
      showEnvironmentLabel={vibeEnvironments.length > 1}
      menuOpen={menuOpen && isMenuFor(entry)}
      onOpenMenu={openMenu}
      snoozedFooter={
        snoozed ? (
          <VibeSnoozedCardFooter
            entry={entry}
            pending={quickActions.isChangingSnooze(entry)}
            onUnsnooze={quickActions.wake}
          />
        ) : null
      }
    />
  );

  const hasProjects = totalProjects > 0;
  const isRefreshingStats = projectOverviews.isLoading;
  const refreshProjectOverviews = projectOverviews.refresh;
  const [refreshPhase, setRefreshPhase] = useState<RefreshAnnouncementPhase>("idle");
  const isRefreshPending = isRefreshingStats || refreshPhase === "requested";

  const handleRefreshStats = useCallback(() => {
    if (isRefreshPending) return;
    setRefreshPhase("requested");
    refreshProjectOverviews();
  }, [isRefreshPending, refreshProjectOverviews]);

  useEffect(() => {
    if (!hasProjects) {
      if (refreshPhase !== "idle") setRefreshPhase("idle");
      return;
    }
    if (refreshPhase === "requested") {
      if (isRefreshingStats) {
        setRefreshPhase("refreshing");
        return;
      }
      // If refresh() settles without ever toggling isLoading, disarm the pending
      // announcement so a later background reload never announces as user-initiated.
      const timeoutId = window.setTimeout(() => {
        setRefreshPhase("idle");
      }, REFRESH_START_FALLBACK_MS);
      return () => window.clearTimeout(timeoutId);
    }
    if (refreshPhase === "refreshing" && !isRefreshingStats) {
      setRefreshPhase("completed");
      return;
    }
    if (refreshPhase === "completed") {
      if (isRefreshingStats) {
        // A later background reload started without a user click; reset to silent idle.
        setRefreshPhase("idle");
        return;
      }
      // Clear completion text after a brief announcement window so stale status
      // does not linger in the banner live region during virtual-cursor navigation.
      const timeoutId = window.setTimeout(() => {
        setRefreshPhase("idle");
      }, REFRESH_COMPLETE_CLEAR_MS);
      return () => window.clearTimeout(timeoutId);
    }
  }, [hasProjects, isRefreshingStats, refreshPhase]);

  const refreshStatusMessage =
    (refreshPhase === "requested" || refreshPhase === "refreshing") && isRefreshingStats
      ? "Refreshing project stats…"
      : (refreshPhase === "refreshing" || refreshPhase === "completed") && !isRefreshingStats
        ? projectOverviews.error
          ? "Couldn't refresh project stats."
          : "Project stats updated."
        : "";

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="@container/overview flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background surface-grain outline-none max-md:pb-safe"
    >
      <header
        data-slot="vibe-overview-header"
        className={getVibeOverviewHeaderClassName(isElectron)}
      >
        <div ref={headerRow} className="flex w-full min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
            <SidebarTrigger
              className="size-8 shrink-0 sm:size-8 md:hidden [&_svg]:size-4!"
              aria-label="Toggle main sidebar"
            />
            <div
              aria-hidden="true"
              className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary sm:size-8"
            >
              <KanbanSquareIcon className="size-3.5 sm:size-4" />
            </div>
            <div className="flex min-w-0 items-baseline gap-2.5">
              <h1 className="shrink-0 text-sm font-semibold tracking-tight text-foreground sm:text-base">
                Vibe
              </h1>
              <p className="hidden min-w-0 truncate text-xs text-muted-foreground xl:block">
                Autonomous Kanban boards with Builder, Advisor, and independent Reviewer models.
              </p>
            </div>
          </div>

          {hasProjects || headerStorageEnvironments.length > 0 ? (
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              {hasProjects ? (
                <div
                  data-testid="vibe-overview-summary"
                  className={cn(
                    "items-center gap-2.5 text-xs text-muted-foreground",
                    layout.inlineSummary ? "flex" : "hidden",
                  )}
                >
                  <span>
                    <span className="font-medium tabular-nums text-foreground">
                      {totalProjects}
                    </span>{" "}
                    {totalProjects === 1 ? "project" : "projects"}
                  </span>
                  <span aria-hidden="true" className="h-3 w-px bg-border/70" />
                  <span>
                    <span className="font-medium tabular-nums text-foreground">
                      {formatTokenCount(totalTokens30d)}
                    </span>{" "}
                    tokens (30d)
                  </span>
                  <span aria-hidden="true" className="ml-0.5 h-3.5 w-px bg-border/70" />
                </div>
              ) : null}
              {headerStorageEnvironments.length > 0 ? (
                <div
                  data-slot="vibe-overview-host-vitals"
                  className="flex shrink-0 items-center gap-2 empty:hidden"
                >
                  {headerStorageEnvironments.map((env) => (
                    <HostVitalsChip
                      key={env.environmentId}
                      environmentId={env.environmentId}
                      hostLabel={isMultiEnvironment ? env.label : undefined}
                      compact
                    />
                  ))}
                </div>
              ) : null}
              {hasProjects ? (
                <>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-disabled={isRefreshingStats || undefined}
                          aria-label={isRefreshingStats ? "Refreshing stats" : "Refresh stats"}
                          aria-busy={isRefreshingStats || undefined}
                          data-no-press-scale={isRefreshingStats ? "" : undefined}
                          className="text-muted-foreground not-aria-disabled:hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-64 aria-disabled:[:hover,[data-pressed]]:bg-transparent aria-disabled:active:bg-transparent max-sm:h-8 max-sm:w-8 max-sm:px-0 sm:-mr-2.5 wco:mr-0"
                          onClick={handleRefreshStats}
                        />
                      }
                    >
                      <RefreshCwIcon
                        className={cn(
                          "size-4 text-current sm:size-3.5",
                          isRefreshingStats && "animate-spin motion-reduce:animate-none",
                        )}
                        aria-hidden="true"
                      />
                      <span className="hidden sm:inline">Refresh</span>
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">
                      {isRefreshingStats ? "Refreshing stats…" : "Refresh stats"}
                    </TooltipPopup>
                  </Tooltip>
                  <span role="status" aria-live="polite" className="sr-only">
                    {refreshStatusMessage}
                  </span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      {vibeEnvironments.map((env) => (
        <EnvironmentVibeOverviewWatcher
          key={env.environmentId}
          environmentId={env.environmentId}
          hostLabel={env.label}
          onBoardsChange={handleEnvBoardsChange}
          onStallChange={handleEnvStallChange}
          onLiveDataChange={handleEnvLiveDataChange}
        />
      ))}

      {vibeEnvironments.map((env) => {
        const stall = stallsByEnv.get(env.environmentId);
        return stall ? (
          <VibeSchedulerStallBanner
            key={env.environmentId}
            stall={stall}
            board={null}
            timestampFormat={DEFAULT_TIMESTAMP_FORMAT}
            {...(vibeEnvironments.length > 1 ? { hostLabel: env.label } : {})}
          />
        ) : null;
      })}

      <div
        ref={scrollportRef}
        onFocus={(event) => {
          const card = event.target.closest<HTMLElement>("[data-project-key]");
          focusedProjectRef.current = card?.dataset.projectKey ?? null;
        }}
        onBlur={() => {
          focusedProjectRef.current = null;
        }}
        data-slot="vibe-overview-scrollport"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      >
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 py-4 pl-[calc(env(safe-area-inset-left)+1rem)] pr-[calc(env(safe-area-inset-right)+1rem)] sm:gap-5 sm:py-6 sm:pl-[calc(env(safe-area-inset-left)+1.5rem)] sm:pr-[calc(env(safe-area-inset-right)+1.5rem)]">
          {hasProjects ? (
            <div
              data-testid="vibe-overview-mobile-summary"
              className={cn(
                "flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground",
                layout.inlineSummary ? "hidden" : "flex",
              )}
            >
              <span>
                <span className="font-medium tabular-nums text-foreground">{totalProjects}</span>{" "}
                {totalProjects === 1 ? "project" : "projects"}
              </span>
              <span>
                <span className="font-medium tabular-nums text-foreground">
                  {formatTokenCount(totalTokens30d)}
                </span>{" "}
                tokens (30d)
              </span>
            </div>
          ) : null}

          {overflowStorageEnvironments.length > 0 ? (
            <div
              data-slot="vibe-overview-overflow-host-vitals"
              className="flex flex-wrap items-center gap-x-2 gap-y-3 empty:hidden"
            >
              {overflowStorageEnvironments.map((env) => (
                <HostVitalsChip
                  key={env.environmentId}
                  environmentId={env.environmentId}
                  hostLabel={env.label}
                  compact
                />
              ))}
            </div>
          ) : null}

          {vibeEnvironments.length === 0 ? (
            <div className="rounded-2xl border border-border/80 bg-card p-8 text-center text-sm text-muted-foreground">
              No connected environment currently supports Vibe boards.
            </div>
          ) : totalProjects === 0 ? (
            <div className="rounded-2xl border border-border/80 bg-card p-8 text-center text-sm text-muted-foreground">
              Add a project in the sidebar to start a Vibe board.
            </div>
          ) : (
            <>
              {activeEntries.length > 0 ? (
                <div data-slot="vibe-overview-grid" className={PROJECT_GRID_CLASS}>
                  {activeEntries.map((entry) => renderCard(entry, false))}
                </div>
              ) : (
                <p className="py-4 text-center text-sm text-muted-foreground">
                  All your projects are snoozed.
                </p>
              )}
              {snoozedEntries.length > 0 ? (
                <section
                  aria-label="Snoozed projects"
                  data-slot="vibe-overview-snoozed-shelf"
                  className="flex flex-col gap-3"
                >
                  <button
                    ref={shelfToggleRef}
                    type="button"
                    aria-expanded={shelfExpanded}
                    aria-controls={shelfExpanded ? shelfId : undefined}
                    data-testid="vibe-overview-snoozed-toggle"
                    onClick={() => setShelfExpanded(!shelfExpanded)}
                    className="-ml-1.5 inline-flex items-center gap-1.5 self-start rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <ChevronRightIcon
                      aria-hidden="true"
                      className={cn("size-3.5 shrink-0", shelfExpanded && "rotate-90")}
                    />
                    <span>Snoozed</span>
                    <span className="tabular-nums">{snoozedEntries.length}</span>
                  </button>
                  {shelfExpanded ? (
                    <div id={shelfId} className={PROJECT_GRID_CLASS}>
                      {snoozedEntries.map((entry) => renderCard(entry, true))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          )}
        </div>
      </div>

      <VibeProjectQuickActionsMenu
        open={menuOpen && menuEntry !== null}
        request={menu?.request ?? null}
        entry={menuEntry}
        snoozed={menuEntry !== null && snoozedEntries.includes(menuEntry)}
        presets={
          menu !== null && configs.get(menu.request.environmentId)?.vibeBoardSnooze === true
            ? menu.presets
            : null
        }
        actions={quickActions}
        // The menu finishes closing after the dialog has taken focus.
        finalFocus={(closedBy) => (settingsOpen ? false : focusMenuOpener(closedBy))}
        onOpenSettings={openSettings}
        onClose={closeMenu}
      />
      {/* Always mounted: it still shows the removal confirmation after `open` turns false. */}
      <VibeProjectSettingsDialog
        open={settingsOpen}
        projectRef={menu?.request ?? null}
        finalFocus={focusMenuOpener}
        onClose={closeSettings}
      />
    </main>
  );
}
