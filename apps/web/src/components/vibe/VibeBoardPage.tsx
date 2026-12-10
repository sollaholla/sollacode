import { useAtomValue } from "@effect/atom-react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ProviderDriverKind,
  VIBE_GRADES,
  VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type VibeGrade,
  type VibeItem,
  type VibeItemId,
  type VibeNote,
  type VibeReview,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { lowestVibeGrade, vibeColumnForStatus } from "@t3tools/shared/vibe";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckCircle2Icon,
  CompassIcon,
  FolderIcon,
  GitBranchIcon,
  GripVerticalIcon,
  HammerIcon,
  InboxIcon,
  LayersIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectAppModelWithHighEffort,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { useVibeNavigationStore } from "../../vibeStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { SidebarTrigger } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { VibeItemDetailPanel } from "./VibeItemDetailPanel";

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");
type MobileColumnKey = "queue" | "needs-you" | "in-progress" | "in-review" | "done";

const REVIEW_ROUND_OPTIONS = [1, 2, 3, 4, 6, 8, 10, 12, 16, 20] as const;

function RoleModelCard({
  role,
  subtitle,
  icon,
  accentClassName,
  selection,
  fallbackSelection,
  placeholderLabel,
  defaultTag,
  resetLabel,
  resetIcon,
  instanceEntries,
  envProviders,
  environmentSettings,
  onSelectModel,
  onSelectOptions,
  onReset,
}: {
  readonly role: string;
  readonly subtitle: string;
  readonly icon: ReactNode;
  readonly accentClassName: string;
  readonly selection: ModelSelection | null;
  readonly fallbackSelection: ModelSelection;
  readonly placeholderLabel?: string;
  readonly defaultTag: string;
  readonly resetLabel: string;
  readonly resetIcon: "reset" | "off";
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly envProviders: ReadonlyArray<ServerProvider>;
  readonly environmentSettings: UnifiedSettings;
  readonly onSelectModel: (selection: ModelSelection) => void;
  readonly onSelectOptions: (nextSelection: ModelSelection) => void;
  readonly onReset: () => void;
}) {
  const effectiveSelection = selection ?? fallbackSelection;
  const isCustom = selection !== null;
  const modelOptionsByInstance = useMemo(
    () =>
      getCustomModelOptionsByInstance(
        environmentSettings,
        envProviders,
        effectiveSelection.instanceId,
        effectiveSelection.model,
      ),
    [effectiveSelection.instanceId, effectiveSelection.model, envProviders, environmentSettings],
  );
  const activeEntry = useMemo(
    () =>
      instanceEntries.find((entry) => entry.instanceId === effectiveSelection.instanceId) ?? null,
    [effectiveSelection.instanceId, instanceEntries],
  );
  const activeDriverKind = activeEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const showPlaceholder = !isCustom && Boolean(placeholderLabel);

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/75 bg-card/90 px-3 py-2.5 shadow-2xs transition-colors hover:border-border">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "inline-flex size-6 shrink-0 items-center justify-center rounded-md border",
              accentClassName,
            )}
          >
            {icon}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">{role}</span>
              {!isCustom ? (
                <span className="truncate rounded-full bg-muted/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {defaultTag}
                </span>
              ) : null}
            </div>
            <p className="truncate text-[11px] leading-tight text-muted-foreground">{subtitle}</p>
          </div>
        </div>
        {isCustom ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={resetLabel}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={onReset}
                />
              }
            >
              {resetIcon === "off" ? (
                <XIcon className="size-3.5" />
              ) : (
                <RotateCcwIcon className="size-3" />
              )}
            </TooltipTrigger>
            <TooltipPopup>{resetLabel}</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>

      <div className="flex min-w-0 items-center gap-1.5">
        <ProviderModelPicker
          activeInstanceId={effectiveSelection.instanceId}
          model={effectiveSelection.model}
          lockedProvider={null}
          instanceEntries={instanceEntries}
          modelOptionsByInstance={modelOptionsByInstance}
          {...(showPlaceholder && placeholderLabel ? { placeholderLabel } : {})}
          triggerVariant="outline"
          triggerClassName="h-8 max-md:min-h-9 min-w-0 flex-1 max-w-none bg-background/80 text-xs text-foreground/90 hover:text-foreground"
          triggerAriaLabel={`${role} model`}
          onInstanceModelChange={(instanceId: ProviderInstanceId, model: string) => {
            const nextSelection = selectAppModelWithHighEffort(
              effectiveSelection,
              createModelSelection(instanceId, model),
              envProviders,
            );
            onSelectModel(nextSelection);
          }}
        />
        {!showPlaceholder ? (
          <TraitsPicker
            provider={activeDriverKind}
            models={activeEntry?.models ?? []}
            model={effectiveSelection.model}
            prompt=""
            onPromptChange={() => {}}
            modelOptions={effectiveSelection.options}
            allowPromptInjectedEffort={false}
            triggerVariant="outline"
            triggerClassName="h-8 max-md:min-h-9 shrink-0 bg-background/80 text-xs text-foreground/90 hover:text-foreground"
            onModelOptionsChange={(nextOptions) => {
              onSelectOptions(
                createModelSelection(
                  effectiveSelection.instanceId,
                  effectiveSelection.model,
                  nextOptions,
                ),
              );
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function VibeItemCard({
  item,
  latestNote,
  latestReview,
  selected,
  onSelect,
  dragHandleProps,
}: {
  readonly item: VibeItem;
  readonly latestNote: VibeNote | undefined;
  readonly latestReview: VibeReview | undefined;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly dragHandleProps?: Record<string, unknown> | undefined;
}) {
  const lowest = latestReview ? lowestVibeGrade(latestReview.grades) : null;
  const isConsultingAdvisor = item.status === "working" && item.advisorThreadId !== null;
  return (
    <div
      className={cn(
        "group flex items-start gap-1.5 rounded-xl border bg-card p-3.5 text-left shadow-2xs transition-[border-color,background-color,box-shadow]",
        selected
          ? "border-primary/70 bg-primary/[0.04] ring-1 ring-primary/35 shadow-sm"
          : "border-border/80 hover:border-primary/40 hover:shadow-xs",
      )}
    >
      {dragHandleProps ? (
        <button
          type="button"
          aria-label={`Reorder ${item.title}`}
          className="mt-0.5 flex shrink-0 touch-none cursor-grab items-center justify-center rounded-md p-1 text-muted-foreground/70 hover:bg-muted/70 hover:text-foreground active:cursor-grabbing max-md:size-9"
          {...dragHandleProps}
        >
          <GripVerticalIcon className="size-3.5" />
        </button>
      ) : null}
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 flex-col gap-2 text-left focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="line-clamp-2 text-[13px] font-medium leading-snug text-foreground">
            {item.title}
          </span>
          {isConsultingAdvisor ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
              <CompassIcon className="size-2.5" />
              Advisor
            </span>
          ) : item.status === "merging" ? (
            <span className="shrink-0 rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
              Merging…
            </span>
          ) : item.status === "done" && lowest ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
              <CheckCircle2Icon className="size-2.5" />
              {lowest}
            </span>
          ) : null}
        </div>

        {item.attention ? (
          <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-800 dark:text-amber-300">
            <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
            <span className="line-clamp-2">{item.attention.message}</span>
          </div>
        ) : latestNote ? (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {latestNote.text}
          </p>
        ) : item.description ? (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {item.description}
          </p>
        ) : null}

        {item.reviewRound > 0 || item.branch ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {item.reviewRound > 0 ? (
              <span className="inline-flex items-center rounded-md bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
                Round {item.reviewRound}/{item.reviewRoundLimit}
              </span>
            ) : null}
            {lowest && item.status !== "done" ? (
              <span className="inline-flex items-center rounded-md bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                Last {lowest}
              </span>
            ) : null}
            {item.branch ? (
              <span className="inline-flex max-w-[11rem] items-center gap-1 truncate rounded-md bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                <GitBranchIcon className="size-2.5 shrink-0" />
                <span className="truncate">{item.branch}</span>
              </span>
            ) : null}
          </div>
        ) : null}
      </button>
    </div>
  );
}

function SortableQueuedCard({
  item,
  latestNote,
  latestReview,
  selected,
  onSelect,
}: {
  readonly item: VibeItem;
  readonly latestNote: VibeNote | undefined;
  readonly latestReview: VibeReview | undefined;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.itemId,
  });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };
  return (
    <div ref={setNodeRef} style={style}>
      <VibeItemCard
        item={item}
        latestNote={latestNote}
        latestReview={latestReview}
        selected={selected}
        onSelect={onSelect}
        dragHandleProps={{ ...attributes, ...listeners }}
      />
    </div>
  );
}

