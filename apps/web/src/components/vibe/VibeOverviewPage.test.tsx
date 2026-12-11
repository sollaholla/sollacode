// @vitest-environment happy-dom

import type { EnvironmentId, ProjectId, VibeBoardSummary } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it as defineTest, vi } from "vite-plus/test";
import {
  expectSafeScrollport,
  inBrowser,
  simulateBottomSafeArea,
} from "../../../test/browserGeometry";

const fixture = vi.hoisted(() => ({
  configsAtom: { _tag: "configs" },
  overviewAtom: { _tag: "overview" },
  overviewResult: null as unknown,
  navigate: vi.fn(),
  configs: new Map<
    string,
    { readonly vibeBoards?: boolean; readonly environment: { readonly label: string } }
  >(),
  projects: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  }>,
  boards: [] as Array<VibeBoardSummary>,
  projectOverviews: [] as Array<{
    readonly project: { readonly environmentId: EnvironmentId; readonly id: ProjectId };
    readonly statistics?: {
      readonly tokens: {
        readonly daily: ReadonlyArray<{ readonly day: string; readonly tokens: number }>;
      };
    };
  }>,
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => {
    if (atom === fixture.configsAtom) return fixture.configs;
    return fixture.overviewResult;
  },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => fixture.navigate,
}));

vi.mock("../../state/entities", () => ({
  useProjects: () => fixture.projects,
}));

vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: fixture.configsAtom,
}));

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    overview: () => fixture.overviewAtom,
  },
}));

vi.mock("../../lib/projectStatisticsState", () => ({
  useProjectOverviews: () => ({
    overviews: fixture.projectOverviews,
    environments: [{ result: { generatedAt: "2026-12-10T12:00:00.000Z" } }],
    refresh: vi.fn(),
  }),
}));

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: () => null,
}));

import { SidebarProvider } from "../ui/sidebar";
import { VibeOverviewPage } from "./VibeOverviewPage";

function makeBoardSummary(
  projectId: string,
  overrides: Partial<VibeBoardSummary> = {},
): VibeBoardSummary {
  return {
    projectId: projectId as ProjectId,
    status: "running",
    maxConcurrentAgents: 2,
    targetGrade: "A",
    counts: {
      queued: 0,
      working: 0,
      reviewing: 0,
      done: 0,
      needsYou: 0,
    },
    reviewsPassed: 0,
    reviewsFailed: 0,
    activeTitles: [],
    updatedAt: "2026-12-10T12:00:00.000Z",
    ...overrides,
  };
}

