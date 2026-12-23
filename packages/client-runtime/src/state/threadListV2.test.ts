import { describe, expect, it } from "vite-plus/test";

import {
  firstValidTimestampMs,
  parseTimestampMs,
  resolveThreadListV2Status,
  sortThreadsForListV2,
} from "./threadListV2.ts";

const NOW = "2026-06-02T00:00:00.000Z";

describe("shared threadListV2", () => {
  it("prioritizes usage-locked paused status ahead of working and distinct from failed", () => {
    expect(
      resolveThreadListV2Status(
        {
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          backgroundTasks: {
            count: 1,
            startedAt: "2026-06-01T23:55:00.000Z",
            lastActivityAt: "2026-06-01T23:59:00.000Z",
          },
          session: {
            status: "error",
            activeTurnId: null,
            lastError: "You've hit your weekly limit · out of usage credits",
          },
        },
        Date.parse(NOW),
      ),
    ).toBe("paused");

    expect(
      resolveThreadListV2Status(
        {
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          session: {
            status: "stopped",
            activeTurnId: null,
            lastError: "You've hit your weekly limit · out of usage credits",
          },
        },
        Date.parse(NOW),
      ),
    ).toBe("paused");
  });

  it("marks a chat that only waits for a slot, and nothing busier or more urgent", () => {
    const waiting = {
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      session: null,
      pendingWork: { state: "pending", waitingFor: "provider-capacity" },
    };
    const status = (overrides: object) =>
      resolveThreadListV2Status({ ...waiting, ...overrides }, Date.parse(NOW));
    expect(status({})).toBe("waiting-for-slot");
    expect(status({ session: { status: "running", activeTurnId: "turn-1" } })).toBe("working");
    expect(status({ pendingWork: { state: "pending" } })).toBe("working");
    expect(status({ hasPendingApprovals: true })).toBe("approval");
    expect(status({ hasPendingUserInput: true })).toBe("input");
  });

  it("classifies genuine session errors as failed and approval/input ahead of paused", () => {
    expect(
      resolveThreadListV2Status({
        hasPendingApprovals: true,
        hasPendingUserInput: false,
        session: {
          status: "stopped",
          activeTurnId: null,
          lastError: "You've hit your weekly limit",
        },
      }),
    ).toBe("approval");

    expect(
      resolveThreadListV2Status({
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        session: {
          status: "error",
          activeTurnId: null,
          lastError: "Process exited unexpectedly",
        },
      }),
    ).toBe("failed");
  });

  it("sorts threads by creation time descending with NaN-safe timestamp parsing", () => {
    expect(parseTimestampMs("not-a-date")).toBe(0);
    expect(firstValidTimestampMs("bad", null, NOW)).toBe(Date.parse(NOW));
    expect(
      sortThreadsForListV2([
        { id: "a", createdAt: "2026-06-01T08:00:00.000Z" },
        { id: "c", createdAt: "2026-06-01T12:00:00.000Z" },
        { id: "b", createdAt: "2026-06-01T10:00:00.000Z" },
      ]).map((entry) => entry.id),
    ).toEqual(["c", "b", "a"]);
  });
});
