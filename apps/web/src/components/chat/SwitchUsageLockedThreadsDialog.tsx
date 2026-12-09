import {
  bulkSelection,
  bulkSelectionState,
  matchesBulkQuery,
  pruneBulkSelection,
  setBulkRows,
  toggleBulkRange,
  toggleBulkRow,
  type BulkSelection,
} from "@t3tools/client-runtime/state/bulk-selection";
import type { SwitchCandidateStatus } from "@t3tools/client-runtime/state/thread-activity";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { SearchIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

export interface UsageLockedThreadChoice {
  readonly id: string;
  readonly title: string;
  readonly currentModelLabel?: string | null;
  readonly status?: SwitchCandidateStatus;
  readonly projectId?: string;
  readonly environmentId?: string;
  readonly environmentLabel?: string | null;
  readonly updatedAt?: string;
}

type StatusFilter = "all" | SwitchCandidateStatus;

const STATUS_LABEL: Record<SwitchCandidateStatus, string> = {
  paused: "Paused",
  working: "Working",
  idle: "Idle",
};

const STATUS_BADGE: Record<SwitchCandidateStatus, string> = {
  paused: "bg-amber-500/12 text-amber-800 ring-amber-500/25 dark:text-amber-400",
  working: "bg-emerald-500/12 text-emerald-800 ring-emerald-500/25 dark:text-emerald-400",
  idle: "bg-muted text-muted-foreground ring-border",
};

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** One line on what Switch does to the ticked chats, by state. */
export function describeBulkSwitchEffect(
  chosen: ReadonlyArray<Pick<UsageLockedThreadChoice, "status">>,
): string {
  const count = (status: SwitchCandidateStatus) =>
    chosen.filter((thread) => (thread.status ?? "paused") === status).length;
  const parts: string[] = [];
  const paused = count("paused");
  const working = count("working");
  const idle = count("idle");
  if (paused > 0)
    parts.push(`${plural(paused, "paused chat resumes", "paused chats resume")} one at a time`);
  if (working > 0)
    parts.push(`${plural(working, "working chat switches", "working chats switch")} now`);
  if (idle > 0)
    parts.push(`${plural(idle, "idle chat switches", "idle chats switch")} on its next message`);
  return parts.length === 0 ? "No other chats selected." : `${parts.join(", ")}.`;
}

/**
 * Asked before a switch when other chats could move with it: chats paused on a
 * usage limit, or every chat on the same provider and model class. Search, state
 * filters, select all, per-project groups and shift-click ranges make picking a
 * few out of many quick; paused chats start ticked, working and idle ones do not.
 */
export function SwitchUsageLockedThreadsDialog(props: {
  readonly open: boolean;
  readonly kind?: "usage-locked" | "similar-config";
  readonly targetModelName: string;
  /** What the listed chats share, such as "Claude · Opus 5.5". */
  readonly sourceLabel?: string | null;
  readonly threads: ReadonlyArray<UsageLockedThreadChoice>;
  /**
   * `"before-switch"` confirms switching this chat alongside the chosen others;
   * `"after-switch"` is shown when this chat already started on the new model.
   */
  readonly mode: "before-switch" | "after-switch";
  readonly onConfirm: (threadIds: ReadonlyArray<string>) => void;
  readonly onClose: () => void;
}) {
  const similar = props.kind === "similar-config";
  const projects = useProjects();
  const projectTitle = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const project of projects) {
      byKey.set(`${project.environmentId}:${project.id}`, project.title);
    }
    return (thread: UsageLockedThreadChoice) =>
      thread.projectId === undefined
        ? null
        : (byKey.get(`${thread.environmentId ?? ""}:${thread.projectId}`) ?? null);
  }, [projects]);

  const defaultSelected = useMemo(
    () =>
      props.threads
        .filter((thread) => !similar || (thread.status ?? "paused") === "paused")
        .map((thread) => thread.id),
    [props.threads, similar],
  );
  const [selection, setSelection] = useState<BulkSelection>(() => bulkSelection(defaultSelected));
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const shiftRef = useRef(false);

  // Start fresh each time the dialog opens; later list changes are pruned below.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (props.open && !wasOpenRef.current) {
      setSelection(bulkSelection(defaultSelected));
      setQuery("");
      setStatusFilter("all");
    }
    wasOpenRef.current = props.open;
  }, [defaultSelected, props.open]);

  const allIds = useMemo(() => props.threads.map((thread) => thread.id), [props.threads]);
  useEffect(() => {
    setSelection((current) => pruneBulkSelection(current, allIds));
  }, [allIds]);

  const statusCounts = useMemo(() => {
    const counts: Record<SwitchCandidateStatus, number> = { paused: 0, working: 0, idle: 0 };
    for (const thread of props.threads) counts[thread.status ?? "paused"] += 1;
    return counts;
  }, [props.threads]);
  const showStatus = similar && Object.values(statusCounts).filter((count) => count > 0).length > 1;

  const visible = useMemo(
    () =>
      props.threads.filter(
        (thread) =>
          (statusFilter === "all" || (thread.status ?? "paused") === statusFilter) &&
          matchesBulkQuery(query, [
            notificationDisplayText(thread.title),
            projectTitle(thread),
            thread.currentModelLabel,
            thread.environmentLabel,
          ]),
      ),
    [projectTitle, props.threads, query, statusFilter],
  );
  const visibleIds = useMemo(() => visible.map((thread) => thread.id), [visible]);

  const groups = useMemo(() => {
    const byProject = new Map<string, { label: string; threads: UsageLockedThreadChoice[] }>();
    for (const thread of visible) {
      const label = projectTitle(thread) ?? "Other chats";
      const key = `${thread.environmentId ?? ""}:${thread.projectId ?? ""}`;
      const group = byProject.get(key) ?? { label, threads: [] };
      group.threads.push(thread);
      byProject.set(key, group);
    }
    return [...byProject.entries()].map(([key, group]) => ({ key, ...group }));
  }, [projectTitle, visible]);
  const grouped = groups.length > 1;

  const chosen = props.threads.filter((thread) => selection.selected.has(thread.id));
  const visibleState = bulkSelectionState(selection, visibleIds);
  const primaryCount = props.mode === "before-switch" ? chosen.length + 1 : chosen.length;
  const primaryLabel =
    props.mode === "before-switch"
      ? chosen.length === 0
        ? "Switch this chat"
        : `Switch ${primaryCount} chats`
      : `Switch ${plural(primaryCount, "chat", "chats")}`;

  const onRowChecked = (id: string, checked: boolean) => {
    const ranged = shiftRef.current;
    shiftRef.current = false;
    setSelection((current) =>
      ranged
        ? toggleBulkRange(current, visibleIds, id, checked)
        : toggleBulkRow(current, id, checked),
    );
  };

  const title = similar ? "Switch similar chats too?" : "Switch other usage-locked chats too?";
  const description = similar
    ? `${plural(props.threads.length, "other chat uses", "other chats use")} ${
        props.sourceLabel ?? "the same provider and model"
      }. Ticked chats switch to ${props.targetModelName} with this one.`
    : `${plural(props.threads.length, "other chat is", "other chats are")} paused on a usage limit. Ticked chats switch to ${props.targetModelName} and resume one at a time, stopping if the provider refuses again.`;

  return (
    <Dialog open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-2">
          {props.threads.length > 5 ? (
            <div className="relative">
              <SearchIcon
                aria-hidden
                className="pointer-events-none absolute start-2.5 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                size="sm"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder="Filter by chat, project or model"
                aria-label="Filter chats"
                className="[&_input]:ps-8"
              />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <label className="flex min-h-8 cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={visibleState === "all"}
                indeterminate={visibleState === "some"}
                disabled={visibleIds.length === 0}
                onCheckedChange={() =>
                  setSelection((current) =>
                    setBulkRows(current, visibleIds, visibleState !== "all"),
                  )
                }
                aria-label={visibleState === "all" ? "Clear shown chats" : "Select shown chats"}
              />
              <span className="tabular-nums text-muted-foreground">
                {chosen.length} of {props.threads.length} selected
              </span>
            </label>
            {showStatus ? (
              <div
                className="ms-auto flex items-center gap-1 rounded-lg bg-muted/50 p-0.5"
                role="group"
                aria-label="Show chats by state"
              >
                {(["all", "paused", "working", "idle"] as const)
                  .filter((status) => status === "all" || statusCounts[status] > 0)
                  .map((status) => (
                    <button
                      key={status}
                      type="button"
                      aria-pressed={statusFilter === status}
                      onClick={() => setStatusFilter(status)}
                      className={cn(
                        "min-h-7 rounded-md px-2 text-xs tabular-nums text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        statusFilter === status
                          ? "bg-background text-foreground shadow-xs/5"
                          : "hover:text-foreground",
                      )}
                    >
                      {status === "all" ? "All" : STATUS_LABEL[status]}{" "}
                      {status === "all" ? props.threads.length : statusCounts[status]}
                    </button>
                  ))}
              </div>
            ) : null}
          </div>

          <div
            className="max-h-[min(22rem,50vh)] overflow-y-auto rounded-xl border border-border/70"
            // Read Shift where the gesture starts: a label forwards its click to the
            // checkbox as a synthetic click that carries no modifier keys.
            onPointerDownCapture={(event) => {
              shiftRef.current = event.shiftKey;
            }}
            onKeyDownCapture={(event) => {
              shiftRef.current = event.shiftKey;
            }}
          >
            {visible.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">No chats match.</p>
            ) : (
              groups.map((group) => {
                const ids = group.threads.map((thread) => thread.id);
                const state = bulkSelectionState(selection, ids);
                return (
                  <div key={group.key} role="group" aria-label={group.label}>
                    {grouped ? (
                      <label className="sticky top-0 z-10 flex min-h-8 cursor-pointer items-center gap-2 border-b border-border/60 bg-card/95 px-3 text-xs font-medium text-muted-foreground backdrop-blur">
                        <Checkbox
                          checked={state === "all"}
                          indeterminate={state === "some"}
                          onCheckedChange={() =>
                            setSelection((current) => setBulkRows(current, ids, state !== "all"))
                          }
                          aria-label={`Select all in ${group.label}`}
                        />
                        <span className="min-w-0 flex-1 truncate">{group.label}</span>
                        <span className="tabular-nums">{group.threads.length}</span>
                      </label>
                    ) : null}
                    <ul>
                      {group.threads.map((thread) => {
                        const status = thread.status ?? "paused";
                        const updated = thread.updatedAt
                          ? formatRelativeTimeLabel(thread.updatedAt)
                          : null;
                        return (
                          <li key={thread.id} className="border-b border-border/40 last:border-b-0">
                            <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-1.5 hover:bg-accent/40">
                              <Checkbox
                                checked={selection.selected.has(thread.id)}
                                onCheckedChange={(checked) => onRowChecked(thread.id, checked)}
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm text-foreground">
                                  {notificationDisplayText(thread.title)}
                                </span>
                                {thread.currentModelLabel || updated ? (
                                  <span className="block truncate text-xs text-muted-foreground">
                                    {[
                                      thread.currentModelLabel
                                        ? notificationDisplayText(thread.currentModelLabel)
                                        : null,
                                      updated,
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </span>
                                ) : null}
                              </span>
                              {similar ? (
                                <span
                                  className={cn(
                                    "shrink-0 rounded-full px-2 py-0.5 text-[11px] ring-1",
                                    STATUS_BADGE[status],
                                  )}
                                >
                                  {STATUS_LABEL[status]}
                                </span>
                              ) : null}
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })
            )}
          </div>
          {similar ? (
            <p className="text-xs text-muted-foreground">{describeBulkSwitchEffect(chosen)}</p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => (props.mode === "before-switch" ? props.onConfirm([]) : props.onClose())}
          >
            {props.mode === "before-switch" ? "Only this chat" : "Not now"}
          </Button>
          <Button
            type="button"
            disabled={props.mode === "after-switch" && chosen.length === 0}
            onClick={() => props.onConfirm(chosen.map((thread) => thread.id))}
          >
            {primaryLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
