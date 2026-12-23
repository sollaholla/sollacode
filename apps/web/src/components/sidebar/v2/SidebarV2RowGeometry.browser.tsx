import { VibeItemId } from "@t3tools/contracts";
import { groupVibeItemChats, projectVibeChat } from "../../../vibeItemChats";
import { isSidebarListedThread } from "../../Sidebar.logic";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../../../index.css";
import { expectSeparateTargets } from "../../../../test/browserGeometry";
import type { SidebarThreadSummary } from "../../../types";
import { TooltipProvider } from "../../ui/tooltip";

const fixture = vi.hoisted(() => ({
  chatModeByEnv: new Map<string, UnifiedSettings["chatMode"]>(),
  lastVisitedAtByKey: new Map<string, string | null>(),
  prByThreadBranch: new Map<
    string,
    {
      readonly number: number;
      readonly title: string;
      readonly url: string;
      readonly state: "open";
    }
  >(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({
      children,
      className,
      onClick,
      onKeyDown,
      ...rest
    }: {
      children?: ReactNode;
      className?: string;
      onClick?: React.MouseEventHandler<HTMLAnchorElement>;
      onKeyDown?: React.KeyboardEventHandler<HTMLAnchorElement>;
      [key: string]: unknown;
    }) => (
      <a
        href="#thread"
        className={className}
        aria-label={rest["aria-label"] as string | undefined}
        aria-current={rest["aria-current"] as "page" | undefined}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        {children}
      </a>
    ),
  };
});

vi.mock("../../ProjectFavicon", () => ({
  ProjectFavicon: () => (
    <span data-testid="mock-favicon" className="inline-block size-4 rounded bg-muted" />
  ),
}));

vi.mock("../../preview/ThreadServersIndicator", () => ({
  ThreadServersIndicator: () => null,
}));

vi.mock("../../../hooks/useSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../hooks/useSettings")>();
  return {
    ...actual,
    useEnvironmentSettings: (
      environmentId: EnvironmentId | null | undefined,
      selector?: (settings: UnifiedSettings) => unknown,
    ) => {
      const chatMode =
        (environmentId ? fixture.chatModeByEnv.get(environmentId) : undefined) ?? "standard";
      const settings: UnifiedSettings = {
        ...DEFAULT_UNIFIED_SETTINGS,
        chatMode,
      };
      return selector ? selector(settings) : settings;
    },
  };
});

vi.mock("../../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../state/environments")>();
  return {
    ...actual,
    useEnvironment: () => null,
  };
});

vi.mock("../../../hooks/useConnectionLossShown", () => ({
  useConnectionLossShown: () => false,
}));

vi.mock("../../../state/terminalSessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../state/terminalSessions")>();
  return {
    ...actual,
    useKnownTerminalSessions: () => [],
    useTerminalMetadataLoaded: () => true,
  };
});

vi.mock("../../../state/query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../state/query")>();
  return {
    ...actual,
    useEnvironmentQuery: () => ({
      data: {
        isRepo: true,
        refName: "main",
        workingTree: null,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      },
    }),
  };
});

vi.mock("../../../uiStateStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../uiStateStore")>();
  return {
    ...actual,
    useUiStateStore: (
      selector: (state: { threadLastVisitedAtById: Record<string, string> }) => unknown,
    ) =>
      selector({
        threadLastVisitedAtById: Object.fromEntries(fixture.lastVisitedAtByKey.entries()) as Record<
          string,
          string
        >,
      }),
  };
});

vi.mock("../../../threadSelectionStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../threadSelectionStore")>();
  return {
    ...actual,
    useThreadSelectionStore: (
      selector: (state: { selectedThreadKeys: ReadonlySet<string> }) => unknown,
    ) => selector({ selectedThreadKeys: new Set() }),
  };
});

import { SidebarV2Row, type SidebarV2RowProps } from "./SidebarV2Row";

const SHARED_ENV = EnvironmentId.make("env-shared");
const STANDARD_ENV = EnvironmentId.make("env-standard");

