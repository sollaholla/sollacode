// @vitest-environment happy-dom
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { WorkingSideChatActivity } from "../../../sideChat";
import type { SidebarThreadSummary } from "../../../types";

const fixture = vi.hoisted(() => ({
  chatModeByEnv: new Map<string, UnifiedSettings["chatMode"]>(),
  lastVisitedAtByKey: new Map<string, string | null>(),
  gitStatusPr: null as null | {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly state: "open" | "closed" | "merged";
  },
}));

vi.mock("@tanstack/react-router", () => ({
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
}));

vi.mock("../../ProjectFavicon", () => ({
  ProjectFavicon: () => <span data-testid="mock-favicon" />,
}));

vi.mock("../../preview/ThreadServersIndicator", () => ({
  ThreadServersIndicator: () => null,
}));

vi.mock("../../../hooks/useSettings", () => ({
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
}));

vi.mock("../../../state/environments", () => ({
  useEnvironment: () => null,
}));

vi.mock("../../../hooks/useConnectionLossShown", () => ({
  useConnectionLossShown: () => false,
}));

vi.mock("../../../state/terminalSessions", () => ({
  useKnownTerminalSessions: () => [],
  useTerminalMetadataLoaded: () => true,
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      isRepo: true,
      refName: "main",
      workingTree: null,
      aheadCount: 0,
      behindCount: 0,
      pr: fixture.gitStatusPr,
    },
  }),
}));

vi.mock("../../../uiStateStore", () => ({
  useUiStateStore: (
    selector: (state: { threadLastVisitedAtById: Record<string, string> }) => unknown,
  ) =>
    selector({
      threadLastVisitedAtById: Object.fromEntries(fixture.lastVisitedAtByKey.entries()) as Record<
        string,
        string
      >,
    }),
}));

vi.mock("../../../threadSelectionStore", () => ({
  useThreadSelectionStore: (
    selector: (state: { selectedThreadKeys: ReadonlySet<string> }) => unknown,
  ) => selector({ selectedThreadKeys: new Set() }),
}));

import { SidebarV2Row, type SidebarV2RowProps } from "./SidebarV2Row";
import { SidebarV2ThreadTooltip } from "./SidebarV2RowParts";
import { Tooltip } from "../../ui/tooltip";

const SHARED_ENV = EnvironmentId.make("env-shared");
const STANDARD_ENV = EnvironmentId.make("env-standard");

