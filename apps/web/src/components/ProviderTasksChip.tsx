import {
  CheckCircle2,
  CircleHelp,
  CircleStop,
  CircleX,
  LayersIcon,
  MinusCircle,
  X,
} from "lucide-react";

import {
  canStopProviderTask,
  countActiveProviderTasks,
  dismissableProviderTaskIds,
  hasDismissableProviderTasks,
  isProviderTaskActive,
  providerTaskStatusLabel,
  providerTaskTypeLabel,
  type ProviderTask,
} from "../providerTasks";
import { useProviderTaskDismissalStore } from "../providerTaskDismissalStore";
import { cn } from "~/lib/utils";
import { TERMINAL_WORKING_DOT_CLASS } from "./chat/TerminalSessionIcon";
import {
  COMPOSER_IDLE_CHIP_CLASS_NAME,
  COMPOSER_RAIL_POPUP_WIDE_CLASS_NAME,
  COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
  COMPOSER_WORKING_CHIP_CLASS_NAME,
} from "./chat/composerStatusIconChip";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";

function TaskStatusIcon({ task }: { readonly task: ProviderTask }) {
  if (isProviderTaskActive(task)) {
    return (
      <span
        aria-hidden
        className="mt-1.5 size-2 shrink-0 rounded-full bg-sky-500 ring-2 ring-sky-500/15"
      />
    );
  }
  if (task.status === "stale") {
    // Not a spinner: a spinner asserts liveness, and silence is exactly what we
    // cannot call live.
    return (
      <CircleHelp
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400"
      />
    );
  }
  if (task.status === "failed") {
    return <CircleX aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />;
  }
  if (task.status === "stopped") {
    return <MinusCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />;
  }
  return <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0 text-emerald-600" />;
}

function tasksNoun(count: number): string {
  return count === 1 ? "background task" : "background tasks";
}

/**
 * The composer rail's chip for the sub-agents and background work a provider
 * started. Without it, a turn that fans out to sub-agents looks like a turn
 * that has simply gone quiet. The chip counts running tasks; finished and
 * stale rows clear automatically, while any non-running rows passed directly
 * still render cleanly with per-row and bulk dismissal controls.
 */
export function ProviderTasksChip(props: {
  readonly tasks: ReadonlyArray<ProviderTask>;
  /** Sends the per-task stop. Omitted where no stop channel is wired. */
  readonly onStopTask?: (taskId: string) => void;
}) {
  const activeCount = countActiveProviderTasks(props.tasks);
  const working = activeCount > 0;
  const count = working ? activeCount : props.tasks.length;
  const summary = working
    ? `${activeCount} ${tasksNoun(activeCount)} active`
    : `${count} ${tasksNoun(count)} need a look`;
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`${summary}. Show background tasks.`}
        title={summary}
        className={cn(
          COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
          working ? COMPOSER_WORKING_CHIP_CLASS_NAME : COMPOSER_IDLE_CHIP_CLASS_NAME,
        )}
        data-chat-composer-status-chip="background-tasks"
      >
        <span className="relative inline-flex size-3 shrink-0 items-center justify-center">
          <LayersIcon aria-hidden className="size-full" />
          {working ? <span aria-hidden className={TERMINAL_WORKING_DOT_CLASS} /> : null}
        </span>
        <span aria-hidden className="tabular-nums">
          {count}
        </span>
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="center"
        className={COMPOSER_RAIL_POPUP_WIDE_CLASS_NAME}
        viewportClassName="py-3 [--viewport-inline-padding:--spacing(3)]"
      >
        <ProviderTaskDetails
          tasks={props.tasks}
          {...(props.onStopTask ? { onStopTask: props.onStopTask } : {})}
        />
      </PopoverPopup>
    </Popover>
  );
}

/** The chip's popup: every task with its status, usage, Stop and Dismiss. */
export function ProviderTaskDetails(props: {
  readonly tasks: ReadonlyArray<ProviderTask>;
  readonly onStopTask?: (taskId: string) => void;
}) {
  const activeCount = countActiveProviderTasks(props.tasks);
  const dismissTasks = useProviderTaskDismissalStore((state) => state.dismissTasks);
  const onStopTask = props.onStopTask;
  const canStop = (task: ProviderTask) => onStopTask !== undefined && canStopProviderTask({ task });

  return (
    <section aria-label="Background tasks" className="space-y-2.5">
      <header className="flex items-start gap-2 px-1">
        <div className="min-w-0 flex-1">
          <p className="text-body font-medium leading-snug text-foreground">Background tasks</p>
          <p className="text-caption leading-snug text-muted-foreground">
            {activeCount > 0 ? `${activeCount} active` : "Nothing running"}
          </p>
        </div>
        {/*
         * Clears failed and stale rows — never running ones.
         * A bulk control gets used without reading the list, so it must not be
         * able to hide work that is still going.
         */}
        {hasDismissableProviderTasks(props.tasks) ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => dismissTasks(dismissableProviderTaskIds(props.tasks))}
            title="Dismiss failed and stale tasks. Running work is kept."
          >
            Clear
          </Button>
        ) : null}
      </header>
      <ul className="max-h-[min(50dvh,22rem)] space-y-1.5 overflow-y-auto overscroll-contain">
        {props.tasks.map((task) => (
          <li className="rounded-lg border border-border/60 bg-card/60 p-2" key={task.taskId}>
            <div className="flex items-start gap-2">
              <TaskStatusIcon task={task} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium">{task.title}</p>
                <p className="text-caption text-muted-foreground">
                  {providerTaskTypeLabel(task)} · {providerTaskStatusLabel(task)}
                  {task.taskType !== "local_bash" && task.taskType !== "local_monitor" ? (
                    <>
                      {task.toolUses !== null ? ` · ${task.toolUses} tool uses` : ""}
                      {task.totalTokens != null
                        ? ` · ${task.totalTokens.toLocaleString()} tokens`
                        : task.taskType === "local_agent" || task.taskType === "remote_agent"
                          ? " · tokens unknown"
                          : ""}
                    </>
                  ) : null}
                </p>
                {task.summary && task.summary !== task.title ? (
                  <p className="mt-1 line-clamp-2 text-caption text-muted-foreground">
                    {task.summary}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                {canStop(task) ? (
                  <button
                    type="button"
                    onClick={() => props.onStopTask?.(task.taskId)}
                    aria-label={`Stop ${task.title}`}
                    title="Stop this task. It leaves the list once it stops."
                    className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <CircleStop aria-hidden className="size-3.5" />
                  </button>
                ) : null}
                {/*
                 * Never offered for running work, matching bulk Clear. Hiding a
                 * live task made the list read as empty while that task still
                 * held the turn with the user's messages queued behind it, so
                 * the user concluded nothing was running. Silent tasks past
                 * PROVIDER_TASK_STALE_AFTER_MS auto-dismiss from the derived
                 * list, while any non-running row passed directly remains
                 * dismissable here and by Clear.
                 */}
                {task.status !== "running" ? (
                  <button
                    type="button"
                    onClick={() => dismissTasks([task.taskId])}
                    aria-label={`Dismiss ${task.title}`}
                    title="Hide this row."
                    className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
