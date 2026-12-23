import { ThreadId, TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { formatSnoozeWakeCompact, formatSnoozeWakePhrase } from "./threadSettled.ts";
import { resolveCanonicalThreadStatus, type CanonicalThreadStatusInput } from "./threadStatus.ts";

function makeThread(
  overrides: Partial<CanonicalThreadStatusInput> = {},
): CanonicalThreadStatusInput {
  return {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    latestTurn: null,
    session: {
      threadId: ThreadId.make("thread-1"),
      status: "ready",
      providerName: "Codex",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-04-10T10:00:00.000Z",
    },
    ...overrides,
  };
}

describe("resolveCanonicalThreadStatus", () => {
  it("puts a wait for a slot below what needs the person and apart from working", () => {
    const pendingWork = { state: "pending", waitingFor: "provider-capacity" };
    const status = (overrides: Partial<CanonicalThreadStatusInput>) =>
      resolveCanonicalThreadStatus({ thread: makeThread({ pendingWork, ...overrides }) });
    expect(status({})).toBe("waiting-for-slot");
    expect(status({ hasPendingApprovals: true })).toBe("pending-approval");
    expect(status({ hasPendingUserInput: true })).toBe("awaiting-input");
    expect(status({ pendingWork: { state: "claimed" } })).toBeNull();
  });

  it("shows a starting builder as connecting until its provider turn binds", () => {
    const session = {
      ...makeThread().session!,
      threadId: ThreadId.make("vibe-item:example:worker"),
      status: "running" as const,
    };
    expect(resolveCanonicalThreadStatus({ thread: makeThread({ session }) })).toBe("connecting");
    expect(
      resolveCanonicalThreadStatus({
        thread: makeThread({ session: { ...session, activeTurnId: TurnId.make("bound") } }),
      }),
    ).toBe("working");
  });

  it("prioritizes held downloads and approvals over all other states", () => {
    expect(
      resolveCanonicalThreadStatus({
        thread: makeThread({
          hasHeldDownloads: true,
          hasPendingUserInput: true,
          session: {
            ...makeThread().session!,
            status: "running",
            activeTurnId: TurnId.make("turn-1"),
          },
        }),
      }),
    ).toBe("pending-approval");
  });

  it("prioritizes usage-locked paused state ahead of live background tasks", () => {
    expect(
      resolveCanonicalThreadStatus({
        thread: makeThread({
          session: {
            ...makeThread().session!,
            status: "stopped",
            activeTurnId: null,
            lastError: "Third-party quota reached. Resets in 2h.",
          },
          backgroundTasks: {
            count: 1,
            startedAt: "2026-04-10T10:00:00.000Z",
            lastActivityAt: "2026-04-10T10:01:00.000Z",
          },
        }),
        nowMs: Date.parse("2026-04-10T10:02:00.000Z"),
      }),
    ).toBe("paused");
  });

  it("distinguishes non-usage-locked session/turn errors from usage-locked pauses", () => {
    const errored = makeThread({
      session: {
        ...makeThread().session!,
        status: "error",
        lastError: "Process exited unexpectedly with code 1",
      },
    });
    expect(resolveCanonicalThreadStatus({ thread: errored, includeError: true })).toBe("error");
    expect(resolveCanonicalThreadStatus({ thread: errored, includeError: false })).toBeNull();
  });

  it("does not resolve Vibe-managed or settled threads to paused on usage limits", () => {
    const vibePaused = makeThread({
      id: ThreadId.make("vibe-deploy:release-1"),
      session: {
        ...makeThread().session!,
        threadId: ThreadId.make("vibe-deploy:release-1"),
        status: "stopped",
        activeTurnId: null,
        lastError: "You've hit your weekly limit",
      },
    });
    expect(resolveCanonicalThreadStatus({ thread: vibePaused })).toBeNull();

    const settledPaused = makeThread({
      id: ThreadId.make("thread-settled"),
      settledOverride: "settled",
      session: {
        ...makeThread().session!,
        threadId: ThreadId.make("thread-settled"),
        status: "stopped",
        activeTurnId: null,
        lastError: "You've hit your weekly limit",
      },
    });
    expect(resolveCanonicalThreadStatus({ thread: settledPaused })).toBeNull();
  });

  it("resolves plan-ready only when latest turn is settled and actionable", () => {
    const settledTurn = {
      turnId: TurnId.make("turn-1"),
      state: "completed" as const,
      requestedAt: "2026-04-10T09:59:00.000Z",
      startedAt: "2026-04-10T09:59:01.000Z",
      completedAt: "2026-04-10T10:00:00.000Z",
      assistantMessageId: null,
    };
    expect(
      resolveCanonicalThreadStatus({
        thread: makeThread({
          hasActionableProposedPlan: true,
          latestTurn: settledTurn,
        }),
      }),
    ).toBe("plan-ready");

    expect(
      resolveCanonicalThreadStatus({
        thread: makeThread({
          hasActionableProposedPlan: true,
          latestTurn: settledTurn,
          session: {
            ...makeThread().session!,
            status: "running",
            activeTurnId: TurnId.make("turn-2"),
          },
        }),
      }),
    ).toBe("working");
  });
});

describe("snooze wake labels", () => {
  const now = Date.parse("2026-04-10T12:00:00.000Z");

  it("rounds up consistently with Math.ceil and handles past-due and invalid values", () => {
    expect(formatSnoozeWakeCompact("2026-04-10T12:30:00.000Z", now)).toBe("30m");
    expect(formatSnoozeWakeCompact("2026-04-10T13:30:00.000Z", now)).toBe("2h");
    expect(formatSnoozeWakeCompact("2026-04-11T14:00:00.000Z", now)).toBe("2d");
    expect(formatSnoozeWakeCompact("2026-04-10T11:59:00.000Z", now)).toBe("now");
    expect(formatSnoozeWakeCompact("not-a-date", now)).toBe("now");

    expect(formatSnoozeWakePhrase("2026-04-10T13:30:00.000Z", now)).toBe("Wakes in 2h");
    expect(formatSnoozeWakePhrase("2026-04-10T11:59:00.000Z", now)).toBe("Wakes now");
    expect(formatSnoozeWakePhrase(null, now)).toBe("Snoozed");
    expect(formatSnoozeWakePhrase("not-a-date", now)).toBe("Snoozed");
  });
});