describe("VibeOverviewPage", () => {
  const it = defineTest.skipIf(inBrowser);
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.navigate.mockReset();
    fixture.configs = new Map([
      ["env-1", { vibeBoards: true, environment: { label: "Studio Mac" } }],
    ]);
    fixture.projects = [];
    fixture.boards = [];
    fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });
    fixture.projectOverviews = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("bounds long project and environment labels and opens the same scoped board", async () => {
    const environmentId = "env-1" as EnvironmentId;
    const projectId = "proj-long-name" as ProjectId;
    const title = "LongProjectIdentifier".repeat(8);
    const environmentLabel = "LongEnvironmentIdentifier".repeat(6);
    fixture.configs = new Map([
      [environmentId, { vibeBoards: true, environment: { label: environmentLabel } }],
      ["env-2", { vibeBoards: true, environment: { label: "Second studio" } }],
    ]);
    fixture.projects = [{ environmentId, id: projectId, title, workspaceRoot: "/Users/me/acme" }];
    fixture.overviewResult = AsyncResult.success({ boards: [makeBoardSummary(projectId)] });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      const titleElement = container.querySelector('[data-testid="vibe-overview-project-title"]')!;
      expect(titleElement.textContent).toBe(title);
      expect(titleElement.classList.contains("wrap-anywhere")).toBe(true);
      const card = titleElement.closest("button")!;
      expect(card.textContent).toContain(environmentLabel);
      expect(card.querySelector("button, [tabindex]")).toBeNull();
      await act(async () => card.click());
      expect(fixture.navigate).toHaveBeenCalledWith({
        to: "/vibe/$environmentId/$projectId",
        params: { environmentId, projectId },
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("reserves the mobile bottom safe area outside the overview scrollport", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );

      const content = container.querySelector("h1")?.closest(".max-w-6xl");
      const scrollport = content?.closest(".overflow-y-auto");
      expect(scrollport?.parentElement?.classList.contains("max-md:pb-safe")).toBe(true);
      expect(content?.classList.contains("py-4")).toBe(true);
      expect(content?.classList.contains("sm:py-6")).toBe(true);
      const sidebarToggle = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle sidebar"]',
      );
      expect(sidebarToggle?.classList.contains("size-11")).toBe(false);
      const refreshButton = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.includes("Refresh stats"));
      expect(refreshButton?.className).not.toMatch(
        /\b(min-h-11|h-11|max-md:min-h-11|pointer-coarse:min-h-11)\b/,
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)("browser geometry clips project links during scrolling", async () => {
    fixture.projects = Array.from({ length: 24 }, (_, index) => ({
      environmentId: "env-1" as EnvironmentId,
      id: `proj-${index}` as ProjectId,
      title: `Sample project ${index.toString().padStart(2, "0")}`,
      workspaceRoot: `/Users/me/example-${index}`,
    }));
    const { page } = await import("vite-plus/test/browser");
    await page.viewport(430, 932);
    const restore = await simulateBottomSafeArea();
    const container = document.createElement("div");
    container.style.height = "100dvh";
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SidebarProvider className="h-full">
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      const target = Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent.includes("Sample project 12"),
      );
      const scrollport = target?.closest<HTMLElement>(".overflow-y-auto");
      if (!target || !scrollport) throw new Error("Missing overview scroll fixture");
      expectSafeScrollport(scrollport, target);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      restore();
    }
  });

  it("renders a loading state instead of Idle before the environment overview hydrates", async () => {
    fixture.projects = [
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-hydrating" as ProjectId,
        title: "Acme Hydrating",
        workspaceRoot: "/Users/me/acme",
      },
    ];
    fixture.overviewResult = AsyncResult.initial();

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );

      expect(container.querySelector('[data-testid="vibe-board-status-badge"]')).toBeNull();
      const loadingBadge = container.querySelector('[data-testid="vibe-board-status-loading"]');
      expect(loadingBadge?.textContent?.trim()).toBe("Loading");
      expect(loadingBadge?.getAttribute("aria-busy")).toBe("true");
      expect(loadingBadge?.getAttribute("aria-label")).toBe("Loading board status");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders Idle, Running (including reviewing/merging), Paused, and Pausing (draining) states with accessible labels and correct ranking", async () => {
    fixture.projects = [
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-empty-enabled" as ProjectId,
        title: "Alpha Empty",
        workspaceRoot: "/Users/me/alpha",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-uninitialized" as ProjectId,
        title: "Beta Unopened",
        workspaceRoot: "/Users/me/beta",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-active" as ProjectId,
        title: "Gamma Active",
        workspaceRoot: "/Users/me/gamma",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-reviewing" as ProjectId,
        title: "Epsilon Reviewing",
        workspaceRoot: "/Users/me/epsilon",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-paused" as ProjectId,
        title: "Delta Paused",
        workspaceRoot: "/Users/me/delta",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-draining" as ProjectId,
        title: "Zeta Draining",
        workspaceRoot: "/Users/me/zeta",
      },
    ];

    fixture.boards = [
      makeBoardSummary("proj-empty-enabled", { status: "running" }),
      makeBoardSummary("proj-active", {
        status: "running",
        counts: { queued: 1, working: 2, reviewing: 0, done: 0, needsYou: 0 },
        activeTitles: ["Fix status badge"],
      }),
      makeBoardSummary("proj-reviewing", {
        status: "running",
        // Server folds merging into counts.reviewing
        counts: { queued: 0, working: 0, reviewing: 1, done: 0, needsYou: 0 },
        activeTitles: ["Merge release"],
      }),
      makeBoardSummary("proj-paused", { status: "paused" }),
      makeBoardSummary("proj-draining", {
        status: "paused",
        counts: { queued: 1, working: 1, reviewing: 0, done: 0, needsYou: 0 },
        activeTitles: ["Finishing active work"],
      }),
    ];
    fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });

    // Give the unopened project 30d token activity so we also verify empty enabled boards don't outrank it.
    fixture.projectOverviews = [
      {
        project: {
          environmentId: "env-1" as EnvironmentId,
          id: "proj-uninitialized" as ProjectId,
        },
        statistics: {
          tokens: {
            daily: [{ day: "2026-12-10", tokens: 25_000 }],
          },
        },
      },
    ];

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );

      const cards = [...container.querySelectorAll("button")].filter((btn) =>
        btn.querySelector('[data-testid="vibe-board-status-badge"]'),
      );
      expect(cards).toHaveLength(6);

      const summary = cards.map((card) => {
        const badge = card.querySelector('[data-testid="vibe-board-status-badge"]');
        const icon = badge?.querySelector("svg");
        return {
          title: card.querySelector('[data-testid="vibe-overview-project-title"]')?.textContent,
          badge: badge?.textContent?.trim(),
          ariaLabel: badge?.getAttribute("aria-label"),
          hasNativeTitle: badge?.hasAttribute("title"),
          iconAriaHidden: icon?.getAttribute("aria-hidden"),
        };
      });

      expect(summary).toEqual([
        {
          title: "Gamma Active",
          badge: "Running",
          ariaLabel: "2 active agents running",
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Zeta Draining",
          badge: "Pausing",
          ariaLabel: "Board is paused — 1 active agent finishing",
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Epsilon Reviewing",
          badge: "Running",
          ariaLabel: "1 active agent running",
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Beta Unopened",
          badge: "Idle",
          ariaLabel: "Board is enabled and idle — no active agents",
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Alpha Empty",
          badge: "Idle",
          ariaLabel: "Board is enabled and idle — no active agents",
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Delta Paused",
          badge: "Paused",
          ariaLabel: "Board is paused — queued items will not start automatically",
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
      ]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
