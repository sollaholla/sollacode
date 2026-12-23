import {
  AGENTS_PROJECT_ID,
  AGENT_BUILDER_THREAD_ID,
  EnvironmentId,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSingleThreadReadMenuItems,
  collectCompletedCheckmarkTargets,
  hasAgentThreadCompletedCheckmark,
  resolveThreadReadVisitedAt,
} from "./sidebarReadState";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeShell(overrides: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make("thread-1"),
    projectId: PROJECT_ID,
    title: "Refactor build",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: {
      threadId: ThreadId.make("thread-1"),
      status: "ready",
      providerName: "Codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-11-19T12:00:00.000Z",
    },
    createdAt: "2026-11-19T11:00:00.000Z",
    archivedAt: null,
    updatedAt: "2026-11-19T12:00:00.000Z",
    latestTurn: {
      turnId: TurnId.make("turn-1"),
      state: "completed",
      requestedAt: "2026-11-19T11:55:00.000Z",
      startedAt: "2026-11-19T11:55:01.000Z",
      completedAt: "2026-11-19T12:00:00.000Z",
      assistantMessageId: null,
    },
    branch: null,
    worktreePath: null,
    latestUserMessageAt: "2026-11-19T11:55:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingWork: null,
    backgroundTasks: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    isSideChat: false,
    ...overrides,
  };
}

describe("resolveThreadReadVisitedAt", () => {
  it("clears unseen completion even when the host clock is ahead of the browser", () => {
    const nowMs = Date.parse("2026-11-19T11:59:30.000Z");
    expect(
      resolveThreadReadVisitedAt(
        {
          updatedAt: "2026-11-19T12:00:05.000Z",
          latestTurn: { completedAt: "2026-11-19T12:00:10.000Z" },
        },
        nowMs,
      ),
    ).toBe("2026-11-19T12:00:10.000Z");
  });
});

describe("buildSingleThreadReadMenuItems", () => {
  it("shows Mark as read and Mark all as read when the target row has a green checkmark", () => {
    expect(
      buildSingleThreadReadMenuItems({
        isTargetCompleted: true,
        hasAnyCompleted: true,
        includeMarkUnread: true,
      }),
    ).toEqual([
      { id: "mark-read", label: "Mark as read" },
      { id: "mark-all-read", label: "Mark all as read" },
    ]);
  });

  it("hides Mark as read and shows Mark all as read when only another chat has a checkmark", () => {
    expect(
      buildSingleThreadReadMenuItems({
        isTargetCompleted: false,
        hasAnyCompleted: true,
        includeMarkUnread: true,
      }),
    ).toEqual([
      { id: "mark-unread", label: "Mark unread" },
      { id: "mark-all-read", label: "Mark all as read" },
    ]);
    expect(
      buildSingleThreadReadMenuItems({
        isTargetCompleted: false,
        hasAnyCompleted: true,
        includeMarkUnread: false,
      }),
    ).toEqual([{ id: "mark-all-read", label: "Mark all as read" }]);
  });

  it("hides both Mark as read and Mark all as read when no chat has a green checkmark", () => {
    expect(
      buildSingleThreadReadMenuItems({
        isTargetCompleted: false,
        hasAnyCompleted: false,
        includeMarkUnread: true,
      }),
    ).toEqual([{ id: "mark-unread", label: "Mark unread" }]);
    expect(
      buildSingleThreadReadMenuItems({
        isTargetCompleted: false,
        hasAnyCompleted: false,
        includeMarkUnread: false,
      }),
    ).toEqual([]);
  });
});

