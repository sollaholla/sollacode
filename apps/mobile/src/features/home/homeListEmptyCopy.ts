export interface HomeListEmptyCopy {
  readonly title: string;
  readonly detail: string;
}

export function deriveHomeV1ListEmptyCopy(input: {
  readonly hasResults: boolean;
  readonly hasSearchQuery: boolean;
  readonly isSearchPending: boolean;
  readonly searchQuery: string;
  readonly selectedProjectTitle: string | null;
  readonly selectedEnvironmentLabel: string | null;
}): HomeListEmptyCopy | null {
  if (input.hasResults) {
    return null;
  }
  if (input.hasSearchQuery && input.isSearchPending) {
    return null;
  }
  if (input.hasSearchQuery) {
    return {
      title: "No results",
      detail: `No threads matching "${input.searchQuery}".`,
    };
  }
  if (input.selectedProjectTitle !== null) {
    return {
      title: `No threads in ${input.selectedProjectTitle}`,
      detail: "Choose another project or create a new task.",
    };
  }
  if (input.selectedEnvironmentLabel) {
    return {
      title: `No threads in ${input.selectedEnvironmentLabel}`,
      detail: "Choose another environment or create a new task.",
    };
  }
  return {
    title: "No threads yet",
    detail: "Create a task to start a new coding session.",
  };
}

/**
 * Self-contained v2 empty copy: search outranks scope, and snoozed threads
 * outrank generic empty states so an all-snoozed inbox never reads as data loss.
 */
export function deriveHomeV2ListEmptyCopy(input: {
  readonly hasSearchQuery: boolean;
  readonly isSearchPending: boolean;
  readonly searchQuery: string;
  readonly snoozedCount: number;
  readonly scopedProjectTitle: string | null;
  readonly fallback: HomeListEmptyCopy | null;
}): HomeListEmptyCopy | null {
  if (input.hasSearchQuery && input.isSearchPending && input.snoozedCount === 0) {
    return null;
  }
  if (input.hasSearchQuery) {
    if (input.snoozedCount > 0) {
      // The snoozed threads already passed this search filter: "No results"
      // would claim nothing matched when matches are merely parked.
      return {
        title:
          input.snoozedCount === 1 ? "1 matching thread snoozed" : "All matching threads snoozed",
        detail: `Threads matching "${input.searchQuery}" are snoozed and return when their wake time passes.`,
      };
    }
    return {
      title: "No results",
      detail: `No threads matching "${input.searchQuery}".`,
    };
  }
  if (input.snoozedCount > 0) {
    return {
      title:
        input.snoozedCount === 1 ? "1 thread snoozed" : `${input.snoozedCount} threads snoozed`,
      detail: "Snoozed threads return when their wake time passes.",
    };
  }
  if (input.scopedProjectTitle !== null) {
    return {
      title: `No threads in ${input.scopedProjectTitle}`,
      detail: "Choose another project or create a new task.",
    };
  }
  return input.fallback;
}
