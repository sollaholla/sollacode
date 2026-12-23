import { describe, expect, it } from "vite-plus/test";

import {
  formatThreadHeaderSubtitle,
  formatThreadListV2StatusMeta,
  resolveThreadStatus,
  resolveVibeWorkflowBadge,
} from "./threadPresentation";

describe("resolveVibeWorkflowBadge", () => {
  it("returns plain-language role badges for Vibe workflow chats and null for regular chats", () => {
    expect(resolveVibeWorkflowBadge("vibe-item:123")?.shortLabel).toBe("Builder");
    expect(resolveVibeWorkflowBadge("vibe-advisor:123")?.shortLabel).toBe("Advisor");
    expect(resolveVibeWorkflowBadge("vibe-review:123")?.shortLabel).toBe("Review");
    expect(resolveVibeWorkflowBadge("vibe-release:123")?.shortLabel).toBe("Release");
    expect(resolveVibeWorkflowBadge("vibe-deploy:123")?.shortLabel).toBe("Deploy");
    expect(resolveVibeWorkflowBadge("vibe-steer:proj-1:abc")?.shortLabel).toBe("Steer");
    expect(resolveVibeWorkflowBadge("vibe-steer:proj-1:abc")?.label).toBe("Steering chat");
    expect(resolveVibeWorkflowBadge("thread-regular-1")).toBeNull();
    expect(resolveVibeWorkflowBadge(undefined)).toBeNull();
  });
});

describe("resolveThreadStatus", () => {
  it("gives a wait for a slot its own still, neutral mark", () => {
    const thread = {
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      latestTurn: null,
      session: null,
      pendingWork: {
        kind: "active-turn-recovery",
        state: "pending",
        since: "2026-10-01T10:05:00.000Z",
        waitingFor: "provider-capacity",
      },
    } as unknown as Parameters<typeof resolveThreadStatus>[0];
    expect(resolveThreadStatus(thread)).toMatchObject({
      kind: "waiting-for-slot",
      label: "Waiting for Slot",
      pulse: false,
    });
  });
});

describe("formatThreadHeaderSubtitle", () => {
  it("leads with Vibe workflow stage label for Vibe threads and preserves project + environment", () => {
    expect(
      formatThreadHeaderSubtitle({
        threadId: "vibe-review:abc",
        projectTitle: "Acme",
        environmentLabel: "Studio Mac",
      }),
    ).toBe("Vibe · Review · Acme · Studio Mac");

    expect(
      formatThreadHeaderSubtitle({
        threadId: "vibe-release:abc",
        projectTitle: "Acme",
        environmentLabel: null,
      }),
    ).toBe("Vibe · Release · Acme");

    expect(
      formatThreadHeaderSubtitle({
        threadId: "thread-1",
        projectTitle: "Acme",
        environmentLabel: "Studio Mac",
      }),
    ).toBe("Acme · Studio Mac");
  });
});

describe("formatThreadListV2StatusMeta", () => {
  it("keeps relative recency visible alongside active status labels", () => {
    expect(formatThreadListV2StatusMeta("Working", "2m")).toBe("Working · 2m");
    expect(formatThreadListV2StatusMeta("Failed", "5m")).toBe("Failed · 5m");
    expect(formatThreadListV2StatusMeta(null, "12m")).toBe("12m");
    expect(formatThreadListV2StatusMeta("Approval", "")).toBe("Approval");
  });
});
