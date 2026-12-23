import { describe, expect, it } from "vite-plus/test";

import {
  deriveWorkingSideChatsByParent,
  isSideChatActivelyWorking,
  markSideChatPromoted,
  sideChatDisplayTitle,
  sideChatParentActivityKey,
  sideChatParentThreadIdOf,
  wasSideChatPromotedHere,
} from "./sideChat";

describe("sideChatDisplayTitle", () => {
  it("removes only the generated side-chat suffix", () => {
    expect(sideChatDisplayTitle("Investigate scroll jank (side chat)")).toBe(
      "Investigate scroll jank",
    );
    expect(sideChatDisplayTitle("Side chat notes")).toBe("Side chat notes");
  });
});

describe("side-chat activity", () => {
  const child = {
    id: "child-1",
    environmentId: "env-1",
    isSideChat: true,
    sideChatParentThreadId: "parent-1",
    archivedAt: null,
    updatedAt: "2026-08-03T12:00:00.000Z",
    latestTurn: {
      requestedAt: "2026-08-03T11:59:00.000Z",
      startedAt: "2026-08-03T11:59:05.000Z",
    },
    session: { status: "running", updatedAt: "2026-08-03T11:59:05.000Z" },
  };

  it("counts active children by durable parent and keeps the earliest start", () => {
    const activity = deriveWorkingSideChatsByParent([
      child,
      {
        ...child,
        id: "child-2",
        latestTurn: {
          requestedAt: "2026-08-03T11:58:00.000Z",
          startedAt: "2026-08-03T11:58:10.000Z",
        },
        session: { status: "starting", updatedAt: "2026-08-03T11:58:10.000Z" },
      },
    ]).get(sideChatParentActivityKey("env-1", "parent-1"));

    expect(activity).toEqual({
      count: 2,
      threadIds: ["child-1", "child-2"],
      startedAt: "2026-08-03T11:58:10.000Z",
      waitingForSlot: false,
      recentRequests: [
        {
          id: "child-1",
          title: "Side chat",
          latestToolSummary: null,
          activityAt: "2026-08-03T11:59:00.000Z",
          providerInstanceId: null,
          providerName: null,
        },
        {
          id: "child-2",
          title: "Side chat",
          latestToolSummary: null,
          activityAt: "2026-08-03T11:58:00.000Z",
          providerInstanceId: null,
          providerName: null,
        },
      ],
    });
  });

  it("carries each working side chat's provider identity from session or model selection", () => {
    const activity = deriveWorkingSideChatsByParent([
      {
        ...child,
        id: "child-session",
        modelSelection: { instanceId: "codex" },
        session: {
          status: "running",
          updatedAt: "2026-08-03T11:59:10.000Z",
          providerInstanceId: "claude-work",
          providerName: "claudeAgent",
        },
      },
      {
        ...child,
        id: "child-model",
        modelSelection: { instanceId: "codex" },
        session: {
          status: "starting",
          updatedAt: "2026-08-03T11:58:00.000Z",
        },
      },
    ]).get(sideChatParentActivityKey("env-1", "parent-1"));

    expect(
      activity?.recentRequests.map((entry) => ({
        id: entry.id,
        providerInstanceId: entry.providerInstanceId,
        providerName: entry.providerName,
      })),
    ).toEqual([
      { id: "child-session", providerInstanceId: "claude-work", providerName: "claudeAgent" },
      { id: "child-model", providerInstanceId: "codex", providerName: null },
    ]);
  });

  it("caps recent working side-chat requests to the newest 3 and replaces older ones", () => {
    const activity = deriveWorkingSideChatsByParent([
      {
        ...child,
        id: "child-1",
        title: "First request (side chat)",
        latestToolSummary: "Read a.ts",
        latestTurn: {
          requestedAt: "2026-08-03T11:51:00.000Z",
          startedAt: "2026-08-03T11:51:01.000Z",
        },
      },
      {
        ...child,
        id: "child-2",
        title: "Second request (side chat)",
        latestToolSummary: "Edit b.ts",
        latestTurn: {
          requestedAt: "2026-08-03T11:52:00.000Z",
          startedAt: "2026-08-03T11:52:01.000Z",
        },
      },
      {
        ...child,
        id: "child-3",
        title: "Third request (side chat)",
        latestToolSummary: "Run tests",
        latestTurn: {
          requestedAt: "2026-08-03T11:53:00.000Z",
          startedAt: "2026-08-03T11:53:01.000Z",
        },
      },
      {
        ...child,
        id: "child-4",
        title: "Fourth request (side chat)",
        latestToolSummary: "Search logs",
        latestTurn: {
          requestedAt: "2026-08-03T11:54:00.000Z",
          startedAt: "2026-08-03T11:54:01.000Z",
        },
      },
    ]).get(sideChatParentActivityKey("env-1", "parent-1"));

    expect(activity?.count).toBe(4);
    expect(activity?.recentRequests.map((entry) => entry.id)).toEqual([
      "child-4",
      "child-3",
      "child-2",
    ]);
    expect(activity?.recentRequests.map((entry) => entry.title)).toEqual([
      "Fourth request",
      "Third request",
      "Second request",
    ]);
    expect(activity?.recentRequests[0]?.latestToolSummary).toBe("Search logs");
  });

  it("drops archived and promoted children instead of retaining a stale parent reference", () => {
    expect(
      deriveWorkingSideChatsByParent([
        { ...child, archivedAt: "2026-08-03T12:01:00.000Z" },
        { ...child, id: "promoted", isSideChat: false, sideChatParentThreadId: null },
      ]).size,
    ).toBe(0);
  });

  it("treats both provider startup and an active turn as work", () => {
    expect(isSideChatActivelyWorking(child)).toBe(true);
    expect(
      isSideChatActivelyWorking({
        ...child,
        session: { status: "ready", updatedAt: child.updatedAt },
      }),
    ).toBe(false);
  });

  it("keeps a startup auto-resume visible before the provider session starts", () => {
    const readyChild = {
      ...child,
      session: { status: "ready", updatedAt: child.updatedAt },
    };
    const activity = deriveWorkingSideChatsByParent([readyChild], {
      "env-1:child-1": "2026-08-03T11:57:00.000Z",
    }).get("env-1:parent-1");
    expect(activity).toMatchObject({
      count: 1,
      threadIds: ["child-1"],
      startedAt: "2026-08-03T11:57:00.000Z",
    });
  });

  it("treats server-reported queued work on an idle child as work", () => {
    const idleChild = {
      ...child,
      session: { status: "ready", updatedAt: child.updatedAt },
      pendingWork: {
        kind: "agent-continuation",
        state: "pending",
        since: "2026-08-03T11:56:00.000Z",
      },
    };
    const activity = deriveWorkingSideChatsByParent([idleChild]).get("env-1:parent-1");
    expect(activity).toMatchObject({
      count: 1,
      threadIds: ["child-1"],
      startedAt: "2026-08-03T11:56:00.000Z",
    });
  });

  it("tells side chats that only wait for a slot from ones that work", () => {
    const waiting = {
      ...child,
      latestTurn: null,
      session: null,
      pendingWork: {
        kind: "active-turn-recovery",
        state: "pending",
        since: "2026-08-03T11:56:00.000Z",
        waitingFor: "provider-capacity",
      },
    };
    const alsoWaiting = { ...waiting, id: "child-2" };
    const activityOf = (children: Parameters<typeof deriveWorkingSideChatsByParent>[0]) =>
      deriveWorkingSideChatsByParent(children).get("env-1:parent-1");
    expect(activityOf([waiting, alsoWaiting])).toMatchObject({ count: 2, waitingForSlot: true });
    expect(activityOf([waiting, child])).toMatchObject({ count: 2, waitingForSlot: false });
    expect(activityOf([child])).toMatchObject({ waitingForSlot: false });
  });

  it("ignores executing and user-blocked pending work on an idle child", () => {
    // Executing work is represented by a running session, which this child
    // does not have — a stale executing value must not claim activity. Work
    // waiting on the user is the user's, not progress.
    for (const state of ["executing", "blocked-authentication", "waiting-user-input"]) {
      expect(
        deriveWorkingSideChatsByParent([
          {
            ...child,
            session: { status: "ready", updatedAt: child.updatedAt },
            pendingWork: { kind: "agent-continuation", state, since: child.updatedAt },
          },
        ]).size,
      ).toBe(0);
    }
  });
});

