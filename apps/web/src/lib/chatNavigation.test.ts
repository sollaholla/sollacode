import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  threads: {} as Record<
    string,
    {
      readonly id: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly archivedAt: string | null;
      readonly isSideChat?: boolean;
      readonly sideChatParentThreadId?: ThreadId | null;
    }
  >,
  agentsByEnv: {} as Record<
    string,
    ReadonlyArray<{ readonly vmAgentId: string; readonly threadId: ThreadId }>
  >,
  openSideChat: vi.fn(),
  collapseSenderSideChats: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("../state/vibeItemChats", () => ({ vibeItemChatsAtom: () => "vibe-links" }));
vi.mock("../state/entities", () => ({
  readThreadShell: (ref: { readonly threadId: ThreadId }) => mocks.threads[ref.threadId] ?? null,
}));

vi.mock("../state/primaryEnvironment", () => ({
  primaryEnvironmentIdAtom: "primaryEnvironmentIdAtom",
}));

vi.mock("../state/vmAgents", () => ({
  vmAgentEnvironment: {
    agents: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
      `agents:${environmentId}`,
  },
}));

vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => {
      if (atom === "vibe-links")
        return { groups: new Map([["vibe-release:shared", new Set([mainId, otherId])]]) };
      if (atom === "primaryEnvironmentIdAtom") return EnvironmentId.make("env-1");
      if (typeof atom === "string" && atom.startsWith("agents:")) {
        const envId = atom.slice("agents:".length);
        return AsyncResult.success({
          type: "snapshot",
          agents: mocks.agentsByEnv[envId] ?? [],
        });
      }
      return AsyncResult.initial();
    },
  },
}));

vi.mock("../rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      openSideChat: mocks.openSideChat,
    }),
  },
}));

vi.mock("./senderThreadNavigation", () => ({
  collapseSenderSideChats: mocks.collapseSenderSideChats,
}));

import { navigateToChat } from "./chatNavigation";

const envId = EnvironmentId.make("env-1");
const projId = ProjectId.make("proj-1");
const agentsProjId = ProjectId.make("solla-agents");
const mainId = ThreadId.make("thread-main");
const otherId = ThreadId.make("thread-other");
const sideId = ThreadId.make("thread-side");
const agentThreadId = ThreadId.make("thread-agent");

beforeEach(() => {
  mocks.threads = {
    [mainId]: { id: mainId, projectId: projId, title: "Main chat", archivedAt: null },
    [otherId]: { id: otherId, projectId: projId, title: "Other chat", archivedAt: null },
    [sideId]: {
      id: sideId,
      projectId: projId,
      title: "Side audit",
      archivedAt: null,
      isSideChat: true,
      sideChatParentThreadId: mainId,
    },
    [agentThreadId]: {
      id: agentThreadId,
      projectId: agentsProjId,
      title: "Scout Agent",
      archivedAt: null,
    },
  };
  mocks.agentsByEnv = {
    [envId]: [{ vmAgentId: "agent-scout", threadId: agentThreadId }],
  };
  mocks.openSideChat.mockReset();
  mocks.collapseSenderSideChats.mockReset();
  mocks.navigate.mockReset();
});

describe("navigateToChat", () => {
  it("opens the same shared Vibe history in either current owner", () => {
    const id = ThreadId.make("vibe-release:shared");
    mocks.threads[id] = { id, projectId: projId, title: "Release", archivedAt: null };
    for (const threadId of [mainId, otherId]) {
      const currentRouteOwnerRef = { threadId, environmentId: envId };
      navigateToChat({
        targetRef: { threadId: id, environmentId: envId },
        currentRouteOwnerRef,
        router: { navigate: mocks.navigate },
      });
      expect(mocks.openSideChat).toHaveBeenLastCalledWith(currentRouteOwnerRef, id, "Release");
    }
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
  it("opens a side chat in place when already on its owning main thread", () => {
    navigateToChat({
      targetRef: { environmentId: envId, threadId: sideId },
      currentRouteOwnerRef: { environmentId: envId, threadId: mainId },
      router: { navigate: mocks.navigate },
    });
    expect(mocks.openSideChat).toHaveBeenCalledWith(
      { environmentId: envId, threadId: mainId },
      sideId,
      "Side audit",
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("navigates to the owning main thread and opens the side chat from another thread", () => {
    navigateToChat({
      targetRef: { environmentId: envId, threadId: sideId },
      currentRouteOwnerRef: { environmentId: envId, threadId: otherId },
      router: { navigate: mocks.navigate },
    });
    expect(mocks.openSideChat).toHaveBeenCalledWith(
      { environmentId: envId, threadId: mainId },
      sideId,
      "Side audit",
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: envId, threadId: mainId },
    });
  });

  it("collapses side chats when jumping to the owning main thread itself", () => {
    navigateToChat({
      targetRef: { environmentId: envId, threadId: mainId },
      currentRouteOwnerRef: { environmentId: envId, threadId: mainId },
      router: { navigate: mocks.navigate },
    });
    expect(mocks.collapseSenderSideChats).toHaveBeenCalledWith(
      { environmentId: envId, threadId: mainId },
      { environmentId: envId, threadId: mainId },
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("routes custom agent threads directly to the agent route", () => {
    navigateToChat({
      targetRef: { environmentId: envId, threadId: agentThreadId },
      currentRouteOwnerRef: { environmentId: envId, threadId: mainId },
      router: { navigate: mocks.navigate },
    });
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/agents/$environmentId/$agentId",
      params: { environmentId: envId, agentId: "agent-scout" },
    });
  });
});
