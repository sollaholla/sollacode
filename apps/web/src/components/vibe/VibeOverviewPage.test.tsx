// @vitest-environment happy-dom

import type {
  EnvironmentId,
  HostVitals,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VibeBoardSummary,
  VibeReleaseId,
  VibeItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it as defineTest, vi } from "vite-plus/test";
import {
  centerOf,
  createPointer,
  expectSafeScrollport,
  expectSeparateTargets,
  inBrowser,
  type Point,
  settle,
  simulateBottomSafeArea,
} from "../../../test/browserGeometry";

const fixture = vi.hoisted(() => ({
  configsAtom: { _tag: "configs" },
  overviewAtom: { _tag: "overview" },
  overviewResult: null as unknown,
  /** Bumped by `publishFixture` so mocked atom reads re-render like a real atom update. */
  version: 0,
  listeners: new Set<() => void>(),
  refreshOverview: vi.fn(),
  connection: { phase: "connected" } as {
    readonly phase: "connected" | "connecting" | "reconnecting" | "offline" | "error";
    readonly lostConnectionAt?: number;
  },
  retryNow: vi.fn(async (_environmentId?: unknown) => ({ _tag: "Success" })),
  navigate: vi.fn(),
  routerNavigate: vi.fn(),
  updateProject: vi.fn(async (_command: unknown): Promise<unknown> => AsyncResult.success({})),
  deleteProject: vi.fn(async (_command: unknown): Promise<unknown> => AsyncResult.success({})),
  otherCommand: vi.fn(async (): Promise<unknown> => AsyncResult.success(undefined)),
  updateBoard: vi.fn(async (_command: unknown): Promise<unknown> => AsyncResult.success({})),
  toasts: [] as Array<{
    readonly type?: string;
    readonly title?: string;
    readonly actionProps?: { readonly onClick?: () => void };
  }>,
  refresh: vi.fn(),
  isLoading: false,
  error: null as string | null,
  isElectron: false,
  activeEnvironmentId: null as EnvironmentId | null,
  primaryEnvironmentId: "env-1" as EnvironmentId | null,
  hostVitalsByEnv: new Map<string, HostVitals | null>(),
  hostVitalsQueries: [] as Array<string>,
  startStorageCleanup: vi.fn(async () =>
    AsyncResult.success({ projectId: "cleanup-proj", threadId: "cleanup-thread" }),
  ),
  askChatsToCleanStorage: vi.fn(async () =>
    AsyncResult.success({ requested: 1, skipped: 0, failed: 0 }),
  ),
  threads: [] as Array<{
    id: string;
    archivedAt: null;
    modelSelection: { instanceId: string };
    session?: { status: string; providerInstanceId: string };
  }>,
  configs: new Map<
    string,
    {
      providers?: { instanceId: string; driver: string }[];
      readonly vibeBoards?: boolean;
      readonly vibeBoardSnooze?: boolean;
      readonly environment: { readonly label: string };
    }
  >(),
  projects: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly repositoryIdentity?: { readonly canonicalKey: string };
    defaultModelSelection?: { instanceId: string };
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

const useFixtureVersion = vi.hoisted(() => {
  let useSyncExternalStore: typeof import("react").useSyncExternalStore | null = null;
  const subscribe = (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  };
  return Object.assign(() => useSyncExternalStore!(subscribe, () => fixture.version), {
    bind: (hook: typeof import("react").useSyncExternalStore) => {
      useSyncExternalStore = hook;
    },
  });
});

/** Tells every mocked atom and environment read that the fixture changed. */
function publishFixture() {
  fixture.version += 1;
  for (const listener of fixture.listeners) listener();
}

vi.mock("@effect/atom-react", async (importOriginal) => {
  useFixtureVersion.bind((await import("react")).useSyncExternalStore);
  return {
    ...(await importOriginal<typeof import("@effect/atom-react")>()),
    useAtomValue: (atom: unknown) => {
      useFixtureVersion();
      if (atom === fixture.configsAtom) return fixture.configs;
      return fixture.overviewResult;
    },
    useAtomRefresh: () => fixture.refreshOverview,
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => fixture.navigate,
  useRouter: () => ({ navigate: fixture.routerNavigate }),
  useParams: ({ select }: { readonly select: (params: object) => unknown }) => select({}),
}));

vi.mock("../../state/entities", () => ({
  useActiveEnvironmentId: () => fixture.activeEnvironmentId,
  useProject: () => null,
  useProjects: () => {
    useFixtureVersion();
    return fixture.projects;
  },
  useListedProjects: () => {
    useFixtureVersion();
    return fixture.projects;
  },
  useThreadShellsForProjectRefs: () => {
    useFixtureVersion();
    return fixture.threads;
  },
  useThreadShell: () => null,
  useThreadShells: () => [],
}));

vi.mock("../../state/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/projects")>()),
  projectEnvironment: {
    update: { _tag: "updateProject" },
    delete: { _tag: "deleteProject" },
    removeWithFolder: { _tag: "removeWithFolder" },
    checkFolderRemoval: { _tag: "checkFolderRemoval" },
  },
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironmentsWhen: (enabled: boolean) => {
    useFixtureVersion();
    return enabled
      ? [...fixture.configs].map(([environmentId, config]) => ({
          environmentId,
          label: config.environment.label,
        }))
      : [];
  },
  usePrimaryEnvironmentId: () => fixture.primaryEnvironmentId,
  useEnvironment: (id: EnvironmentId | null) => {
    useFixtureVersion();
    if (!id) return null;
    const config = fixture.configs.get(id);
    if (!config) return null;
    return {
      environmentId: id,
      label: config.environment.label,
      connection: fixture.connection,
      serverConfig: { storageCleanupThreads: true, storageCleanupAskChats: true },
    };
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (
    atom: { readonly _tag?: string; readonly environmentId?: string } | null,
  ) => {
    if (atom?._tag === "hostVitals" && atom.environmentId) {
      fixture.hostVitalsQueries.push(atom.environmentId);
      return {
        data: fixture.hostVitalsByEnv.get(atom.environmentId) ?? null,
        error: null,
        isPending: false,
        refresh: vi.fn(),
      };
    }
    return { data: null, error: null, isPending: false, refresh: vi.fn() };
  },
}));

vi.mock("../../state/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/server")>()),
  environmentServerConfigsAtom: fixture.configsAtom,
  serverEnvironment: {
    hostVitals: (target: { readonly environmentId: string }) => ({
      _tag: "hostVitals",
      environmentId: target.environmentId,
    }),
    startStorageCleanup: { _tag: "startStorageCleanup" },
    askChatsToCleanStorage: { _tag: "askChatsToCleanStorage" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly _tag?: string }) => {
    if (cmd?._tag === "startStorageCleanup") return fixture.startStorageCleanup;
    if (cmd?._tag === "askChatsToCleanStorage") return fixture.askChatsToCleanStorage;
    if (cmd?._tag === "retryNow") return fixture.retryNow;
    if (cmd?._tag === "updateBoard") return fixture.updateBoard;
    if (cmd?._tag === "updateProject") return fixture.updateProject;
    if (cmd?._tag === "deleteProject") return fixture.deleteProject;
    // One stable function, as the real hook returns: effects depend on it.
    return fixture.otherCommand;
  },
}));

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    overview: () => fixture.overviewAtom,
    updateBoard: { _tag: "updateBoard" },
  },
}));

vi.mock("../ui/toast", () => ({
  stackedThreadToast: (options: unknown) => options,
  toastManager: {
    add: (toast: (typeof fixture.toasts)[number]) => fixture.toasts.push(toast),
  },
}));

vi.mock("../../env", () => ({
  get isElectron() {
    return fixture.isElectron;
  },
}));

vi.mock("../../lib/projectStatisticsState", () => ({
  useProjectOverviews: () => ({
    overviews: fixture.projectOverviews,
    environments: [{ result: { generatedAt: "2026-12-10T12:00:00.000Z" } }],
    isLoading: fixture.isLoading,
    error: fixture.error,
    refresh: fixture.refresh,
  }),
}));

vi.mock("../../connection/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../connection/catalog")>();
  return {
    ...actual,
    environmentCatalog: { ...actual.environmentCatalog, retryNow: { _tag: "retryNow" } },
  };
});

vi.mock("../../clientPersistenceStorage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../clientPersistenceStorage")>()),
  readBrowserClientSettings: () => null,
  writeBrowserClientSettings: () => {},
}));

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: () => null,
}));

import {
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
} from "../../workspaceTitlebar";
import {
  __resetClientSettingsPersistenceForTests,
  getClientSettings,
} from "../../hooks/useSettings";
import { useVibeNavigationStore } from "../../vibeStore";
import { SidebarProvider } from "../ui/sidebar";
import { TooltipProvider } from "../ui/tooltip";
import {
  getVibeOverviewHeaderClassName,
  orderVibeOverviewEnvironments,
  VibeOverviewPage,
} from "./VibeOverviewPage";