function ColumnEmptyState({
  icon,
  title,
  description,
  action,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-border/70 px-4 py-8 text-center">
      <div className="mb-2 flex size-8 items-center justify-center rounded-full bg-muted/70 text-muted-foreground/80">
        {icon}
      </div>
      <div className="text-xs font-medium text-foreground/85">{title}</div>
      <p className="mt-1 max-w-[15rem] text-[11px] leading-relaxed text-muted-foreground">
        {description}
      </p>
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}

export function VibeBoardPage({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const setLastBoard = useVibeNavigationStore((state) => state.setLastBoard);
  const projects = useProjects();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const config = configs.get(environmentId);
  const environmentSettings = useEnvironmentSettings(environmentId);
  const project = useMemo(
    () =>
      projects.find((entry) => entry.environmentId === environmentId && entry.id === projectId) ??
      null,
    [environmentId, projectId, projects],
  );

  useEffect(() => {
    setLastBoard({ environmentId, projectId });
  }, [environmentId, projectId, setLastBoard]);

  const boardAtom = useMemo(
    () => vibeEnvironment.board({ environmentId, input: { projectId } }),
    [environmentId, projectId],
  );
  const boardResult = useAtomValue(boardAtom);
  const snapshot = Option.getOrNull(AsyncResult.value(boardResult));

  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const createItem = useAtomCommand(vibeEnvironment.createItem, { reportFailure: false });
  const moveItem = useAtomCommand(vibeEnvironment.moveItem, { reportFailure: false });

  const [selectedItemId, setSelectedItemId] = useState<VibeItemId | null>(null);
  const [mobileColumn, setMobileColumn] = useState<MobileColumnKey>("queue");
  const [mobileModelsOpen, setMobileModelsOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const notesByItem = useMemo(() => {
    const map = new Map<VibeItemId, VibeNote[]>();
    for (const note of snapshot?.notes ?? []) {
      const list = map.get(note.itemId) ?? [];
      list.push(note);
      map.set(note.itemId, list);
    }
    return map;
  }, [snapshot?.notes]);

  const reviewsByItem = useMemo(() => {
    const map = new Map<VibeItemId, VibeReview[]>();
    for (const review of snapshot?.reviews ?? []) {
      const list = map.get(review.itemId) ?? [];
      list.push(review);
      map.set(review.itemId, list);
    }
    return map;
  }, [snapshot?.reviews]);

  const columns = useMemo(() => {
    const queued: VibeItem[] = [];
    const inProgress: VibeItem[] = [];
    const inReview: VibeItem[] = [];
    const done: VibeItem[] = [];
    const needsYou: VibeItem[] = [];
    for (const item of snapshot?.items ?? []) {
      switch (vibeColumnForStatus(item.status)) {
        case "queue":
          queued.push(item);
          break;
        case "in-progress":
          inProgress.push(item);
          break;
        case "in-review":
          inReview.push(item);
          break;
        case "done":
          done.push(item);
          break;
        case "needs-you":
          needsYou.push(item);
          break;
      }
    }
    queued.sort((a, b) => a.position - b.position);
    return { queued, inProgress, inReview, done, needsYou };
  }, [snapshot?.items]);

  const selectedItem = useMemo(
    () =>
      selectedItemId
        ? (snapshot?.items.find((item) => item.itemId === selectedItemId) ?? null)
        : null,
    [selectedItemId, snapshot?.items],
  );

  const envProviders = useMemo(() => config?.providers ?? [], [config?.providers]);
  const fallbackModelSelection = useMemo(
    () => resolveAppModelSelectionState(environmentSettings, envProviders),
    [envProviders, environmentSettings],
  );
  const projectDefaultSelection = project?.defaultModelSelection ?? fallbackModelSelection;
  const effectiveBuilderSelection = snapshot?.board.modelSelection ?? projectDefaultSelection;
  const instanceEntries = useMemo(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(
          deriveProviderInstanceEntries(envProviders),
          environmentSettings,
        ),
      ),
    [envProviders, environmentSettings],
  );

  async function handleCreateItem() {
    const trimmed = newTitle.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setCreateError(null);
    const result = await createItem({
      environmentId,
      input: { projectId, title: trimmed, description: newDescription },
    });
    setCreating(false);
    if (result._tag === "Failure") {
      setCreateError("Could not create item.");
      return;
    }
    setNewTitle("");
    setNewDescription("");
    setCreateOpen(false);
  }

  function handleQueueDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = columns.queued.findIndex((item) => item.itemId === active.id);
    const newIndex = columns.queued.findIndex((item) => item.itemId === over.id);
    if (oldIndex === -1 || newIndex === -1) return;
    const moved = columns.queued[oldIndex]!;
    const remaining = columns.queued.filter((item) => item.itemId !== moved.itemId);
    const beforeItem = remaining[newIndex] ?? null;
    void moveItem({
      environmentId,
      input: {
        itemId: moved.itemId,
        beforeItemId: beforeItem ? beforeItem.itemId : null,
      },
    });
  }

  const board = snapshot?.board;
  const isRunning = board?.status === "running";
  const customRoleCount =
    (board?.modelSelection ? 1 : 0) +
    (board?.advisorModelSelection ? 1 : 0) +
    (board?.reviewerModelSelection ? 1 : 0);
  const effectiveMobileColumn: MobileColumnKey =
    mobileColumn === "needs-you" && columns.needsYou.length === 0 ? "queue" : mobileColumn;
  const mobileColumnTabs: ReadonlyArray<{
    readonly key: MobileColumnKey;
    readonly label: string;
    readonly count: number;
    readonly warn?: boolean;
  }> = [
    { key: "queue", label: "Queue", count: columns.queued.length },
    ...(columns.needsYou.length > 0
      ? [
          {
            key: "needs-you" as const,
            label: "Needs you",
            count: columns.needsYou.length,
            warn: true,
          },
        ]
      : []),
    { key: "in-progress", label: "In progress", count: columns.inProgress.length },
    { key: "in-review", label: "In review", count: columns.inReview.length },
    { key: "done", label: "Done", count: columns.done.length },
  ];

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top bar */}
        <header className="flex flex-col gap-2.5 border-b border-border/80 bg-card/40 px-3 py-2.5 max-md:pt-[max(env(safe-area-inset-top),0.625rem)] md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-3 md:px-5 md:py-3">
          <div className="flex min-w-0 items-center justify-between gap-2 md:justify-start">
            <div className="flex min-w-0 items-center gap-2 md:gap-2.5">
              <SidebarTrigger className="shrink-0 md:hidden" aria-label="Toggle sidebar" />
              <Link
                to={"/vibe" as never}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground max-md:min-h-9"
              >
                <ArrowLeftIcon className="size-3.5" />
                <span className="max-sm:hidden">Projects</span>
              </Link>
              <div className="h-4 w-px shrink-0 bg-border/80 max-sm:hidden" />
              {project ? (
                <ProjectFavicon
                  environmentId={environmentId}
                  cwd={project.workspaceRoot}
                  projectName={project.title}
                  className="size-4 shrink-0"
                />
              ) : null}
              <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
                {project?.title ?? "Vibe board"}
              </h1>
              {board ? (
                <span
                  className={cn(
                    "hidden shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium sm:inline-flex",
                    isRunning
                      ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      isRunning ? "bg-emerald-500" : "bg-muted-foreground/60",
                    )}
                  />
                  {isRunning ? "Running" : "Paused"}
                </span>
              ) : null}
              {snapshot ? (
                <span className="hidden shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground lg:inline-flex">
                  {snapshot.usesWorktrees ? (
                    <>
                      <GitBranchIcon className="size-3" />
                      Worktrees
                    </>
                  ) : (
                    <>
                      <FolderIcon className="size-3" />
                      Shared folder
                    </>
                  )}
                </span>
              ) : null}
            </div>
            {board ? (
              <div className="flex shrink-0 items-center gap-1.5 md:hidden">
                <Button
                  type="button"
                  size="sm"
                  variant={isRunning ? "outline" : "default"}
                  className="min-h-9"
                  onClick={() =>
                    void updateBoard({
                      environmentId,
                      input: { projectId, status: isRunning ? "paused" : "running" },
                    })
                  }
                >
                  {isRunning ? (
                    <PauseIcon className="size-3.5" />
                  ) : (
                    <PlayIcon className="size-3.5" />
                  )}
                  {isRunning ? "Pause" : "Run"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="min-h-9"
                  onClick={() => setCreateOpen(true)}
                >
                  <PlusIcon className="size-3.5" />
                  New
                </Button>
              </div>
            ) : null}
          </div>

          {board ? (
            <div className="flex flex-wrap items-center gap-1.5 md:gap-2">
              <Select
                value={String(board.maxConcurrentAgents)}
                onValueChange={(value) => {
                  const next = Number(value);
                  if (Number.isInteger(next) && next >= 1) {
                    void updateBoard({
                      environmentId,
                      input: { projectId, maxConcurrentAgents: next },
                    });
                  }
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Concurrent agents"
                  className="w-26 text-xs max-md:min-h-9 md:w-28"
                >
                  {board.maxConcurrentAgents} {board.maxConcurrentAgents === 1 ? "agent" : "agents"}
                </SelectTrigger>
                <SelectPopup>
                  {Array.from(
                    { length: VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD },
                    (_, index) => index + 1,
                  ).map((count) => (
                    <SelectItem key={count} value={String(count)}>
                      {count} {count === 1 ? "agent" : "agents"}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>

              <Select
                value={board.targetGrade}
                onValueChange={(value) => {
                  if (value) {
                    void updateBoard({
                      environmentId,
                      input: { projectId, targetGrade: value as VibeGrade },
                    });
                  }
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Target grade"
                  className="w-24 text-xs max-md:min-h-9 md:w-28"
                >
                  Target {board.targetGrade}
                </SelectTrigger>
                <SelectPopup>
                  {VIBE_GRADES.map((grade) => (
                    <SelectItem key={grade} value={grade}>
                      Target {grade}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>

              <Select
                value={String(board.maxReviewRounds)}
                onValueChange={(value) => {
                  const next = Number(value);
                  if (Number.isInteger(next) && next >= 1) {
                    void updateBoard({
                      environmentId,
                      input: { projectId, maxReviewRounds: next },
                    });
                  }
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Max review rounds"
                  className="w-24 text-xs max-md:min-h-9 md:w-28"
                >
                  {board.maxReviewRounds} rounds
                </SelectTrigger>
                <SelectPopup>
                  {REVIEW_ROUND_OPTIONS.map((rounds) => (
                    <SelectItem key={rounds} value={String(rounds)}>
                      {rounds} {rounds === 1 ? "round" : "rounds"}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>

              <Button
                type="button"
                size="sm"
                variant={mobileModelsOpen ? "secondary" : "outline"}
                className="min-h-9 text-xs md:hidden"
                aria-expanded={mobileModelsOpen}
                onClick={() => setMobileModelsOpen((prev) => !prev)}
              >
                <SlidersHorizontalIcon className="size-3.5" />
                Models
                {customRoleCount > 0 ? (
                  <span className="rounded-full bg-primary/15 px-1.5 text-[10px] font-semibold text-primary">
                    {customRoleCount}
                  </span>
                ) : null}
              </Button>

              <div className="mx-0.5 hidden h-5 w-px bg-border/80 md:block" />

              <Button
                type="button"
                size="sm"
                variant={isRunning ? "outline" : "default"}
                className="max-md:hidden"
                onClick={() =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, status: isRunning ? "paused" : "running" },
                  })
                }
              >
                {isRunning ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
                {isRunning ? "Pause" : "Run"}
              </Button>

              <Button
                type="button"
                size="sm"
                className="max-md:hidden"
                onClick={() => setCreateOpen(true)}
              >
                <PlusIcon className="size-3.5" />
                New item
              </Button>
            </div>
          ) : null}
        </header>

        {/* Three-role model configuration bar: Builder, Advisor, Reviewer */}
        {board ? (
          <div
            className={cn(
              "border-b border-border/70 bg-muted/20 px-3 py-2.5 md:px-5",
              !mobileModelsOpen && "max-md:hidden",
            )}
          >
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3 md:gap-3">
              <RoleModelCard
                role="Builder"
                subtitle="Writes code and implements each item"
                icon={<HammerIcon className="size-3.5" />}
                accentClassName="border-sky-500/25 bg-sky-500/10 text-sky-600 dark:text-sky-400"
                selection={board.modelSelection}
                fallbackSelection={projectDefaultSelection}
                defaultTag="Project default"
                resetLabel="Reset Builder to project default model"
                resetIcon="reset"
                instanceEntries={instanceEntries}
                envProviders={envProviders}
                environmentSettings={environmentSettings}
                onSelectModel={(nextSelection) =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, modelSelection: nextSelection },
                  })
                }
                onSelectOptions={(nextSelection) =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, modelSelection: nextSelection },
                  })
                }
                onReset={() =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, modelSelection: null },
                  })
                }
              />

              <RoleModelCard
                role="Advisor"
                subtitle="Guides Builder on start & when grades stall"
                icon={<CompassIcon className="size-3.5" />}
                accentClassName="border-violet-500/25 bg-violet-500/10 text-violet-600 dark:text-violet-400"
                selection={board.advisorModelSelection}
                fallbackSelection={effectiveBuilderSelection}
                placeholderLabel="Off — choose advisor model"
                defaultTag="Off"
                resetLabel="Turn Advisor off"
                resetIcon="off"
                instanceEntries={instanceEntries}
                envProviders={envProviders}
                environmentSettings={environmentSettings}
                onSelectModel={(nextSelection) =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, advisorModelSelection: nextSelection },
                  })
                }
                onSelectOptions={(nextSelection) =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, advisorModelSelection: nextSelection },
                  })
                }
                onReset={() =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, advisorModelSelection: null },
                  })
                }
              />

              <RoleModelCard
                role="Reviewer"
                subtitle="Independently grades every submitted round"
                icon={<ShieldCheckIcon className="size-3.5" />}
                accentClassName="border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                selection={board.reviewerModelSelection}
                fallbackSelection={effectiveBuilderSelection}
                defaultTag="Same as Builder"
                resetLabel="Reset Reviewer to match Builder model"
                resetIcon="reset"
                instanceEntries={instanceEntries}
                envProviders={envProviders}
                environmentSettings={environmentSettings}
                onSelectModel={(nextSelection) =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, reviewerModelSelection: nextSelection },
                  })
                }
                onSelectOptions={(nextSelection) =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, reviewerModelSelection: nextSelection },
                  })
                }
                onReset={() =>
                  void updateBoard({
                    environmentId,
                    input: { projectId, reviewerModelSelection: null },
                  })
                }
              />
            </div>
          </div>
        ) : null}

        {/* Mobile column switcher */}
        {snapshot ? (
          <div
            role="tablist"
            aria-label="Board columns"
            className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/80 bg-background px-3 py-2 md:hidden"
          >
            {mobileColumnTabs.map((tab) => {
              const active = effectiveMobileColumn === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setMobileColumn(tab.key)}
                  className={cn(
                    "inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors",
                    active
                      ? tab.warn
                        ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                        : "bg-primary text-primary-foreground"
                      : tab.warn
                        ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
                        : "bg-muted/60 text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span>{tab.label}</span>
                  <span
                    className={cn("tabular-nums text-[11px]", active ? "opacity-90" : "opacity-70")}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        {/* Board columns: full-width single column on mobile, full-width equal columns on desktop */}
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto bg-muted/[0.14] p-3 dark:bg-background md:gap-4 md:p-5">
          {!snapshot ? (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              Loading Vibe board…
            </div>
          ) : (
            <>
              {/* Queue column (sortable) */}
              <div
                className={cn(
                  "flex min-w-0 flex-1 flex-col rounded-2xl border border-border/75 bg-card/60 shadow-2xs dark:bg-card/45 md:min-w-[15rem]",
                  effectiveMobileColumn !== "queue" && "max-md:hidden",
                )}
              >
                <div className="flex items-center justify-between border-b border-border/70 px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="size-2 rounded-full bg-muted-foreground/60" />
                    <span className="text-xs font-semibold tracking-tight text-foreground">
                      Queue
                    </span>
                    <span className="rounded-full bg-muted/80 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                      {columns.queued.length}
                    </span>
                  </div>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label="Add item to queue"
                          className="text-muted-foreground hover:text-foreground"
                          onClick={() => setCreateOpen(true)}
                        />
                      }
                    >
                      <PlusIcon className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup>Add item to queue</TooltipPopup>
                  </Tooltip>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
                  <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    onDragEnd={handleQueueDragEnd}
                  >
                    <SortableContext
                      items={columns.queued.map((item) => item.itemId)}
                      strategy={verticalListSortingStrategy}
                    >
                      {columns.queued.map((item) => (
                        <SortableQueuedCard
                          key={item.itemId}
                          item={item}
                          latestNote={notesByItem.get(item.itemId)?.at(-1)}
                          latestReview={reviewsByItem.get(item.itemId)?.at(-1)}
                          selected={selectedItemId === item.itemId}
                          onSelect={() => setSelectedItemId(item.itemId)}
                        />
                      ))}
                    </SortableContext>
                  </DndContext>
                  {columns.queued.length === 0 ? (
                    <ColumnEmptyState
                      icon={<InboxIcon className="size-4" />}
                      title="Queue is empty"
                      description="Add tasks here and drag to prioritize what runs next."
                      action={
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setCreateOpen(true)}
                        >
                          <PlusIcon className="size-3" />
                          New item
                        </Button>
                      }
                    />
                  ) : null}
                </div>
              </div>

              {/* Needs you column (only when non-empty) */}
              {columns.needsYou.length > 0 ? (
                <div
                  className={cn(
                    "flex min-w-0 flex-1 flex-col rounded-2xl border border-amber-500/35 bg-amber-500/[0.04] shadow-2xs md:min-w-[15rem]",
                    effectiveMobileColumn !== "needs-you" && "max-md:hidden",
                  )}
                >
                  <div className="flex items-center justify-between border-b border-amber-500/25 px-3.5 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className="size-2 rounded-full bg-amber-500" />
                      <span className="text-xs font-semibold tracking-tight text-amber-800 dark:text-amber-300">
                        Needs you
                      </span>
                      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium tabular-nums text-amber-800 dark:text-amber-300">
                        {columns.needsYou.length}
                      </span>
                    </div>
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
                    {columns.needsYou.map((item) => (
                      <VibeItemCard
                        key={item.itemId}
                        item={item}
                        latestNote={notesByItem.get(item.itemId)?.at(-1)}
                        latestReview={reviewsByItem.get(item.itemId)?.at(-1)}
                        selected={selectedItemId === item.itemId}
                        onSelect={() => setSelectedItemId(item.itemId)}
                      />
                    ))}
                  </div>
                </div>
              ) : null}

              {/* In progress */}
              <div
                className={cn(
                  "flex min-w-0 flex-1 flex-col rounded-2xl border border-border/75 bg-card/60 shadow-2xs dark:bg-card/45 md:min-w-[15rem]",
                  effectiveMobileColumn !== "in-progress" && "max-md:hidden",
                )}
              >
                <div className="flex items-center justify-between border-b border-border/70 px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="size-2 rounded-full bg-sky-500" />
                    <span className="text-xs font-semibold tracking-tight text-foreground">
                      In progress
                    </span>
                    <span className="rounded-full bg-muted/80 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                      {columns.inProgress.length}
                    </span>
                  </div>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
                  {columns.inProgress.map((item) => (
                    <VibeItemCard
                      key={item.itemId}
                      item={item}
                      latestNote={notesByItem.get(item.itemId)?.at(-1)}
                      latestReview={reviewsByItem.get(item.itemId)?.at(-1)}
                      selected={selectedItemId === item.itemId}
                      onSelect={() => setSelectedItemId(item.itemId)}
                    />
                  ))}
                  {columns.inProgress.length === 0 ? (
                    <ColumnEmptyState
                      icon={<HammerIcon className="size-4" />}
                      title="No active builders"
                      description="Queued items start automatically when the board is running."
                    />
                  ) : null}
                </div>
              </div>

              {/* In review */}
              <div
                className={cn(
                  "flex min-w-0 flex-1 flex-col rounded-2xl border border-border/75 bg-card/60 shadow-2xs dark:bg-card/45 md:min-w-[15rem]",
                  effectiveMobileColumn !== "in-review" && "max-md:hidden",
                )}
              >
                <div className="flex items-center justify-between border-b border-border/70 px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="size-2 rounded-full bg-violet-500" />
                    <span className="text-xs font-semibold tracking-tight text-foreground">
                      In review
                    </span>
                    <span className="rounded-full bg-muted/80 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                      {columns.inReview.length}
                    </span>
                  </div>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
                  {columns.inReview.map((item) => (
                    <VibeItemCard
                      key={item.itemId}
                      item={item}
                      latestNote={notesByItem.get(item.itemId)?.at(-1)}
                      latestReview={reviewsByItem.get(item.itemId)?.at(-1)}
                      selected={selectedItemId === item.itemId}
                      onSelect={() => setSelectedItemId(item.itemId)}
                    />
                  ))}
                  {columns.inReview.length === 0 ? (
                    <ColumnEmptyState
                      icon={<ShieldCheckIcon className="size-4" />}
                      title="Nothing in review"
                      description="Each submitted item gets a fresh independent reviewer."
                    />
                  ) : null}
                </div>
              </div>

              {/* Done */}
              <div
                className={cn(
                  "flex min-w-0 flex-1 flex-col rounded-2xl border border-border/75 bg-card/60 shadow-2xs dark:bg-card/45 md:min-w-[15rem]",
                  effectiveMobileColumn !== "done" && "max-md:hidden",
                )}
              >
                <div className="flex items-center justify-between border-b border-border/70 px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="size-2 rounded-full bg-emerald-500" />
                    <span className="text-xs font-semibold tracking-tight text-foreground">
                      Done
                    </span>
                    <span className="rounded-full bg-muted/80 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                      {columns.done.length}
                    </span>
                  </div>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
                  {columns.done.map((item) => (
                    <VibeItemCard
                      key={item.itemId}
                      item={item}
                      latestNote={notesByItem.get(item.itemId)?.at(-1)}
                      latestReview={reviewsByItem.get(item.itemId)?.at(-1)}
                      selected={selectedItemId === item.itemId}
                      onSelect={() => setSelectedItemId(item.itemId)}
                    />
                  ))}
                  {columns.done.length === 0 ? (
                    <ColumnEmptyState
                      icon={<LayersIcon className="size-4" />}
                      title="Nothing shipped yet"
                      description="Items land here after meeting your target grade."
                    />
                  ) : null}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {selectedItem ? (
        <VibeItemDetailPanel
          environmentId={environmentId}
          item={selectedItem}
          notes={notesByItem.get(selectedItem.itemId) ?? []}
          reviews={reviewsByItem.get(selectedItem.itemId) ?? []}
          onClose={() => setSelectedItemId(null)}
        />
      ) : null}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <div className="flex items-center gap-2">
              <span className="inline-flex size-7 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary">
                <SparklesIcon className="size-3.5" />
              </span>
              <DialogTitle>New Vibe item</DialogTitle>
            </div>
            <DialogDescription>
              Add a task to the queue. The Builder implements it in its own chat, then an
              independent Reviewer grades the work before landing.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {createError ? (
              <div className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {createError}
              </div>
            ) : null}
            <div className="flex flex-col gap-1.5">
              <label htmlFor="vibe-new-title" className="text-xs font-medium text-foreground">
                Title
              </label>
              <Input
                id="vibe-new-title"
                value={newTitle}
                onChange={(event) => setNewTitle(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    void handleCreateItem();
                  }
                }}
                placeholder="e.g. Add keyboard navigation to the Kanban board"
                aria-label="New item title"
                autoFocus
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="vibe-new-description"
                  className="text-xs font-medium text-foreground"
                >
                  Brief &amp; acceptance criteria
                </label>
                <span className="text-[11px] text-muted-foreground">Optional</span>
              </div>
              <Textarea
                id="vibe-new-description"
                value={newDescription}
                onChange={(event) => setNewDescription(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    void handleCreateItem();
                  }
                }}
                rows={5}
                placeholder="Describe the goal, edge cases, constraints, and how it should be verified…"
                aria-label="New item description"
              />
            </div>
          </DialogPanel>
          <DialogFooter className="sm:items-center sm:justify-between">
            <span className="hidden text-[11px] text-muted-foreground sm:inline">
              Press{" "}
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">
                ⌘↵
              </kbd>{" "}
              to queue
            </span>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button
                type="button"
                variant="ghost"
                disabled={creating}
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={creating || newTitle.trim().length === 0}
                onClick={() => void handleCreateItem()}
              >
                <PlusIcon className="size-3.5" />
                {creating ? "Adding…" : "Add to queue"}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