function makeThread(overrides?: Partial<SidebarThreadSummary>): SidebarThreadSummary {
  return {
    environmentId: SHARED_ENV,
    id: ThreadId.make("thread-shared-1"),
    projectId: ProjectId.make("project-1"),
    title: "Refactor auth routes with long descriptive sidebar title",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    error: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:05:00.000Z",
    latestTurn: null,
    branch: "main",
    worktreePath: null,
    settledAt: null,
    snoozedUntil: null,
    archivedAt: null,
    latestUserMessageAt: "2026-01-01T00:00:00.000Z",
    latestToolSummary: null,
    pendingWork: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  } as SidebarThreadSummary;
}

function makeProps(overrides?: Partial<SidebarV2RowProps>): SidebarV2RowProps {
  return {
    thread: makeThread(),
    variant: "card",
    variantAction: "settle",
    settlementSupported: true,
    snoozeSupported: true,
    snoozeWakeLabelText: null,
    wokeAt: null,
    startupResumeStartedAt: null,
    isActive: false,
    jumpLabel: null,
    currentEnvironmentId: SHARED_ENV,
    environmentLabel: "Studio Mac",
    projectCwd: "/Users/me/acme",
    projectTitle: "Acme",
    providerEntryByInstanceId: new Map(),
    fallbackProviders: [],
    onThreadClick: vi.fn(),
    onThreadActivate: vi.fn(),
    onStartRename: vi.fn(),
    onRenameTitleChange: vi.fn(),
    onCommitRename: vi.fn(),
    onCancelRename: vi.fn(),
    isRenaming: false,
    renamingTitle: "",
    onSettle: vi.fn(),
    onUnsettle: vi.fn(),
    onSnooze: vi.fn(),
    onUnsnooze: vi.fn(),
    onContextMenu: vi.fn(),
    onTerminalWorkingChange: vi.fn(),
    onChangeRequestState: vi.fn(),
    sideChatActivity: null,
    ...overrides,
  };
}

