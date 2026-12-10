// @vitest-environment happy-dom

import {
  VIBE_TAG_THREAD_ID_PREFIX,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type VibeBoardSnapshot,
  type VibeItem,
  type VibeItemId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  configsAtom: { _tag: "configs" },
  boardAtom: { _tag: "board" },
  boardResult: null as unknown,
  configs: new Map<
    string,
    { readonly providers: ReadonlyArray<never>; readonly environment: { readonly label: string } }
  >(),
  projects: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly defaultModelSelection: null;
  }>,
  projectThreads: [] as Array<Record<string, unknown>>,
  updateBoard: vi.fn(async () => ({ _tag: "Success" })),
  autoTag: vi.fn(async () => ({ _tag: "Success" })),
  noopCommand: vi.fn(async () => ({ _tag: "Success" })),
  nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => {
    if (atom === fixture.configsAtom) return fixture.configs;
    return fixture.boardResult;
  },
  useAtomRefresh: () => vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...rest }: { readonly children?: ReactNode }) => <a {...rest}>{children}</a>,
  useNavigate: () => vi.fn(),
}));

vi.mock("../../hooks/useNowMinute", () => ({
  useNowMinuteValue: <T,>(select: (nowMinute: string) => T) =>
    select(new Date(fixture.nowMs).toISOString().slice(0, 16)),
}));

vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: () => ({
    providers: {},
  }),
}));

vi.mock("../../state/entities", () => ({
  useProjects: () => fixture.projects,
  useThreadShellsForProjectRefs: () => fixture.projectThreads,
}));

vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: fixture.configsAtom,
  serverEnvironment: {
    refreshProviders: { _tag: "refreshProviders" },
    consumeProviderUsageReset: { _tag: "consumeProviderUsageReset" },
  },
}));

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    board: () => fixture.boardAtom,
    updateBoard: { _tag: "updateBoard" },
    createItem: { _tag: "createItem" },
    autoIntake: { _tag: "autoIntake" },
    autoTag: { _tag: "autoTag" },
    shipRelease: { _tag: "shipRelease" },
    acceptItem: { _tag: "acceptItem" },
    startItem: { _tag: "startItem" },
    moveItem: { _tag: "moveItem" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly _tag?: string }) => {
    if (cmd?._tag === "updateBoard") return fixture.updateBoard;
    if (cmd?._tag === "autoTag") return fixture.autoTag;
    return fixture.noopCommand;
  },
}));

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: () => null,
}));

vi.mock("./VibeItemDetailPanel", () => ({
  VibeItemDetailPanel: () => null,
}));

vi.mock("./VibeReleaseDialog", () => ({
  VibeReleaseDialog: () => null,
}));

import { SidebarProvider } from "../ui/sidebar";
import { TooltipProvider } from "../ui/tooltip";
import { VibeBoardPage } from "./VibeBoardPage";

const ENV_ID = "env-1" as EnvironmentId;
const PROJECT_ID = "proj-1" as ProjectId;

function makeItem(id: string, status: VibeItem["status"]): VibeItem {
  return {
    itemId: id as VibeItemId,
    projectId: PROJECT_ID,
    title: `Item ${id}`,
    description: "",
    status,
    position: 0,
    workerThreadId: null,
    advisorThreadId: null,
    workspaceKind: "folder",
    branch: null,
    baseBranch: null,
    worktreePath: null,
    reviewRound: 0,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention: null,
    mergedCommit: null,
    releaseApprovedAt: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: null,
    releaseVersion: null,
    mergePriority: false,
    itemType: null,
    priority: null,
    tags: [],
    attachments: [],
    createdAt: "2026-12-10T11:00:00.000Z",
    updatedAt: "2026-12-10T11:00:00.000Z",
    startedAt: null,
    completedAt: null,
  };
}

function makeSnapshot(overrides: {
  readonly status?: "running" | "paused";
  readonly autoDequeue?: boolean;
  readonly items?: ReadonlyArray<VibeItem>;
}): VibeBoardSnapshot {
  return {
    board: {
      projectId: PROJECT_ID,
      status: overrides.status ?? "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      maxReviewRounds: 6,
      modelSelection: null,
      advisorModelSelection: null,
      reviewerModelSelection: null,
      releaseModelSelection: null,
      releaseApproval: "manual",
      targetBranch: null,
      autoReleaseReview: true,
      deployMode: "manual",
      deployWorkflowFiles: [],
      deployPrompt: null,
      deployModelSelection: null,
      autoDequeue: overrides.autoDequeue ?? true,
      reuseChats: true,
      tagStyles: {},
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:00:00.000Z",
    },
    items: [...(overrides.items ?? [])],
    reviews: [],
    notes: [],
    recentReleases: [],
    usesWorktrees: false,
    baseBranch: "main",
    availableBranches: ["main"],
  };
}

