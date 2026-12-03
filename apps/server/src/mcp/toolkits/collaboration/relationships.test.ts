import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { relatedChatSummary } from "./relationships.ts";

function shell(overrides: Partial<OrchestrationThreadShell>): OrchestrationThreadShell {
  return {
    id: ThreadId.make("thread-parent"),
    projectId: ProjectId.make("project-1"),
    title: "Main Chat",
    isSideChat: false,
    sideChatParentThreadId: null,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
}

describe("relatedChatSummary rename identity", () => {
  it("exposes previousTitles and originalTitle for renamed side chats", () => {
    const parent = shell({});
    const child = shell({
      id: ThreadId.make("thread-child"),
      title: "Token Rotation",
      previousTitles: ["Session Refresh", "OAuth Audit", "Auth Investigation"],
      isSideChat: true,
      sideChatParentThreadId: parent.id,
    });

    const summary = relatedChatSummary(parent, child, 1_700_000_000_000);
    expect(summary.title).toBe("Token Rotation");
    expect(summary.previousTitles).toEqual([
      "Session Refresh",
      "OAuth Audit",
      "Auth Investigation",
    ]);
    expect(summary.originalTitle).toBe("Auth Investigation");
  });

  it("omits previousTitles and originalTitle when a chat was never renamed", () => {
    const parent = shell({});
    const summary = relatedChatSummary(parent, parent, 1_700_000_000_000);
    expect(summary.previousTitles).toBeUndefined();
    expect(summary.originalTitle).toBeUndefined();
  });
});
