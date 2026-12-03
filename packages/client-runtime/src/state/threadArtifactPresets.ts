export type ThreadArtifactPresetIcon =
  | "activity"
  | "kanban"
  | "calendar"
  | "chart"
  | "diagram"
  | "table";

export interface ThreadArtifactPreset {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly description: string;
  readonly icon: ThreadArtifactPresetIcon;
}

/**
 * Built-in starter presets for the New Artifact modal. Selecting one populates
 * the description and title so the user can either submit right away or tweak
 * the prompt before creating the artifact.
 */
export const THREAD_ARTIFACT_PRESETS: ReadonlyArray<ThreadArtifactPreset> = [
  {
    id: "live-progress",
    label: "Live Progress",
    title: "Live Progress",
    description:
      "A live progress tracker for the current work in this chat, showing overall completion, active step, completed milestones, blockers, and recent updates. Keep it updated as work progresses.",
    icon: "activity",
  },
  {
    id: "kanban-board",
    label: "Kanban Board",
    title: "Kanban Board",
    description:
      "An interactive Kanban to-do board organizing the tasks from this chat into To Do, In Progress, and Done columns with priority tags, notes, and interactive status updates.",
    icon: "kanban",
  },
  {
    id: "calendar",
    label: "Calendar",
    title: "Calendar",
    description:
      "An interactive calendar view showing key dates, deadlines, milestones, and scheduled items from this chat, with month and agenda views plus item details.",
    icon: "calendar",
  },
  {
    id: "metrics-dashboard",
    label: "Metrics Dashboard",
    title: "Metrics Dashboard",
    description:
      "An interactive dashboard visualizing the key numbers, benchmarks, comparisons, and trends from this chat with summary KPIs, charts, and filters.",
    icon: "chart",
  },
  {
    id: "architecture-diagram",
    label: "Architecture Diagram",
    title: "Architecture Diagram",
    description:
      "An interactive diagram mapping the components, data flow, and dependencies discussed in this chat, with clickable nodes showing details.",
    icon: "diagram",
  },
  {
    id: "comparison-matrix",
    label: "Comparison Matrix",
    title: "Comparison Matrix",
    description:
      "A side-by-side comparison table evaluating the options, trade-offs, pros and cons, and recommendation discussed in this chat, with sorting and filtering.",
    icon: "table",
  },
];

/**
 * Returns the preset matching the current form fields, if the user has not
 * diverged from it.
 */
export function matchThreadArtifactPreset(input: {
  readonly description: string;
  readonly title: string;
}): ThreadArtifactPreset | null {
  const description = input.description.trim();
  const title = input.title.trim();
  if (description.length === 0) return null;
  return (
    THREAD_ARTIFACT_PRESETS.find(
      (preset) => preset.description === description && (title === "" || title === preset.title),
    ) ?? null
  );
}
