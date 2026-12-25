/**
 * Works out which operating-system process belongs to which background task.
 *
 * No provider says which process runs a task, so it is worked out from the
 * chat's provider process: a task the provider runs inside itself (a subagent)
 * is that process, and a command is the process started below it when the task
 * was announced. What doesn't match clearly stays unlinked, and is reported
 * after a restart as "can't be confirmed" rather than guessed at.
 */
import {
  isSameProcess,
  type ProcessIdentity,
  type ProcessTableRow,
} from "../process/processTable.ts";

/** A process group for one task: its first process, then what that one started. */
export type TaskProcessGroup = ReadonlyArray<ProcessIdentity>;

export interface LinkableTask {
  readonly taskType: string | null;
  readonly startedAtMs: number;
  /**
   * Usually one group. Several when commands started together and can't be told
   * apart: together these are the processes of just as many tasks.
   */
  readonly groups: ReadonlyArray<TaskProcessGroup>;
}

export type TaskProcessState =
  | { readonly state: "running"; readonly processId: number }
  | { readonly state: "ended" }
  | { readonly state: "unconfirmed" };

const MAX_GROUP_SIZE = 16;
/** How long before its announcement a command may have started, and how long after. */
const STARTED_BEFORE_MS = 10_000;
const STARTED_AFTER_MS = 2_000;
/** What a provider starts with itself (its helpers, Solla's own watcher) is no task of its agent. */
const PROVIDER_STARTUP_MS = 2_000;
/** How far a noted spawn time may be from the time the system gives the process. */
const ROOT_START_TOLERANCE_MS = 10_000;

/** A subagent has no process of its own: once linked to the provider's, nothing about it changes. */
export const runsInsideProvider = (taskType: string | null) =>
  taskType !== null && /agent/iu.test(taskType);

const identityOf = ({ pid, startedAtMs }: ProcessTableRow): ProcessIdentity => ({
  pid,
  startedAtMs,
});

function processTree(rows: ReadonlyArray<ProcessTableRow>) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const byParent = new Map<number, ProcessTableRow[]>();
  for (const row of rows) {
    const parent = byPid.get(row.parentPid);
    // Windows keeps the number of a parent that has exited, and may since have
    // given it to a newer, unrelated process.
    if (!parent || parent.pid === row.pid || parent.startedAtMs > row.startedAtMs + 2_000) continue;
    const siblings = byParent.get(parent.pid);
    if (siblings) siblings.push(row);
    else byParent.set(parent.pid, [row]);
  }
  const live = (process: ProcessIdentity) => {
    const row = byPid.get(process.pid);
    return row !== undefined && isSameProcess(row, process) ? row : undefined;
  };
  /** `starts` and everything below them, nearest first. `stopAt` rows are kept but not entered. */
  const below = (
    starts: ReadonlyArray<ProcessTableRow>,
    stopAt?: (row: ProcessTableRow) => boolean,
  ) => {
    const seen = new Map(starts.map((row) => [row.pid, row]));
    for (const row of seen.values()) {
      if (stopAt?.(row)) continue;
      for (const child of byParent.get(row.pid) ?? []) {
        if (!seen.has(child.pid)) seen.set(child.pid, child);
      }
    }
    return [...seen.values()];
  };
  return { byPid, live, below };
}

/** Adds what a linked task has started since, and drops groups another task turned out to own. */
function refreshGroups(
  groups: ReadonlyArray<TaskProcessGroup>,
  tree: ReturnType<typeof processTree>,
): ReadonlyArray<TaskProcessGroup> {
  const refreshed = groups.flatMap((group) => {
    const live = group.flatMap((process) => tree.live(process) ?? []);
    return live.length === 0 ? [] : [tree.below(live).slice(0, MAX_GROUP_SIZE).map(identityOf)];
  });
  // All gone: the task has most likely just finished, and its last known
  // processes are what shows that after a restart.
  return refreshed.length === 0 ? groups : refreshed;
}

/** The new groups of one chat's open tasks, in the same order, from one reading of the process list. */
export function linkTaskProcesses(input: {
  readonly rows: ReadonlyArray<ProcessTableRow>;
  readonly roots: ReadonlyArray<ProcessIdentity>;
  readonly tasks: ReadonlyArray<LinkableTask>;
}): ReadonlyArray<ReadonlyArray<TaskProcessGroup>> {
  const tree = processTree(input.rows);
  const roots = input.roots.flatMap((root) => {
    const row = tree.byPid.get(root.pid);
    return row && Math.abs(row.startedAtMs - root.startedAtMs) <= ROOT_START_TOLERANCE_MS
      ? [row]
      : [];
  });
  const groups = input.tasks.map((task) => refreshGroups(task.groups, tree));
  if (roots.length === 0) return groups;

  const startup = new Set(
    roots.flatMap((root) =>
      tree
        .below([root])
        .filter((row) => row.startedAtMs <= root.startedAtMs + PROVIDER_STARTUP_MS)
        .map((row) => row.pid),
    ),
  );
  const claimed = new Set(
    groups.flatMap((taskGroups) => taskGroups.flat().map((process) => process.pid)),
  );
  const candidates = new Map<number, ReadonlyArray<ProcessTableRow>>();
  for (const [index, task] of input.tasks.entries()) {
    if (groups[index]!.length > 0) continue;
    if (runsInsideProvider(task.taskType)) {
      const root = roots.find((row) => row.startedAtMs <= task.startedAtMs + STARTED_AFTER_MS);
      if (root) groups[index] = [[identityOf(root)]];
      continue;
    }
    const startedWithTask = (row: ProcessTableRow) =>
      !startup.has(row.pid) &&
      row.startedAtMs >= task.startedAtMs - STARTED_BEFORE_MS &&
      row.startedAtMs <= task.startedAtMs + STARTED_AFTER_MS;
    const found = tree
      .below(roots, startedWithTask)
      .filter((row) => startedWithTask(row) && !claimed.has(row.pid));
    if (found.length > 0) candidates.set(index, found);
  }
  for (const [index, found] of candidates) {
    const pids = new Set(found.map((row) => row.pid));
    const sharing = [...candidates.values()].filter((other) =>
      other.some((row) => pids.has(row.pid)),
    );
    // More processes than tasks: some belong to something else. A later
    // reading usually settles it, once short-lived commands are gone.
    if (found.length > sharing.length) continue;
    groups[index] = found.map((row) => tree.below([row]).slice(0, MAX_GROUP_SIZE).map(identityOf));
  }
  return groups;
}

/** Whether a task's processes are still the ones it was linked to. */
export function taskProcessState(
  groups: ReadonlyArray<TaskProcessGroup>,
  rows: ReadonlyArray<ProcessTableRow>,
): TaskProcessState {
  if (groups.length === 0) return { state: "unconfirmed" };
  const { live } = processTree(rows);
  const survivors = groups.flatMap((group) => group.find((process) => live(process)) ?? []);
  if (survivors.length === 0) return { state: "ended" };
  return survivors.length === groups.length
    ? { state: "running", processId: survivors[0]!.pid }
    : { state: "unconfirmed" };
}
