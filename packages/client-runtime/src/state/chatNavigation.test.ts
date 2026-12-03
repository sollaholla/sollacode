import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { resolveChatNavigation, type ChatNavigationThread } from "./chatNavigation.ts";

const envId = EnvironmentId.make("env-1");
const projId = ProjectId.make("proj-1");
const agentsProjId = ProjectId.make("solla-agents");
const mainId = ThreadId.make("thread-main");
const side1Id = ThreadId.make("thread-side-1");
const side2Id = ThreadId.make("thread-side-2");
const agentMainId = ThreadId.make("thread-agent-main");
const agentSideId = ThreadId.make("thread-agent-side");

function makeStore(threads: Record<string, ChatNavigationThread>) {
  return (ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) =>
    threads[ref.threadId] ?? null;
}

describe("resolveChatNavigation", () => {
  it("routes a normal thread directly to its thread route", () => {
    const getThread = makeStore({
      [mainId]: { id: mainId, projectId: projId, title: "Main chat", archivedAt: null },
    });
    expect(
      resolveChatNavigation({
        targetRef: { environmentId: envId, threadId: mainId },
        getThread,
      }),
    ).toEqual({
      targetRef: { environmentId: envId, threadId: mainId },
      owningRef: { environmentId: envId, threadId: mainId },
      sideChat: null,
      owningAgentId: null,
    });
  });

  it("routes a side chat through its owning parent thread without orphaning it", () => {
    const getThread = makeStore({
      [mainId]: { id: mainId, projectId: projId, title: "Main chat", archivedAt: null },
      [side1Id]: {
        id: side1Id,
        projectId: projId,
        title: "Side check",
        archivedAt: null,
        isSideChat: true,
        sideChatParentThreadId: mainId,
      },
    });
    expect(
      resolveChatNavigation({
        targetRef: { environmentId: envId, threadId: side1Id },
        getThread,
      }),
    ).toEqual({
      targetRef: { environmentId: envId, threadId: side1Id },
      owningRef: { environmentId: envId, threadId: mainId },
      sideChat: { threadId: side1Id, title: "Side check" },
      owningAgentId: null,
    });
  });

  it("walks nested side chats all the way to the root live non-side-chat owner", () => {
    const getThread = makeStore({
      [mainId]: { id: mainId, projectId: projId, title: "Main chat", archivedAt: null },
      [side1Id]: {
        id: side1Id,
        projectId: projId,
        title: "First side chat",
        archivedAt: null,
        isSideChat: true,
        sideChatParentThreadId: mainId,
      },
      [side2Id]: {
        id: side2Id,
        projectId: projId,
        title: "Nested side chat",
        archivedAt: null,
        isSideChat: true,
        sideChatParentThreadId: side1Id,
      },
    });
    expect(
      resolveChatNavigation({
        targetRef: { environmentId: envId, threadId: side2Id },
        getThread,
      }),
    ).toEqual({
      targetRef: { environmentId: envId, threadId: side2Id },
      owningRef: { environmentId: envId, threadId: mainId },
      sideChat: { threadId: side2Id, title: "Nested side chat" },
      owningAgentId: null,
    });
  });

  it("routes custom agent threads and their side chats to the owning agent", () => {
    const getThread = makeStore({
      [agentMainId]: {
        id: agentMainId,
        projectId: agentsProjId,
        title: "Research Agent",
        archivedAt: null,
      },
      [agentSideId]: {
        id: agentSideId,
        projectId: agentsProjId,
        title: "Agent sub-check",
        archivedAt: null,
        isSideChat: true,
        sideChatParentThreadId: agentMainId,
      },
    });
    const getOwningAgentId = (owningThreadId: ThreadId) =>
      owningThreadId === agentMainId ? "agent-research" : null;

    expect(
      resolveChatNavigation({
        targetRef: { environmentId: envId, threadId: agentMainId },
        getThread,
        getOwningAgentId,
      }),
    ).toEqual({
      targetRef: { environmentId: envId, threadId: agentMainId },
      owningRef: { environmentId: envId, threadId: agentMainId },
      sideChat: null,
      owningAgentId: "agent-research",
    });

    expect(
      resolveChatNavigation({
        targetRef: { environmentId: envId, threadId: agentSideId },
        getThread,
        getOwningAgentId,
      }),
    ).toEqual({
      targetRef: { environmentId: envId, threadId: agentSideId },
      owningRef: { environmentId: envId, threadId: agentMainId },
      sideChat: { threadId: agentSideId, title: "Agent sub-check" },
      owningAgentId: "agent-research",
    });
  });

  it("handles cyclic side-chat parents safely without infinite loops", () => {
    const getThread = makeStore({
      [side1Id]: {
        id: side1Id,
        projectId: projId,
        title: "Cycle A",
        archivedAt: null,
        isSideChat: true,
        sideChatParentThreadId: side2Id,
      },
      [side2Id]: {
        id: side2Id,
        projectId: projId,
        title: "Cycle B",
        archivedAt: null,
        isSideChat: true,
        sideChatParentThreadId: side1Id,
      },
    });
    expect(
      resolveChatNavigation({
        targetRef: { environmentId: envId, threadId: side1Id },
        getThread,
      }),
    ).toEqual({
      targetRef: { environmentId: envId, threadId: side1Id },
      owningRef: { environmentId: envId, threadId: side1Id },
      sideChat: null,
      owningAgentId: null,
    });
  });
});