// happy-dom has no Element.getAnimations, and the dialog's ScrollArea calls it.
if (typeof Element.prototype.getAnimations !== "function") {
  Element.prototype.getAnimations = () => [];
}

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
    fixture.refresh.mockReset();
    fixture.refreshOverview.mockReset();
    fixture.retryNow.mockClear();
    fixture.connection = { phase: "connected" };
    fixture.isLoading = false;
    fixture.error = null;
    fixture.isElectron = false;
    fixture.activeEnvironmentId = null;
    fixture.primaryEnvironmentId = "env-1" as EnvironmentId;
    fixture.hostVitalsByEnv = new Map();
    fixture.hostVitalsQueries = [];
    fixture.startStorageCleanup.mockClear();
    fixture.askChatsToCleanStorage.mockClear();
    useVibeNavigationStore.setState({
      lastBoard: null,
      returnPath: null,
      snoozedShelfExpanded: false,
    });
    fixture.updateBoard.mockReset();
    fixture.updateBoard.mockResolvedValue(AsyncResult.success({}));
    fixture.toasts = [];
    fixture.configs = new Map([
      ["env-1", { vibeBoards: true, environment: { label: "Studio Mac" } }],
    ]);
    fixture.threads = [];
    fixture.projects = [];
    fixture.boards = [];
    fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });
    fixture.projectOverviews = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("warns when a computer's Vibe scheduler is stuck, naming the computer when several show", async () => {
    const stall = {
      since: "2026-12-10T08:03:25.000Z",
      phase: "item" as const,
      itemId: "item-stuck" as VibeItemId,
      itemStatus: "working" as const,
    };
    fixture.overviewResult = AsyncResult.success({ boards: [], schedulerStall: stall });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const renderPage = () =>
      act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
    try {
      await renderPage();
      const single = container.querySelectorAll('[data-testid="vibe-scheduler-stall-banner"]');
      expect(single).toHaveLength(1);
      expect(single[0]?.getAttribute("role")).toBe("alert");
      expect(single[0]?.textContent).toContain("has been stuck since");
      expect(single[0]?.textContent).toContain(": an item");
      expect(single[0]?.textContent).toContain("No board on this computer");

      fixture.configs = new Map([
        ["env-1", { vibeBoards: true, environment: { label: "Studio Mac" } }],
        ["env-2", { vibeBoards: true, environment: { label: "Build Box" } }],
      ]);
      await renderPage();
      const banners = [
        ...container.querySelectorAll('[data-testid="vibe-scheduler-stall-banner"]'),
      ].map((banner) => banner.textContent ?? "");
      expect(banners).toHaveLength(2);
      expect(banners[0]).toContain("Vibe on Studio Mac has been stuck");
      expect(banners[1]).toContain("Vibe on Build Box has been stuck");
      expect(banners[1]).toContain("No board on that computer");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it.each([
    { queued: 2, scheduled: 0, expectedReady: 2 },
    { queued: 1, scheduled: 1, expectedReady: 0 },
    { queued: 3, scheduled: 1, expectedReady: 2 },
    { queued: 14, scheduled: 12, expectedReady: 2 },
    { queued: 1, scheduled: 3, expectedReady: 0 },
  ])(
    "separates $scheduled scheduled items from $queued queued without double counting (ready=$expectedReady)",
    async ({ queued, scheduled, expectedReady }) => {
      const environmentId = "env-1" as EnvironmentId;
      const projectId = "proj-scheduled" as ProjectId;
      fixture.projects = [
        { environmentId, id: projectId, title: "Studio", workspaceRoot: "/studio" },
      ];
      const board = makeBoardSummary(projectId);
      fixture.overviewResult = AsyncResult.success({
        boards: [{ ...board, counts: { ...board.counts, queued, scheduled } }],
      });
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <SidebarProvider>
              <VibeOverviewPage />
            </SidebarProvider>,
          ),
        );
        const card = container
          .querySelector('[data-testid="vibe-overview-project-title"]')!
          .closest("button")!;
        const queueTile = card.querySelector('[data-slot="vibe-overview-queue-tile"]')!;
        expect(queueTile.firstElementChild?.textContent).toBe(String(expectedReady));
        expect(card.textContent).not.toContain("Queue (");
        const scheduledChip = card.querySelector('[data-slot="vibe-overview-scheduled-chip"]');
        if (scheduled > 0) {
          expect(scheduledChip?.textContent).toBe(`${scheduled} scheduled`);
        } else {
          expect(scheduledChip).toBeNull();
        }
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  it.each([
    { queued: 2, scheduled: 0, routing: 0, expectedReady: 2 },
    { queued: 2, scheduled: 0, routing: 1, expectedReady: 2 },
    { queued: 0, scheduled: 0, routing: 3, expectedReady: 0 },
    { queued: 3, scheduled: 1, routing: 1, expectedReady: 2 },
    { queued: 14, scheduled: 12, routing: 4, expectedReady: 2 },
  ])(
    "renders routing chip beside scheduled independently of queued/scheduled (queued=$queued, scheduled=$scheduled, routing=$routing)",
    async ({ queued, scheduled, routing, expectedReady }) => {
      const environmentId = "env-1" as EnvironmentId;
      const projectId = "proj-routing" as ProjectId;
      fixture.projects = [
        { environmentId, id: projectId, title: "Studio", workspaceRoot: "/studio" },
      ];
      const board = makeBoardSummary(projectId);
      fixture.overviewResult = AsyncResult.success({
        boards: [
          {
            ...board,
            counts: {
              ...board.counts,
              queued,
              ...(scheduled > 0 ? { scheduled } : {}),
              ...(routing > 0 ? { routing } : {}),
            },
          },
        ],
      });
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <SidebarProvider>
              <VibeOverviewPage />
            </SidebarProvider>,
          ),
        );
        const card = container
          .querySelector('[data-testid="vibe-overview-project-title"]')!
          .closest("button")!;
        const queueTile = card.querySelector('[data-slot="vibe-overview-queue-tile"]')!;
        expect(queueTile.firstElementChild?.textContent).toBe(String(expectedReady));
        const scheduledChip = card.querySelector('[data-slot="vibe-overview-scheduled-chip"]');
        const routingChip = card.querySelector('[data-slot="vibe-overview-routing-chip"]');
        if (scheduled > 0) {
          expect(scheduledChip?.textContent).toBe(`${scheduled} scheduled`);
        } else {
          expect(scheduledChip).toBeNull();
        }
        if (routing > 0) {
          expect(routingChip?.textContent).toBe(`${routing} routing`);
          if (scheduled > 0) {
            // Routing sits directly beside Scheduled inside the shared status chips cluster.
            expect(scheduledChip?.nextElementSibling).toBe(routingChip);
          }
        } else {
          expect(routingChip).toBeNull();
        }
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  it("updates routing counts live across transitions while keeping projects isolated", async () => {
    const environmentId = "env-1" as EnvironmentId;
    const projectA = "proj-alpha" as ProjectId;
    const projectB = "proj-beta" as ProjectId;
    fixture.projects = [
      { environmentId, id: projectA, title: "Alpha", workspaceRoot: "/alpha" },
      { environmentId, id: projectB, title: "Beta", workspaceRoot: "/beta" },
    ];
    const boardA = makeBoardSummary(projectA);
    const boardB = makeBoardSummary(projectB);
    fixture.overviewResult = AsyncResult.success({
      boards: [
        { ...boardA, counts: { ...boardA.counts, queued: 2, scheduled: 1 } },
        { ...boardB, counts: { ...boardB.counts, queued: 1 } },
      ],
    });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const cardFor = (title: string) =>
      [...container.querySelectorAll('[data-testid="vibe-overview-project-title"]')]
        .find((node) => node.textContent === title)!
        .closest("button")!;
    try {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(cardFor("Alpha").querySelector('[data-slot="vibe-overview-routing-chip"]')).toBeNull();
      expect(cardFor("Beta").querySelector('[data-slot="vibe-overview-routing-chip"]')).toBeNull();

      // Transition 0 -> 1 -> 2 on Alpha while Beta stays isolated at 0.
      fixture.overviewResult = AsyncResult.success({
        boards: [
          { ...boardA, counts: { ...boardA.counts, queued: 2, scheduled: 1, routing: 1 } },
          { ...boardB, counts: { ...boardB.counts, queued: 1 } },
        ],
      });
      await act(async () => publishFixture());
      expect(
        cardFor("Alpha").querySelector('[data-slot="vibe-overview-routing-chip"]')?.textContent,
      ).toBe("1 routing");
      expect(
        cardFor("Alpha").querySelector('[data-slot="vibe-overview-scheduled-chip"]')?.textContent,
      ).toBe("1 scheduled");
      expect(
        cardFor("Alpha").querySelector('[data-slot="vibe-overview-queue-tile"]')?.firstElementChild
          ?.textContent,
      ).toBe("1");
      expect(cardFor("Beta").querySelector('[data-slot="vibe-overview-routing-chip"]')).toBeNull();

      fixture.overviewResult = AsyncResult.success({
        boards: [
          { ...boardA, counts: { ...boardA.counts, queued: 2, scheduled: 1, routing: 2 } },
          { ...boardB, counts: { ...boardB.counts, queued: 1 } },
        ],
      });
      await act(async () => publishFixture());
      expect(
        cardFor("Alpha").querySelector('[data-slot="vibe-overview-routing-chip"]')?.textContent,
      ).toBe("2 routing");
      expect(cardFor("Beta").querySelector('[data-slot="vibe-overview-routing-chip"]')).toBeNull();

      // Transition back to 0 (completion/failure/cancellation).
      fixture.overviewResult = AsyncResult.success({
        boards: [
          { ...boardA, counts: { ...boardA.counts, queued: 3, scheduled: 1 } },
          { ...boardB, counts: { ...boardB.counts, queued: 1 } },
        ],
      });
      await act(async () => publishFixture());
      expect(cardFor("Alpha").querySelector('[data-slot="vibe-overview-routing-chip"]')).toBeNull();
      expect(
        cardFor("Alpha").querySelector('[data-slot="vibe-overview-scheduled-chip"]')?.textContent,
      ).toBe("1 scheduled");
      expect(
        cardFor("Alpha").querySelector('[data-slot="vibe-overview-queue-tile"]')?.firstElementChild
          ?.textContent,
      ).toBe("2");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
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

  it("pins a single-row workspace top bar with accessible refresh loading guard, safe-area parity, and zero-project handling", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      // Zero-project state omits summary strips and the no-op Refresh action.
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(container.querySelector('[data-testid="vibe-overview-summary"]')).toBeNull();
      expect(container.querySelector('[data-testid="vibe-overview-mobile-summary"]')).toBeNull();
      expect(container.querySelector('button[aria-label="Refresh stats"]')).toBeNull();

      // Initial load with projects should not announce a user-initiated refresh.
      fixture.projects = [
        {
          environmentId: "env-1" as EnvironmentId,
          id: "proj-1" as ProjectId,
          title: "Acme",
          workspaceRoot: "/Users/me/acme",
        },
      ];
      fixture.projectOverviews = [
        {
          project: { environmentId: "env-1" as EnvironmentId, id: "proj-1" as ProjectId },
          statistics: { tokens: { daily: [{ day: "2026-12-10", tokens: 12_500 }] } },
        },
      ];
      fixture.isLoading = true;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe("");

      fixture.isLoading = false;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );

      const main = container.querySelector<HTMLElement>("main#main-content");
      const header = container.querySelector<HTMLElement>('[data-slot="vibe-overview-header"]');
      const scrollport = container.querySelector<HTMLElement>(
        '[data-slot="vibe-overview-scrollport"]',
      );
      expect(main).not.toBeNull();
      expect(header).not.toBeNull();
      expect(scrollport).not.toBeNull();
      expect(main?.classList.contains("max-md:pb-safe")).toBe(true);
      expect(main?.classList.contains("surface-grain")).toBe(true);
      expect(header?.parentElement).toBe(main);
      expect(scrollport?.parentElement).toBe(main);
      expect(header?.classList.contains("workspace-topbar")).toBe(true);
      expect(header?.className).not.toContain("safe-area-inset-top");
      expect(header?.className).toContain("safe-area-inset-left");
      expect(header?.className).toContain("safe-area-inset-right");
      expect(header?.textContent).toContain(
        "Autonomous Kanban boards with Builder, Advisor, and independent Reviewer models.",
      );

      const content = scrollport?.querySelector(".max-w-6xl");
      expect(content?.className).toContain("safe-area-inset-left");
      expect(content?.className).toContain("safe-area-inset-right");

      const refreshButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh stats"]',
      );
      expect(refreshButton).not.toBeNull();
      expect(refreshButton?.hasAttribute("title")).toBe(false);
      expect(refreshButton?.querySelector(".sr-only")).toBeNull();
      expect(refreshButton?.disabled).toBe(false);
      expect(refreshButton?.getAttribute("aria-disabled")).toBeNull();
      expect(refreshButton?.getAttribute("aria-busy")).toBeNull();

      await act(async () => {
        refreshButton?.focus();
        refreshButton?.click();
      });
      expect(fixture.refresh).toHaveBeenCalledTimes(1);

      expect(
        container.querySelector('[data-testid="vibe-overview-summary"]')?.textContent,
      ).toContain("1 project");
      expect(
        container.querySelector('[data-testid="vibe-overview-mobile-summary"]')?.textContent,
      ).toContain("12.5K tokens (30d)");

      // Loading state uses aria-disabled (preserving keyboard focus & tooltip reachability),
      // suppresses press-scale, announces status for user-initiated refreshes, and blocks duplicate clicks.
      fixture.isLoading = true;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      const loadingRefreshButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Refreshing stats"]',
      );
      expect(loadingRefreshButton).not.toBeNull();
      expect(loadingRefreshButton?.disabled).toBe(false);
      expect(loadingRefreshButton?.getAttribute("aria-disabled")).toBe("true");
      expect(loadingRefreshButton?.getAttribute("aria-busy")).toBe("true");
      expect(loadingRefreshButton?.hasAttribute("data-no-press-scale")).toBe(true);
      expect(document.activeElement).toBe(loadingRefreshButton);
      expect(header?.querySelector('[role="status"]')?.textContent).toBe(
        "Refreshing project stats…",
      );
      await act(async () => {
        loadingRefreshButton?.click();
      });
      expect(fixture.refresh).toHaveBeenCalledTimes(1);

      // Completing the user-initiated refresh announces completion.
      fixture.isLoading = false;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(header?.querySelector('[role="status"]')?.textContent).toBe("Project stats updated.");

      // A subsequent background reload (without a user click) resets to silent and stays silent.
      fixture.isLoading = true;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(header?.querySelector('[role="status"]')?.textContent).toBe("");
      fixture.isLoading = false;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(header?.querySelector('[role="status"]')?.textContent).toBe("");

      // Error completion on a second user-initiated refresh announces the failure cleanly.
      const retryRefreshButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh stats"]',
      );
      await act(async () => {
        retryRefreshButton?.click();
      });
      expect(fixture.refresh).toHaveBeenCalledTimes(2);
      fixture.isLoading = true;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      fixture.isLoading = false;
      fixture.error = "Network timeout";
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(header?.querySelector('[role="status"]')?.textContent).toBe(
        "Couldn't refresh project stats.",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("guards repeat clicks during requested, disarms without isLoading, and auto-clears completion status", async () => {
    vi.useFakeTimers();
    fixture.projects = [
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-1" as ProjectId,
        title: "Acme",
        workspaceRoot: "/Users/me/acme",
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
      const refreshButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh stats"]',
      );
      await act(async () => {
        refreshButton?.click();
      });
      expect(fixture.refresh).toHaveBeenCalledTimes(1);

      // A second click while still in the requested phase (before isLoading flips true) is ignored.
      await act(async () => {
        refreshButton?.click();
      });
      expect(fixture.refresh).toHaveBeenCalledTimes(1);

      // If refresh() settles without toggling isLoading, disarm after fallback timeout.
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      fixture.isLoading = true;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe("");

      // After a completed user-initiated refresh, the completion message auto-clears so it does not linger.
      fixture.isLoading = false;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Refresh stats"]')?.click();
      });
      fixture.isLoading = true;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      fixture.isLoading = false;
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        "Project stats updated.",
      );
      await act(async () => {
        vi.advanceTimersByTime(4100);
      });
      expect(container.querySelector('[role="status"]')?.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.useRealTimers();
    }
  });

  it("preserves workspace-topbar height and md-only collapsed sidebar inset in Electron", async () => {
    fixture.isElectron = true;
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
      const header = container.querySelector<HTMLElement>('[data-slot="vibe-overview-header"]');
      expect(header?.classList.contains("workspace-topbar")).toBe(true);
      expect(header?.classList.contains("drag-region")).toBe(true);
      // Electron keeps workspace-topbar height on narrow WCO windows, clears --workspace-controls-left below md,
      // and applies collapsed-sidebar inset only from md up where SidebarControl exists.
      expect(header?.classList.contains("max-md:h-12")).toBe(false);
      expect(header?.classList.contains("pl-[var(--workspace-controls-left)]")).toBe(true);
      expect(header?.classList.contains(COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS)).toBe(true);
      expect(header?.classList.contains(COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS)).toBe(false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry keeps the top bar single-row, exact height, non-truncating, and full-width across mobile and desktop viewports",
    async () => {
      fixture.projects = [
        {
          environmentId: "env-1" as EnvironmentId,
          id: "proj-1" as ProjectId,
          title: "Acme",
          workspaceRoot: "/Users/me/acme",
        },
        {
          environmentId: "env-1" as EnvironmentId,
          id: "proj-2" as ProjectId,
          title: "Studio",
          workspaceRoot: "/Users/me/studio",
        },
      ];
      fixture.projectOverviews = [
        {
          project: { environmentId: "env-1" as EnvironmentId, id: "proj-1" as ProjectId },
          statistics: { tokens: { daily: [{ day: "2026-12-10", tokens: 25_000 }] } },
        },
      ];
      await import("../../index.css");
      const { page } = await import("vite-plus/test/browser");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const root = createRoot(container);
      try {
        // 1. Mobile 375x812: exact 48px single-row bar, compact 32x32 controls, no heading truncation.
        await page.viewport(375, 812);
        await act(async () =>
          root.render(
            <SidebarProvider className="h-full">
              <VibeOverviewPage />
            </SidebarProvider>,
          ),
        );

        const header = container.querySelector<HTMLElement>('[data-slot="vibe-overview-header"]')!;
        const sidebarToggle = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle main sidebar"]',
        )!;
        const sidebarToggleIcon = sidebarToggle.querySelector<SVGSVGElement>("svg")!;
        const heading = header.querySelector<HTMLElement>("h1")!;
        const subtitle = header.querySelector<HTMLElement>("p")!;
        const refreshButton = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh stats"]',
        )!;
        const refreshIcon = refreshButton.querySelector<SVGSVGElement>("svg")!;
        const desktopSummary = container.querySelector<HTMLElement>(
          '[data-testid="vibe-overview-summary"]',
        )!;
        const mobileSummary = container.querySelector<HTMLElement>(
          '[data-testid="vibe-overview-mobile-summary"]',
        )!;

        const headerRect = header.getBoundingClientRect();
        const toggleRect = sidebarToggle.getBoundingClientRect();
        const toggleIconRect = sidebarToggleIcon.getBoundingClientRect();
        const headingRect = heading.getBoundingClientRect();
        const refreshRect = refreshButton.getBoundingClientRect();
        const refreshIconRect = refreshIcon.getBoundingClientRect();

        expect(headerRect.height).toBeCloseTo(48, 0);
        // Header stays transparent so <main>'s surface-grain renders continuously across the top bar.
        expect(getComputedStyle(header).backgroundColor).toBe("rgba(0, 0, 0, 0)");
        expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth + 1);
        expect(heading.scrollWidth).toBeLessThanOrEqual(heading.clientWidth);
        const centerY = (rect: DOMRect) => rect.top + rect.height / 2;
        expect(Math.abs(centerY(toggleRect) - centerY(headingRect))).toBeLessThanOrEqual(4);
        expect(Math.abs(centerY(refreshRect) - centerY(headingRect))).toBeLessThanOrEqual(4);
        expect(refreshRect.left).toBeGreaterThan(headingRect.right);
        expect(toggleRect.width).toBeCloseTo(32, 0);
        expect(toggleRect.height).toBeCloseTo(32, 0);
        expect(refreshRect.width).toBeCloseTo(32, 0);
        expect(refreshRect.height).toBeCloseTo(32, 0);
        // Balanced 16x16 mobile edge icon weight on both left and right ghost buttons.
        expect(toggleIconRect.width).toBeCloseTo(16, 0);
        expect(refreshIconRect.width).toBeCloseTo(16, 0);
        // Refresh icon inherits current button text color so hover brightens both icon and label.
        expect(getComputedStyle(refreshIcon).color).toBe(getComputedStyle(refreshButton).color);
        expect(getComputedStyle(desktopSummary).display).toBe("none");
        expect(getComputedStyle(mobileSummary).display).not.toBe("none");

        // 2. Tablet / sm breakpoint 680x800: mobile SidebarTrigger and desktop summary + Refresh coexist on one row.
        header.style.transition = "none";
        await act(async () => {
          await page.viewport(680, 800);
        });
        const smHeaderRect = header.getBoundingClientRect();
        const smToggleRect = sidebarToggle.getBoundingClientRect();
        const smToggleIconRect = sidebarToggleIcon.getBoundingClientRect();
        const smHeadingRect = heading.getBoundingClientRect();
        const smRefreshRect = refreshButton.getBoundingClientRect();
        expect(smHeaderRect.height).toBeCloseTo(48, 0);
        // SidebarTrigger glyph optically aligns with the 24px (sm:pl-6) scrollport card edge below.
        expect(smToggleIconRect.left).toBeCloseTo(24, 0);
        expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth + 1);
        expect(heading.scrollWidth).toBeLessThanOrEqual(heading.clientWidth);
        expect(getComputedStyle(sidebarToggle).display).not.toBe("none");
        expect(getComputedStyle(desktopSummary).display).not.toBe("none");
        expect(getComputedStyle(mobileSummary).display).toBe("none");
        expect(Math.abs(centerY(smToggleRect) - centerY(smHeadingRect))).toBeLessThanOrEqual(4);
        expect(Math.abs(centerY(smRefreshRect) - centerY(smHeadingRect))).toBeLessThanOrEqual(4);
        expect(smRefreshRect.height).toBeCloseTo(28, 0);
        // Refresh label renders at 12px (matching the 12px summary strip, not Button's 14px sm:text-sm).
        expect(getComputedStyle(refreshButton).fontSize).toBe("12px");
        expect(getComputedStyle(desktopSummary).fontSize).toBe("12px");

        // 3. Narrow desktop 1024x800 with 288px sidebar open (736px main pane): exact 52px height, no "Vi..." truncation.
        await act(async () => {
          await page.viewport(1024, 800);
          container.style.width = "736px";
        });
        const lgHeaderRect = header.getBoundingClientRect();
        const lgHeadingRect = heading.getBoundingClientRect();
        const lgRefreshRect = refreshButton.getBoundingClientRect();
        expect(lgHeaderRect.height).toBeCloseTo(52, 0);
        expect(heading.scrollWidth).toBeLessThanOrEqual(heading.clientWidth);
        expect(lgHeadingRect.width).toBeGreaterThanOrEqual(30);
        expect(getComputedStyle(subtitle).display).toBe("none");
        expect(Math.abs(centerY(lgRefreshRect) - centerY(lgHeadingRect))).toBeLessThanOrEqual(4);
        expect(lgRefreshRect.height).toBeCloseTo(28, 0);

        // 4. Wide desktop 1600x900: full-width 52px header, visible xl subtitle without truncating <h1>.
        await act(async () => {
          container.style.width = "";
          await page.viewport(1600, 900);
        });
        const wideHeaderRect = header.getBoundingClientRect();
        const wideContainerRect = container.getBoundingClientRect();
        const wideRefreshRect = refreshButton.getBoundingClientRect();
        const wideHeadingRect = heading.getBoundingClientRect();
        expect(wideHeaderRect.height).toBeCloseTo(52, 0);
        expect(wideHeaderRect.width).toBeCloseTo(wideContainerRect.width, 0);
        expect(heading.scrollWidth).toBeLessThanOrEqual(heading.clientWidth);
        expect(getComputedStyle(subtitle).display).not.toBe("none");
        expect(Math.abs(centerY(wideRefreshRect) - centerY(wideHeadingRect))).toBeLessThanOrEqual(
          4,
        );
        expect(wideRefreshRect.width).toBeGreaterThan(56);
        expect(wideRefreshRect.height).toBeCloseTo(28, 0);
        expect(getComputedStyle(desktopSummary).display).not.toBe("none");
        expect(getComputedStyle(mobileSummary).display).toBe("none");

        // 5. Collapsed desktop sidebar (1280x800): header shifts left padding to clear SidebarControl while staying full-width 52px.
        await act(async () => {
          await page.viewport(1280, 800);
          root.render(
            <SidebarProvider key="collapsed" open={false} className="h-full">
              <VibeOverviewPage />
            </SidebarProvider>,
          );
        });
        const collapsedHeader = container.querySelector<HTMLElement>(
          '[data-slot="vibe-overview-header"]',
        )!;
        const collapsedHeaderRect = collapsedHeader.getBoundingClientRect();
        const collapsedContainerRect = container.getBoundingClientRect();
        expect(collapsedHeaderRect.height).toBeCloseTo(52, 0);
        expect(collapsedHeaderRect.width).toBeCloseTo(collapsedContainerRect.width, 0);
        expect(Number.parseFloat(getComputedStyle(collapsedHeader).paddingLeft)).toBeGreaterThan(
          80,
        );
        const collapsedRefreshButton = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh stats"]',
        )!;
        expect(getComputedStyle(collapsedRefreshButton).fontSize).toBe("12px");

        // 6. Busy aria-disabled Refresh button suppresses pressed/hover accent fill even when data-pressed is set.
        fixture.isLoading = true;
        await act(async () => {
          root.render(
            <SidebarProvider key="collapsed" open={false} className="h-full">
              <VibeOverviewPage />
            </SidebarProvider>,
          );
        });
        const busyRefreshButton = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Refreshing stats"]',
        )!;
        busyRefreshButton.setAttribute("data-pressed", "");
        expect(getComputedStyle(busyRefreshButton).backgroundColor).toBe("rgba(0, 0, 0, 0)");
        busyRefreshButton.removeAttribute("data-pressed");

        // 7. Narrow Electron (< md) clears only --workspace-controls-left (no double inset),
        //    and .wco resets sm:-mr-2.5 to preserve full right-edge native window control clearance.
        fixture.isLoading = false;
        container.classList.add("wco");
        container.style.setProperty("--workspace-controls-left", "90px");
        container.style.setProperty("--workspace-native-controls-inset", "140px");
        await act(async () => {
          await page.viewport(680, 800);
          root.render(
            <SidebarProvider key="electron-narrow" open={false} className="h-full">
              <VibeOverviewPage />
            </SidebarProvider>,
          );
        });
        const electronHeader = container.querySelector<HTMLElement>(
          '[data-slot="vibe-overview-header"]',
        )!;
        electronHeader.style.transition = "none";
        electronHeader.className = getVibeOverviewHeaderClassName(true);
        const electronRefresh = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh stats"]',
        )!;
        const electronHeaderRect = electronHeader.getBoundingClientRect();
        const electronRefreshRect = electronRefresh.getBoundingClientRect();
        expect(Number.parseFloat(getComputedStyle(electronHeader).paddingLeft)).toBeCloseTo(90, 0);
        expect(Number.parseFloat(getComputedStyle(electronHeader).paddingRight)).toBeCloseTo(
          140,
          0,
        );
        expect(Number.parseFloat(getComputedStyle(electronRefresh).marginRight)).toBeCloseTo(0, 0);
        expect(electronHeaderRect.right - electronRefreshRect.right).toBeGreaterThanOrEqual(139);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser).each([
    { platform: "web", dark: false },
    { platform: "win32", dark: true },
    { platform: "darwin", dark: false },
  ])(
    "keeps Vibe, counts and live host controls separate after resizing on $platform",
    async ({ platform, dark }) => {
      await import("../../index.css");
      const { page } = await import("vite-plus/test/browser");
      fixture.isElectron = platform !== "web";
      const id = "env-1" as EnvironmentId;
      fixture.configs.set("env-2", {
        vibeBoards: true,
        environment: { label: "RemoteWorkspace".repeat(12) },
      });
      fixture.activeEnvironmentId = "env-2" as EnvironmentId;
      fixture.projects = Array.from({ length: 12 }, (_, index) => ({
        environmentId: id,
        id: ("project-" + index) as ProjectId,
        title: "LongProjectLabel".repeat(5),
        workspaceRoot: "/workspace/" + index,
      }));
      fixture.projectOverviews = [
        {
          project: { environmentId: id, id: "project-0" as ProjectId },
          statistics: { tokens: { daily: [{ day: "2026-12-10", tokens: 29400000000 }] } },
        },
      ];
      for (const host of fixture.configs.keys()) {
        fixture.hostVitalsByEnv.set(host, {
          readAt: DateTime.makeUnsafe(0),
          battery: { percent: 100, pluggedIn: true },
          storage: { freeBytes: 7800000000, totalBytes: 500000000000 },
        });
      }
      const container = document.createElement("div");
      container.classList.toggle("dark", dark);
      document.body.append(container);
      const root = createRoot(container);
      try {
        const zoomByWidth = new Map([
          [1024, 1.25],
          [1600, 1.5],
          [1281, 2],
        ]);
        for (const width of [
          320, 375, 639, 640, 641, 767, 768, 769, 840, 1024, 1279, 1280, 1281, 1600, 1920, 840,
        ]) {
          const open = width >= 768 && width !== 1280;
          const sidebar = open ? Math.min(288, Math.max(208, width - 640)) : 0;
          // The viewport is the client area. Native chrome lives outside it.
          const scale = fixture.isElectron ? (zoomByWidth.get(width) ?? 1) : 1;
          await act(async () => {
            await page.viewport(width, 800);
            container.style.cssText = `position:fixed;inset:0 0 0 ${sidebar}px`;
            root.render(
              <TooltipProvider>
                <SidebarProvider open={open} className="h-full min-h-0!">
                  <VibeOverviewPage />
                </SidebarProvider>
              </TooltipProvider>,
            );
          });
          const header = container.querySelector("header")!;
          // Browser-mode ESM captures the mocked environment flag at import.
          header.className = getVibeOverviewHeaderClassName(fixture.isElectron);
          header.style.transition = "none";
          const wrapper = container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;
          wrapper.style.zoom = String(scale);
          await act(async () => {
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
          });
          const summary = container.querySelector('[data-testid="vibe-overview-summary"]')!;
          const secondary = container.querySelector(
            '[data-testid="vibe-overview-mobile-summary"]',
          )!;
          expect(
            [summary, secondary].filter((el) => el.getBoundingClientRect().width),
          ).toHaveLength(1);
          expect(header.querySelector("h1")!.getBoundingClientRect().width).toBeGreaterThan(20);
          expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
          expect(container.querySelectorAll('[data-slot="host-vitals-chip"] button')).toHaveLength(
            2,
          );
          const parked = !open && width >= 768 ? 100 : sidebar;
          const reserved = [new DOMRect(0, 0, parked, 52)];
          expectSeparateTargets(
            [
              ...header.querySelectorAll(
                'button,h1,p,div[aria-hidden=true],[data-slot="host-vitals-chip"] > span',
              ),
              ...summary.children,
              ...secondary.children,
              ...container.querySelectorAll(
                '[data-slot="vibe-overview-overflow-host-vitals"] button',
              ),
            ],
            reserved,
          );
          const refresh = header.querySelector<HTMLButtonElement>(
            'button[aria-label="Refresh stats"]',
          )!;
          await act(async () => refresh.focus({ preventScroll: true }));
          expect(document.activeElement).toBe(refresh);
          if (width === 840 && platform === "win32") {
            // Also cover the original side-by-side caption layout with a docked sidebar.
            container.classList.add("wco");
            container.style.setProperty("--workspace-native-controls-inset", "150px");
            await act(async () => {
              await new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(resolve)),
              );
            });
            expect(getComputedStyle(header).paddingRight).toBe("150px");
            expectSeparateTargets(
              [...header.querySelectorAll("h1,div[aria-hidden=true],button"), ...summary.children],
              [...reserved, new DOMRect(width - 138, 0, 138, 40)],
            );
            expect(secondary.getBoundingClientRect().width).toBeGreaterThan(0);
            container.classList.remove("wco");
            container.style.removeProperty("--workspace-native-controls-inset");
          }
        }
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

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

  defineTest.runIf(inBrowser)(
    "browser geometry fits Project settings over the dashboard and returns focus after real animations",
    async () => {
      fixture.projects = [
        {
          environmentId: "env-1" as EnvironmentId,
          id: "proj-acme" as ProjectId,
          title: "Acme",
          workspaceRoot: "/Users/me/projects/acme",
        },
      ];
      fixture.overviewResult = AsyncResult.success({ boards: [makeBoardSummary("proj-acme")] });
      const { page, userEvent } = await import("vite-plus/test/browser");
      await import("../../index.css");
      __resetClientSettingsPersistenceForTests();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      const hadDark = document.documentElement.classList.contains("dark");
      const container = document.createElement("div");
      // The app's own root, so the dashboard goes inert behind the dialog as it does live.
      container.id = "root";
      container.style.height = "100dvh";
      document.body.append(container);
      const root = createRoot(container);
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
      const gone = () =>
        vi.waitFor(() => {
          expect(dialog()).toBeNull();
          expect(container.inert).toBe(false);
        });
      try {
        root.render(
          <SidebarProvider className="h-full">
            <VibeOverviewPage />
          </SidebarProvider>,
        );
        const menuButton = page.getByRole("button", { name: "Quick actions for Acme" });
        const settingsItem = page.getByRole("menuitem", { name: "Project settings" });
        const opened = () =>
          vi.waitFor(() => {
            expect(document.querySelector('[role="menu"]')).toBeNull();
            expect(dialog()!.contains(document.activeElement)).toBe(true);
            expect(dialog()!.getAnimations()).toHaveLength(0);
          });
        for (const dark of [false, true]) {
          document.documentElement.classList.toggle("dark", dark);
          for (const [width, height] of [
            [375, 760],
            [1280, 800],
          ] as const) {
            await page.viewport(width, height);
            await menuButton.click();
            await settingsItem.click();
            await opened();
            const bounds = dialog()!.getBoundingClientRect();
            expect(bounds.left).toBeGreaterThanOrEqual(0);
            expect(bounds.right).toBeLessThanOrEqual(width);
            expect(bounds.top).toBeGreaterThanOrEqual(0);
            expect(bounds.bottom).toBeLessThanOrEqual(height);
            await userEvent.keyboard("{Escape}");
            await gone();
            await vi.waitFor(() => expect(document.activeElement).toBe(menuButton.element()));

            const card = container.querySelector('[data-slot="vibe-project-card"]')!;
            await userEvent.click(card, { button: "right" });
            await settingsItem.click();
            await opened();
            await page.getByRole("dialog").getByText("Close", { exact: true }).click();
            await gone();
            expect(card.querySelector(":focus-visible")).toBeNull();
          }
        }
      } finally {
        root.unmount();
        document.documentElement.classList.toggle("dark", hadDark);
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry keeps connection notices and badges compact in light and dark at phone and desktop widths",
    async () => {
      fixture.projects = [
        {
          environmentId: "env-1" as EnvironmentId,
          id: "proj-remote" as ProjectId,
          title: "Acme Remote",
          workspaceRoot: "/Users/me/acme",
        },
      ];
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const hadDark = document.documentElement.classList.contains("dark");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      try {
        for (const dark of [false, true]) {
          document.documentElement.classList.toggle("dark", dark);
          for (const [width, height] of [
            [375, 760],
            [1280, 800],
          ] as const) {
            await page.viewport(width, height);
            for (const state of ["unreachable", "stale", "waiting"] as const) {
              fixture.overviewResult =
                state === "stale"
                  ? AsyncResult.success({
                      boards: [makeBoardSummary("proj-remote", { status: "paused" })],
                    })
                  : AsyncResult.initial(true);
              fixture.connection =
                state === "waiting"
                  ? { phase: "connected" }
                  : { phase: "reconnecting", lostConnectionAt: Date.now() - 5_000 };
              const root = createRoot(container);
              if (state === "waiting") {
                vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
              }
              try {
                await act(async () =>
                  root.render(
                    <SidebarProvider className="h-full">
                      <VibeOverviewPage />
                    </SidebarProvider>,
                  ),
                );
                await act(async () => publishFixture());
                if (state === "waiting") {
                  await act(async () => {
                    vi.advanceTimersByTime(10_000);
                  });
                }
              } finally {
                vi.useRealTimers();
              }
              const notice = container.querySelector<HTMLElement>(
                '[data-testid="vibe-connection-notice"]',
              );
              if (!notice) throw new Error(`Missing ${state} notice`);
              expect(notice.dataset.status).toBe(state);
              const retry = notice.querySelector("button")!;
              const retryRect = retry.getBoundingClientRect();
              expect(retryRect.height).toBeLessThanOrEqual(28);
              expect(retryRect.right).toBeLessThanOrEqual(width);
              const badge = container.querySelector<HTMLElement>(
                {
                  unreachable: '[data-testid="vibe-board-status-unreachable"]',
                  stale: '[data-testid="vibe-overview-stale-badge"]',
                  waiting: '[data-testid="vibe-board-status-loading"]',
                }[state],
              );
              expect(badge?.getBoundingClientRect().height).toBeLessThanOrEqual(22);
              expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
              await act(async () => root.unmount());
            }
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", hadDark);
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry keeps quick actions compact and clear of the status badge, and a real held finger opens them",
    async () => {
      const environmentId = "env-1" as EnvironmentId;
      fixture.configs = new Map([
        [
          "env-1",
          {
            vibeBoards: true,
            vibeBoardSnooze: true,
            environment: { label: "Studio Mac" },
            providers: [{ instanceId: "codex", driver: "codex" }],
          },
        ],
      ]);
      const names = ["Acme", "LongProjectLabel".repeat(4), "Parked"];
      fixture.projects = names.map((title, index) => ({
        environmentId,
        id: `proj-${index}` as ProjectId,
        title,
        workspaceRoot: `/Users/me/example-${index}`,
      }));
      const busy = { queued: 2, working: 1, reviewing: 1, done: 3, needsYou: 1 };
      const steering = {
        threadId: "steer" as ThreadId,
        active: true,
        startedAt: "2026-12-10T12:00:00.000Z",
        promptSummary: null,
      };
      fixture.overviewResult = AsyncResult.success({
        boards: [
          makeBoardSummary("proj-0", { counts: busy, activeTitles: ["Tidy the settings page"] }),
          makeBoardSummary("proj-1", {
            counts: busy,
            steering,
            providerUsage: {
              source: "selected",
              instanceIds: ["codex" as ProviderInstanceId],
              useProjectDefault: false,
            },
            activeDeployCount: 1,
            activeDeploy: {
              releaseId: "release-1" as VibeReleaseId,
              deployStatus: "running",
              deployStartedAt: new Date(Date.now() - 600_000).toISOString(),
              deployEstimatedCompletionAt: new Date(Date.now() + 1_800_000).toISOString(),
            },
          }),
          makeBoardSummary("proj-2", {
            status: "paused",
            snoozedUntil: new Date(Date.now() + 26 * 3_600_000).toISOString(),
          }),
        ],
      });
      useVibeNavigationStore.setState({ snoozedShelfExpanded: true });
      await import("../../index.css");
      const { page } = await import("vite-plus/test/browser");
      const { click, tap, touch } = await createPointer();
      const menu = () => document.querySelector<HTMLElement>('[role="menu"][data-open]');
      const hadDark = document.documentElement.classList.contains("dark");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const root = createRoot(container);
      try {
        for (const dark of [false, true]) {
          document.documentElement.classList.toggle("dark", dark);
          for (const [width, height] of [
            [375, 760],
            [1280, 800],
          ] as const) {
            await page.viewport(width, height);
            await act(async () =>
              root.render(
                <SidebarProvider className="h-full">
                  <VibeOverviewPage />
                </SidebarProvider>,
              ),
            );
            const cards = [
              ...container.querySelectorAll<HTMLElement>('[data-slot="vibe-project-card"]'),
            ];
            expect(cards).toHaveLength(3);
            for (const card of cards) {
              card.scrollIntoView({ block: "center" });
              const more = card.querySelector<HTMLElement>(
                '[data-slot="vibe-project-menu-button"]',
              )!;
              const box = more.getBoundingClientRect();
              expect(box.width).toBeLessThanOrEqual(28);
              expect(box.height).toBeLessThanOrEqual(28);
              const badge = card.querySelector('[data-testid^="vibe-board-status-"]')!;
              const badgeBox = badge.getBoundingClientRect();
              const title = card.querySelector('[data-testid="vibe-overview-project-title"]')!;
              for (const other of [badgeBox, title.getBoundingClientRect()]) {
                const apart =
                  other.right <= box.left || other.top >= box.bottom || other.bottom <= box.top;
                expect(apart).toBe(true);
              }
              // The button's overlay covers the border, so measure to the card's outer edge.
              expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + card.clientLeft);
              const hit = document.elementFromPoint(
                box.left + box.width / 2,
                box.top + box.height / 2,
              );
              expect(more.contains(hit)).toBe(true);
            }
            const unsnooze = container.querySelector('[aria-label="Unsnooze Parked"]')!;
            expect(unsnooze.getBoundingClientRect().height).toBeLessThanOrEqual(28);
            expect(getComputedStyle(unsnooze).fontSize).toBe("12px");

            // The whole menu fits wherever the card is held, even beside the screen edge.
            const target = cards[0]!;
            target.scrollIntoView({ block: "end" });
            const held = target.getBoundingClientRect();
            const point = { x: held.right - 20, y: held.bottom - 12 };
            await touch("touchStart", [point]);
            await settle(1_200);
            const opened = menu();
            expect(opened).not.toBeNull();
            await touch("touchEnd", []);
            await settle(300);
            expect(menu()).toBe(opened);
            expect(fixture.navigate).not.toHaveBeenCalled();
            const bounds = opened!.getBoundingClientRect();
            expect(bounds.left).toBeGreaterThanOrEqual(0);
            expect(bounds.top).toBeGreaterThanOrEqual(0);
            expect(bounds.right).toBeLessThanOrEqual(width);
            expect(bounds.bottom).toBeLessThanOrEqual(height);

            await tap({ x: bounds.left > 60 ? 8 : width - 8, y: 8 });
            await settle(400);
            expect(menu()).toBeNull();
            expect(container.querySelector(":focus-visible")).toBeNull();
            expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

            // The hold leaves nothing behind that would swallow the next tap on the card.
            const title = target
              .querySelector('[data-testid="vibe-overview-project-title"]')!
              .getBoundingClientRect();
            await tap({ x: title.left + 10, y: title.top + 8 });
            await settle(400);
            expect(menu()).toBeNull();
            expect(fixture.navigate).toHaveBeenCalledTimes(1);
            fixture.navigate.mockClear();

            // Colors do not change what a tap hits, so one theme is enough for the rest.
            if (dark) continue;

            // The padding and the deploy estimate sit outside the card's button but still open it.
            for (const card of cards) {
              card.scrollIntoView({ block: "center" });
              const box = card.getBoundingClientRect();
              const middle = centerOf(card);
              const bar = card.querySelector('[role="progressbar"]');
              const project = card.dataset.projectKey!;
              const icons = card.querySelector('[data-slot="vibe-project-providers"]');
              expect(bar !== null, project).toBe(project.includes("proj-1"));
              expect(icons !== null, project).toBe(project.includes("proj-1"));
              const spots: ReadonlyArray<readonly [string, Point]> = [
                ["top", { x: middle.x, y: box.top + 5 }],
                ["right", { x: box.right - 5, y: middle.y }],
                ["bottom", { x: middle.x, y: box.bottom - 5 }],
                ["left", { x: box.left + 5, y: middle.y }],
                // Just inside the rounded corners, where a smaller overlay would leave a gap.
                ["bottom left corner", { x: box.left + 6, y: box.bottom - 6 }],
                ["bottom right corner", { x: box.right - 6, y: box.bottom - 6 }],
                [
                  "Working count",
                  centerOf(card.querySelector('[data-slot="vibe-overview-working-tile"]')!),
                ],
                ...(bar ? [["progress bar", centerOf(bar)] as const] : []),
                ...(icons ? [["provider icons", centerOf(icons)] as const] : []),
              ];
              for (const [spot, point] of spots) {
                await tap(point);
                await settle(100);
                expect(menu(), `${width}px: tap on the ${spot} of ${project} was held`).toBeNull();
                expect(
                  fixture.navigate,
                  `${width}px: tap on the ${spot} of ${project}`,
                ).toHaveBeenCalledTimes(1);
                fixture.navigate.mockClear();
              }
            }

            target.scrollIntoView({ block: "center" });
            const targetBox = target.getBoundingClientRect();
            const padding = { x: centerOf(target).x, y: targetBox.bottom - 5 };
            await click(padding);
            expect(fixture.navigate, `${width}px: mouse click`).toHaveBeenCalledTimes(1);
            fixture.navigate.mockClear();

            // Controls on the card keep their taps to themselves.
            await tap(centerOf(target.querySelector('[data-slot="vibe-project-menu-button"]')!));
            await settle(400);
            expect(menu()).not.toBeNull();
            await tap({ x: 8, y: 8 });
            await settle(400);
            expect(menu()).toBeNull();
            unsnooze.scrollIntoView({ block: "center" });
            await tap(centerOf(unsnooze));
            await settle(100);
            expect(fixture.updateBoard).toHaveBeenCalledTimes(1);
            fixture.updateBoard.mockClear();
            expect(fixture.navigate).not.toHaveBeenCalled();
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", hadDark);
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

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

  describe("connection to a Vibe environment", () => {
    const START = Date.parse("2026-12-10T12:00:00.000Z");
    beforeEach(() => {
      vi.useFakeTimers({ now: START, toFake: ["setTimeout", "clearTimeout", "Date"] });
      fixture.projects = [
        {
          environmentId: "env-1" as EnvironmentId,
          id: "proj-remote" as ProjectId,
          title: "Acme Remote",
          workspaceRoot: "/Users/me/acme",
        },
      ];
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function mount() {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      return {
        container,
        publish: () => act(async () => publishFixture()),
        advance: (ms: number) =>
          act(async () => {
            vi.advanceTimersByTime(ms);
          }),
        notice: () =>
          container.querySelector<HTMLElement>('[data-testid="vibe-connection-notice"]'),
        unmount: async () => {
          await act(async () => root.unmount());
          container.remove();
        },
      };
    }

    it("says the computer is unreachable instead of Loading, with Retry", async () => {
      fixture.overviewResult = AsyncResult.initial(true);
      fixture.connection = { phase: "reconnecting", lostConnectionAt: START };
      const page = await mount();
      try {
        await page.advance(2_900);
        expect(page.notice()).toBeNull();
        expect(
          page.container.querySelector('[data-testid="vibe-board-status-loading"]'),
        ).not.toBeNull();

        await page.advance(100);
        expect(page.notice()?.dataset.status).toBe("unreachable");
        expect(page.notice()?.textContent).toContain("Reconnecting to Studio Mac…");
        expect(page.notice()?.textContent).not.toContain("….");
        expect(
          page.container.querySelector('[data-testid="vibe-board-status-loading"]'),
        ).toBeNull();
        const badge = page.container.querySelector('[data-testid="vibe-board-status-unreachable"]');
        expect(badge?.textContent).toContain("Reconnecting");
        expect(badge?.textContent).toContain(
          "Board status unavailable until the connection is back",
        );

        const retry = [...(page.notice()?.querySelectorAll("button") ?? [])].find(
          (button) => button.textContent === "Retry",
        );
        await act(async () => retry?.click());
        expect(fixture.retryNow).toHaveBeenCalledWith("env-1");
        expect(fixture.refreshOverview).toHaveBeenCalledOnce();

        fixture.connection = { phase: "connected" };
        fixture.overviewResult = AsyncResult.success({
          boards: [makeBoardSummary("proj-remote", { status: "paused" })],
        });
        await page.publish();
        expect(page.notice()).toBeNull();
        expect(
          page.container.querySelector('[data-testid="vibe-board-status-unreachable"]'),
        ).toBeNull();
        expect(
          page.container
            .querySelector('[data-testid="vibe-board-status-badge"]')
            ?.getAttribute("data-status-kind"),
        ).toBe("paused");
      } finally {
        await page.unmount();
      }
    });

    it("marks statuses out of date through a reconnect until the next overview arrives", async () => {
      fixture.overviewResult = AsyncResult.success({
        boards: [makeBoardSummary("proj-remote", { status: "paused" })],
      });
      const page = await mount();
      try {
        fixture.connection = { phase: "reconnecting", lostConnectionAt: START };
        await page.publish();
        await page.advance(3_000);
        expect(page.notice()?.dataset.status).toBe("stale");
        expect(
          page.container.querySelector('[data-testid="vibe-overview-stale-badge"]'),
        ).not.toBeNull();
        expect(
          page.container
            .querySelector('[data-testid="vibe-board-status-badge"]')
            ?.getAttribute("data-status-kind"),
        ).toBe("paused");

        fixture.connection = { phase: "connected" };
        await page.publish();
        expect(page.notice()?.dataset.status).toBe("stale");

        fixture.overviewResult = AsyncResult.success({
          boards: [makeBoardSummary("proj-remote", { status: "paused", maxConcurrentAgents: 3 })],
        });
        await page.publish();
        expect(page.notice()?.dataset.status).toBe("updated");
        expect(
          page.container.querySelector('[data-testid="vibe-overview-stale-badge"]'),
        ).toBeNull();
        await page.advance(4_000);
        expect(page.notice()).toBeNull();
      } finally {
        await page.unmount();
      }
    });
  });

  describe("project quick actions", () => {
    const environmentId = "env-1" as EnvironmentId;
    const acme = "proj-acme" as ProjectId;
    const studio = "proj-studio" as ProjectId;
    // Local time, like the presets: a Thursday morning.
    const now = new Date(2026, 11, 10, 10, 0, 0);
    const inHours = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();
    let container: HTMLDivElement;
    let root: ReturnType<typeof createRoot>;

    beforeEach(() => {
      vi.useFakeTimers({ now });
      fixture.configs = new Map([
        [
          "env-1",
          { vibeBoards: true, vibeBoardSnooze: true, environment: { label: "Studio Mac" } },
        ],
      ]);
      fixture.projects = [
        { environmentId, id: acme, title: "Acme", workspaceRoot: "/Users/me/acme" },
        { environmentId, id: studio, title: "Studio", workspaceRoot: "/Users/me/studio" },
      ];
      setBoards({});
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    });

    afterEach(async () => {
      await act(async () => root.unmount());
      container.remove();
      vi.useRealTimers();
    });

    /** Overview summaries for both projects; Studio always stays plain. */
    function setBoards(acmeOverrides: Partial<VibeBoardSummary>) {
      fixture.overviewResult = AsyncResult.success({
        boards: [makeBoardSummary(acme, acmeOverrides), makeBoardSummary(studio)],
      });
    }
    const publishBoards = (overrides: Partial<VibeBoardSummary>) =>
      act(async () => {
        setBoards(overrides);
        publishFixture();
      });
    const settle = (ms = 50) => act(async () => vi.advanceTimersByTimeAsync(ms));
    const render = async () => {
      await act(async () =>
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        ),
      );
      await settle();
    };

    const cardIn = (scope: ParentNode, name: string) =>
      [...scope.querySelectorAll<HTMLElement>('[data-slot="vibe-project-card"]')].find(
        (card) =>
          card.querySelector('[data-testid="vibe-overview-project-title"]')?.textContent === name,
      );
    const card = (name = "Acme") => cardIn(container, name)!;
    const cardButton = (name = "Acme") => card(name).querySelector("button")!;
    const menuButton = (name = "Acme") =>
      card(name).querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    const grid = () => container.querySelector('[data-slot="vibe-overview-grid"]');
    const shelf = () => container.querySelector('[data-slot="vibe-overview-snoozed-shelf"]');
    const shelfToggle = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="vibe-overview-snoozed-toggle"]')!;
    const menu = () => document.querySelector<HTMLElement>('[role="menu"][data-open]');
    const items = () => [...(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const item = (label: string) =>
      items().find((entry) => entry.textContent?.startsWith(label)) as HTMLElement;
    const isDisabled = (element: HTMLElement) => element.getAttribute("aria-disabled") === "true";

    const fire = (target: Element, event: Event) =>
      act(async () => {
        target.dispatchEvent(event);
      });
    const pointer = (type: string, pointerType: string, x = 120, y = 80) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType,
        clientX: x,
        clientY: y,
      });
    const mouse = (type: string, x = 120, y = 80) =>
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, detail: 1 });
    const key = (target: Element, name: string) =>
      fire(target, new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    const click = async (target: HTMLElement) => {
      await act(async () => target.click());
      await settle();
    };
    const openMenu = async (name = "Acme") => {
      await click(menuButton(name));
      expect(menu()?.getAttribute("aria-label")).toBe(`Quick actions for ${name}`);
    };
    const choose = async (label: string, name = "Acme") => {
      await openMenu(name);
      await click(item(label));
    };
    const updates = () => fixture.updateBoard.mock.calls.map(([command]) => command);

    it("opens on a held finger, survives the finger lifting, and closes on the next tap outside", async () => {
      await render();
      const target = cardButton();
      await fire(target, pointer("pointerdown", "touch"));
      await settle(499);
      expect(menu()).toBeNull();
      await settle(1);
      expect(menu()?.getAttribute("aria-label")).toBe("Quick actions for Acme");

      // The browser sends these when the finger lifts, however long it rested.
      await settle(3_000);
      await fire(target, pointer("pointerup", "touch"));
      for (const type of ["mousedown", "mouseup", "click"]) await fire(target, mouse(type));
      await settle(500);
      expect(menu()).not.toBeNull();
      expect(fixture.navigate).not.toHaveBeenCalled();

      await fire(document.body, pointer("pointerdown", "touch", 5, 5));
      await fire(document.body, pointer("pointerup", "touch", 5, 5));
      await fire(document.body, mouse("mousedown", 5, 5));
      await settle(500);
      expect(menu()).toBeNull();

      // The hold leaves nothing behind that would swallow a keyboard press.
      await key(target, "Enter");
      await act(async () => target.click());
      expect(fixture.navigate).toHaveBeenCalledTimes(1);
    });

    it("treats a finger that scrolls as a scroll, and a quick tap as opening the board", async () => {
      await render();
      const target = cardButton();
      await fire(target, pointer("pointerdown", "touch"));
      await fire(target, pointer("pointermove", "touch", 120, 95));
      await settle(1_000);
      expect(menu()).toBeNull();

      await fire(target, pointer("pointerdown", "touch"));
      await fire(target, pointer("pointerup", "touch"));
      await fire(target, mouse("click"));
      await settle(1_000);
      expect(menu()).toBeNull();
      expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith({
        to: "/vibe/$environmentId/$projectId",
        params: { environmentId, projectId: acme },
      });
    });

    it("opens once on a right-click and on Android's own long-press event", async () => {
      await render();
      const target = cardButton("Studio");
      await fire(target, pointer("pointerdown", "mouse"));
      const rightClick = mouse("contextmenu");
      await fire(target, rightClick);
      await settle();
      expect(rightClick.defaultPrevented).toBe(true);
      expect(menu()?.getAttribute("aria-label")).toBe("Quick actions for Studio");
      // Electron pops its own menu for any contextmenu the page leaves alone.
      const nested = mouse("contextmenu");
      await fire(item("Open board"), nested);
      expect(nested.defaultPrevented).toBe(true);
      await key(menu()!, "Escape");
      await settle(500);
      expect(menu()).toBeNull();

      await fire(target, pointer("pointerdown", "touch"));
      await settle(300);
      await fire(target, mouse("contextmenu"));
      await settle(1_000);
      expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
      expect(fixture.navigate).not.toHaveBeenCalled();
    });

    it("works from the keyboard and gives focus back", async () => {
      await render();
      const button = menuButton();
      expect(button.getAttribute("aria-label")).toBe("Quick actions for Acme");
      expect(button.getAttribute("aria-expanded")).toBe("false");
      button.focus();
      await click(button);
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(items().map((entry) => entry.textContent)).toEqual([
        "Open board",
        "New request",
        "Project settings",
        "Pause",
        expect.stringMatching(/^In 1 hour/),
        expect.stringMatching(/^This evening/),
        expect.stringMatching(/^Tomorrow/),
        expect.stringMatching(/^Next week/),
      ]);
      await key(document.activeElement!, "ArrowDown");
      await settle();
      expect(document.activeElement).toBe(item("Open board"));
      await key(document.activeElement!, "ArrowDown");
      await settle();
      expect(document.activeElement).toBe(item("New request"));
      await key(document.activeElement!, "Escape");
      await settle(500);
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(button);

      // A menu key without a position hangs the menu from the button.
      await fire(cardButton(), mouse("contextmenu", 0, 0));
      await settle();
      expect(menu()).not.toBeNull();
      await key(document.activeElement!, "Escape");
      await settle(500);
      expect(document.activeElement).toBe(cardButton());
    });

    it("opens the board and its New request composer", async () => {
      await render();
      for (const [label, search] of [
        ["Open board", undefined],
        ["New request", { action: "new-request" }],
      ] as const) {
        fixture.navigate.mockClear();
        await choose(label);
        expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith({
          to: "/vibe/$environmentId/$projectId",
          params: { environmentId, projectId: acme },
          ...(search ? { search } : {}),
        });
        await settle(500);
      }
      expect(useVibeNavigationStore.getState().lastBoard).toEqual({
        environmentId,
        projectId: acme,
      });
    });

    describe("Project settings", () => {
      const buildBox = "env-2" as EnvironmentId;
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][data-open]');
      const nameInput = (index = 0) =>
        dialog()!.querySelectorAll<HTMLInputElement>('input[aria-label^="Project name"]')[index]!;
      const dialogButton = (label: string) =>
        [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent === label,
        )!;
      const publish = () => act(async () => publishFixture());
      const openSettings = async (name = "Acme") => {
        await choose("Project settings", name);
        await settle(500);
        expect(menu()).toBeNull();
        expect(dialog()?.textContent).toContain("Project settings");
      };
      const rightClickToSettings = async () => {
        const target = cardButton();
        await fire(target, pointer("pointerdown", "mouse"));
        await fire(target, mouse("contextmenu"));
        await settle();
        await click(item("Project settings"));
        await settle(500);
        expect(dialog()).not.toBeNull();
      };
      const rename = async (title: string) => {
        const input = nameInput();
        await act(async () => {
          input.focus();
          input.value = title;
          input.blur();
        });
      };

      beforeEach(() => {
        __resetClientSettingsPersistenceForTests();
        // Popups leave after their exit animation, once the next one has taken focus.
        const animation = () => ({
          finished: new Promise((resolve) => setTimeout(resolve, 100)),
          playState: "running",
        });
        vi.spyOn(Element.prototype, "getAnimations").mockImplementation(
          () => [animation()] as unknown as Animation[],
        );
        fixture.routerNavigate.mockReset();
        fixture.updateProject.mockClear();
        fixture.deleteProject.mockClear();
      });

      afterEach(() => vi.mocked(Element.prototype.getAnimations).mockRestore());

      it.each(["three-dots button", "right-click", "held finger"])(
        "opens over the dashboard for the chosen project from the %s",
        async (way) => {
          await render();
          const target = cardButton("Studio");
          if (way === "three-dots button") await click(menuButton("Studio"));
          else if (way === "right-click") await fire(target, mouse("contextmenu"));
          else {
            await fire(target, pointer("pointerdown", "touch"));
            await settle(500);
            await fire(target, pointer("pointerup", "touch"));
          }
          await settle();
          await click(item("Project settings"));
          await settle(500);

          expect(menu()).toBeNull();
          expect(nameInput().value).toBe("Studio");
          expect(dialog()?.textContent).toContain("/Users/me/studio");
          expect(dialog()?.textContent).toContain("Studio Mac");
          expect(dialog()?.textContent).not.toContain("/Users/me/acme");
          expect(fixture.navigate).not.toHaveBeenCalled();
          expect(fixture.routerNavigate).not.toHaveBeenCalled();
        },
      );

      it("shows and renames the project on the right computer when two share its id", async () => {
        fixture.configs.set(buildBox, { vibeBoards: true, environment: { label: "Build Box" } });
        fixture.projects = [
          { environmentId, id: acme, title: "Acme", workspaceRoot: "/Users/me/acme" },
          { environmentId: buildBox, id: acme, title: "Remote", workspaceRoot: "/srv/acme" },
        ];
        await render();
        await openSettings("Remote");
        expect(dialog()?.textContent).toContain("/srv/acme");
        expect(dialog()?.textContent).toContain("Build Box");
        expect(dialog()?.textContent).not.toContain("/Users/me/acme");
        await rename("Renamed");
        expect(fixture.updateProject).toHaveBeenCalledExactlyOnceWith({
          environmentId: buildBox,
          input: { projectId: acme, title: "Renamed" },
        });
      });

      it("opens for either card when one folder was added twice", async () => {
        fixture.projects = [
          { environmentId, id: acme, title: "Acme", workspaceRoot: "/Users/me/acme" },
          { environmentId, id: studio, title: "Studio", workspaceRoot: "/Users/me/acme" },
        ];
        await render();
        for (const name of ["Acme", "Studio"]) {
          await openSettings(name);
          expect(dialog()?.textContent).toContain("/Users/me/acme");
          await click(dialogButton("Close"));
          await settle(500);
        }
      });

      it("opens while the project's computer is offline", async () => {
        fixture.connection = { phase: "offline" };
        await render();
        await openSettings();
        expect(nameInput().value).toBe("Acme");
      });

      it("keeps focus inside after the menu is gone, and gives it back to the three-dots button", async () => {
        await render();
        for (const close of [
          () => key(document.activeElement!, "Escape"),
          () => click(dialogButton("Close")),
          () => fire(dialogButton("Close"), mouse("click")),
        ]) {
          await openSettings();
          expect(dialog()!.contains(document.activeElement)).toBe(true);
          await close();
          await settle(500);
          expect(dialog()).toBeNull();
          expect(document.activeElement).toBe(menuButton());
        }
        expect(fixture.navigate).not.toHaveBeenCalled();
      });

      it("after a right-click, gives the card focus for a keyboard close but not a mouse one", async () => {
        await render();
        for (const close of [
          () => key(document.activeElement!, "Escape"),
          // Enter on a button arrives as a click without a pointer.
          () => click(dialogButton("Close")),
        ]) {
          await rightClickToSettings();
          await close();
          await settle(500);
          expect(dialog()).toBeNull();
          expect(document.activeElement).toBe(cardButton());
          await act(async () => cardButton().blur());
        }

        await rightClickToSettings();
        await fire(dialogButton("Close"), mouse("click"));
        await settle(500);
        expect(dialog()).toBeNull();
        expect(card().contains(document.activeElement)).toBe(false);
      });

      it("follows the live name, so a rename can be undone", async () => {
        await render();
        await openSettings();
        await rename("Apex");
        fixture.projects = fixture.projects.map((project) =>
          project.id === acme ? { ...project, title: "Apex" } : project,
        );
        await publish();
        expect(nameInput().value).toBe("Apex");
        await rename("Acme");
        expect(fixture.updateProject.mock.calls.map(([command]) => command)).toEqual([
          { environmentId, input: { projectId: acme, title: "Apex" } },
          { environmentId, input: { projectId: acme, title: "Acme" } },
        ]);
      });

      it("shows every grouped entry and saves a grouping rule", async () => {
        const repositoryIdentity = { canonicalKey: "example.com/acme" };
        fixture.projects = fixture.projects.map((project) => ({ ...project, repositoryIdentity }));
        await render();
        await openSettings();
        expect(nameInput(0).value).toBe("Acme");
        expect(nameInput(1).value).toBe("Studio");

        const rule = dialog()!.querySelector<HTMLElement>('[aria-label^="Grouping rule"]')!;
        await fire(rule, mouse("mousedown"));
        await click(rule);
        const separate = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
          (option) => option.textContent === "Keep separate",
        )!;
        await key(separate, "Enter");
        await click(separate);
        expect(getClientSettings().sidebarProjectGroupingOverrides).toEqual({
          "env-1:/Users/me/acme": "separate",
        });
        await settle(500);
        // Still the project it was opened for, now on its own.
        expect(nameInput(0).value).toBe("Acme");
        expect(nameInput(1)).toBeUndefined();
      });

      it("asks before removing, and stays on the dashboard either way", async () => {
        await render();
        const askToRemove = async () => {
          await openSettings();
          await click(dialogButton("Remove project"));
          await settle(500);
          expect(dialog()?.textContent).toContain("Remove “Acme”?");
          expect(dialog()!.contains(document.activeElement)).toBe(true);
        };
        await askToRemove();
        await click(dialogButton("Cancel"));
        await settle(500);
        expect(dialog()).toBeNull();
        expect(document.activeElement).toBe(menuButton());
        expect(fixture.deleteProject).not.toHaveBeenCalled();

        await askToRemove();
        await click(dialogButton("Remove project"));
        await settle(500);
        expect(dialog()).toBeNull();
        expect(fixture.deleteProject).toHaveBeenCalledExactlyOnceWith({
          environmentId,
          input: { projectId: acme, force: true },
        });
        expect(fixture.navigate).not.toHaveBeenCalled();
        expect(fixture.routerNavigate).not.toHaveBeenCalled();
      });

      it("keeps removing a whole group after its first entry has left the dashboard", async () => {
        const repositoryIdentity = { canonicalKey: "example.com/acme" };
        fixture.projects = fixture.projects.map((project) => ({ ...project, repositoryIdentity }));
        fixture.deleteProject.mockImplementationOnce(async () => {
          fixture.projects = fixture.projects.filter((project) => project.id !== acme);
          publishFixture();
          return AsyncResult.success({});
        });
        await render();
        await openSettings();
        await click(dialogButton("Remove all entries"));
        await settle(500);
        await click(dialogButton("Remove all entries"));
        await settle(500);
        expect(fixture.deleteProject.mock.calls.map(([command]) => command)).toEqual([
          { environmentId, input: { projectId: acme, force: true } },
          { environmentId, input: { projectId: studio, force: true } },
        ]);
        expect(dialog()).toBeNull();
      });

      it("opens the project's usage and storage page", async () => {
        await render();
        await openSettings();
        await click(dialogButton("Usage and storage"));
        expect(fixture.routerNavigate).toHaveBeenCalledExactlyOnceWith({
          to: "/settings/projects/$environmentId/$projectId",
          params: { environmentId, projectId: acme },
        });
      });

      it("closes when its project is removed elsewhere, and does not reopen", async () => {
        await render();
        await openSettings();
        const before = fixture.projects;
        fixture.projects = before.filter((project) => project.id !== acme);
        await publish();
        await settle(500);
        expect(dialog()).toBeNull();
        fixture.projects = before;
        await publish();
        await settle(500);
        expect(dialog()).toBeNull();
      });
    });

    it("pauses and resumes by explicit status, once per request, and follows the live board", async () => {
      await render();
      let finish = (_result: unknown) => {};
      fixture.updateBoard.mockImplementationOnce(
        () => new Promise((resolve) => (finish = resolve)),
      );
      await choose("Pause");
      expect(updates()).toEqual([{ environmentId, input: { projectId: acme, status: "paused" } }]);
      // Reopened while the pause is still saving.
      await openMenu();
      expect(isDisabled(item("Pause"))).toBe(true);
      await click(item("Pause"));
      expect(updates()).toHaveLength(1);

      await act(async () => finish(AsyncResult.success({})));
      await publishBoards({ status: "paused" });
      // The open menu relabels itself.
      expect(item("Pause")).toBeUndefined();
      expect(isDisabled(item("Resume"))).toBe(false);
      await click(item("Resume"));
      expect(updates().at(-1)).toEqual({
        environmentId,
        input: { projectId: acme, status: "running" },
      });
      expect(fixture.navigate).not.toHaveBeenCalled();
    });

    it("reports a change that failed, but not one the app interrupted", async () => {
      await render();
      fixture.updateBoard.mockResolvedValueOnce(AsyncResult.fail(new Error("Disk is full")));
      await choose("Pause");
      expect(fixture.toasts).toEqual([
        expect.objectContaining({
          type: "error",
          title: "Could not pause Acme",
          description: "Disk is full",
        }),
      ]);
      await settle(500);
      fixture.updateBoard.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
      await choose("Pause");
      expect(fixture.toasts).toHaveLength(1);
    });

    it("keeps navigation but disables changes while the computer is unreachable or still loading", async () => {
      fixture.connection = { phase: "reconnecting" };
      await render();
      await openMenu();
      expect(menu()?.textContent).toContain("Studio Mac is not connected");
      for (const label of ["Pause", "In 1 hour", "Tomorrow"]) {
        expect(isDisabled(item(label)), label).toBe(true);
        await click(item(label));
      }
      expect(updates()).toEqual([]);
      expect(isDisabled(item("Open board"))).toBe(false);

      fixture.connection = { phase: "connected" };
      fixture.overviewResult = AsyncResult.success({ boards: [makeBoardSummary(acme)] });
      await act(async () => publishFixture());
      expect(isDisabled(item("Pause"))).toBe(false);
      expect(menu()?.textContent).not.toContain("not connected");
    });

    it("waits for the board's real status before offering a change", async () => {
      fixture.overviewResult = AsyncResult.initial(true);
      await render();
      await openMenu();
      expect(menu()?.textContent).toContain("Loading this board");
      expect(isDisabled(item("Pause"))).toBe(true);
      expect(isDisabled(item("New request"))).toBe(false);
    });

    it("offers no snooze on a computer that cannot store one", async () => {
      fixture.configs = new Map([
        ["env-1", { vibeBoards: true, environment: { label: "Studio Mac" } }],
      ]);
      await render();
      await openMenu();
      expect(items().map((entry) => entry.textContent)).toEqual([
        "Open board",
        "New request",
        "Project settings",
        "Pause",
      ]);
      expect(menu()?.textContent).not.toContain("Snooze");
    });

    it("closes when its project is removed", async () => {
      await render();
      await openMenu();
      await act(async () => {
        fixture.projects = fixture.projects.filter((project) => project.id !== acme);
        publishFixture();
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        );
      });
      await settle(500);
      expect(menu()).toBeNull();
    });

    it("snoozes into a collapsed shelf, keeps focus nearby, and undoes from the toast", async () => {
      await render();
      expect(shelf()).toBeNull();
      menuButton().focus();
      const snoozedUntil = new Date(Date.now() + 3_600_000).toISOString();
      await choose("In 1 hour");
      expect(updates()).toEqual([{ environmentId, input: { projectId: acme, snoozedUntil } }]);
      expect(fixture.toasts[0]).toMatchObject({ type: "success", description: "Acme" });
      expect(fixture.toasts[0]?.title).toMatch(/^Snoozed until /);
      await settle(500);
      expect(document.activeElement).toBe(menuButton());

      await publishBoards({ snoozedUntil });
      expect(cardIn(grid()!, "Acme")).toBeUndefined();
      expect(cardIn(grid()!, "Studio")).toBeDefined();
      expect(shelfToggle().textContent).toBe("Snoozed1");
      expect(shelfToggle().getAttribute("aria-expanded")).toBe("false");
      expect(cardIn(shelf()!, "Acme")).toBeUndefined();
      expect(document.activeElement).toBe(shelfToggle());

      fixture.updateBoard.mockClear();
      await act(async () => fixture.toasts[0]!.actionProps!.onClick!());
      expect(updates()).toEqual([
        { environmentId, input: { projectId: acme, snoozedUntil: null } },
      ]);
    });

    it("leaves focus alone when a held finger snoozes a project", async () => {
      await render();
      await fire(cardButton(), pointer("pointerdown", "touch"));
      await settle(500);
      await fire(cardButton(), pointer("pointerup", "touch"));
      await fire(item("In 1 hour"), pointer("pointerdown", "touch"));
      await fire(item("In 1 hour"), pointer("pointerup", "touch"));
      await fire(item("In 1 hour"), mouse("click"));
      await settle(500);
      expect(updates()).toHaveLength(1);
      expect(menu()).toBeNull();
      await publishBoards({ snoozedUntil: inHours(1) });
      expect(shelfToggle()).not.toBeNull();
      expect(document.activeElement).toBe(document.body);
    });

    it("unsnoozes from the shelf card and from its menu", async () => {
      setBoards({ snoozedUntil: inHours(23), status: "paused" });
      await render();
      await click(shelfToggle());
      expect(useVibeNavigationStore.getState().snoozedShelfExpanded).toBe(true);
      const parked = cardIn(shelf()!, "Acme")!;
      expect(parked.textContent).toMatch(/Wakes tomorrow 9:00/);
      expect(parked.textContent).toContain("Paused");

      await openMenu();
      expect(item("Unsnooze")).toBeDefined();
      expect(item("Resume")).toBeDefined();
      expect(item("Tomorrow")).toBeUndefined();
      await click(item("Unsnooze"));
      await settle(500);
      const wake = { environmentId, input: { projectId: acme, snoozedUntil: null } };
      expect(updates()).toEqual([wake]);

      const unsnooze = parked.querySelector<HTMLButtonElement>('[aria-label="Unsnooze Acme"]')!;
      unsnooze.focus();
      await click(unsnooze);
      expect(updates()).toEqual([wake, wake]);
      expect(fixture.navigate).not.toHaveBeenCalled();

      await publishBoards({ snoozedUntil: null, status: "paused" });
      expect(shelf()).toBeNull();
      expect(cardIn(grid()!, "Acme")).toBeDefined();
      expect(document.activeElement).toBe(menuButton());
    });

    it("wakes a project on time without a server push, and ignores unreadable times", async () => {
      setBoards({ snoozedUntil: inHours(1.255) });
      await render();
      expect(shelfToggle().textContent).toBe("Snoozed1");
      await settle(1.25 * 3_600_000);
      expect(shelf()).not.toBeNull();
      await settle(20_000);
      expect(shelf()).toBeNull();
      expect(cardIn(grid()!, "Acme")).toBeDefined();

      await publishBoards({ snoozedUntil: "soon" });
      expect(shelf()).toBeNull();
    });

    it("does not spin on a wake time beyond the browser's timer limit", async () => {
      setBoards({ snoozedUntil: inHours(24 * 60) });
      await render();
      const timers = vi.spyOn(window, "setTimeout");
      await settle(5_000);
      expect(timers.mock.calls.length).toBeLessThan(5);
      expect(shelfToggle().textContent).toBe("Snoozed1");
      timers.mockRestore();
    });

    it("lists the soonest wake first and says so when every project is snoozed", async () => {
      fixture.overviewResult = AsyncResult.success({
        boards: [
          makeBoardSummary(acme, { snoozedUntil: inHours(48) }),
          makeBoardSummary(studio, { snoozedUntil: inHours(2) }),
        ],
      });
      useVibeNavigationStore.setState({ snoozedShelfExpanded: true });
      await render();
      expect(grid()).toBeNull();
      expect(container.textContent).toContain("All your projects are snoozed.");
      expect(
        [...shelf()!.querySelectorAll('[data-testid="vibe-overview-project-title"]')].map(
          (title) => title.textContent,
        ),
      ).toEqual(["Studio", "Acme"]);
    });
  });

  it("orders Working column waits ahead of queued and empty cards without consuming agent slots", async () => {
    const cases = [
      ["Empty", {}],
      ["Queued", { queued: 1 }],
      ["Resources", { waitingResource: 11 }],
      ["Merge", { waitingMerge: 1 }],
      ["Active", { working: 1, waitingResource: 1, waitingMerge: 1 }],
    ] as const;
    fixture.projects = cases.map(([title]) => ({
      environmentId: "env-1" as EnvironmentId,
      id: title as ProjectId,
      title,
      workspaceRoot: "/projects/" + title,
    }));
    fixture.boards = cases.map(([title, counts]) =>
      makeBoardSummary(title, { counts: { ...makeBoardSummary(title).counts, ...counts } }),
    );
    fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });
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
      const cards = [...container.querySelectorAll("button")].filter((card) =>
        card.querySelector('[data-testid="vibe-board-status-badge"]'),
      );
      const titles = cards.map(
        (card) => card.querySelector('[data-testid="vibe-overview-project-title"]')?.textContent,
      );
      expect(titles.slice(0, 3).sort()).toEqual(["Active", "Merge", "Resources"]);
      expect(titles.slice(3)).toEqual(["Queued", "Empty"]);
      for (const [name, label, copy] of [
        ["Resources", "Waiting", "11 items waiting for host resources"],
        ["Merge", "Waiting", "1 item waiting for another item, a chat or a time"],
        [
          "Active",
          "Running",
          "1 active agent running · 1 item waiting for host resources · 1 item waiting for another item, a chat or a time",
        ],
        ["Queued", "Idle", "Board is enabled and idle — no active agents"],
        ["Empty", "Idle", "Board is enabled and idle — no active agents"],
      ] as const) {
        const card = cards[titles.indexOf(name)]!;
        const badge = card.querySelector('[data-testid="vibe-board-status-badge"]')!;
        expect(badge.querySelector("span[aria-hidden]")?.textContent).toBe(label);
        expect(badge.querySelector(".sr-only")?.textContent).toBe(copy);
        expect(card.textContent).toContain(name === "Active" ? "1/ 2 agents" : "0/ 2 agents");
      }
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
        counts: { queued: 0, working: 0, reviewing: 1, merging: 0, done: 0, needsYou: 0 },
        activeTitles: ["Review changes"],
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
        const visibleLabel = badge?.querySelector<HTMLElement>('span[aria-hidden="true"]');
        const srDescription = badge?.querySelector<HTMLElement>(".sr-only");
        return {
          title: card.querySelector('[data-testid="vibe-overview-project-title"]')?.textContent,
          badge: visibleLabel?.textContent?.trim(),
          srDescription: srDescription?.textContent?.trim(),
          hasAriaLabel: badge?.hasAttribute("aria-label"),
          hasNativeTitle: badge?.hasAttribute("title"),
          iconAriaHidden: icon?.getAttribute("aria-hidden"),
        };
      });

      expect(summary).toEqual([
        {
          title: "Gamma Active",
          badge: "Running",
          srDescription: "2 active agents running",
          hasAriaLabel: false,
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Zeta Draining",
          badge: "Pausing",
          srDescription: "Board is paused — 1 active agent finishing",
          hasAriaLabel: false,
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Epsilon Reviewing",
          badge: "Running",
          srDescription: "1 active agent running",
          hasAriaLabel: false,
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Beta Unopened",
          badge: "Idle",
          srDescription: "Board is enabled and idle — no active agents",
          hasAriaLabel: false,
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Alpha Empty",
          badge: "Idle",
          srDescription: "Board is enabled and idle — no active agents",
          hasAriaLabel: false,
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
        {
          title: "Delta Paused",
          badge: "Paused",
          srDescription: "Board is paused — queued items will not start automatically",
          hasAriaLabel: false,
          hasNativeTitle: false,
          iconAriaHidden: "true",
        },
      ]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  defineTest(
    "shows dashboard providers for the current assignment and falls back only when idle",
    async () => {
      const page = inBrowser ? (await import("vite-plus/test/browser")).page : null;
      if (page) await import("../../index.css");
      fixture.configs.get("env-1")!.providers = [
        { instanceId: "one", driver: "codex" },
        { instanceId: "two", driver: "codex" },
        { instanceId: "three", driver: "claudeAgent" },
        { instanceId: "custom", driver: "local" },
        { instanceId: "four", driver: "cursor" },
      ];
      const projectId = "alpha" as ProjectId;
      fixture.projects = [
        {
          id: projectId,
          title: "Alpha",
          environmentId: "env-1" as EnvironmentId,
          workspaceRoot: "/tmp/alpha",
          defaultModelSelection: { instanceId: "three" },
        },
      ];
      function setUsage(providerUsage: NonNullable<VibeBoardSummary["providerUsage"]>) {
        fixture.boards = [makeBoardSummary(projectId, { providerUsage })];
        fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });
      }
      setUsage({
        source: "selected",
        instanceIds: ["one", "two", "custom", "four"] as ProviderInstanceId[],
        useProjectDefault: true,
      });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const logos = () =>
        container.querySelector<HTMLElement>('[data-slot="vibe-project-providers"]');
      const label = () => logos()?.querySelector(".sr-only")?.textContent;
      const dark = document.documentElement.classList.contains("dark");
      try {
        await act(async () =>
          root.render(
            <TooltipProvider delay={0}>
              <SidebarProvider>
                <VibeOverviewPage />
              </SidebarProvider>
            </TooltipProvider>,
          ),
        );
        expect(label()).toBe("Selected providers: Codex, Claude, Local, Cursor");
        expect(logos()?.textContent).toContain("LO+1");
        const button = logos()!.closest("button")!;
        expect(button.querySelector("button")).toBeNull();
        button.focus();
        expect(document.activeElement).toBe(button);
        if (page) {
          for (const width of [1280, 320])
            for (const isDark of [false, true]) {
              document.documentElement.classList.toggle("dark", isDark);
              await act(async () => page.viewport(width, 760));
              expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth + 1);
              expect(logos()!.getBoundingClientRect().height).toBeLessThanOrEqual(18);
            }
          const { userEvent } = await import("vite-plus/test/browser");
          await act(async () => userEvent.hover(logos()!));
          await vi.waitFor(() =>
            expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
              label(),
            ),
          );
          await act(async () => userEvent.unhover(logos()!));
        }
        fixture.threads = [
          { id: "prior", archivedAt: null, modelSelection: { instanceId: "custom" } },
          {
            id: "current",
            archivedAt: null,
            modelSelection: { instanceId: "three" },
            session: { status: "running", providerInstanceId: "one" },
          },
        ];
        setUsage({ source: "active", threadIds: ["current"] as ThreadId[] });
        await act(async () => publishFixture());
        expect(label()).toBe("Active providers: Codex");
        fixture.threads = [
          {
            ...fixture.threads.at(-1)!,
            session: { status: "running", providerInstanceId: "three" },
          },
        ];
        await act(async () => publishFixture());
        expect(label()).toBe("Active providers: Claude");
        await act(async () => logos()!.click());
        expect(fixture.navigate).toHaveBeenCalledOnce();
        fixture.threads = [
          {
            ...fixture.threads.at(-1)!,
            session: { status: "running", providerInstanceId: "missing" },
          },
        ];
        await act(async () => publishFixture());
        expect(logos()).toBeNull();
        fixture.threads = [];
        await act(async () => publishFixture());
        expect(logos()).toBeNull();
      } finally {
        await act(async () => root.unmount());
        container.remove();
        document.documentElement.classList.toggle("dark", dark);
      }
    },
  );

  defineTest("updates Needs You and Queued together when a ticket changes lanes", async () => {
    const id = "Acme" as ProjectId;
    fixture.projects = [
      { environmentId: "env-1" as EnvironmentId, id, title: "Acme", workspaceRoot: "/acme" },
    ];
    const board = makeBoardSummary(id);
    const update = (needsYou: number, queued: number) => {
      fixture.overviewResult = AsyncResult.success({
        boards: [
          {
            ...board,
            counts: {
              ...board.counts,
              needsYou,
              queued,
              scheduled: 1,
              working: 2,
              waitingMerge: 1,
            },
          },
        ],
      });
    };
    update(1, 1);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider delay={0}>
            <SidebarProvider>
              <VibeOverviewPage />
            </SidebarProvider>
          </TooltipProvider>,
        ),
      );
      const tile = container.querySelector<HTMLElement>('[data-slot="vibe-overview-queue-tile"]')!;
      const counts = tile.firstElementChild!;
      expect(tile.tabIndex).toBe(-1);
      expect(counts.getAttribute("aria-hidden")).toBe("true");
      expect(counts.textContent).toBe("0 • 1");
      expect(tile.querySelector(".sr-only")?.textContent).toBe(
        "0 queued. 1 item needs your attention.",
      );
      for (const [needsYou, queued, expected] of [
        [0, 4, "3"],
        [0, 1, "0"],
        [2, 1, "0 • 2"],
        [2, 4, "3 • 2"],
        [0, 4, "3"],
        [12, 35, "34 • 12"],
      ] as const) {
        update(needsYou, queued);
        await act(async () => publishFixture());
        expect(counts.textContent).toBe(expected);
        expect(counts.firstElementChild?.textContent).toBe(String(queued - 1));
        expect(counts.childElementCount).toBe(needsYou > 0 ? 2 : 1);
        expect(counts.querySelector(".text-yellow-800")?.textContent).toBe(
          needsYou > 0 ? String(needsYou) : undefined,
        );
        expect(
          container.querySelector('[data-slot="vibe-overview-working-tile"] span')?.textContent,
        ).toBe("2 • 1");
      }
      expect(tile.querySelector(".sr-only")?.textContent).toBe(
        "34 queued. 12 items need your attention.",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  defineTest("shows active and waiting counts separately on dashboard Working tiles", async () => {
    const page = inBrowser ? (await import("vite-plus/test/browser")).page : null;
    if (page) await import("../../index.css");
    const cases = [
      ["Alpha", { working: 6 }, "6"],
      ["Beta", { working: 5, waitingResource: 1, needsYou: 12, queued: 34 }, "5 • 1"],
      [
        "Gamma",
        { working: 0, waitingResource: 1, waitingMerge: 1, needsYou: 200, queued: 300 },
        "0 • 2",
      ],
      ["Delta", { working: 1, waitingMerge: 2, queued: 3 }, "1 • 2"],
      ["Epsilon", { working: 3, waitingResource: 1, waitingMerge: 1, reviewing: 1 }, "3 • 2"],
    ] as const;
    fixture.projects = cases.map(([title]) => ({
      title,
      environmentId: "env-1" as EnvironmentId,
      id: title as ProjectId,
      workspaceRoot: "/tmp/" + title,
    }));
    fixture.boards = cases.map(([id, counts]) =>
      makeBoardSummary(id, { counts: { ...makeBoardSummary(id).counts, ...counts } }),
    );
    fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const dark = document.documentElement.classList.contains("dark");
    const html = document.documentElement;
    const hadNoTransitions = html.classList.contains("no-transitions");
    html.classList.add("no-transitions");
    try {
      await act(async () =>
        root.render(
          <TooltipProvider delay={0}>
            <SidebarProvider>
              <VibeOverviewPage />
            </SidebarProvider>
          </TooltipProvider>,
        ),
      );
      const tileFor = (name: string) =>
        [...container.querySelectorAll('[data-slot="vibe-project-card"]')]
          .find((node) => node.textContent?.includes(name))!
          .querySelector<HTMLElement>('[data-slot="vibe-overview-working-tile"]')!;
      for (const [name, , label] of cases) {
        const tile = tileFor(name);
        expect(tile.querySelector("span")?.textContent).toBe(label);
        expect(tile.querySelector("button")).toBeNull();
        expect(tile.tabIndex).toBe(-1);
      }
      expect(tileFor("Gamma").querySelector(".sr-only")?.textContent).toBe(
        "0 working, 2 waiting, 2 total. Agent slots in use: 200 of 2.",
      );
      expect(tileFor("Alpha").querySelector(".sr-only")?.textContent).toBe(
        "6 working, 0 waiting, 6 total. Agent slots in use: 6 of 2.",
      );
      // Reviews and Needs you items hold slots too, and the tooltip matches the card's own agents line.
      expect(tileFor("Epsilon").querySelector(".sr-only")?.textContent).toBe(
        "3 working, 2 waiting, 5 total. Agent slots in use: 4 of 2.",
      );
      expect(tileFor("Epsilon").closest('[data-slot="vibe-project-card"]')?.textContent).toContain(
        "4/ 2 agents",
      );
      if (page) {
        const { userEvent } = await import("vite-plus/test/browser");
        const tooltip = () => document.querySelector('[data-slot="tooltip-popup"]');
        const settle = async () => {
          await act(
            async () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              ),
          );
        };
        for (const width of [1280, 320]) {
          await act(async () => page.viewport(width, 760));
          for (const theme of ["light", "dark"]) {
            document.documentElement.classList.toggle("dark", theme === "dark");
            for (const [name] of cases) {
              const value = tileFor(name).firstElementChild!;
              expect(value.scrollWidth).toBeLessThanOrEqual(value.clientWidth + 1);
            }
            const large = tileFor("Gamma")
              .closest("button")!
              .querySelector('[data-slot="vibe-overview-queue-tile"]')!.firstElementChild!;
            expect(large.textContent).toBe("300 • 200");
            expect(large.scrollWidth).toBeLessThanOrEqual(large.clientWidth + 1);
            // Linux fallback fonts can make the same digits wider than on macOS.
            const grid = large.parentElement!.parentElement!;
            (large as HTMLElement).style.letterSpacing = "1px";
            expect(large.scrollWidth).toBeLessThanOrEqual(large.clientWidth + 1);
            expect(grid.scrollWidth).toBeLessThanOrEqual(grid.clientWidth + 1);
            (large as HTMLElement).style.removeProperty("letter-spacing");
            const beta = tileFor("Beta");
            const queue = beta
              .closest("button")!
              .querySelector<HTMLElement>('[data-slot="vibe-overview-queue-tile"]')!;
            const counts = queue.firstElementChild!;
            expect(counts.textContent).toBe("34 • 12");
            expect(counts.scrollWidth).toBeLessThanOrEqual(counts.clientWidth + 1);
            const waitingColor = getComputedStyle(beta.querySelector("span span")!).color;
            const empty = tileFor("Alpha")
              .closest("button")!
              .querySelector('[data-slot="vibe-overview-queue-tile"]')!.firstElementChild!;
            expect(empty.textContent).toBe("0");
            expect(empty.childElementCount).toBe(1);
            expect(getComputedStyle(empty.firstElementChild!).color).toBe(
              getComputedStyle(counts.firstElementChild!).color,
            );
            const solo = tileFor("Delta")
              .closest("button")!
              .querySelector('[data-slot="vibe-overview-queue-tile"]')!.firstElementChild!;
            expect(solo.textContent).toBe("3");
            expect(getComputedStyle(solo.firstElementChild!).color).toBe(
              getComputedStyle(empty.firstElementChild!).color,
            );
            expect(counts.firstElementChild?.textContent).toBe("34");
            expect(getComputedStyle(counts.firstElementChild!).color).toBe(
              theme === "dark" ? "rgb(255, 255, 255)" : getComputedStyle(counts).color,
            );
            expect(counts.lastElementChild?.textContent).toBe("12");
            expect(getComputedStyle(counts.lastElementChild!).color).toBe(waitingColor);
            expect(getComputedStyle(counts).color).not.toBe(waitingColor);
            await act(async () => userEvent.hover(queue));
            await settle();
            await vi.waitFor(() =>
              expect(tooltip()?.textContent).toBe("34 queued. 12 items need your attention."),
            );
            if (import.meta.env.VITE_CAPTURE_QUEUE === "1") {
              await page.screenshot({
                path: `../../../../../.solla-cache/counts/queue-${theme}-${width}.png`,
              });
            }
            await act(async () => userEvent.unhover(queue));
            await settle();
            await vi.waitFor(() => expect(tooltip()).toBeNull());
            expect(getComputedStyle(beta.querySelector("span span")!).color).not.toBe(
              getComputedStyle(beta.querySelector("span")!).color,
            );
            await act(async () => userEvent.hover(beta));
            await settle();
            await vi.waitFor(() =>
              expect(tooltip()?.textContent).toBe(
                "5 working, 1 waiting, 6 total. Agent slots in use: 17 of 2.",
              ),
            );
            if (import.meta.env.VITE_CAPTURE_WORKING === "1") {
              await page.screenshot({
                path: `../../../../../.solla-cache/counts/${theme}-${width}.png`,
              });
            }
            await act(async () => userEvent.unhover(beta));
            await settle();
            await vi.waitFor(() => expect(tooltip()).toBeNull());
          }
        }
        await act(async () => userEvent.keyboard("{Tab}"));
        const button = tileFor("Delta").closest("button")!;
        await act(async () => button.focus());
        await vi.waitFor(() =>
          expect(tooltip()?.textContent).toBe(
            "1 working, 2 waiting, 3 total. Agent slots in use: 1 of 2.",
          ),
        );
        await act(async () => userEvent.keyboard("{Escape}"));
        await vi.waitFor(() => expect(tooltip()).toBeNull());
        expect(document.activeElement).toBe(button);
        await act(async () => userEvent.keyboard("{Enter}"));
        expect(fixture.navigate).toHaveBeenCalledOnce();
      }
    } finally {
      html.classList.toggle("no-transitions", hadNoTransitions);
      html.classList.toggle("dark", dark);
      await act(async () => root.unmount());
      container.remove();
    }
  });

  defineTest(
    "updates deployment estimates independently and clears finished overview bars",
    async () => {
      if (inBrowser) await import("../../index.css");
      fixture.projects = ["Alpha", "Beta"].map((title) => ({
        title,
        environmentId: "env-1" as EnvironmentId,
        id: title as ProjectId,
        workspaceRoot: "/tmp/" + title,
      }));
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const now = Date.now();
      const eta = (id: string, minutes: number) => ({
        releaseId: id as VibeReleaseId,
        deployStatus: "running" as const,
        deployStartedAt: new Date(now - 600000).toISOString(),
        deployEstimatedCompletionAt: new Date(now + minutes * 60000).toISOString(),
      });
      const render = async (count: number, minutes?: number) => {
        fixture.boards = [
          makeBoardSummary("Alpha", {
            activeDeployCount: count,
            ...(minutes ? { activeDeploy: eta("A", minutes) } : {}),
          }),
          makeBoardSummary("Beta", {
            activeDeployCount: 1,
            activeDeploy: eta("B", 30),
            deployFailures: [
              {
                releaseId: "old" as VibeReleaseId,
                releaseVersion: null,
                at: new Date(now).toISOString(),
                error: "Failed",
              },
            ],
          }),
        ];
        fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });
        if (container.childElementCount) await act(async () => publishFixture());
        else
          await act(async () =>
            root.render(
              <SidebarProvider>
                <VibeOverviewPage />
              </SidebarProvider>,
            ),
          );
      };
      const card = (name: string) =>
        [...container.querySelectorAll<HTMLElement>('[data-slot="vibe-project-card"]')].find(
          (node) => node.textContent?.includes(name),
        )!;
      const value = (name: string) =>
        card(name)
          .querySelector('[role="progressbar"][aria-label="Estimated deployment progress"]')
          ?.getAttribute("aria-valuenow");
      try {
        await render(2, 10);
        expect(value("Alpha")).toBe("50");
        expect(value("Beta")).toBe("25");
        expect(card("Beta").textContent).toContain("1 deploy failed");
        expect(card("Beta").textContent).toContain("1 deployment in progress");
        expect(card("Alpha").textContent).toContain("2 deployments in progress");
        await render(2, 40);
        expect(value("Alpha")).toBe("20");
        await render(1);
        expect(value("Alpha")).toBeUndefined();
        expect(card("Alpha").textContent).toContain("1 deployment in progress");
        await render(0);
        expect(card("Alpha").textContent).not.toContain("deployment in progress");
        expect(value("Alpha")).toBeUndefined();
        expect(value("Beta")).toBe("25");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  it("shows Deploying badge during active deploys, counts merging under Done and active agents, and handles shipped vs failed-only review footers", async () => {
    fixture.projects = [
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-deploying" as ProjectId,
        title: "Acme Deploying",
        workspaceRoot: "/Users/me/acme-deploying",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-needs-you" as ProjectId,
        title: "Acme Needs You",
        workspaceRoot: "/Users/me/acme-needs-you",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-merging" as ProjectId,
        title: "Acme Merging",
        workspaceRoot: "/Users/me/acme-merging",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-shipped" as ProjectId,
        title: "Acme Shipped",
        workspaceRoot: "/Users/me/acme-shipped",
      },
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-revised-only" as ProjectId,
        title: "Acme Revised Only",
        workspaceRoot: "/Users/me/acme-revised-only",
      },
    ];

    fixture.boards = [
      makeBoardSummary("proj-deploying", {
        status: "paused",
        counts: { queued: 0, working: 0, reviewing: 0, merging: 0, done: 0, needsYou: 0 },
        activeDeployCount: 1,
      }),
      makeBoardSummary("proj-needs-you", {
        status: "running",
        counts: { queued: 0, working: 0, reviewing: 0, merging: 0, done: 0, needsYou: 1 },
      }),
      makeBoardSummary("proj-merging", {
        status: "running",
        counts: {
          queued: 0,
          working: 0,
          reviewing: 0,
          merging: 1,
          readyToRelease: 2,
          done: 3,
          needsYou: 0,
        },
        activeTitles: ["Ship release"],
      }),
      makeBoardSummary("proj-shipped", {
        status: "running",
        counts: { queued: 0, working: 0, reviewing: 0, merging: 0, done: 0, needsYou: 0 },
        reviewsPassed: 4,
        reviewsFailed: 1,
      }),
      makeBoardSummary("proj-revised-only", {
        status: "paused",
        counts: { queued: 0, working: 0, reviewing: 0, merging: 0, done: 0, needsYou: 0 },
        reviewsPassed: 0,
        reviewsFailed: 2,
      }),
    ];
    fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });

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
      expect(cards).toHaveLength(5);

      const byTitle = new Map(
        cards.map((card) => [
          card.querySelector('[data-testid="vibe-overview-project-title"]')?.textContent ?? "",
          card,
        ]),
      );

      // Boards holding active slots (including needsYou) sort first, ahead of deploying and idle boards.
      const orderedTitles = cards.map(
        (card) => card.querySelector('[data-testid="vibe-overview-project-title"]')?.textContent,
      );
      expect(orderedTitles).toEqual([
        "Acme Needs You",
        "Acme Merging",
        "Acme Deploying",
        "Acme Revised Only",
        "Acme Shipped",
      ]);

      // Deploying card shows "Deploying" badge via ARIA-valid sr-only description and paused indicator in footer.
      const deployingCard = byTitle.get("Acme Deploying")!;
      const deployingBadge = deployingCard.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(deployingBadge?.hasAttribute("aria-label")).toBe(false);
      expect(deployingBadge?.querySelector('span[aria-hidden="true"]')?.textContent?.trim()).toBe(
        "Deploying",
      );
      expect(deployingBadge?.querySelector(".sr-only")?.textContent?.trim()).toBe(
        "Deploying — 1 deployment queued or running (board is paused)",
      );
      expect(deployingCard.textContent).toContain("1 deployment in progress · Scheduler paused");

      // Merging card keeps Review at 0 (not merging, not readyToRelease), Staged at 3, and active agents at 1.
      const mergingCard = byTitle.get("Acme Merging")!;
      expect(mergingCard.textContent).toContain("1/ 2 agents");
      expect(mergingCard.textContent).toContain("0Review");
      expect(mergingCard.textContent).not.toContain("ready");
      expect(mergingCard.textContent).toContain("3Staged");

      // Shipped card has Staged at 0 but still shows its passed-reviews summary with green check icon.
      const shippedCard = byTitle.get("Acme Shipped")!;
      expect(shippedCard.textContent).toContain("0Staged");
      expect(shippedCard.textContent).toContain("4 passed · 1 revised");
      expect(shippedCard.querySelector("svg.text-emerald-500")).not.toBeNull();

      // Failed-only reviews card shows neutral revised count without a green checkmark or "0 passed".
      const revisedOnlyCard = byTitle.get("Acme Revised Only")!;
      expect(revisedOnlyCard.textContent).toContain("2 revised");
      expect(revisedOnlyCard.textContent).not.toContain("0 passed");
      expect(revisedOnlyCard.querySelector("svg.text-emerald-500")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders the host storage indicator scoped to the connected Vibe environment and opens the cleanup popover", async () => {
    const remoteEnvId = "remote-studio" as EnvironmentId;
    fixture.primaryEnvironmentId = "local-env" as EnvironmentId;
    fixture.configs = new Map([
      [remoteEnvId, { vibeBoards: true, environment: { label: "Remote Studio" } }],
    ]);
    fixture.hostVitalsByEnv = new Map([
      [
        remoteEnvId,
        {
          readAt: DateTime.makeUnsafe(0),
          battery: null,
          storage: { freeBytes: 42_000_000_000, totalBytes: 500_000_000_000 },
        },
      ],
    ]);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <SidebarProvider>
              <VibeOverviewPage />
            </SidebarProvider>
          </TooltipProvider>,
        ),
      );
      const header = container.querySelector<HTMLElement>('[data-slot="vibe-overview-header"]')!;
      const chip = header.querySelector<HTMLElement>(
        `[data-slot="host-vitals-chip"][data-environment-id="${remoteEnvId}"]`,
      );
      expect(chip).not.toBeNull();
      expect(chip?.textContent).toContain("42 GB");
      // Single connected environment renders the clean free-space reading without repeating the host name.
      expect(chip?.textContent).not.toContain("Remote Studio");
      expect(fixture.hostVitalsQueries).toContain(remoteEnvId);

      const trigger = chip?.querySelector<HTMLButtonElement>("button");
      expect(trigger).not.toBeNull();
      await act(async () => trigger?.click());
      expect(document.body.textContent).toContain("Free up storage space");
      expect(document.body.textContent).toContain("Dedicated workspace on Remote Studio");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("prioritizes the active Vibe environment and shows labeled storage chips for multiple connected environments", async () => {
    const envA = "env-local" as EnvironmentId;
    const envB = "env-remote" as EnvironmentId;
    const envC = "env-build" as EnvironmentId;

    expect(
      orderVibeOverviewEnvironments({
        environments: [
          { environmentId: envA, label: "Studio Mac" },
          { environmentId: envB, label: "Remote Mini" },
          { environmentId: envC, label: "Build Box" },
        ],
        lastBoardEnvironmentId: envB,
        activeEnvironmentId: envC,
        primaryEnvironmentId: envA,
      }).map((entry) => entry.environmentId),
    ).toEqual([envB, envC, envA]);

    fixture.primaryEnvironmentId = envA;
    fixture.activeEnvironmentId = envB;
    fixture.configs = new Map([
      [envA, { vibeBoards: true, environment: { label: "Studio Mac" } }],
      [envB, { vibeBoards: true, environment: { label: "Remote Mini" } }],
    ]);
    fixture.hostVitalsByEnv = new Map([
      [
        envA,
        {
          readAt: DateTime.makeUnsafe(0),
          battery: null,
          storage: { freeBytes: 120_000_000_000, totalBytes: 1_000_000_000_000 },
        },
      ],
      [
        envB,
        {
          readAt: DateTime.makeUnsafe(0),
          battery: null,
          storage: { freeBytes: 14_000_000_000, totalBytes: 500_000_000_000 },
        },
      ],
    ]);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <SidebarProvider>
              <VibeOverviewPage />
            </SidebarProvider>
          </TooltipProvider>,
        ),
      );
      const header = container.querySelector<HTMLElement>('[data-slot="vibe-overview-header"]')!;
      // Active environment leads in the header, labeled so multi-host storage is unambiguous.
      const headerChip = header.querySelector<HTMLElement>(
        `[data-slot="host-vitals-chip"][data-environment-id="${envB}"]`,
      );
      expect(headerChip).not.toBeNull();
      expect(headerChip?.textContent).toContain("Remote Mini");
      expect(headerChip?.textContent).toContain("14 GB");

      // Both connected environments are mounted exactly once across header + overflow strip.
      const allChips = container.querySelectorAll<HTMLElement>('[data-slot="host-vitals-chip"]');
      expect(allChips).toHaveLength(2);
      expect(
        container.querySelector(`[data-slot="host-vitals-chip"][data-environment-id="${envA}"]`)
          ?.textContent,
      ).toContain("120 GB");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry keeps the overview header compact and non-overflowing with live storage vitals across phone, tablet, desktop, and Electron WCO",
    async () => {
      fixture.projects = [
        {
          environmentId: "env-1" as EnvironmentId,
          id: "proj-1" as ProjectId,
          title: "Acme",
          workspaceRoot: "/Users/me/acme",
        },
      ];
      fixture.projectOverviews = [
        {
          project: { environmentId: "env-1" as EnvironmentId, id: "proj-1" as ProjectId },
          statistics: { tokens: { daily: [{ day: "2026-12-10", tokens: 25_000 }] } },
        },
      ];
      fixture.hostVitalsByEnv = new Map([
        [
          "env-1",
          {
            readAt: DateTime.makeUnsafe(0),
            battery: null,
            storage: { freeBytes: 48_000_000_000, totalBytes: 500_000_000_000 },
          },
        ],
      ]);
      await import("../../index.css");
      const { page } = await import("vite-plus/test/browser");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const root = createRoot(container);
      try {
        for (const [width, height, expectedHeaderHeight] of [
          [375, 812, 48],
          [680, 800, 48],
          [1280, 800, 52],
          [1600, 900, 52],
        ] as const) {
          await page.viewport(width, height);
          await act(async () =>
            root.render(
              <TooltipProvider>
                <SidebarProvider className="h-full">
                  <VibeOverviewPage />
                </SidebarProvider>
              </TooltipProvider>,
            ),
          );
          const header = container.querySelector<HTMLElement>(
            '[data-slot="vibe-overview-header"]',
          )!;
          const storageBtn = header.querySelector<HTMLButtonElement>(
            '[data-slot="host-vitals-chip"] button',
          )!;
          const headerRect = header.getBoundingClientRect();
          const btnRect = storageBtn.getBoundingClientRect();
          expect(headerRect.height, `header height at ${width}px`).toBeCloseTo(
            expectedHeaderHeight,
            0,
          );
          expect(header.scrollWidth, `overflow at ${width}px`).toBeLessThanOrEqual(
            header.clientWidth + 1,
          );
          expect(btnRect.height, `chip height at ${width}px`).toBeLessThanOrEqual(30);
          expect(btnRect.height, `chip min height at ${width}px`).toBeGreaterThanOrEqual(24);
          expect(btnRect.right, `chip right bound at ${width}px`).toBeLessThanOrEqual(
            headerRect.right + 0.5,
          );
        }

        // Electron WCO at 680px keeps full right native-controls clearance with storage chip visible.
        container.classList.add("wco");
        container.style.setProperty("--workspace-controls-left", "90px");
        container.style.setProperty("--workspace-native-controls-inset", "140px");
        await page.viewport(680, 800);
        await act(async () =>
          root.render(
            <TooltipProvider>
              <SidebarProvider key="wco-storage" open={false} className="h-full">
                <VibeOverviewPage />
              </SidebarProvider>
            </TooltipProvider>,
          ),
        );
        const wcoHeader = container.querySelector<HTMLElement>(
          '[data-slot="vibe-overview-header"]',
        )!;
        wcoHeader.style.transition = "none";
        wcoHeader.className = getVibeOverviewHeaderClassName(true);
        const wcoRefresh = wcoHeader.querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh stats"]',
        )!;
        const wcoStorageBtn = wcoHeader.querySelector<HTMLButtonElement>(
          '[data-slot="host-vitals-chip"] button',
        )!;
        const wcoHeaderRect = wcoHeader.getBoundingClientRect();
        expect(wcoHeader.scrollWidth).toBeLessThanOrEqual(wcoHeader.clientWidth + 1);
        expect(wcoStorageBtn.getBoundingClientRect().width).toBeGreaterThan(40);
        expect(
          wcoHeaderRect.right - wcoRefresh.getBoundingClientRect().right,
        ).toBeGreaterThanOrEqual(139);

        // Multi-environment narrow phone (375px) with remote battery keeps header single-row without overflow.
        container.classList.remove("wco");
        container.style.removeProperty("--workspace-controls-left");
        container.style.removeProperty("--workspace-native-controls-inset");
        fixture.primaryEnvironmentId = "env-local" as EnvironmentId;
        fixture.activeEnvironmentId = "env-remote" as EnvironmentId;
        fixture.configs = new Map([
          ["env-local", { vibeBoards: true, environment: { label: "Studio Mac" } }],
          ["env-remote", { vibeBoards: true, environment: { label: "Remote Build Machine" } }],
        ]);
        fixture.hostVitalsByEnv = new Map([
          [
            "env-local",
            {
              readAt: DateTime.makeUnsafe(0),
              battery: null,
              storage: { freeBytes: 120_000_000_000, totalBytes: 1_000_000_000_000 },
            },
          ],
          [
            "env-remote",
            {
              readAt: DateTime.makeUnsafe(0),
              battery: { percent: 87, pluggedIn: false },
              storage: { freeBytes: 14_000_000_000, totalBytes: 500_000_000_000 },
            },
          ],
        ]);
        await page.viewport(375, 812);
        await act(async () =>
          root.render(
            <TooltipProvider>
              <SidebarProvider key="multi-mobile" className="h-full">
                <VibeOverviewPage />
              </SidebarProvider>
            </TooltipProvider>,
          ),
        );
        const multiHeader = container.querySelector<HTMLElement>(
          '[data-slot="vibe-overview-header"]',
        )!;
        expect(multiHeader.getBoundingClientRect().height).toBeCloseTo(48, 0);
        expect(multiHeader.scrollWidth).toBeLessThanOrEqual(multiHeader.clientWidth + 1);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  it("shows a Steering badge on project cards while board-level steering is active and hides it once inactive", async () => {
    const projectId = "proj-steer" as ProjectId;
    const envId = "env-1" as EnvironmentId;
    fixture.configs = new Map([
      [envId, { vibeBoards: true, environment: { label: "Studio Mac" } }],
    ]);
    fixture.projects = [
      {
        environmentId: envId,
        id: projectId,
        title: "Acme",
        workspaceRoot: "/Users/me/acme",
      },
    ];
    fixture.projectOverviews = [
      {
        project: { environmentId: envId, id: projectId },
        statistics: { tokens: { daily: [] } },
      },
    ];
    const baseBoard: VibeBoardSummary = {
      projectId,
      status: "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      counts: { queued: 2, working: 0, reviewing: 0, done: 1, needsYou: 0 },
      reviewsPassed: 1,
      reviewsFailed: 0,
      activeTitles: [],
      steering: {
        active: true,
        threadId: "vibe-steer:proj-steer:run1" as never,
        startedAt: "2026-12-15T10:00:00.000Z" as never,
        promptSummary: "Clean up outdated tickets",
      },
      updatedAt: "2026-12-15T10:00:00.000Z" as never,
    };
    fixture.overviewResult = AsyncResult.success({ boards: [baseBoard] });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <SidebarProvider>
              <VibeOverviewPage />
            </SidebarProvider>
          </TooltipProvider>,
        ),
      );
      expect(
        container.querySelector('[data-testid="vibe-overview-steering-badge"]')?.textContent,
      ).toBe("Steering");

      fixture.overviewResult = AsyncResult.success({
        boards: [
          {
            ...baseBoard,
            steering: { ...baseBoard.steering!, active: false },
          },
        ],
      });
      await act(async () => publishFixture());
      expect(container.querySelector('[data-testid="vibe-overview-steering-badge"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry keeps Queue readable and scheduled + routing chips single-line and unclipped on narrow cards and desktop grids",
    async () => {
      const environmentId = "env-1" as EnvironmentId;
      fixture.projects = [
        {
          environmentId,
          id: "proj-zero" as ProjectId,
          title: "Acme",
          workspaceRoot: "/Users/me/acme",
        },
        {
          environmentId,
          id: "proj-one" as ProjectId,
          title: "Studio",
          workspaceRoot: "/Users/me/studio",
        },
        {
          environmentId,
          id: "proj-many" as ProjectId,
          title: "Harbor",
          workspaceRoot: "/Users/me/harbor",
        },
      ];
      fixture.overviewResult = AsyncResult.success({
        boards: [
          makeBoardSummary("proj-zero", {
            counts: { queued: 2, working: 1, reviewing: 0, done: 0, needsYou: 0, scheduled: 0 },
          }),
          makeBoardSummary("proj-one", {
            counts: {
              queued: 1,
              working: 1,
              reviewing: 0,
              done: 0,
              needsYou: 0,
              scheduled: 0,
              routing: 1,
            },
            activeTitles: ["Verify narrow card counts without clipping or wrapping"],
          }),
          makeBoardSummary("proj-many", {
            counts: {
              queued: 14,
              working: 0,
              reviewing: 1,
              done: 3,
              needsYou: 0,
              scheduled: 12,
              routing: 4,
            },
          }),
        ],
      });
      await import("../../index.css");
      const { page } = await import("vite-plus/test/browser");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const root = createRoot(container);
      const wasDark = document.documentElement.classList.contains("dark");
      try {
        for (const theme of ["light", "dark"] as const) {
          document.documentElement.classList.toggle("dark", theme === "dark");
          for (const [width, height] of [
            [320, 812],
            [375, 812],
            [1280, 900],
          ] as const) {
            await page.viewport(width, height);
            await act(async () =>
              root.render(
                <TooltipProvider>
                  <SidebarProvider className="h-full">
                    <VibeOverviewPage />
                  </SidebarProvider>
                </TooltipProvider>,
              ),
            );
            await act(async () => {
              await new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(resolve)),
              );
            });

            const cards = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
              (btn) => btn.querySelector('[data-testid="vibe-overview-project-title"]'),
            );
            expect(cards).toHaveLength(3);

            const byTitle = new Map(
              cards.map((card) => [
                card.querySelector('[data-testid="vibe-overview-project-title"]')?.textContent ??
                  "",
                card,
              ]),
            );

            const expectations = [
              { title: "Acme", ready: "2", scheduled: 0, routing: 0 },
              { title: "Studio", ready: "1", scheduled: 0, routing: 1 },
              { title: "Harbor", ready: "2", scheduled: 12, routing: 4 },
            ] as const;

            for (const item of expectations) {
              const card = byTitle.get(item.title)!;
              const cardRect = card.getBoundingClientRect();
              expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);

              const queueTile = card.querySelector<HTMLElement>(
                '[data-slot="vibe-overview-queue-tile"]',
              )!;
              const counts = queueTile.children[0] as HTMLElement;
              expect(counts.textContent).toBe(item.ready);
              expect(counts.scrollWidth).toBeLessThanOrEqual(counts.clientWidth + 1);
              const queueLabel = queueTile.children[1] as HTMLElement;
              expect(queueLabel.textContent).toBe("Queue");
              // Single-line Queue label with zero horizontal clipping.
              expect(queueLabel.scrollWidth).toBeLessThanOrEqual(queueLabel.clientWidth + 1);
              const queueLineHeight = Number.parseFloat(getComputedStyle(queueLabel).lineHeight);
              expect(queueLabel.getBoundingClientRect().height).toBeLessThanOrEqual(
                (Number.isFinite(queueLineHeight) ? queueLineHeight : 16) * 1.4,
              );

              const chipGroup = card.querySelector<HTMLElement>(
                '[data-slot="vibe-overview-status-chips"]',
              );
              const scheduledChip = card.querySelector<HTMLElement>(
                '[data-slot="vibe-overview-scheduled-chip"]',
              );
              const routingChip = card.querySelector<HTMLElement>(
                '[data-slot="vibe-overview-routing-chip"]',
              );
              if (item.scheduled === 0) {
                expect(scheduledChip).toBeNull();
              } else {
                expect(scheduledChip).not.toBeNull();
                expect(scheduledChip!.textContent).toBe(`${item.scheduled} scheduled`);
                const chipRect = scheduledChip!.getBoundingClientRect();
                expect(scheduledChip!.scrollWidth).toBeLessThanOrEqual(
                  scheduledChip!.clientWidth + 1,
                );
                expect(chipRect.height).toBeLessThanOrEqual(26);
                expect(chipRect.left).toBeGreaterThanOrEqual(cardRect.left - 1);
                expect(chipRect.right).toBeLessThanOrEqual(cardRect.right + 1);
              }
              if (item.routing === 0) {
                expect(routingChip).toBeNull();
              } else {
                expect(routingChip).not.toBeNull();
                expect(routingChip!.textContent).toBe(`${item.routing} routing`);
                const chipRect = routingChip!.getBoundingClientRect();
                expect(routingChip!.scrollWidth).toBeLessThanOrEqual(routingChip!.clientWidth + 1);
                expect(chipRect.height).toBeLessThanOrEqual(26);
                expect(chipRect.left).toBeGreaterThanOrEqual(cardRect.left - 1);
                expect(chipRect.right).toBeLessThanOrEqual(cardRect.right + 1);
              }
              if (item.scheduled === 0 && item.routing === 0) {
                expect(chipGroup).toBeNull();
              } else {
                expect(chipGroup).not.toBeNull();
                // Both chips inside the cluster and siblings in the meta row stay separate and non-overlapping.
                expectSeparateTargets([...chipGroup!.children] as HTMLElement[], []);
                const statsRow = chipGroup!.parentElement!;
                expectSeparateTargets([...statsRow.children] as HTMLElement[], []);
              }
            }

            if (width === 1280) {
              // Desktop layout places all 3 project cards side by side in the 3-column grid.
              const tops = cards.map((card) => Math.round(card.getBoundingClientRect().top));
              expect(new Set(tops).size).toBe(1);
            }
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", wasDark);
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  it("shows Deploy paused badge and warning banner instead of Deploying when a board has a paused deploy", async () => {
    fixture.projects = [
      {
        environmentId: "env-1" as EnvironmentId,
        id: "proj-paused-deploy" as ProjectId,
        title: "Acme Paused Deploy",
        workspaceRoot: "/Users/me/acme-paused-deploy",
      },
    ];
    fixture.boards = [
      makeBoardSummary("proj-paused-deploy", {
        status: "running",
        activeDeployCount: 2,
        pausedDeploys: [
          {
            releaseId: "rel-paused-1" as VibeReleaseId,
            releaseVersion: "v0.1.99",
            deployThreadId: "vibe-deploy:proj-paused-deploy" as never,
            reason: "usage-limit",
            message: "Deploy Agent paused on a provider usage limit.",
            at: "2026-12-28T15:00:00.000Z" as never,
          },
        ],
      }),
    ];
    fixture.overviewResult = AsyncResult.success({ boards: fixture.boards });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <SidebarProvider>
            <VibeOverviewPage />
          </SidebarProvider>,
        );
      });
      const card = container.querySelector('[data-slot="vibe-project-card"]') as HTMLElement;
      expect(card).not.toBeNull();
      const badge = card.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(badge?.getAttribute("data-status-kind")).toBe("deploy-paused");
      expect(badge?.textContent).toContain("Deploy paused");
      expect(card.textContent).toContain("Deploy paused on usage limit");
      expect(card.textContent).not.toContain("deployment in progress");
      expect(card.textContent).not.toContain("deployments in progress");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
