// @vitest-environment happy-dom

import {
  ProviderDriverKind,
  ProviderInstanceId,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_TAG_THREAD_ID_PREFIX,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceConfig,
  type ProviderAccountSwitchState,
  type ProviderApiKeyAccounts,
  type ServerSettings,
  type ProjectId,
  type ServerProvider,
  type ThreadId,
  type VibeBoardSnapshot,
  type VibeItem,
  type VibeItemId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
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
    {
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly environment: { readonly label: string };
    }
  >(),
  providerInstances: {} as Record<string, ProviderInstanceConfig>,
  keyAccountsByEnvironment: new Map<string, ServerSettings["providerApiKeyAccounts"]>(),
  updateProviderSettings: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  createClaudeAccount: vi.fn(async (_args?: unknown) => ({
    _tag: "Success",
    value: { instanceId: ProviderInstanceId.make("claude_added") },
  })),
  projects: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly defaultModelSelection: null;
  }>,
  projectThreads: [] as Array<Record<string, unknown>>,
  updateBoard: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  autoTag: vi.fn(async () => ({ _tag: "Success" })),
  autoIntake: vi.fn(async (_args?: unknown) => ({
    _tag: "Success" as const,
    value: { threadId: "thread-intake-1" as ThreadId },
  })),
  createItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  startProviderAccountSwitch: vi.fn(
    async (_args?: unknown): Promise<{ _tag: "Success"; value: ProviderAccountSwitchState }> => ({
      _tag: "Success" as const,
      value: {
        id: "switch-1",
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        status: "waiting_for_authentication" as const,
        message: null,
        authUrl: "https://example.com/auth",
        previousAccountLabel: null,
        currentAccountLabel: null,
        startedAt: "2026-12-10T12:00:00.000Z",
        updatedAt: "2026-12-10T12:00:00.000Z",
      },
    }),
  ),
  getProviderAccountSwitch: vi.fn(async () => ({ _tag: "Success" as const, value: null })),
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
  useEnvironmentSettings: (
    id: EnvironmentId,
    select?: (
      settings: Pick<ServerSettings, "providers" | "providerInstances" | "providerApiKeyAccounts">,
    ) => unknown,
  ) => {
    const settings = {
      providers: {} as ServerSettings["providers"],
      providerInstances: fixture.providerInstances,
      providerApiKeyAccounts: fixture.keyAccountsByEnvironment.get(id) ?? {},
    };
    return select ? select(settings) : settings;
  },
  useUpdateEnvironmentSettings: () => vi.fn(),
}));

vi.mock("../../state/entities", () => ({
  useProjects: () => fixture.projects,
  useThreadShellsForProjectRefs: () => fixture.projectThreads,
}));

vi.mock("../../state/environments", () => ({
  useEnvironment: (id: EnvironmentId | null) => {
    if (!id) return null;
    const label = fixture.configs.get(id)?.environment.label;
    return label ? { environmentId: id, label } : null;
  },
  usePrimaryEnvironmentId: () => null,
}));

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  usePreparedConnection: () => Option.none(),
}));

vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: fixture.configsAtom,
  serverEnvironment: {
    refreshProviders: { _tag: "refreshProviders" },
    consumeProviderUsageReset: { _tag: "consumeProviderUsageReset" },
    updateSettings: { _tag: "updateSettings" },
    createClaudeAccount: { _tag: "createClaudeAccount" },
    startProviderAccountSwitch: { _tag: "startProviderAccountSwitch" },
    getProviderAccountSwitch: { _tag: "getProviderAccountSwitch" },
    openProviderAccountSwitchAuthLink: { _tag: "openProviderAccountSwitchAuthLink" },
    submitProviderAccountSwitchCode: { _tag: "submitProviderAccountSwitchCode" },
    cancelProviderAccountSwitch: { _tag: "cancelProviderAccountSwitch" },
  },
}));

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    board: () => fixture.boardAtom,
    releasePreview: () => fixture.boardAtom,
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
    if (cmd?._tag === "updateSettings") return fixture.updateProviderSettings;
    if (cmd?._tag === "createClaudeAccount") return fixture.createClaudeAccount;
    if (cmd?._tag === "updateBoard") return fixture.updateBoard;
    if (cmd?._tag === "autoTag") return fixture.autoTag;
    if (cmd?._tag === "autoIntake") return fixture.autoIntake;
    if (cmd?._tag === "createItem") return fixture.createItem;
    if (cmd?._tag === "startProviderAccountSwitch") return fixture.startProviderAccountSwitch;
    if (cmd?._tag === "getProviderAccountSwitch") return fixture.getProviderAccountSwitch;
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
  readonly builder?: ModelSelection;
  readonly reviewer?: ModelSelection;
  readonly items?: ReadonlyArray<VibeItem>;
}): VibeBoardSnapshot {
  return {
    board: {
      projectId: PROJECT_ID,
      status: overrides.status ?? "running",
      maxConcurrentAgents: 2,
      targetGrade: "A",
      maxReviewRounds: 6,
      modelSelection: overrides.builder ?? null,
      advisorModelSelection: null,
      reviewerModelSelection: overrides.reviewer ?? null,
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
    async render(environmentId = ENV_ID) {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <SidebarProvider>
              <VibeBoardPage environmentId={environmentId} projectId={PROJECT_ID} />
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
  let originalGetAnimationsDescriptor: PropertyDescriptor | undefined;
  let patchedGetAnimations = false;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    patchedGetAnimations = false;
    originalGetAnimationsDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "getAnimations",
    );
    if (typeof Element.prototype.getAnimations !== "function") {
      Object.defineProperty(Element.prototype, "getAnimations", {
        configurable: true,
        value: () => [],
      });
      patchedGetAnimations = true;
    }
    vi.spyOn(Date, "now").mockImplementation(() => fixture.nowMs);
    fixture.providerInstances = {};
    fixture.keyAccountsByEnvironment.clear();
    fixture.updateBoard.mockClear();
    fixture.updateProviderSettings.mockClear();
    fixture.createClaudeAccount.mockClear();
    fixture.autoTag.mockClear();
    fixture.autoIntake.mockReset();
    fixture.autoIntake.mockImplementation(async () => ({
      _tag: "Success" as const,
      value: { threadId: "thread-intake-1" as ThreadId },
    }));
    fixture.createItem.mockReset();
    fixture.createItem.mockImplementation(async () => ({ _tag: "Success" as const }));
    fixture.startProviderAccountSwitch.mockClear();
    fixture.getProviderAccountSwitch.mockClear();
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
    if (patchedGetAnimations) {
      if (originalGetAnimationsDescriptor) {
        Object.defineProperty(Element.prototype, "getAnimations", originalGetAnimationsDescriptor);
      } else {
        delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
      }
    }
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

      const dispatchClipboardPaste = (
        target: Element,
        clipboardData: {
          readonly files: ReadonlyArray<File>;
          readonly items: ReadonlyArray<{
            readonly kind: string;
            readonly type: string;
            readonly getAsFile: () => File | null;
          }>;
        },
        options?: { readonly defaultPrevented?: boolean },
      ) => {
        const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
        if (options?.defaultPrevented) {
          pasteEvent.preventDefault();
        }
        Object.defineProperty(pasteEvent, "clipboardData", {
          value: clipboardData,
        });
        target.dispatchEvent(pasteEvent);
        return pasteEvent;
      };

      await openNewRequestDialog();

      const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoTextarea).not.toBeNull();

      // Plain text paste does not preventDefault or attach anything.
      let textPaste!: Event;
      await act(async () => {
        textPaste = dispatchClipboardPaste(autoTextarea!, {
          files: [],
          items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        });
      });
      expect(textPaste.defaultPrevented).toBe(false);
      expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(0);

      // Single screenshot exposed via both files and items with different lastModified attaches once
      // and stops propagation so outer paste listeners do not also see it.
      const outerPasteSpy = vi.fn();
      document.body.addEventListener("paste", outerPasteSpy);
      try {
        const shotFromFiles = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
          type: "image/png",
          lastModified: 1_700_000_000_000,
        });
        const shotFromItems = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
          type: "image/png",
          lastModified: 1_700_000_000_015,
        });
        let singleImagePaste!: Event;
        await act(async () => {
          singleImagePaste = dispatchClipboardPaste(autoTextarea!, {
            files: [shotFromFiles],
            items: [{ kind: "file", type: "image/png", getAsFile: () => shotFromItems }],
          });
        });
        expect(singleImagePaste.defaultPrevented).toBe(true);
        expect(outerPasteSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => {
          expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(1);
        });
      } finally {
        document.body.removeEventListener("paste", outerPasteSpy);
      }

      // Already-defaultPrevented paste event is ignored.
      const ignoredShot = new File([new Uint8Array([7, 7, 7])], "ignored.png", {
        type: "image/png",
      });
      await act(async () => {
        dispatchClipboardPaste(
          autoTextarea!,
          {
            files: [ignoredShot],
            items: [{ kind: "file", type: "image/png", getAsFile: () => ignoredShot }],
          },
          { defaultPrevented: true },
        );
      });
      expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(1);

      // Switch to Manual tab and paste two distinct images where items carry distinct lastModified timestamps.
      const manualTab = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.trim() === "Manual");
      expect(manualTab).toBeDefined();
      await act(async () => {
        manualTab?.click();
      });

      const manualTitleInput = document.querySelector<HTMLInputElement>("#vibe-new-title");
      expect(manualTitleInput).not.toBeNull();

      const secondShotFiles = new File([new Uint8Array([5, 6, 7])], "second.png", {
        type: "image/png",
        lastModified: 1_700_000_001_000,
      });
      const secondShotItems = new File([new Uint8Array([5, 6, 7])], "second.png", {
        type: "image/png",
        lastModified: 1_700_000_001_011,
      });
      const thirdShotFiles = new File([new Uint8Array([8, 9, 10])], "third.png", {
        type: "image/png",
        lastModified: 1_700_000_002_000,
      });
      const thirdShotItems = new File([new Uint8Array([8, 9, 10])], "third.png", {
        type: "image/png",
        lastModified: 1_700_000_002_019,
      });
      let multiPaste!: Event;
      await act(async () => {
        multiPaste = dispatchClipboardPaste(manualTitleInput!, {
          files: [secondShotFiles, thirdShotFiles],
          items: [
            { kind: "file", type: "image/png", getAsFile: () => secondShotItems },
            { kind: "file", type: "image/png", getAsFile: () => thirdShotItems },
          ],
        });
      });
      expect(multiPaste.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(3);
      });

      // Pasting the same screenshot again in a separate Cmd+V and removing one removes only that copy.
      const duplicateCopy = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
        type: "image/png",
        lastModified: 1_700_000_003_000,
      });
      await act(async () => {
        dispatchClipboardPaste(manualTitleInput!, {
          files: [duplicateCopy],
          items: [],
        });
      });
      await vi.waitFor(() => {
        expect(
          document.querySelectorAll('button[aria-label="Remove screenshot.png"]'),
        ).toHaveLength(2);
      });
      const removeScreenshotButtons = document.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Remove screenshot.png"]',
      );
      await act(async () => {
        removeScreenshotButtons[0]?.click();
      });
      await vi.waitFor(() => {
        expect(
          document.querySelectorAll('button[aria-label="Remove screenshot.png"]'),
        ).toHaveLength(1);
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("handles non-image drops, concurrent cap overflow, FileReader errors, and creating/submit cancellation in the New Vibe dialog", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const addButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("New item"),
      );
      await act(async () => {
        addButton?.click();
      });

      const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoTextarea).not.toBeNull();

      // Dropping a non-image file calls preventDefault + stopPropagation and surfaces an error.
      const outerDropSpy = vi.fn();
      document.body.addEventListener("drop", outerDropSpy);
      try {
        const textDrop = new Event("drop", { bubbles: true, cancelable: true });
        const txtFile = new File(["hello"], "notes.txt", { type: "text/plain" });
        Object.defineProperty(textDrop, "dataTransfer", {
          value: { files: [txtFile], items: [] },
        });
        await act(async () => {
          autoTextarea!.dispatchEvent(textDrop);
        });
        expect(textDrop.defaultPrevented).toBe(true);
        expect(outerDropSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => {
          expect(document.body.textContent).toContain(
            "Only image attachments are supported right now.",
          );
        });
      } finally {
        document.body.removeEventListener("drop", outerDropSpy);
      }

      // Concurrent pastes racing near VIBE_MAX_ITEM_ATTACHMENTS clamp to the cap and keep the limit error visible.
      const makeBatch = (prefix: string, count: number) =>
        Array.from(
          { length: count },
          (_, index) =>
            new File([new Uint8Array([index + 1, 2, 3])], `${prefix}-${index}.png`, {
              type: "image/png",
            }),
        );
      const batchA = makeBatch("a", VIBE_MAX_ITEM_ATTACHMENTS - 1);
      const batchB = makeBatch("b", 3);
      await act(async () => {
        const pasteA = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(pasteA, "clipboardData", { value: { files: batchA, items: [] } });
        const pasteB = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(pasteB, "clipboardData", { value: { files: batchB, items: [] } });
        autoTextarea!.dispatchEvent(pasteA);
        autoTextarea!.dispatchEvent(pasteB);
      });
      await vi.waitFor(() => {
        expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(
          VIBE_MAX_ITEM_ATTACHMENTS,
        );
        expect(document.body.textContent).toContain(
          `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`,
        );
      });

      // Remove all attachments, then verify FileReader errors are caught and shown cleanly.
      while (document.querySelector('button[aria-label^="Remove "]')) {
        await act(async () => {
          document.querySelector<HTMLButtonElement>('button[aria-label^="Remove "]')?.click();
        });
      }

      const originalFileReader = globalThis.FileReader;
      class FailingFileReader {
        error = new DOMException("Disk read failed", "NotReadableError");
        result: string | null = null;
        private listeners = new Map<string, Array<() => void>>();
        addEventListener(type: string, listener: () => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(listener);
          this.listeners.set(type, list);
        }
        readAsDataURL() {
          queueMicrotask(() => {
            for (const listener of this.listeners.get("error") ?? []) listener();
          });
        }
      }
      vi.stubGlobal("FileReader", FailingFileReader);
      try {
        const badPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(badPaste, "clipboardData", {
          value: {
            files: [new File([new Uint8Array([1, 2])], "broken.png", { type: "image/png" })],
            items: [],
          },
        });
        await act(async () => {
          autoTextarea!.dispatchEvent(badPaste);
        });
        await vi.waitFor(() => {
          expect(document.body.textContent).toContain("Disk read failed");
        });
      } finally {
        vi.stubGlobal("FileReader", originalFileReader);
      }

      // While submitting (creating === true), paste is ignored and an in-flight read does not leak after reset.
      let resolveSubmit:
        | ((value: {
            readonly _tag: "Success";
            readonly value: { readonly threadId: ThreadId };
          }) => void)
        | null = null;
      fixture.autoIntake.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSubmit = resolve;
          }),
      );

      let finishDeferredRead: (() => void) | null = null;
      class DeferredFileReader {
        error = null;
        result = "data:image/png;base64,AQID";
        private listeners = new Map<string, Array<() => void>>();
        addEventListener(type: string, listener: () => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(listener);
          this.listeners.set(type, list);
        }
        readAsDataURL() {
          finishDeferredRead = () => {
            for (const listener of this.listeners.get("load") ?? []) listener();
          };
        }
      }

      // Attach one valid image first so Auto submit button is enabled.
      const readyPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(readyPaste, "clipboardData", {
        value: {
          files: [new File([new Uint8Array([1, 2, 3])], "ready.png", { type: "image/png" })],
          items: [],
        },
      });
      await act(async () => {
        autoTextarea!.dispatchEvent(readyPaste);
      });
      await vi.waitFor(() => {
        expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(1);
      });

      // Start an in-flight FileReader, then immediately click submit.
      vi.stubGlobal("FileReader", DeferredFileReader);
      try {
        const inflightPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(inflightPaste, "clipboardData", {
          value: {
            files: [new File([new Uint8Array([4, 5, 6])], "inflight.png", { type: "image/png" })],
            items: [],
          },
        });
        await act(async () => {
          autoTextarea!.dispatchEvent(inflightPaste);
        });
        expect(finishDeferredRead).not.toBeNull();

        const submitButton = Array.from(
          document.querySelectorAll<HTMLButtonElement>("button"),
        ).find((button) => button.textContent?.includes("Auto-route"));
        expect(submitButton).toBeDefined();
        await act(async () => {
          submitButton?.click();
        });

        // While creating, Add images button and file input are disabled and new pastes are ignored.
        const addImagesButton = Array.from(
          document.querySelectorAll<HTMLButtonElement>("button"),
        ).find((button) => button.textContent?.includes("Add images"));
        expect(addImagesButton?.disabled).toBe(true);
        const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
        expect(fileInput?.disabled).toBe(true);
        const blockedPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(blockedPaste, "clipboardData", {
          value: {
            files: [
              new File([new Uint8Array([9, 9, 9])], "during-submit.png", { type: "image/png" }),
            ],
            items: [],
          },
        });
        await act(async () => {
          autoTextarea!.dispatchEvent(blockedPaste);
        });
        expect(blockedPaste.defaultPrevented).toBe(true);

        // Complete the submit and then resolve the stale in-flight FileReader.
        await act(async () => {
          resolveSubmit?.({
            _tag: "Success",
            value: { threadId: "thread-intake-1" as ThreadId },
          });
        });
        await act(async () => {
          finishDeferredRead?.();
        });

        // Reopen the dialog and confirm no stale attachment leaked into the fresh draft.
        await act(async () => {
          addButton?.click();
        });
        expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(0);
      } finally {
        vi.stubGlobal("FileReader", originalFileReader);
      }
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("does not auto-focus text inputs on New Vibe request dialog open or tab switches and sizes textareas for multi-line placeholders", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const addButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("New item"),
      );
      expect(addButton).toBeDefined();

      await act(async () => {
        addButton?.click();
      });

      const dialogPopup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');
      const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(dialogPopup).not.toBeNull();
      expect(autoTextarea).not.toBeNull();

      // Wait for Base UI's rAF-scheduled initialFocus and assert focus lands directly on dialogPopup.
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(dialogPopup);
      });
      expect(document.activeElement).not.toBe(autoTextarea);

      // Immediate Escape from popup focus dismisses the dialog cleanly.
      await act(async () => {
        dialogPopup?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
      });

      // Reopening the dialog again focuses the popup container, never a text input.
      await act(async () => {
        addButton?.click();
      });
      const reopenedPopup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');
      const reopenedAutoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(reopenedPopup).not.toBeNull();
      expect(reopenedAutoTextarea).not.toBeNull();
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(reopenedPopup);
      });

      // Request textarea has responsive min-height, scrollable max-height, fine-pointer resize, and no inline minHeight.
      expect(reopenedAutoTextarea?.hasAttribute("autofocus")).toBe(false);
      expect(reopenedAutoTextarea?.className).toContain("min-w-0");
      expect(reopenedAutoTextarea?.className).toContain("min-h-28");
      expect(reopenedAutoTextarea?.className).toContain("max-sm:min-h-28");
      expect(reopenedAutoTextarea?.className).toContain("max-h-72");
      expect(reopenedAutoTextarea?.className).toContain("overflow-y-auto");
      expect(reopenedAutoTextarea?.className).toContain("resize-none");
      expect(reopenedAutoTextarea?.className).toContain("sm:pointer-fine:resize-y");
      expect(reopenedAutoTextarea?.style.minHeight).toBe("");

      // Auto/Manual tablist supports roving tabIndex, aria-controls/tabpanel, and ArrowRight/ArrowLeft switching
      // without ever auto-focusing text inputs.
      const autoTab = document.querySelector<HTMLButtonElement>("#vibe-create-tab-auto");
      const manualTab = document.querySelector<HTMLButtonElement>("#vibe-create-tab-manual");
      expect(autoTab?.getAttribute("aria-controls")).toBe("vibe-create-tabpanel-auto");
      expect(autoTab?.tabIndex).toBe(0);
      expect(manualTab?.tabIndex).toBe(-1);
      expect(document.querySelector('[role="tabpanel"]#vibe-create-tabpanel-auto')).not.toBeNull();

      await act(async () => {
        autoTab?.focus();
        autoTab?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
        );
      });

      const titleInput = document.querySelector<HTMLInputElement>("#vibe-new-title");
      const descriptionTextarea =
        document.querySelector<HTMLTextAreaElement>("#vibe-new-description");
      expect(titleInput).not.toBeNull();
      expect(descriptionTextarea).not.toBeNull();
      expect(document.activeElement).toBe(manualTab);
      expect(manualTab?.getAttribute("aria-selected")).toBe("true");
      expect(manualTab?.tabIndex).toBe(0);
      expect(autoTab?.tabIndex).toBe(-1);
      expect(
        document.querySelector('[role="tabpanel"]#vibe-create-tabpanel-manual'),
      ).not.toBeNull();
      expect(titleInput?.hasAttribute("autofocus")).toBe(false);

      // Manual description textarea also preserves responsive min-height, fine-pointer resize, and scrollable expansion.
      expect(descriptionTextarea?.className).toContain("min-w-0");
      expect(descriptionTextarea?.className).toContain("min-h-26");
      expect(descriptionTextarea?.className).toContain("max-sm:min-h-24");
      expect(descriptionTextarea?.className).toContain("max-h-72");
      expect(descriptionTextarea?.className).toContain("overflow-y-auto");
      expect(descriptionTextarea?.className).toContain("resize-none");
      expect(descriptionTextarea?.className).toContain("sm:pointer-fine:resize-y");
      expect(descriptionTextarea?.style.minHeight).toBe("");

      // ArrowLeft returns to Auto tab with focus on the Auto tab button, not the textarea.
      await act(async () => {
        manualTab?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
        );
      });
      const autoTextareaAfterSwitch =
        document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoTextareaAfterSwitch).not.toBeNull();
      expect(document.activeElement).toBe(autoTab);

      // Explicit user focus on the textarea still works, and Escape closes the dialog.
      await act(async () => {
        autoTextareaAfterSwitch?.focus();
      });
      expect(document.activeElement).toBe(autoTextareaAfterSwitch);

      await act(async () => {
        autoTextareaAfterSwitch?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("opens ClaudeAccountsPanel from ProviderUsageBar for Claude and falls back to environment-scoped confirmation for Codex", async () => {
    const claudePrimary: ServerProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      supportsAccountSwitch: true,
      auth: { status: "authenticated", email: "work@example.com" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [
        { slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    const claudeSecondary: ServerProvider = {
      ...claudePrimary,
      instanceId: ProviderInstanceId.make("claude_2"),
      displayName: "Claude 2",
      auth: { status: "authenticated", email: "home@example.com" },
    };
    const codexProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      supportsAccountSwitch: true,
      auth: { status: "authenticated", email: "dev@example.com" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    };

    const deepCode: ServerProvider = {
      ...codexProvider,
      instanceId: ProviderInstanceId.make("deepcode"),
      driver: ProviderDriverKind.make("deepcode"),
      displayName: "Deep Code",
      auth: { status: "unauthenticated" },
      models: [],
    };
    fixture.providerInstances = {
      [claudeSecondary.instanceId]: {
        driver: claudeSecondary.driver,
        displayName: claudeSecondary.displayName,
        config: {},
      },
    };

    const REMOTE_ENV_ID = "env-remote" as EnvironmentId;
    const savedKey = (name: string, id: string): ProviderApiKeyAccounts => ({
      activeAccountId: null,
      accounts: [{ id, name, credentialId: id, baseUrl: "https://example.com", keySuffix: "1234" }],
    });
    fixture.keyAccountsByEnvironment.set(ENV_ID, {
      [deepCode.instanceId]: savedKey("Local key", "local"),
    });
    fixture.keyAccountsByEnvironment.set(REMOTE_ENV_ID, {
      [deepCode.instanceId]: savedKey("Remote key", "remote"),
    });
    const remoteClaude: ServerProvider = { ...claudePrimary, auth: { status: "unauthenticated" } };
    const remoteDeepCode = { ...deepCode, displayName: "Deep Code Work" };
    fixture.configs = new Map([
      [
        ENV_ID,
        {
          providers: [codexProvider, claudePrimary, claudeSecondary, deepCode],
          environment: { label: "Studio Mac" },
        },
      ],
      [
        REMOTE_ENV_ID,
        {
          providers: [codexProvider, remoteClaude, remoteDeepCode],
          environment: { label: "Remote Workstation" },
        },
      ],
    ]);
    fixture.projects.push({ ...fixture.projects[0]!, environmentId: REMOTE_ENV_ID });
    fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);

    const clickByText = async (text: string) => {
      const button = [...document.querySelectorAll("button")].find(
        (el) => el.textContent?.trim() === text,
      );
      if (!button) throw new Error(`Missing button: ${text}`);
      await act(async () => button.click());
    };

    try {
      await render();

      // 1. Clicking Claude usage badge -> Switch account opens ClaudeAccountsPanel (not confirmation dialog).
      const claudeTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="claudeAgent"]',
      );
      expect(claudeTrigger).not.toBeNull();
      await act(async () => claudeTrigger!.click());
      await clickByText("Switch account");

      expect(document.querySelector("[data-claude-accounts-panel]")).not.toBeNull();
      expect(document.body.textContent).not.toContain("Sign out and switch provider account?");
      // Re-auth link is still available for the Claude account even though Builder is on Codex.
      expect(document.body.textContent).toContain("Sign in to Claude with a different login");

      const secondAccount = document.querySelector<HTMLButtonElement>(
        '[data-claude-account="claude_2"] button[aria-label="Use account Claude 2"]',
      );
      expect(secondAccount).not.toBeNull();
      await act(async () => secondAccount!.click());
      expect(container.querySelector('[aria-label="Builder model"]')?.textContent).toContain(
        "Sonnet 4.6",
      );
      expect(fixture.updateBoard).not.toHaveBeenCalled();
      expect(fixture.startProviderAccountSwitch).not.toHaveBeenCalled();

      const deepCodeTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="deepcode"]',
      );
      expect(deepCodeTrigger).not.toBeNull();
      await act(async () => deepCodeTrigger!.click());
      await clickByText("Switch account");
      expect(document.body.textContent).toContain("Switch Deep Code account");
      expect(document.body.textContent).not.toContain("Sign out and switch provider account?");
      const closeKeys = document.querySelector<HTMLButtonElement>(
        '[role="dialog"] button[aria-label="Close"]',
      );
      expect(closeKeys).not.toBeNull();
      await act(async () => closeKeys!.click());

      // The Codex fallback stays on the board environment when connected peers exist.
      const codexTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="codex"]',
      );
      expect(codexTrigger).not.toBeNull();
      await act(async () => codexTrigger!.click());
      await clickByText("Switch user");

      expect(document.body.textContent).toContain("Sign out and switch provider account?");
      expect(document.body.textContent).toContain("Studio Mac");
      expect(document.body.textContent).not.toContain("Remote Workstation");

      await clickByText("Sign out and continue");
      expect(fixture.startProviderAccountSwitch).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { instanceId: codexProvider.instanceId, intent: "reauthenticate" },
      });

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          builder: { instanceId: remoteClaude.instanceId, model: "claude-sonnet-4-6" },
        }),
      );
      await render(REMOTE_ENV_ID);
      expect(document.querySelector("[data-provider-account-switch-overlay]")).toBeNull();
      const remoteCodexTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="codex"]',
      );
      expect(remoteCodexTrigger).not.toBeNull();
      await act(async () => remoteCodexTrigger!.click());
      await clickByText("Switch user");
      expect(document.body.textContent).toContain("Remote Workstation");
      await clickByText("Sign out and continue");
      expect(fixture.startProviderAccountSwitch).toHaveBeenLastCalledWith({
        environmentId: REMOTE_ENV_ID,
        input: { instanceId: codexProvider.instanceId, intent: "reauthenticate" },
      });

      fixture.startProviderAccountSwitch.mockResolvedValueOnce({
        _tag: "Success",
        value: {
          id: "claude-first-login",
          message: "Could not sign in",
          previousAccountLabel: null,
          currentAccountLabel: null,
          startedAt: "2026-12-10T12:00:00.000Z",
          updatedAt: "2026-12-10T12:00:00.000Z",
          instanceId: remoteClaude.instanceId,
          driver: remoteClaude.driver,
          intent: "sign-in",
          status: "failed",
          authUrl: null,
        },
      });
      const remoteClaudeTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="claudeAgent"]',
      )!;
      await act(async () => remoteClaudeTrigger.click());
      await clickByText("Switch account");
      expect(document.body.textContent).toContain("Builder on Remote Workstation");
      expect(document.querySelector('[data-claude-account="claudeAgent"]')?.textContent).toContain(
        "Signed out · Selected",
      );
      await clickByText("Sign in");
      expect(fixture.startProviderAccountSwitch).toHaveBeenLastCalledWith({
        environmentId: REMOTE_ENV_ID,
        input: { instanceId: remoteClaude.instanceId, intent: "sign-in" },
      });
      await clickByText("Try again");
      expect(fixture.startProviderAccountSwitch).toHaveBeenLastCalledWith({
        environmentId: REMOTE_ENV_ID,
        input: { instanceId: remoteClaude.instanceId, intent: "sign-in" },
      });
      expect(document.body.textContent).not.toContain("Sign out and switch provider account?");

      const remoteKeyTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="deepcode"]',
      )!;
      await act(async () => remoteKeyTrigger.click());
      await clickByText("Switch account");
      expect(document.body.textContent).toContain("Deep Code Work on Remote Workstation");
      expect(document.body.textContent).toContain("Remote key");
      expect(document.body.textContent).not.toContain("Local key");
      await clickByText("Use this key");
      expect(fixture.updateProviderSettings).toHaveBeenLastCalledWith({
        environmentId: REMOTE_ENV_ID,
        input: {
          patch: {
            providerApiKeyAccountAction: {
              action: "select",
              instanceId: deepCode.instanceId,
              id: "remote",
            },
          },
        },
      });
      // Return to the local board with distinct Builder and Reviewer models.
      const opus = {
        slug: "claude-opus-4-6",
        name: "Opus 4.6",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              type: "select" as const,
              id: "reasoningEffort",
              label: "Reasoning",
              currentValue: "low",
              options: [
                { id: "low", label: "Low", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      };
      const claudeWithModels = { ...claudePrimary, models: [...claudePrimary.models, opus] };
      const localConfig = fixture.configs.get(ENV_ID)!;
      fixture.configs = new Map(fixture.configs).set(ENV_ID, {
        ...localConfig,
        providers: [claudeWithModels],
      });
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          builder: { instanceId: claudePrimary.instanceId, model: "claude-sonnet-4-6" },
          reviewer: { instanceId: claudePrimary.instanceId, model: opus.slug },
        }),
      );
      await render(ENV_ID);
      expect(
        container.querySelector('button[aria-label="Builder provider account"]'),
      ).not.toBeNull();
      const reviewerTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Reviewer provider account"]',
      )!;
      await act(async () => reviewerTrigger.click());
      expect(document.body.textContent).toContain("Reviewer on Studio Mac");
      await clickByText("Add account");
      expect(fixture.createClaudeAccount).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {},
      });

      const addedId = ProviderInstanceId.make("claude_added");
      fixture.providerInstances = {
        ...fixture.providerInstances,
        [addedId]: { driver: claudeWithModels.driver, displayName: "Claude 3", config: {} },
      };
      fixture.startProviderAccountSwitch.mockResolvedValueOnce({
        _tag: "Success",
        value: {
          id: "added-account-login",
          instanceId: addedId,
          driver: claudeWithModels.driver,
          status: "succeeded",
          intent: "sign-in",
          message: null,
          authUrl: null,
          previousAccountLabel: null,
          currentAccountLabel: null,
          startedAt: "2026-12-10T12:00:00.000Z",
          updatedAt: "2026-12-10T12:00:00.000Z",
        },
      });
      fixture.configs = new Map(fixture.configs).set(ENV_ID, {
        ...localConfig,
        providers: [
          claudeWithModels,
          { ...claudeWithModels, instanceId: addedId, displayName: "Claude 3" },
        ],
      });
      await render(ENV_ID);
      expect(fixture.startProviderAccountSwitch).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { instanceId: addedId, intent: "sign-in" },
      });
      expect(container.querySelector('[aria-label="Reviewer model"]')?.textContent).toContain(
        "Opus 4.6",
      );
      expect(container.querySelector('[aria-label="Builder model"]')?.textContent).toContain(
        "Sonnet 4.6",
      );
      await clickByText("Apply");
      expect(fixture.updateBoard.mock.calls.at(-1)?.[0]).toMatchObject({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          reviewerModelSelection: expect.objectContaining({
            instanceId: addedId,
            model: opus.slug,
            options: [{ id: "reasoningEffort", value: "high" }],
          }),
        }),
      });
    } finally {
      await unmount();
      container.remove();
    }
  });
});