describe("sideChatParentThreadIdOf", () => {
  it("names the main chat a side chat opens in", () => {
    expect(
      sideChatParentThreadIdOf({ id: "child", isSideChat: true, sideChatParentThreadId: "main" }),
    ).toBe("main");
  });

  it("treats promoted side chats and plain threads as main chats", () => {
    // Promotion clears both the flag and the parent.
    expect(
      sideChatParentThreadIdOf({ id: "promoted", isSideChat: false, sideChatParentThreadId: null }),
    ).toBeNull();
    expect(sideChatParentThreadIdOf({ id: "main" })).toBeNull();
    // A stale parent without the flag is not a side chat either.
    expect(
      sideChatParentThreadIdOf({ id: "odd", isSideChat: false, sideChatParentThreadId: "main" }),
    ).toBeNull();
  });

  it("refuses a missing or self-referencing parent", () => {
    expect(sideChatParentThreadIdOf({ id: "child", isSideChat: true })).toBeNull();
    expect(
      sideChatParentThreadIdOf({ id: "child", isSideChat: true, sideChatParentThreadId: "child" }),
    ).toBeNull();
  });
});

describe("side chats promoted on this client", () => {
  it("are remembered per environment until the shell catches up", () => {
    expect(wasSideChatPromotedHere("env-a", "thread-promoted")).toBe(false);
    markSideChatPromoted("env-a", "thread-promoted");
    expect(wasSideChatPromotedHere("env-a", "thread-promoted")).toBe(true);
    expect(wasSideChatPromotedHere("env-b", "thread-promoted")).toBe(false);
  });
});