describe("SidebarV2Row Shared Mode browser geometry", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    fixture.chatModeByEnv.clear();
    fixture.lastVisitedAtByKey.clear();
    fixture.prByThreadBranch.clear();
    fixture.chatModeByEnv.set(SHARED_ENV, "shared-backend");
    fixture.chatModeByEnv.set(STANDARD_ENV, "standard");
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    document.documentElement.classList.remove("dark");
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders only the two main Vibe rows and an unrelated chat with shared deployment history", async () => {
    const root = createRoot(container);
    const threads = [
      ["vibe-item:first:run", "Search filters"],
      ["vibe-item:second:run", "Improve navigation"],
      ["vibe-advisor:first", "Advisor"],
      ["vibe-review:first", "Review"],
      ["vibe-deploy:release:run", "Deploy"],
      ["ordinary", "Team notes"],
    ].map(([id, title]) => makeThread({ id: ThreadId.make(id!), title: title! }));
    const groups = groupVibeItemChats(threads, [
      {
        projectId: threads[0]!.projectId,
        itemChatLinks: ["first", "second"].map((item) => ({
          itemId: VibeItemId.make(item),
          threadId: threads[4]!.id,
        })),
      },
    ]);
    const visible = threads.map((t) => projectVibeChat(t, groups)).filter(isSidebarListedThread);
    try {
      for (const width of [1280, 375]) {
        await page.viewport(width, 360);
        document.documentElement.classList.toggle("dark", width === 375);
        await act(async () =>
          root.render(
            <TooltipProvider>
              <div
                className="bg-background p-2 text-foreground"
                style={{ width: width === 375 ? 300 : 340 }}
              >
                <ul className="space-y-1">
                  {visible.map((thread) => (
                    <SidebarV2Row key={thread.id} {...makeProps({ thread })} />
                  ))}
                </ul>
              </div>
            </TooltipProvider>,
          ),
        );
        const cards = Array.from(container.querySelectorAll('[data-testid="sidebar-v2-row-card"]'));
        expect(cards).toHaveLength(3);
        expectSeparateTargets(cards);
        for (const title of ["Search filters", "Improve navigation", "Team notes"])
          expect(container.textContent).toContain(title);
      }
    } finally {
      await act(async () => root.unmount());
      document.documentElement.classList.remove("dark");
    }
  });

  it("marks a chat that waits for a slot apart from a working one, without motion", async () => {
    const root = createRoot(container);
    const since = new Date(Date.now() - 240_000).toISOString();
    const working = makeThread({
      environmentId: STANDARD_ENV,
      id: ThreadId.make("thread-working"),
      title: "Refactor the billing export",
      session: {
        threadId: ThreadId.make("thread-working"),
        runtimeMode: "full-access",
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        activeTurnId: "turn-1" as never,
        lastError: null,
        updatedAt: since,
      },
    });
    const waiting = makeThread({
      environmentId: STANDARD_ENV,
      id: ThreadId.make("thread-waiting"),
      title: "Write the nightly report for the whole team",
      pendingWork: {
        kind: "active-turn-recovery",
        state: "pending",
        since,
        waitingFor: "provider-capacity",
      },
    });
    try {
      for (const dark of [false, true]) {
        document.documentElement.classList.toggle("dark", dark);
        for (const width of [240, 360]) {
          await page.viewport(width + 40, 200);
          await act(async () =>
            root.render(
              <TooltipProvider>
                <div className="bg-background p-2 text-foreground" style={{ width }}>
                  <ul className="space-y-1">
                    <SidebarV2Row {...makeProps({ thread: working })} />
                    <SidebarV2Row {...makeProps({ thread: waiting })} />
                  </ul>
                </div>
              </TooltipProvider>,
            ),
          );
          const [workingCard, waitingCard] = Array.from(
            container.querySelectorAll<HTMLElement>('[data-testid="sidebar-v2-row-card"]'),
          );
          const label = (card: HTMLElement) => card.querySelector('[role="status"]')!;
          expect(label(workingCard!).textContent).toBe("Working");
          expect(label(waitingCard!).textContent).toBe("Waiting for slot");
          expect(waitingCard!.querySelector("[class*='animate-']")).toBeNull();
          expect(waitingCard!.scrollWidth).toBeLessThanOrEqual(waitingCard!.clientWidth + 1);
          if (import.meta.env.VITE_SLOT_WAIT_SHOTS) {
            await page.screenshot({
              path: `${import.meta.env.VITE_SLOT_WAIT_SHOTS}/sidebar-${width}-${dark ? "dark" : "light"}.png`,
            });
          }
        }
      }
      // The slot came free and the turn started: the mark goes with the wait.
      await act(async () =>
        root.render(
          <TooltipProvider>
            <SidebarV2Row
              {...makeProps({
                thread: {
                  ...waiting,
                  pendingWork: { kind: "active-turn-recovery", state: "claimed", since },
                },
              })}
            />
          </TooltipProvider>,
        ),
      );
      expect(container.querySelector('[role="status"]')!.textContent).toBe("Working");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("collapses Shared Mode row height, prevents clipping/overlap at narrow and wide widths in light and dark modes, and toggles cleanly on mode switch", async () => {
    const root = createRoot(container);
    const sharedWorking = makeThread({
      environmentId: SHARED_ENV,
      id: ThreadId.make("thread-shared-working"),
      title: "Shared active task with a long title that truncates cleanly",
      latestToolSummary: "Ran command: stale-shared-preview",
      session: {
        threadId: ThreadId.make("thread-shared-working"),
        runtimeMode: "full-access",
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        activeTurnId: "turn-shared" as never,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
    });
    const sharedDone = makeThread({
      environmentId: SHARED_ENV,
      id: ThreadId.make("thread-shared-done"),
      title: "Shared completed unread chat",
      latestToolSummary: "Ran command: stale-completed-cmd",
      latestTurn: {
        turnId: "turn-done" as never,
        state: "completed",
        requestedAt: "2026-01-01T00:01:00.000Z",
        startedAt: "2026-01-01T00:01:05.000Z",
        completedAt: "2026-01-01T00:04:00.000Z",
        assistantMessageId: null,
      },
    });
    fixture.lastVisitedAtByKey.set(`${SHARED_ENV}:thread-shared-done`, "2026-01-01T00:02:00.000Z");
    const standardWorking = makeThread({
      environmentId: STANDARD_ENV,
      id: ThreadId.make("thread-std-working"),
      title: "Standard active task",
      latestToolSummary: "Ran command: pnpm test",
      session: {
        threadId: ThreadId.make("thread-std-working"),
        runtimeMode: "full-access",
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        activeTurnId: "turn-std" as never,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
    });

    const renderSidebar = async (sidebarWidth: number) => {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <div className="bg-background p-2 text-foreground" style={{ width: sidebarWidth }}>
              <ul className="space-y-1">
                <SidebarV2Row {...makeProps({ thread: sharedWorking })} />
                <SidebarV2Row {...makeProps({ thread: sharedDone })} />
                <SidebarV2Row {...makeProps({ thread: standardWorking })} />
              </ul>
            </div>
          </TooltipProvider>,
        );
      });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    };

    try {
      for (const theme of ["light", "dark"] as const) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        for (const sidebarWidth of [240, 360] as const) {
          await page.viewport(Math.max(420, sidebarWidth + 40), 560);
          fixture.chatModeByEnv.set(SHARED_ENV, "shared-backend");
          fixture.chatModeByEnv.set(STANDARD_ENV, "standard");
          await renderSidebar(sidebarWidth);

          const cards = Array.from(
            container.querySelectorAll<HTMLElement>('[data-testid="sidebar-v2-row-card"]'),
          );
          expect(cards).toHaveLength(3);

          const sharedWorkingRect = cards[0]!.getBoundingClientRect();
          const sharedDoneRect = cards[1]!.getBoundingClientRect();
          const standardWorkingRect = cards[2]!.getBoundingClientRect();

          // Shared rows collapse cleanly (~40px) vs Standard 2-row cards (~60px).
          expect(sharedWorkingRect.height).toBeLessThan(standardWorkingRect.height - 12);
          expect(sharedDoneRect.height).toBeLessThan(standardWorkingRect.height - 12);
          expect(sharedWorkingRect.height).toBeLessThanOrEqual(46);
          expect(standardWorkingRect.height).toBeGreaterThanOrEqual(56);

          // Shared rows omit tool preview strip, keep compact Shared Mode icon + branch icon within bounds.
          expect(cards[0]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
          expect(cards[1]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
          expect(cards[1]!.textContent).toContain("Done");
          expect(
            cards[2]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')?.textContent,
          ).toBe("Ran command: pnpm test");

          const sharedIcon = cards[0]!.querySelector<HTMLElement>(
            '[data-testid="sidebar-v2-shared-mode-icon"]',
          )!;
          const branchBtn = cards[0]!.querySelector<HTMLElement>(
            '[data-testid="sidebar-v2-branch-indicator"]',
          )!;
          const sharedIconRect = sharedIcon.getBoundingClientRect();
          const branchBtnRect = branchBtn.getBoundingClientRect();
          expect(branchBtnRect.right).toBeLessThanOrEqual(sharedIconRect.left);
          expect(sharedIconRect.right).toBeLessThanOrEqual(sharedWorkingRect.right + 1);
          expect(cards[0]!.scrollWidth).toBeLessThanOrEqual(cards[0]!.clientWidth + 1);
          expect(cards[1]!.scrollWidth).toBeLessThanOrEqual(cards[1]!.clientWidth + 1);
          expect(cards[2]!.scrollWidth).toBeLessThanOrEqual(cards[2]!.clientWidth + 1);

          // Live mode switch flips row heights and tool previews cleanly without cross-row leak.
          fixture.chatModeByEnv.set(SHARED_ENV, "standard");
          fixture.chatModeByEnv.set(STANDARD_ENV, "shared-backend");
          await renderSidebar(sidebarWidth);

          const switched = Array.from(
            container.querySelectorAll<HTMLElement>('[data-testid="sidebar-v2-row-card"]'),
          );
          expect(switched[0]!.getBoundingClientRect().height).toBeGreaterThanOrEqual(56);
          expect(switched[2]!.getBoundingClientRect().height).toBeLessThanOrEqual(46);
          expect(
            switched[0]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')?.textContent,
          ).toBe("Ran command: stale-shared-preview");
          expect(
            switched[2]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]'),
          ).toBeNull();
        }
      }
    } finally {
      await act(async () => root.unmount());
    }
  });
});
