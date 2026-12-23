import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { ThreadShell } from "../../types";
import {
  CHAT_OVERVIEW_MAX_WIDTH,
  CHAT_OVERVIEW_MIN_PANE_WIDTH,
  CHAT_OVERVIEW_MIN_WIDTH,
  cleanOverviewPreviewText,
  computeDiffBarPercents,
  extractSideChatLastOutputPreview,
  formatCompactDiffCount,
  resolveChatOverviewPanelWidth,
  resolveSideChatOverviewStatus,
  selectOverviewTaskSteps,
  selectTopChangedFiles,
  shouldAllowChatOverviewPanel,
  sortSideChatsForOverview,
} from "./ChatOverviewPanel.logic";

function makeSideChat(overrides: Partial<ThreadShell> = {}): ThreadShell {
  const id = overrides.id ?? ThreadId.make("side-1");
  return {
    id,
    environmentId: EnvironmentId.make("env-local"),
    projectId: ProjectId.make("project-1"),
    title: "Check logs (side chat)",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: {
      threadId: id,
      status: "ready",
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-10-01T10:05:00.000Z",
    },
    branch: "main",
    worktreePath: null,
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt: "2026-10-01T10:05:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    isSideChat: true,
    sideChatParentThreadId: ThreadId.make("main-1"),
    latestTurn: null,
    latestUserMessageAt: "2026-10-01T10:01:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    backgroundTasks: null,
    pendingWork: null,
    ...overrides,
  };
}

it("marks a side chat that waits for a slot apart from a working one", () => {
  const pendingWork = {
    kind: "active-turn-recovery" as const,
    state: "pending" as const,
    since: "2026-10-01T10:05:00.000Z",
  };
  expect(
    resolveSideChatOverviewStatus({
      thread: makeSideChat({ pendingWork: { ...pendingWork, waitingFor: "provider-capacity" } }),
    }),
  ).toMatchObject({ kind: "waiting-for-slot", label: "Waiting for slot" });
  expect(resolveSideChatOverviewStatus({ thread: makeSideChat({ pendingWork }) })).toMatchObject({
    kind: "working",
  });
});

describe("chatOverviewPanel layout & visibility", () => {
  it("hides on portrait mobile, tablet, split windows, and just below the desktop gutter threshold", () => {
    expect(resolveChatOverviewPanelWidth(390, 844)).toBeNull();
    expect(resolveChatOverviewPanelWidth(768, 1024)).toBeNull();
    expect(resolveChatOverviewPanelWidth(1024, 900)).toBeNull();
    expect(resolveChatOverviewPanelWidth(CHAT_OVERVIEW_MIN_PANE_WIDTH - 1, 900)).toBeNull();
    expect(resolveChatOverviewPanelWidth(1500, 240)).toBeNull();
    expect(resolveChatOverviewPanelWidth(Number.NaN, 900)).toBeNull();
  });

  it("fits cleanly in the right gutter on wide desktop viewports and caps at max width", () => {
    expect(resolveChatOverviewPanelWidth(CHAT_OVERVIEW_MIN_PANE_WIDTH, 900)).toBe(
      CHAT_OVERVIEW_MIN_WIDTH,
    );
    expect(resolveChatOverviewPanelWidth(1256, 900)).toBe(212);
    expect(resolveChatOverviewPanelWidth(1468, 980)).toBe(CHAT_OVERVIEW_MAX_WIDTH);
    expect(resolveChatOverviewPanelWidth(2200, 1200)).toBe(CHAT_OVERVIEW_MAX_WIDTH);
  });

  it("disappears when the right sidebar is open or another mode owns the surface", () => {
    const base = {
      embeddedSideChat: false,
      rightPanelOpen: false,
      terminalMainSurfaceActive: false,
      isDraftHeroState: false,
      compactLayout: false,
    };

    expect(shouldAllowChatOverviewPanel(base)).toBe(true);
    expect(shouldAllowChatOverviewPanel({ ...base, rightPanelOpen: true })).toBe(false);
    expect(shouldAllowChatOverviewPanel({ ...base, embeddedSideChat: true })).toBe(false);
    // A side chat in a maximized panel is the chat on screen: its own overview shows.
    expect(
      shouldAllowChatOverviewPanel({
        ...base,
        embeddedSideChat: true,
        embeddedPanelMaximized: true,
      }),
    ).toBe(true);
    expect(
      shouldAllowChatOverviewPanel({
        ...base,
        embeddedSideChat: true,
        embeddedPanelMaximized: true,
        compactLayout: true,
      }),
    ).toBe(false);
    expect(shouldAllowChatOverviewPanel({ ...base, terminalMainSurfaceActive: true })).toBe(false);
    expect(shouldAllowChatOverviewPanel({ ...base, isDraftHeroState: true })).toBe(false);
    expect(shouldAllowChatOverviewPanel({ ...base, compactLayout: true })).toBe(false);
  });
});

