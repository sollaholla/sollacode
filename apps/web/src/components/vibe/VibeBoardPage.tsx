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
  assignableProvider,
  formatAssignmentProviderName,
} from "@t3tools/client-runtime/state/thread-provider-assignments";
import {
  VIBE_GRADES,
  VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type VibeGrade,
  type VibeItem,
  type VibeItemId,
  type VibeNote,
  type VibeReview,
} from "@t3tools/contracts";
import { lowestVibeGrade, vibeColumnForStatus } from "@t3tools/shared/vibe";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckCircle2Icon,
  FolderIcon,
  GitBranchIcon,
  GripVerticalIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { useVibeNavigationStore } from "../../vibeStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { VibeItemDetailPanel } from "./VibeItemDetailPanel";

const REVIEW_ROUND_OPTIONS = [1, 2, 3, 4, 6, 8, 10, 12, 16, 20] as const;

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
  return (
    <div
      className={cn(
        "group flex items-start gap-1.5 rounded-lg border bg-card p-3 text-left transition-colors",
        selected
          ? "border-primary ring-1 ring-primary/40"
          : "border-border hover:border-primary/40",
      )}
    >
      {dragHandleProps ? (
        <button
          type="button"
          aria-label={`Reorder ${item.title}`}
          className="mt-0.5 shrink-0 cursor-grab rounded p-0.5 text-muted-foreground hover:text-foreground active:cursor-grabbing"
          {...dragHandleProps}
        >
          <GripVerticalIcon className="size-3.5" />
        </button>
      ) : null}
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 flex-col gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="line-clamp-2 text-xs font-medium text-foreground">{item.title}</span>
          {item.status === "merging" ? (
            <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
              Merging…
            </span>
          ) : item.status === "done" && lowest ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
              <CheckCircle2Icon className="size-2.5" />
              {lowest}
            </span>
          ) : null}
        </div>
        {item.attention ? (
          <div className="flex items-start gap-1 text-[11px] text-amber-700 dark:text-amber-300">
            <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" />
            <span className="line-clamp-2">{item.attention.message}</span>
          </div>
        ) : latestNote ? (
          <p className="line-clamp-2 text-[11px] text-muted-foreground">{latestNote.text}</p>
        ) : item.description ? (
          <p className="line-clamp-2 text-[11px] text-muted-foreground">{item.description}</p>
        ) : null}
        {item.reviewRound > 0 ? (
          <div className="text-[10px] text-muted-foreground">
            Round {item.reviewRound}/{item.reviewRoundLimit}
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

  const modelChoices = useMemo(() => {
    const ready = (config?.providers ?? []).filter(assignableProvider);
    const items: Array<{
      readonly key: string;
      readonly label: string;
      readonly selection: ModelSelection;
    }> = [];
    for (const provider of ready) {
      const prefix = formatAssignmentProviderName(provider.driver);
      for (const model of provider.models) {
        items.push({
          key: `${provider.instanceId}::${model.slug}`,
          label: `${prefix} · ${model.name}`,
          selection: { instanceId: provider.instanceId, model: model.slug },
        });
      }
    }
    return items;
  }, [config?.providers]);

  const selectedModelKey = snapshot?.board.modelSelection
    ? `${snapshot.board.modelSelection.instanceId}::${snapshot.board.modelSelection.model}`
    : "";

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

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top bar */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <Link
              to={"/vibe" as never}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ArrowLeftIcon className="size-3.5" />
              Projects
            </Link>
            <div className="h-4 w-px bg-border" />
            {project ? (
              <ProjectFavicon
                environmentId={environmentId}
                cwd={project.workspaceRoot}
                projectName={project.title}
                className="size-4 shrink-0"
              />
            ) : null}
            <h1 className="truncate text-sm font-semibold text-foreground">
              {project?.title ?? "Vibe board"}
            </h1>
            {snapshot ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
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
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={isRunning ? "outline" : "default"}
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
                <SelectTrigger size="sm" aria-label="Concurrent agents" className="w-28 text-xs">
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
                <SelectTrigger size="sm" aria-label="Target grade" className="w-28 text-xs">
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
                <SelectTrigger size="sm" aria-label="Max review rounds" className="w-28 text-xs">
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

              <Select
                value={selectedModelKey}
                onValueChange={(value) => {
                  if (!value) {
                    void updateBoard({
                      environmentId,
                      input: { projectId, modelSelection: null },
                    });
                    return;
                  }
                  const match = modelChoices.find((choice) => choice.key === value);
                  if (match) {
                    void updateBoard({
                      environmentId,
                      input: { projectId, modelSelection: match.selection },
                    });
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label="Board model" className="w-44 text-xs">
                  <span className="truncate">
                    {modelChoices.find((choice) => choice.key === selectedModelKey)?.label ??
                      "Project default"}
                  </span>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="">Project default</SelectItem>
                  {modelChoices.map((choice) => (
                    <SelectItem key={choice.key} value={choice.key}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>

              <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
                <PlusIcon className="size-3.5" />
                New item
              </Button>
            </div>
          ) : null}
        </header>

        {/* Board columns */}
        <div className="flex min-h-0 flex-1 gap-4 overflow-x-auto p-4">
          {!snapshot ? (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              Loading Vibe board…
            </div>
          ) : (
            <>
              {/* Queue column (sortable) */}
              <div className="flex w-72 shrink-0 flex-col rounded-xl border border-border bg-muted/20">
                <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
                  <span className="text-xs font-semibold text-foreground">Queue</span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {columns.queued.length}
                  </span>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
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
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      Queue is empty.
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Needs you column (only when non-empty) */}
              {columns.needsYou.length > 0 ? (
                <div className="flex w-72 shrink-0 flex-col rounded-xl border border-amber-500/40 bg-amber-500/5">
                  <div className="flex items-center justify-between border-b border-amber-500/30 px-3 py-2.5">
                    <span className="text-xs font-semibold text-amber-700 dark:text-amber-300">
                      Needs you
                    </span>
                    <span className="text-xs tabular-nums text-amber-700 dark:text-amber-300">
                      {columns.needsYou.length}
                    </span>
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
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
              <div className="flex w-72 shrink-0 flex-col rounded-xl border border-border bg-muted/20">
                <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
                  <span className="text-xs font-semibold text-foreground">In progress</span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {columns.inProgress.length}
                  </span>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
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
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      Nothing working right now.
                    </div>
                  ) : null}
                </div>
              </div>

              {/* In review */}
              <div className="flex w-72 shrink-0 flex-col rounded-xl border border-border bg-muted/20">
                <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
                  <span className="text-xs font-semibold text-foreground">In review</span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {columns.inReview.length}
                  </span>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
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
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      Nothing in review.
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Done */}
              <div className="flex w-72 shrink-0 flex-col rounded-xl border border-border bg-muted/20">
                <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
                  <span className="text-xs font-semibold text-foreground">Done</span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {columns.done.length}
                  </span>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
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
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      Items land here after passing review.
                    </div>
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
            <DialogTitle>New Vibe item</DialogTitle>
            <DialogDescription>
              Add a task to the queue. An agent will work it in its own chat and submit it for
              independent review.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3 py-2">
            {createError ? <p className="text-xs text-destructive">{createError}</p> : null}
            <Input
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              placeholder="Title"
              aria-label="New item title"
              autoFocus
            />
            <textarea
              value={newDescription}
              onChange={(event) => setNewDescription(event.target.value)}
              rows={5}
              placeholder="Describe the goal, acceptance criteria, and any constraints…"
              aria-label="New item description"
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
          </div>
          <DialogFooter>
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
              {creating ? "Adding…" : "Add to queue"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