function makeThread(overrides?: Partial<SidebarThreadSummary>): SidebarThreadSummary {
  return {
    environmentId: SHARED_ENV,
    id: ThreadId.make("thread-shared-1"),
    projectId: ProjectId.make("project-1"),
    title: "Refactor auth routes",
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

describe("SidebarV2Row Shared Mode suppression", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    fixture.chatModeByEnv.clear();
    fixture.lastVisitedAtByKey.clear();
    fixture.gitStatusPr = null;
    fixture.chatModeByEnv.set(SHARED_ENV, "shared-backend");
    fixture.chatModeByEnv.set(STANDARD_ENV, "standard");
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it("suppresses Thinking… and tool previews in Shared Mode, collapses row height, and preserves Working status and Shared Mode icon", async () => {
    const root = createRoot(container);
    const workingThread = makeThread({
      session: {
        threadId: ThreadId.make("thread-shared-1"),
        runtimeMode: "full-access",
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        activeTurnId: "turn-1" as never,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
      latestToolSummary: null,
    });

    try {
      await act(async () => {
        root.render(
          <ul>
            <SidebarV2Row {...makeProps({ thread: workingThread })} />
          </ul>,
        );
      });

      expect(container.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
      expect(container.textContent).not.toContain("Thinking…");
      expect(container.textContent).not.toContain("No tool calls yet");
      expect(container.textContent).toContain("Working");

      const sharedIcon = container.querySelector('[data-testid="sidebar-v2-shared-mode-icon"]');
      expect(sharedIcon).not.toBeNull();
      expect(sharedIcon?.getAttribute("role")).toBe("img");
      expect(sharedIcon?.getAttribute("aria-label")).toBe("Shared Mode");

      // Collapses unused vertical space to compact single-row height and preserves trailing branch indicator.
      const card = container.querySelector<HTMLElement>('[data-testid="sidebar-v2-row-card"]')!;
      const inner = card.querySelector<HTMLElement>("div.relative.z-10")!;
      expect(inner.className).toContain("h-10");
      expect(inner.className).not.toContain("h-[3.75rem]");
      expect(container.querySelector('[data-testid="sidebar-v2-branch-indicator"]')).not.toBeNull();
      const li = container.querySelector("li")!;
      expect(li.className).toContain("[contain-intrinsic-size:auto_44px]");

      // Single-row layout keeps trailingIcons on Row 1 to the left of actions so max-md:mr-16 is omitted.
      const settleBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Settle thread"]',
      )!;
      expect(settleBtn.parentElement?.className.split(/\s+/u)).not.toContain("max-md:mr-16");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("suppresses stale command and side-chat previews in Shared Mode while preserving unread, input, approval, error, woke, and meta row", async () => {
    const root = createRoot(container);
    const sideChatActivity: WorkingSideChatActivity = {
      count: 1,
      threadIds: [ThreadId.make("side-1")],
      startedAt: "2026-01-01T00:05:00.000Z",
      waitingForSlot: false,
      recentRequests: [
        {
          id: ThreadId.make("side-1"),
          title: "Investigate cache",
          activityAt: "2026-01-01T00:05:00.000Z",
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "codex",
          latestToolSummary: "Ran command: pnpm test",
        },
      ],
    };

    try {
      // Unread completed row with stale command summary and PR meta row.
      fixture.gitStatusPr = {
        number: 42,
        title: "Refactor auth routes",
        url: "https://example.com/pr/42",
        state: "open",
      };
      fixture.lastVisitedAtByKey.set(`${SHARED_ENV}:thread-unread`, "2026-01-01T00:02:00.000Z");
      await act(async () => {
        root.render(
          <ul>
            <SidebarV2Row
              {...makeProps({
                thread: makeThread({
                  id: ThreadId.make("thread-unread"),
                  latestToolSummary: "Ran command: git diff --stat",
                  latestTurn: {
                    turnId: "turn-done" as never,
                    state: "completed",
                    requestedAt: "2026-01-01T00:01:00.000Z",
                    startedAt: "2026-01-01T00:01:05.000Z",
                    completedAt: "2026-01-01T00:04:00.000Z",
                    assistantMessageId: null,
                  },
                }),
              })}
            />
          </ul>,
        );
      });
      expect(container.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
      expect(container.textContent).not.toContain("Ran command: git diff --stat");
      expect(container.textContent).toContain("Done");
      expect(container.textContent).toContain("#42");
      // With meta row present and tool strip hidden, height collapses from h-[4.875rem] to h-[3.75rem].
      const inner = container.querySelector<HTMLElement>(
        '[data-testid="sidebar-v2-row-card"] div.relative.z-10',
      )!;
      expect(inner.className).toContain("h-[3.75rem]");
      expect(inner.className).not.toContain("h-[4.875rem]");

      // Active side-chat tool summary is also suppressed in Shared Mode while keeping count visible.
      fixture.gitStatusPr = null;
      await act(async () => {
        root.render(
          <ul>
            <SidebarV2Row
              {...makeProps({
                thread: makeThread({
                  id: ThreadId.make("thread-sidechat"),
                  latestToolSummary: "Ran command: git diff --stat",
                }),
                sideChatActivity,
              })}
            />
          </ul>,
        );
      });
      expect(container.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
      expect(container.textContent).not.toContain("Ran command: git diff --stat");
      expect(container.textContent).not.toContain("Ran command: pnpm test");

      // Pending user input, pending approval, error, and woke states all remain visible.
      const actionableCases = [
        {
          label: "Input",
          thread: makeThread({
            id: ThreadId.make("thread-input"),
            hasPendingUserInput: true,
            latestToolSummary: "Ran command: stale-input",
          }),
        },
        {
          label: "Approval",
          thread: makeThread({
            id: ThreadId.make("thread-approval"),
            hasPendingApprovals: true,
            latestToolSummary: "Ran command: stale-approval",
          }),
        },
        {
          label: "Paused",
          thread: makeThread({
            id: ThreadId.make("thread-error"),
            session: {
              threadId: ThreadId.make("thread-error"),
              runtimeMode: "full-access",
              status: "error",
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make("codex"),
              activeTurnId: null,
              lastError: "Rate limit exceeded",
              updatedAt: "2026-01-01T00:05:00.000Z",
            },
            latestToolSummary: "Ran command: stale-error",
          }),
        },
        {
          label: "Woke",
          thread: makeThread({
            id: ThreadId.make("thread-woke"),
            latestToolSummary: "Ran command: stale-woke",
          }),
          wokeAt: "2026-01-01T00:05:00.000Z",
        },
      ];

      for (const testCase of actionableCases) {
        await act(async () => {
          root.render(
            <ul>
              <SidebarV2Row
                {...makeProps({
                  thread: testCase.thread,
                  wokeAt: testCase.wokeAt ?? null,
                })}
              />
            </ul>,
          );
        });
        expect(container.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
        expect(container.textContent).not.toContain("Ran command:");
        expect(container.textContent).toContain(testCase.label);
      }

      // Tooltip also suppresses side-chat latestToolSummary in Shared Mode and restores it in Standard mode.
      await act(async () => {
        root.render(
          <Tooltip open>
            <SidebarV2ThreadTooltip
              thread={makeThread({
                session: {
                  threadId: ThreadId.make("thread-shared-1"),
                  runtimeMode: "full-access",
                  status: "error",
                  providerName: "codex",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  activeTurnId: null,
                  lastError: "Provider paused",
                  updatedAt: "2026-01-01T00:05:00.000Z",
                },
              })}
              projectTitle="Acme"
              projectCwd="/Users/me/acme"
              environmentLabel="Studio Mac"
              driverKind={ProviderDriverKind.make("codex")}
              modelInstanceId="codex"
              modelLabel="GPT-5"
              branchMismatch={null}
              sideChatActivity={sideChatActivity}
              providerEntryByInstanceId={new Map()}
              fallbackProviders={[]}
              isSharedMode={true}
            />
          </Tooltip>,
        );
      });
      expect(document.body.textContent).toContain("Shared Mode");
      expect(document.body.textContent).toContain("Paused");
      expect(document.body.textContent).toContain("Investigate cache");
      expect(document.body.textContent).not.toContain("Ran command: pnpm test");

      await act(async () => {
        root.render(
          <Tooltip open>
            <SidebarV2ThreadTooltip
              thread={makeThread({ environmentId: STANDARD_ENV })}
              projectTitle="Acme"
              projectCwd="/Users/me/acme"
              environmentLabel="Studio Mac"
              driverKind={ProviderDriverKind.make("codex")}
              modelInstanceId="codex"
              modelLabel="GPT-5"
              branchMismatch={null}
              sideChatActivity={sideChatActivity}
              providerEntryByInstanceId={new Map()}
              fallbackProviders={[]}
              isSharedMode={false}
            />
          </Tooltip>,
        );
      });
      expect(document.body.textContent).not.toContain("Shared Mode");
      expect(document.body.textContent).toContain("Ran command: pnpm test");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders Shared and Standard rows side by side without bleed and updates live when switching modes", async () => {
    const root = createRoot(container);
    const sharedThread = makeThread({
      environmentId: SHARED_ENV,
      id: ThreadId.make("thread-shared"),
      title: "Shared session chat",
      latestToolSummary: "Ran command: stale-shared-cmd",
      session: {
        threadId: ThreadId.make("thread-shared"),
        runtimeMode: "full-access",
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        activeTurnId: "turn-s" as never,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
    });
    const standardThread = makeThread({
      environmentId: STANDARD_ENV,
      id: ThreadId.make("thread-standard"),
      title: "Standard session chat",
      latestToolSummary: "Ran command: standard-active-cmd",
      session: {
        threadId: ThreadId.make("thread-standard"),
        runtimeMode: "full-access",
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        activeTurnId: "turn-std" as never,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
    });
    const standardThinkingThread = makeThread({
      environmentId: STANDARD_ENV,
      id: ThreadId.make("thread-standard-thinking"),
      title: "Standard thinking chat",
      latestToolSummary: null,
      session: {
        threadId: ThreadId.make("thread-standard-thinking"),
        runtimeMode: "full-access",
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        activeTurnId: "turn-std-2" as never,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
    });

    const renderList = async () => {
      await act(async () => {
        root.render(
          <ul>
            <SidebarV2Row {...makeProps({ thread: sharedThread })} />
            <SidebarV2Row {...makeProps({ thread: standardThread })} />
            <SidebarV2Row {...makeProps({ thread: standardThinkingThread })} />
          </ul>,
        );
      });
    };

    try {
      await renderList();
      const rows = Array.from(container.querySelectorAll<HTMLLIElement>("li[data-thread-item]"));
      expect(rows).toHaveLength(3);

      // Row 0 (Shared): suppressed tool strip, compact height, Shared Mode icon.
      expect(rows[0]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
      expect(rows[0]!.textContent).not.toContain("stale-shared-cmd");
      expect(rows[0]!.textContent).not.toContain("standard-active-cmd");
      expect(rows[0]!.querySelector('[data-testid="sidebar-v2-shared-mode-icon"]')).not.toBeNull();

      // Row 1 (Standard with tool summary): keeps tool preview, no Shared Mode icon.
      expect(
        rows[1]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')?.textContent,
      ).toBe("Ran command: standard-active-cmd");
      expect(rows[1]!.querySelector('[data-testid="sidebar-v2-shared-mode-icon"]')).toBeNull();

      // Row 2 (Standard working without tool summary): keeps Thinking….
      expect(
        rows[2]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')?.textContent,
      ).toBe("Thinking…");

      // Switch modes: SHARED_ENV -> standard restores preview; STANDARD_ENV -> shared-backend suppresses immediately.
      fixture.chatModeByEnv.set(SHARED_ENV, "standard");
      fixture.chatModeByEnv.set(STANDARD_ENV, "shared-backend");
      await renderList();

      const afterRows = Array.from(
        container.querySelectorAll<HTMLLIElement>("li[data-thread-item]"),
      );
      expect(
        afterRows[0]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')?.textContent,
      ).toBe("Ran command: stale-shared-cmd");
      expect(afterRows[0]!.querySelector('[data-testid="sidebar-v2-shared-mode-icon"]')).toBeNull();

      expect(afterRows[1]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
      expect(afterRows[1]!.textContent).not.toContain("standard-active-cmd");
      expect(
        afterRows[1]!.querySelector('[data-testid="sidebar-v2-shared-mode-icon"]'),
      ).not.toBeNull();

      expect(afterRows[2]!.querySelector('[data-testid="sidebar-v2-row-latest-tool"]')).toBeNull();
      expect(afterRows[2]!.textContent).not.toContain("Thinking…");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
