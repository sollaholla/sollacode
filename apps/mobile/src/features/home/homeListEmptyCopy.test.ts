import { describe, expect, it } from "vite-plus/test";

import { deriveHomeV1ListEmptyCopy, deriveHomeV2ListEmptyCopy } from "./homeListEmptyCopy";

describe("deriveHomeV1ListEmptyCopy", () => {
  it("returns null while results exist or search is still pending", () => {
    expect(
      deriveHomeV1ListEmptyCopy({
        hasResults: true,
        hasSearchQuery: false,
        isSearchPending: false,
        searchQuery: "",
        selectedProjectTitle: null,
        selectedEnvironmentLabel: null,
      }),
    ).toBeNull();

    expect(
      deriveHomeV1ListEmptyCopy({
        hasResults: false,
        hasSearchQuery: true,
        isSearchPending: true,
        searchQuery: "refactor",
        selectedProjectTitle: "Acme",
        selectedEnvironmentLabel: "Studio Mac",
      }),
    ).toBeNull();
  });

  it("prioritizes search, then project scope, then environment scope, then generic fallback", () => {
    expect(
      deriveHomeV1ListEmptyCopy({
        hasResults: false,
        hasSearchQuery: true,
        isSearchPending: false,
        searchQuery: "auth",
        selectedProjectTitle: "Acme",
        selectedEnvironmentLabel: "Studio Mac",
      }),
    ).toEqual({
      title: "No results",
      detail: 'No threads matching "auth".',
    });

    expect(
      deriveHomeV1ListEmptyCopy({
        hasResults: false,
        hasSearchQuery: false,
        isSearchPending: false,
        searchQuery: "",
        selectedProjectTitle: "Acme",
        selectedEnvironmentLabel: "Studio Mac",
      }),
    ).toEqual({
      title: "No threads in Acme",
      detail: "Choose another project or create a new task.",
    });

    expect(
      deriveHomeV1ListEmptyCopy({
        hasResults: false,
        hasSearchQuery: false,
        isSearchPending: false,
        searchQuery: "",
        selectedProjectTitle: null,
        selectedEnvironmentLabel: "Studio Mac",
      }),
    ).toEqual({
      title: "No threads in Studio Mac",
      detail: "Choose another environment or create a new task.",
    });

    expect(
      deriveHomeV1ListEmptyCopy({
        hasResults: false,
        hasSearchQuery: false,
        isSearchPending: false,
        searchQuery: "",
        selectedProjectTitle: null,
        selectedEnvironmentLabel: null,
      }),
    ).toEqual({
      title: "No threads yet",
      detail: "Create a task to start a new coding session.",
    });
  });
});

describe("deriveHomeV2ListEmptyCopy", () => {
  it("reports snoozed search matches instead of claiming no results", () => {
    expect(
      deriveHomeV2ListEmptyCopy({
        hasSearchQuery: true,
        isSearchPending: true,
        searchQuery: "deploy",
        snoozedCount: 1,
        scopedProjectTitle: "Acme",
        fallback: null,
      }),
    ).toEqual({
      title: "1 matching thread snoozed",
      detail: 'Threads matching "deploy" are snoozed and return when their wake time passes.',
    });

    expect(
      deriveHomeV2ListEmptyCopy({
        hasSearchQuery: true,
        isSearchPending: false,
        searchQuery: "deploy",
        snoozedCount: 3,
        scopedProjectTitle: "Acme",
        fallback: null,
      }),
    ).toEqual({
      title: "All matching threads snoozed",
      detail: 'Threads matching "deploy" are snoozed and return when their wake time passes.',
    });
  });

  it("prioritizes snoozed count over project scope and falls back to v1 copy", () => {
    expect(
      deriveHomeV2ListEmptyCopy({
        hasSearchQuery: false,
        isSearchPending: false,
        searchQuery: "",
        snoozedCount: 2,
        scopedProjectTitle: "Acme",
        fallback: { title: "No threads yet", detail: "Create a task." },
      }),
    ).toEqual({
      title: "2 threads snoozed",
      detail: "Snoozed threads return when their wake time passes.",
    });

    expect(
      deriveHomeV2ListEmptyCopy({
        hasSearchQuery: false,
        isSearchPending: false,
        searchQuery: "",
        snoozedCount: 0,
        scopedProjectTitle: "Acme",
        fallback: null,
      }),
    ).toEqual({
      title: "No threads in Acme",
      detail: "Choose another project or create a new task.",
    });

    const fallback = { title: "No threads in Studio Mac", detail: "Choose another environment." };
    expect(
      deriveHomeV2ListEmptyCopy({
        hasSearchQuery: false,
        isSearchPending: false,
        searchQuery: "",
        snoozedCount: 0,
        scopedProjectTitle: null,
        fallback,
      }),
    ).toBe(fallback);
  });
});