describe("collectCompletedCheckmarkTargets", () => {
  const nowMs = Date.parse("2026-11-19T12:05:00.000Z");
  const earlierVisit = "2026-11-19T11:58:00.000Z";
  const laterVisit = "2026-11-19T12:01:00.000Z";

  it("collects both sidebar chats and agent rows that display a green checkmark", () => {
    const unreadChat = makeShell({ id: ThreadId.make("chat-unread") });
    const readChat = makeShell({ id: ThreadId.make("chat-read") });
    const workingChat = makeShell({
      id: ThreadId.make("chat-working"),
      session: { ...makeShell().session!, status: "running", activeTurnId: TurnId.make("turn-2") },
    });
    const unreadAgent = makeShell({
      id: ThreadId.make("agent-chat-1"),
      projectId: AGENTS_PROJECT_ID,
    });
    const agentBuilder = makeShell({
      id: AGENT_BUILDER_THREAD_ID,
      projectId: AGENTS_PROJECT_ID,
    });
    const orchestrator = makeShell({ id: ORCHESTRATOR_THREAD_ID });
    const sideChat = makeShell({ id: ThreadId.make("side-1"), isSideChat: true });
    const archivedChat = makeShell({
      id: ThreadId.make("archived-1"),
      archivedAt: "2026-11-19T12:02:00.000Z",
    });
    const settledChat = makeShell({ id: ThreadId.make("settled-1") });

    const key = (id: ThreadId) => scopedThreadKey(scopeThreadRef(ENV_ID, id));
    const visitedById: Record<string, string> = {
      [key(unreadChat.id)]: earlierVisit,
      [key(readChat.id)]: laterVisit,
      [key(workingChat.id)]: earlierVisit,
      [key(unreadAgent.id)]: earlierVisit,
      [key(agentBuilder.id)]: earlierVisit,
      [key(orchestrator.id)]: earlierVisit,
      [key(sideChat.id)]: earlierVisit,
      [key(archivedChat.id)]: earlierVisit,
      [key(settledChat.id)]: earlierVisit,
    };

    const targets = collectCompletedCheckmarkTargets({
      threads: [
        unreadChat,
        readChat,
        workingChat,
        unreadAgent,
        agentBuilder,
        orchestrator,
        sideChat,
        archivedChat,
        settledChat,
      ],
      threadLastVisitedAtById: visitedById,
      workingSideChatsByParent: new Map(),
      startupResumePendingByThreadKey: {},
      sidebarV2Enabled: true,
      includeAgents: true,
      hiddenSidebarV2Keys: new Set([key(settledChat.id)]),
      nowMs,
    });

    expect(targets.map((entry) => entry.threadId)).toEqual([
      key(unreadChat.id),
      key(unreadAgent.id),
    ]);
    expect(targets.every((entry) => entry.visitedAt === "2026-11-19T12:05:00.000Z")).toBe(true);
  });

  it("omits agent rows whose side chat is still running or when the agent stack is disabled", () => {
    const agentThread = makeShell({
      id: ThreadId.make("agent-busy"),
      projectId: AGENTS_PROJECT_ID,
    });
    const agentKey = scopedThreadKey(scopeThreadRef(ENV_ID, agentThread.id));
    expect(
      hasAgentThreadCompletedCheckmark({
        thread: agentThread,
        lastVisitedAt: earlierVisit,
        sideChats: { waitingForSlot: false },
        nowMs,
      }),
    ).toBe(false);
    expect(
      hasAgentThreadCompletedCheckmark({
        thread: agentThread,
        lastVisitedAt: earlierVisit,
        sideChats: { waitingForSlot: true },
        nowMs,
      }),
    ).toBe(false);
    expect(
      collectCompletedCheckmarkTargets({
        threads: [agentThread],
        threadLastVisitedAtById: { [agentKey]: earlierVisit },
        workingSideChatsByParent: new Map(),
        startupResumePendingByThreadKey: {},
        sidebarV2Enabled: true,
        includeAgents: false,
        nowMs,
      }),
    ).toEqual([]);
  });

  it("still excludes settled or snoozed threads outside a partial hiddenSidebarV2Keys set", () => {
    const settledOtherProject = makeShell({
      id: ThreadId.make("settled-other"),
      settledOverride: "settled",
      settledAt: "2026-11-19T12:01:00.000Z",
    });
    const snoozedOtherProject = makeShell({
      id: ThreadId.make("snoozed-other"),
      snoozedUntil: "2026-11-20T12:00:00.000Z",
      snoozedAt: "2026-11-19T12:01:00.000Z",
    });
    const activeChat = makeShell({ id: ThreadId.make("active-chat") });
    const key = (id: ThreadId) => scopedThreadKey(scopeThreadRef(ENV_ID, id));
    const serverConfigs = new Map([
      [
        ENV_ID,
        {
          environment: {
            capabilities: { threadSettlement: true, threadSnooze: true },
          },
        },
      ],
    ]) as unknown as NonNullable<
      Parameters<typeof collectCompletedCheckmarkTargets>[0]["serverConfigs"]
    >;

    const targets = collectCompletedCheckmarkTargets({
      threads: [settledOtherProject, snoozedOtherProject, activeChat],
      threadLastVisitedAtById: {
        [key(settledOtherProject.id)]: earlierVisit,
        [key(snoozedOtherProject.id)]: earlierVisit,
        [key(activeChat.id)]: earlierVisit,
      },
      workingSideChatsByParent: new Map(),
      startupResumePendingByThreadKey: {},
      sidebarV2Enabled: true,
      includeAgents: true,
      serverConfigs,
      // Simulates a project-filtered SidebarV2 whose hidden set only tracks the active filter.
      hiddenSidebarV2Keys: new Set<string>(),
      nowMs,
    });

    expect(targets.map((entry) => entry.threadId)).toEqual([key(activeChat.id)]);
  });
});
