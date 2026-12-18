// @vitest-environment happy-dom
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SidebarThreadSummary } from "../../../types";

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

vi.mock("./useSidebarV2RowModel", () => ({
  useSidebarV2RowModel: ({ thread }: { thread: SidebarThreadSummary }) => ({
    threadRef: { environmentId: thread.environmentId, threadId: thread.id },
    threadKey: `${thread.environmentId}:${thread.id}`,
    isSelected: false,
    isRemote: false,
    isUnread: false,
    isWoke: false,
    status: "ready" as const,
    topStatus: null,
    workingStartedAt: null,
    terminalActivity: null,
    isTerminalWorking: false,
    gitStatus: { data: { isRepo: true, refName: thread.branch ?? "main", workingTree: null } },
    branchMismatch: null,
    prBadge: null,
    prUrl: undefined,
    hasCompletedCheckmark: false,
    providerDriver: "codex" as const,
    providerDisplayName: "Codex",
    providerAccentColor: null,
    modelLabel: "GPT-5",
  }),
}));

import { SidebarV2Row, type SidebarV2RowProps } from "./SidebarV2Row";

function makeThread(overrides?: Partial<SidebarThreadSummary>): SidebarThreadSummary {
  return {
    environmentId: EnvironmentId.make("env-local"),
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Refactor auth routes",
    modelSelection: {
      provider: "codex",
      instanceId: "codex" as never,
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    error: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    latestTurn: null,
    branch: "main",
    worktreePath: null,
    settledAt: null,
    snoozedUntil: null,
    archivedAt: null,
    latestUserMessageAt: "2026-01-01T00:00:00.000Z",
    latestToolSummary: "Checked routes",
    pendingWork: null,
    hasPendingApproval: false,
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
    isActive: false,
    jumpLabel: null,
    currentEnvironmentId: EnvironmentId.make("env-local"),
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
    onContextMenu: vi.fn(),
    onSettle: vi.fn(),
    onUnsettle: vi.fn(),
    onSnooze: vi.fn(),
    onUnsnooze: vi.fn(),
    onChangeRequestState: vi.fn(),
    onTerminalWorkingChange: vi.fn(),
    sideChatActivity: null,
    startupResumeStartedAt: null,
    ...overrides,
  };
}

describe("SidebarV2Row rendered pointer-events and mobile action layout", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps rendered opacity-0 slim-row actions non-interactive until hovered or focused", async () => {
    const root = createRoot(container);
    try {
      const scenarios = [
        { variantAction: "unsnooze" as const, label: "Wake thread now" },
        { variantAction: "unsettle" as const, label: "Un-settle thread" },
        { variantAction: "settle" as const, label: "Settle thread" },
      ];
      for (const scenario of scenarios) {
        await act(async () => {
          root.render(
            <ul>
              <SidebarV2Row
                {...makeProps({ variant: "slim", variantAction: scenario.variantAction })}
              />
            </ul>,
          );
        });
        const button = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${scenario.label}"]`,
        );
        expect(button, `expected rendered button ${scenario.label}`).not.toBeNull();
        const tokens = button!.className.split(/\s+/u);
        expect(tokens).toContain("opacity-0");
        expect(tokens).toContain("pointer-events-none");
        expect(tokens).not.toContain("pointer-events-auto");
        expect(tokens).toContain("focus-visible:pointer-events-auto");
        expect(tokens).toContain("group-hover/v2-row:pointer-events-auto");
      }
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps rendered card-row actions non-interactive at rest and reserves mobile clearance beside the branch indicator", async () => {
    const onSettle = vi.fn();
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <ul>
            <SidebarV2Row {...makeProps({ variant: "card", onSettle })} />
          </ul>,
        );
      });

      const settleButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Settle thread"]',
      );
      const snoozeButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Snooze thread"]',
      );
      const branchButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-v2-branch-indicator"]',
      );
      expect(settleButton).not.toBeNull();
      expect(snoozeButton).not.toBeNull();
      expect(branchButton).not.toBeNull();

      // Child buttons must not override pointer-events-none while the wrapper is opacity-0.
      expect(settleButton!.className.split(/\s+/u)).not.toContain("pointer-events-auto");
      expect(snoozeButton!.className.split(/\s+/u)).not.toContain("pointer-events-auto");

      const actionGroup = settleButton!.parentElement;
      expect(actionGroup).not.toBeNull();
      const groupTokens = actionGroup!.className.split(/\s+/u);
      expect(groupTokens).toContain("pointer-events-none");
      expect(groupTokens).toContain("opacity-0");
      expect(groupTokens).toContain("focus-within:pointer-events-auto");
      expect(groupTokens).toContain("group-hover/v2-row:pointer-events-auto");
      // Mobile clearance keeps focused/hovered Settle/Snooze horizontally disjoint from the 44px Branch target.
      expect(groupTokens).toContain("max-md:mr-16");

      await act(async () => {
        settleButton!.click();
      });
      expect(onSettle).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
