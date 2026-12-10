// @vitest-environment happy-dom

import type { EnvironmentId, ProjectId, VibeBoardSummary } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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

  it("renders Idle for empty enabled and uninitialized boards, Running for active boards, and Paused for paused boards", async () => {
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
        id: "proj-paused" as ProjectId,
        title: "Delta Paused",
        workspaceRoot: "/Users/me/delta",
      },
    ];

    fixture.boards = [
      makeBoardSummary("proj-empty-enabled", { status: "running" }),
      makeBoardSummary("proj-active", {
        status: "running",
        counts: { queued: 1, working: 1, reviewing: 0, done: 0, needsYou: 0 },
        activeTitles: ["Fix status badge"],
      }),
      makeBoardSummary("proj-paused", { status: "paused" }),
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
      expect(cards).toHaveLength(4);

      const summary = cards.map((card) => ({
        title: card.querySelector(".font-semibold.text-foreground")?.textContent?.trim(),
        badge: card.querySelector('[data-testid="vibe-board-status-badge"]')?.textContent?.trim(),
      }));

      expect(summary).toEqual([
        { title: "Gamma Active", badge: "Running" },
        { title: "Beta Unopened", badge: "Idle" },
        { title: "Alpha Empty", badge: "Idle" },
        { title: "Delta Paused", badge: "Paused" },
      ]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