function renderBoard(container: HTMLDivElement) {
  const root = createRoot(container);
  return {
    root,
    async render() {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <SidebarProvider>
              <VibeBoardPage environmentId={ENV_ID} projectId={PROJECT_ID} />
            </SidebarProvider>
          </TooltipProvider>,
        ),
      );
    },
    async unmount() {
      await act(async () => root.unmount());
    },
  };
}

describe("VibeBoardPage", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    if (typeof Element.prototype.getAnimations !== "function") {
      Object.defineProperty(Element.prototype, "getAnimations", {
        configurable: true,
        value: () => [],
      });
    }
    vi.spyOn(Date, "now").mockImplementation(() => fixture.nowMs);
    fixture.updateBoard.mockClear();
    fixture.autoTag.mockClear();
    fixture.configs = new Map([[ENV_ID, { providers: [], environment: { label: "Studio Mac" } }]]);
    fixture.projects = [
      {
        environmentId: ENV_ID,
        id: PROJECT_ID,
        title: "Acme App",
        workspaceRoot: "/Users/me/acme",
        defaultModelSelection: null,
      },
    ];
    fixture.projectThreads = [];
    fixture.nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders Idle badge (always visible, accessible, no native title) and enabled empty-state copy on an empty enabled board, and toggles Pause -> Resume", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [] }));
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const badge = container.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(badge).not.toBeNull();
      expect(badge?.textContent?.trim()).toBe("Idle");
      expect(badge?.getAttribute("role")).toBe("status");
      expect(badge?.getAttribute("aria-label")).toBe(
        "Board is enabled and idle — no active agents",
      );
      expect(badge?.hasAttribute("title")).toBe(false);
      // Must remain visible on mobile (<640px) — never CSS display:none.
      expect(badge?.className).not.toContain("hidden");
      expect(badge?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");

      expect(container.textContent).toContain(
        "Queued items start automatically while the board is enabled.",
      );
      expect(container.textContent).not.toContain("when the board is running");

      const pauseButtons = [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Pause Vibe board"]'),
      ];
      expect(pauseButtons.length).toBeGreaterThanOrEqual(1);
      expect(pauseButtons[0]?.textContent?.trim()).toBe("Pause");

      await act(async () => {
        pauseButtons[0]?.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, status: "paused" },
      });

      // Switch to paused state and verify Resume verb + paused empty-state copy.
      fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "paused", items: [] }));
      await render();

      const pausedBadge = container.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(pausedBadge?.textContent?.trim()).toBe("Paused");
      expect(pausedBadge?.getAttribute("aria-label")).toBe(
        "Board is paused — queued items will not start automatically",
      );
      expect(container.textContent).toContain(
        "Board is paused. Resume the board to start queued items automatically.",
      );

      const resumeButtons = [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Resume Vibe board"]'),
      ];
      expect(resumeButtons.length).toBeGreaterThanOrEqual(1);
      expect(resumeButtons[0]?.textContent?.trim()).toBe("Resume");

      await act(async () => {
        resumeButtons[0]?.click();
      });
      expect(fixture.updateBoard).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, status: "running" },
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("renders Running when an item is working/merging and Pausing when paused while an agent is finishing", async () => {
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ status: "running", items: [makeItem("item-1", "merging")] }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const runningBadge = container.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(runningBadge?.textContent?.trim()).toBe("Running");
      expect(runningBadge?.getAttribute("aria-label")).toBe("1 active agent running");

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ status: "paused", items: [makeItem("item-1", "working")] }),
      );
      await render();

      const drainingBadge = container.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(drainingBadge?.textContent?.trim()).toBe("Pausing");
      expect(drainingBadge?.getAttribute("data-draining")).toBe("true");
      expect(drainingBadge?.getAttribute("aria-label")).toBe(
        "Board is paused — 1 active agent finishing",
      );
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("derives autoTagRunning via isThreadWorking and expires stale backgroundTasks on minute ticks", async () => {
    const tagThreadId = `${VIBE_TAG_THREAD_ID_PREFIX}123` as ThreadId;
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ status: "running", items: [makeItem("item-untagged", "queued")] }),
    );
    // Stopped vibe-tag thread with a stale incomplete turn and non-running pendingWork
    fixture.projectThreads = [
      {
        id: tagThreadId,
        archivedAt: null,
        session: { status: "stopped", activeTurnId: null },
        latestTurn: {
          state: "running",
          startedAt: "2026-12-10T11:50:00.000Z",
          completedAt: null,
        },
        pendingWork: { state: "parked" },
        backgroundTasks: null,
      },
    ];

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const autoTagBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Auto-apply tags to untagged items"]',
      );
      expect(autoTagBtn).not.toBeNull();
      expect(autoTagBtn?.disabled).toBe(false);

      // Active running vibe-tag thread disables the button with the running aria-label.
      fixture.projectThreads = [
        {
          id: tagThreadId,
          archivedAt: null,
          session: { status: "running", activeTurnId: "turn-1" },
          latestTurn: {
            state: "running",
            startedAt: "2026-12-10T11:59:00.000Z",
            completedAt: null,
          },
          pendingWork: null,
          backgroundTasks: null,
        },
      ];
      await render();

      const runningAutoTagBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Auto-apply tags is already running"]',
      );
      expect(runningAutoTagBtn).not.toBeNull();
      expect(runningAutoTagBtn?.disabled).toBe(true);

      // Live backgroundTasks keeps autoTagRunning true, then advancing the clock clears it.
      fixture.projectThreads = [
        {
          id: tagThreadId,
          archivedAt: null,
          session: { status: "ready", activeTurnId: null },
          latestTurn: {
            state: "completed",
            startedAt: "2026-12-10T11:59:00.000Z",
            completedAt: "2026-12-10T11:59:30.000Z",
          },
          pendingWork: null,
          backgroundTasks: {
            count: 1,
            startedAt: "2026-12-10T11:59:00.000Z",
            lastActivityAt: "2026-12-10T11:59:30.000Z",
          },
        },
      ];
      await render();
      expect(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Auto-apply tags is already running"]',
        )?.disabled,
      ).toBe(true);

      // Advance clock past background task staleness threshold without mutating projectThreads.
      fixture.nowMs = Date.parse("2026-12-10T13:00:00.000Z");
      await render();
      expect(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Auto-apply tags to untagged items"]',
        )?.disabled,
      ).toBe(false);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("attaches a pasted screenshot once in both Auto and Manual tabs when clipboardData exposes files and items", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const openNewRequestDialog = async () => {
        const addButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.includes("New item"),
        );
        expect(addButton).toBeDefined();
        await act(async () => {
          addButton?.click();
        });
      };

      const dispatchClipboardPaste = async (
        target: Element,
        clipboardData: {
          readonly files: ReadonlyArray<File>;
          readonly items: ReadonlyArray<{
            readonly kind: string;
            readonly type: string;
            readonly getAsFile: () => File | null;
          }>;
        },
      ) => {
        const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(pasteEvent, "clipboardData", {
          value: clipboardData,
        });
        await act(async () => {
          target.dispatchEvent(pasteEvent);
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
        return pasteEvent;
      };

      await openNewRequestDialog();

      const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoTextarea).not.toBeNull();

      // Plain text paste does not preventDefault or attach anything.
      const textPaste = await dispatchClipboardPaste(autoTextarea!, {
        files: [],
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
      });
      expect(textPaste.defaultPrevented).toBe(false);
      expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(0);

      // Single screenshot exposed via both files and items with different lastModified attaches once.
      const shotFromFiles = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
        type: "image/png",
        lastModified: 1_700_000_000_000,
      });
      const shotFromItems = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
        type: "image/png",
        lastModified: 1_700_000_000_015,
      });
      const singleImagePaste = await dispatchClipboardPaste(autoTextarea!, {
        files: [shotFromFiles],
        items: [{ kind: "file", type: "image/png", getAsFile: () => shotFromItems }],
      });
      expect(singleImagePaste.defaultPrevented).toBe(true);
      expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(1);

      // Switch to Manual tab and paste two distinct images in one clipboard action.
      const manualTab = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.trim() === "Manual");
      expect(manualTab).toBeDefined();
      await act(async () => {
        manualTab?.click();
      });

      const manualTitleInput = document.querySelector<HTMLInputElement>("#vibe-new-title");
      expect(manualTitleInput).not.toBeNull();

      const secondShot = new File([new Uint8Array([5, 6, 7])], "second.png", {
        type: "image/png",
        lastModified: 1_700_000_001_000,
      });
      const thirdShot = new File([new Uint8Array([8, 9, 10])], "third.png", {
        type: "image/png",
        lastModified: 1_700_000_001_000,
      });
      const multiPaste = await dispatchClipboardPaste(manualTitleInput!, {
        files: [secondShot, thirdShot],
        items: [
          { kind: "file", type: "image/png", getAsFile: () => secondShot },
          { kind: "file", type: "image/png", getAsFile: () => thirdShot },
        ],
      });
      expect(multiPaste.defaultPrevented).toBe(true);
      expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(3);
    } finally {
      await unmount();
      container.remove();
    }
  });
});
