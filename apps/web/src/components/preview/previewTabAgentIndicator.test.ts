import { describe, expect, it } from "vite-plus/test";

import {
  previewAgentControlFromIndicator,
  previewControllerFromAgentControl,
  resolvePreviewTabAgentIndicator,
} from "./previewTabAgentIndicator.ts";

describe("resolvePreviewTabAgentIndicator", () => {
  it("badges the tab an agent is mid-command in", () => {
    expect(resolvePreviewTabAgentIndicator({ controller: "agent", agentActive: true })).toBe(
      "agent",
    );
  });

  it("keeps the badge between an agent's actions, not just during one", () => {
    // The first version watched `controller` alone, which is only "agent"
    // while a CDP command is in flight — the badge showed for a fraction of a
    // second per tool call and was invisible in between. Reported as: "it does
    // but only for a second".
    expect(resolvePreviewTabAgentIndicator({ controller: "none", agentActive: true })).toBe(
      "agent",
    );
  });

  it("keeps badging a tab where an agent is queued behind the user", () => {
    expect(
      resolvePreviewTabAgentIndicator({ controller: "waiting-for-user", agentActive: false }),
    ).toBe("waiting");
  });

  it("drops the badge on a tab the human has taken over", () => {
    expect(resolvePreviewTabAgentIndicator({ controller: "human", agentActive: true })).toBeNull();
  });

  it("shows nothing for an idle tab no agent has touched", () => {
    expect(resolvePreviewTabAgentIndicator({ controller: "none", agentActive: false })).toBeNull();
    expect(resolvePreviewTabAgentIndicator(undefined)).toBeNull();
  });
});

describe("explicit tab control in the tab strip", () => {
  it("never badges a tab the person has taken over", () => {
    expect(
      resolvePreviewTabAgentIndicator({ controller: "agent", agentActive: true }, "user"),
    ).toBeNull();
  });

  it("badges an agent-controlled tab between commands, with or without a desktop report", () => {
    expect(
      resolvePreviewTabAgentIndicator({ controller: "none", agentActive: false }, "agent"),
    ).toBe("agent");
    expect(resolvePreviewTabAgentIndicator(undefined, "agent")).toBe("agent");
  });

  it("never badges a tab whose server snapshot reports no active controller", () => {
    expect(
      resolvePreviewTabAgentIndicator({ controller: "agent", agentActive: true }, "none"),
    ).toBeNull();
    expect(
      resolvePreviewTabAgentIndicator({ controller: "none", agentActive: true }, "none"),
    ).toBeNull();
  });

  it("still says the agent is waiting on the person's typing", () => {
    expect(
      resolvePreviewTabAgentIndicator(
        { controller: "waiting-for-user", agentActive: true },
        "agent",
      ),
    ).toBe("waiting");
  });
});

describe("remote agent control", () => {
  it("round-trips the desktop's badge through the server to a remote tab strip", () => {
    for (const overlay of [
      { controller: "agent", agentActive: true },
      { controller: "none", agentActive: true },
      { controller: "waiting-for-user", agentActive: false },
      { controller: "human", agentActive: true },
      { controller: "none", agentActive: false },
    ] as const) {
      const reported = previewAgentControlFromIndicator(resolvePreviewTabAgentIndicator(overlay));
      expect(resolvePreviewTabAgentIndicator(previewControllerFromAgentControl(reported))).toBe(
        resolvePreviewTabAgentIndicator(overlay),
      );
    }
    expect(previewControllerFromAgentControl(undefined)).toEqual({
      controller: "none",
      agentActive: false,
    });
  });
});