describe("chatOverviewPanel side-chat status & ordering", () => {
  it("maps approval, input, working, failed, unread done, and idle statuses", () => {
    const nowMs = Date.parse("2026-10-01T10:10:00.000Z");

    expect(
      resolveSideChatOverviewStatus({
        thread: makeSideChat({ hasPendingApprovals: true }),
        nowMs,
      }),
    ).toMatchObject({ kind: "approval", label: "Needs approval" });

    expect(
      resolveSideChatOverviewStatus({
        thread: makeSideChat({ hasPendingUserInput: true }),
        nowMs,
      }),
    ).toMatchObject({ kind: "input", label: "Needs input" });

    expect(
      resolveSideChatOverviewStatus({
        thread: makeSideChat({
          session: {
            threadId: ThreadId.make("side-1"),
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "full-access",
            activeTurnId: TurnId.make("turn-run"),
            lastError: null,
            updatedAt: "2026-10-01T10:09:00.000Z",
          },
        }),
        nowMs,
      }),
    ).toMatchObject({ kind: "working", label: "Working" });

    expect(
      resolveSideChatOverviewStatus({
        thread: makeSideChat(),
        hasStartupResume: true,
        nowMs,
      }),
    ).toMatchObject({ kind: "working", label: "Working" });

    expect(
      resolveSideChatOverviewStatus({
        thread: makeSideChat({
          latestTurn: {
            turnId: TurnId.make("turn-err"),
            state: "error",
            requestedAt: "2026-10-01T10:05:00.000Z",
            startedAt: "2026-10-01T10:05:01.000Z",
            completedAt: "2026-10-01T10:06:00.000Z",
            assistantMessageId: null,
          },
        }),
        nowMs,
      }),
    ).toMatchObject({ kind: "failed", label: "Error" });

    expect(
      resolveSideChatOverviewStatus({
        thread: makeSideChat({
          latestTurn: {
            turnId: TurnId.make("turn-done"),
            state: "completed",
            requestedAt: "2026-10-01T10:05:00.000Z",
            startedAt: "2026-10-01T10:05:01.000Z",
            completedAt: "2026-10-01T10:06:00.000Z",
            assistantMessageId: MessageId.make("msg-1"),
          },
        }),
        lastVisitedAt: "2026-10-01T10:05:30.000Z",
        nowMs,
      }),
    ).toMatchObject({ kind: "done", label: "Done" });

    expect(
      resolveSideChatOverviewStatus({
        thread: makeSideChat(),
        lastVisitedAt: "2026-10-01T10:09:00.000Z",
        nowMs,
      }),
    ).toMatchObject({ kind: "idle", label: "" });
  });

  it("sorts active and attention-needed side chats ahead of idle ones", () => {
    const idle = makeSideChat({
      id: ThreadId.make("side-idle"),
      title: "Older notes",
      updatedAt: "2026-10-01T10:09:00.000Z",
    });
    const working = makeSideChat({
      id: ThreadId.make("side-working"),
      title: "Run tests",
      updatedAt: "2026-10-01T10:02:00.000Z",
      session: {
        threadId: ThreadId.make("side-working"),
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: TurnId.make("turn-run"),
        lastError: null,
        updatedAt: "2026-10-01T10:02:00.000Z",
      },
    });
    const approval = makeSideChat({
      id: ThreadId.make("side-approval"),
      title: "Approve migration",
      hasPendingApprovals: true,
      updatedAt: "2026-10-01T10:01:00.000Z",
    });

    const statusById = new Map(
      [idle, working, approval].map((thread) => [
        thread.id,
        resolveSideChatOverviewStatus({ thread }),
      ]),
    );

    expect(
      sortSideChatsForOverview([idle, working, approval], statusById).map((t) => t.id),
    ).toEqual(["side-approval", "side-working", "side-idle"]);
  });
});

