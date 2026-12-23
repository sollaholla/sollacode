import type { ProjectId, VibeBoardSummary } from "@t3tools/contracts";

export interface VibeBackgroundLimitPressure {
  /** Agents the running boards may use at once, together. */
  readonly agents: number;
  /** Automatic turns one provider runs at once on that computer. */
  readonly limit: number;
  /** The boards behind the number, largest first. */
  readonly boards: ReadonlyArray<{ readonly title: string; readonly agents: number }>;
}

/**
 * The boards of one computer that can together fill a provider's automatic
 * turns, which leaves no room for scheduled tasks; null while they cannot.
 *
 * Paused boards start nothing new, and a board whose project is gone (missing
 * from `projectTitles`) runs nothing, so neither counts. A snoozed board does:
 * snoozing only hides it from the dashboard.
 */
export function vibeBackgroundLimitPressure(input: {
  readonly boards: ReadonlyArray<
    Pick<VibeBoardSummary, "projectId" | "status" | "maxConcurrentAgents">
  >;
  readonly projectTitles: ReadonlyMap<ProjectId, string>;
  readonly limit: number;
}): VibeBackgroundLimitPressure | null {
  const boards = input.boards
    .flatMap((board) => {
      const title = input.projectTitles.get(board.projectId);
      return title === undefined || board.status !== "running" || board.maxConcurrentAgents < 1
        ? []
        : [{ title, agents: board.maxConcurrentAgents }];
    })
    .toSorted((a, b) => b.agents - a.agents || a.title.localeCompare(b.title));
  const agents = boards.reduce((sum, board) => sum + board.agents, 0);
  return boards.length > 0 && agents >= input.limit ? { agents, limit: input.limit, boards } : null;
}
