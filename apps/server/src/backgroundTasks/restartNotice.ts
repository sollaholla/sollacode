/** What a chat is told about the background tasks a restart left behind. */
import type { TaskProcessState } from "./taskProcessLinks.ts";

export type RestartedTask = TaskProcessState & {
  readonly taskId: string;
  /** What the provider called the task, when it said. */
  readonly label: string | null;
};

const MAX_LISTED = 12;
const MAX_IN_HEADING = 3;
const MAX_LABEL_LENGTH = 160;
const STATE_ORDER = { running: 0, unconfirmed: 1, ended: 2 } as const;

function nameOf(task: RestartedTask): string {
  const label = (task.label ?? "").replaceAll(/\s+/gu, " ").trim();
  if (label.length === 0) return "A background task";
  return label.length > MAX_LABEL_LENGTH ? `${label.slice(0, MAX_LABEL_LENGTH - 1)}…` : label;
}

function outcomeOf(task: RestartedTask): string {
  switch (task.state) {
    case "running":
      return `still running as process ${task.processId}`;
    case "ended":
      return "no longer running; its result was not captured";
    case "unconfirmed":
      return "can't be confirmed; it may or may not still be running";
  }
}

const listOf = (tasks: ReadonlyArray<RestartedTask>): string => {
  const lines = tasks
    .toSorted((left, right) => STATE_ORDER[left.state] - STATE_ORDER[right.state])
    .slice(0, MAX_LISTED)
    .map((task) => `- ${nameOf(task)}: ${outcomeOf(task)}.`);
  if (tasks.length > MAX_LISTED) lines.push(`- And ${tasks.length - MAX_LISTED} more.`);
  return lines.join("\n");
};

/** The heading and body of the message shown once in the chat. */
export function restartNoticeMessage(tasks: ReadonlyArray<RestartedTask>): {
  readonly summary: string;
  readonly detail: string;
} {
  const running = tasks.flatMap((task) =>
    task.state === "running" ? [`${nameOf(task)} (process ${task.processId})`] : [],
  );
  const named = running.slice(0, MAX_IN_HEADING);
  if (running.length > named.length) named.push(`${running.length - named.length} more`);
  return {
    summary:
      running.length === 0
        ? "Solla Code restarted while background tasks were open"
        : `Solla Code restarted. Still running: ${named.join(", ")}`,
    detail: listOf(tasks),
  };
}

/** The same, added once to the next message the agent gets. */
export function restartNoticePrompt(tasks: ReadonlyArray<RestartedTask>): string {
  const running = tasks.some((task) => task.state === "running");
  return [
    "[Solla Code] The app restarted after these background tasks were started:",
    listOf(tasks),
    running
      ? "You will not be notified when a task that is still running finishes. Check it by its process number, and don't start the same work again while it runs."
      : "You will not be notified about these tasks. Check their output before you rely on it or start the work again.",
  ].join("\n");
}