describe("chatOverviewPanel preview & git helpers", () => {
  it("strips markdown and extracts the latest assistant output, falling back to activity or prompt", () => {
    expect(
      cleanOverviewPreviewText(
        "## Result\n- Fixed **cache** in [`store.ts`](file:///Users/me/store.ts)",
      ),
    ).toBe("Result Fixed cache in store.ts");

    expect(
      extractSideChatLastOutputPreview({
        messages: [
          {
            id: MessageId.make("m1"),
            role: "user",
            text: "Check the failing test",
            turnId: null,
            streaming: false,
            createdAt: "2026-10-01T10:00:00.000Z",
            updatedAt: "2026-10-01T10:00:00.000Z",
          },
          {
            id: MessageId.make("m2"),
            role: "assistant",
            text: "All **4** unit tests pass now.",
            turnId: TurnId.make("t1"),
            streaming: false,
            createdAt: "2026-10-01T10:01:00.000Z",
            updatedAt: "2026-10-01T10:01:00.000Z",
          },
        ],
        activities: [],
      }),
    ).toEqual({
      kind: "assistant",
      text: "All 4 unit tests pass now.",
    });

    expect(
      extractSideChatLastOutputPreview({
        messages: [
          {
            id: MessageId.make("m1"),
            role: "user",
            text: "Inspect build output",
            turnId: null,
            streaming: false,
            createdAt: "2026-10-01T10:00:00.000Z",
            updatedAt: "2026-10-01T10:00:00.000Z",
          },
        ],
        activities: [
          {
            id: EventId.make("a1"),
            tone: "tool",
            kind: "tool.started",
            summary: "Running pnpm test in apps/web",
            payload: {},
            turnId: TurnId.make("t1"),
            createdAt: "2026-10-01T10:00:05.000Z",
          },
        ],
      }),
    ).toEqual({
      kind: "activity",
      text: "Running pnpm test in apps/web",
    });

    expect(
      extractSideChatLastOutputPreview({
        messages: [
          {
            id: MessageId.make("m1"),
            role: "user",
            text: "Compare both queries",
            turnId: null,
            streaming: false,
            createdAt: "2026-10-01T10:00:00.000Z",
            updatedAt: "2026-10-01T10:00:00.000Z",
          },
        ],
        activities: [],
      }),
    ).toEqual({
      kind: "user",
      text: "Compare both queries",
    });

    expect(extractSideChatLastOutputPreview(null, { isLoading: true })).toEqual({
      kind: "loading",
      text: "Loading preview…",
    });
    expect(extractSideChatLastOutputPreview(null)).toEqual({
      kind: "empty",
      text: "No messages yet",
    });
  });

  it("formats compact diff counts, selects top changed files, and computes proportion bars", () => {
    expect(formatCompactDiffCount(0)).toBe("0");
    expect(formatCompactDiffCount(656)).toBe("656");
    expect(formatCompactDiffCount(1_450)).toBe("1.5k");
    expect(formatCompactDiffCount(16_200)).toBe("16k");

    expect(
      selectTopChangedFiles(
        [
          { path: "src/b.ts", insertions: 2, deletions: 1 },
          { path: "src/a.ts", insertions: 40, deletions: 10 },
          { path: "src/c.ts", insertions: 10, deletions: 5 },
        ],
        2,
      ).map((file) => file.path),
    ).toEqual(["src/a.ts", "src/c.ts"]);

    expect(computeDiffBarPercents(0, 0)).toEqual({ insertionPercent: 0, deletionPercent: 0 });
    expect(computeDiffBarPercents(50, 0)).toEqual({ insertionPercent: 100, deletionPercent: 0 });
    expect(computeDiffBarPercents(0, 20)).toEqual({ insertionPercent: 0, deletionPercent: 100 });
    expect(computeDiffBarPercents(1, 500)).toEqual({ insertionPercent: 4, deletionPercent: 96 });
  });

  it("prioritizes in-progress tasks before pending ones", () => {
    expect(
      selectOverviewTaskSteps(
        [
          { step: "Done step", status: "completed" },
          { step: "Pending first", status: "pending" },
          { step: "Active step", status: "inProgress" },
          { step: "Pending second", status: "pending" },
        ],
        2,
      ),
    ).toEqual([
      { step: "Active step", status: "inProgress" },
      { step: "Pending first", status: "pending" },
    ]);
  });
});
