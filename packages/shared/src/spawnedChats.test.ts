import { describe, expect, it } from "vite-plus/test";

import { automaticMessageChip } from "./automaticMessages.ts";
import {
  parseSpawnedChatNoticeMessageId,
  spawnedChatNoticeMessageId,
  spawnedChatNoticeText,
  spawnedChatStatus,
  type SpawnedChatThread,
} from "./spawnedChats.ts";

const NOW = Date.parse("2026-01-02T10:00:00.000Z");

const thread = (overrides: Partial<SpawnedChatThread> = {}): SpawnedChatThread => ({
  interactionMode: "default",
  session: { status: "ready", activeTurnId: null },
  latestTurn: {
    turnId: "turn-1",
    state: "completed",
    startedAt: "2026-01-02T09:59:00.000Z",
    completedAt: "2026-01-02T09:59:30.000Z",
  },
  pendingWork: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  ...overrides,
});

const look = (
  overrides: Partial<SpawnedChatThread> = {},
  input: Partial<Parameters<typeof spawnedChatStatus>[1]> = {},
) =>
  spawnedChatStatus(thread(overrides), {
    nowMs: NOW,
    schedulerSettled: false,
    replyStreaming: false,
    ...input,
  });

describe("spawnedChatStatus", () => {
  it("reads a settled turn in the default mode as ended", () => {
    expect(look()).toEqual({ kind: "ended", outcome: "completed", key: "ended:turn-1" });
  });

  it("reads a running or queued chat as working", () => {
    expect(
      look({
        session: { status: "running", activeTurnId: "turn-2" },
        latestTurn: { turnId: "turn-2", state: "running", startedAt: "x", completedAt: null },
      }),
    ).toEqual({ kind: "working" });
    expect(look({ pendingWork: { state: "pending" } })).toEqual({ kind: "working" });
  });

  it("reads a pending answer before the session's running state", () => {
    const running = {
      session: { status: "running", activeTurnId: "turn-2" },
      latestTurn: { turnId: "turn-2", state: "running", startedAt: "x", completedAt: null },
    };
    expect(look({ ...running, hasPendingApprovals: true })).toEqual({
      kind: "waiting",
      on: "approval",
      key: "waiting:approval:turn-2",
    });
    expect(look({ ...running, hasPendingUserInput: true })).toEqual({
      kind: "waiting",
      on: "question",
      key: "waiting:question:turn-2",
    });
    expect(look({ hasActionableProposedPlan: true })).toEqual({
      kind: "waiting",
      on: "plan",
      key: "waiting:plan:turn-1",
    });
  });

  it("reads an Agent-mode chat as working while its continuation is queued, ended once none is", () => {
    const agent = { interactionMode: "agent" };
    expect(look({ ...agent, pendingWork: { state: "pending" } })).toEqual({ kind: "working" });
    expect(look({ ...agent, pendingWork: { state: "sleeping" } })).toEqual({ kind: "working" });
    expect(look(agent)).toMatchObject({ kind: "ended", outcome: "completed" });
  });

  it("leaves a turn a restart cut off to the scheduler", () => {
    const cutOff = {
      latestTurn: { turnId: "turn-1", state: "incomplete", startedAt: "x", completedAt: "y" },
    };
    expect(look(cutOff)).toEqual({ kind: "unsettled" });
    // Its resume is queued in the same instant: working, not ended.
    expect(look({ ...cutOff, pendingWork: { state: "pending" } })).toEqual({ kind: "working" });
    expect(look(cutOff, { schedulerSettled: true })).toEqual({
      kind: "ended",
      outcome: "incomplete",
      key: "ended:turn-1",
    });
  });

  it("reads a failed turn, and a first turn that never began, as blocked", () => {
    expect(
      look({ latestTurn: { turnId: "turn-1", state: "error", startedAt: "x", completedAt: "y" } }),
    ).toEqual({ kind: "blocked", reason: "failed", key: "blocked:failed:turn-1" });
    expect(look({ latestTurn: null })).toEqual({
      kind: "blocked",
      reason: "not-started",
      key: "blocked:not-started",
    });
    // Its first turn is queued or its session is starting: not blocked.
    expect(look({ latestTurn: null, pendingWork: { state: "pending" } })).toEqual({
      kind: "working",
    });
    expect(look({ latestTurn: null, session: { status: "starting", activeTurnId: null } })).toEqual(
      { kind: "working" },
    );
  });

  it("announces only a plainly finished turn in the look taken at start-up", () => {
    const restart = { afterRestart: true };
    expect(look({}, restart)).toMatchObject({ kind: "ended", outcome: "completed" });
    expect(
      look(
        { latestTurn: { turnId: "turn-1", state: "error", startedAt: "x", completedAt: "y" } },
        restart,
      ),
    ).toMatchObject({ kind: "blocked", reason: "failed" });
    // Stopped or cut off: the scheduler may be about to resume these.
    for (const latestTurn of [
      { turnId: "turn-1", state: "interrupted", startedAt: "x", completedAt: "y" },
      { turnId: "turn-1", state: "incomplete", startedAt: "x", completedAt: "y" },
      { turnId: "turn-1", state: "running", startedAt: "x", completedAt: null },
    ]) {
      expect(
        look({ latestTurn, session: { status: "stopped", activeTurnId: null } }, restart),
      ).toEqual({ kind: "unsettled" });
    }
  });

  it("reads a turn that never settled by what became of its session", () => {
    const unsettled = (startedAt: string | null) => ({
      latestTurn: { turnId: "turn-1", state: "running", startedAt, completedAt: null },
    });
    expect(look({ ...unsettled("x"), session: { status: "error", activeTurnId: null } })).toEqual({
      kind: "blocked",
      reason: "failed",
      key: "blocked:failed:turn-1",
    });
    expect(look({ ...unsettled("x"), session: { status: "stopped", activeTurnId: null } })).toEqual(
      { kind: "ended", outcome: "interrupted", key: "ended:turn-1" },
    );
    expect(look({ ...unsettled(null), session: null })).toEqual({
      kind: "blocked",
      reason: "not-started",
      key: "blocked:not-started:turn-1",
    });
    // Started and its session merely lagging: still working.
    expect(look({ ...unsettled("x"), session: { status: "ready", activeTurnId: null } })).toEqual({
      kind: "working",
    });
  });

  it("waits for a reply that is still being written, and reads a stopped turn as ended", () => {
    expect(look({}, { replyStreaming: true })).toEqual({ kind: "unsettled" });
    expect(
      look({
        session: { status: "interrupted", activeTurnId: null },
        latestTurn: { turnId: "turn-1", state: "interrupted", startedAt: "x", completedAt: "y" },
      }),
    ).toEqual({ kind: "ended", outcome: "interrupted", key: "ended:turn-1" });
  });

  it("reads a session paused on a usage limit or out of credits as blocked with the specific reason", () => {
    expect(
      look({
        session: {
          status: "error",
          activeTurnId: null,
          providerInstanceId: "claudeAgent",
          lastError: "You've hit your usage limit",
        },
        modelSelection: { instanceId: "claudeAgent" },
        latestTurn: null,
      }),
    ).toEqual({ kind: "blocked", reason: "usage-limit", key: "blocked:usage-limit:none" });

    expect(
      look({
        session: {
          status: "error",
          activeTurnId: null,
          providerInstanceId: "deepcode",
          lastError: "402 Payment required: credits exhausted",
        },
        modelSelection: { instanceId: "deepcode" },
        latestTurn: { turnId: "turn-2", state: "error", startedAt: "x", completedAt: "y" },
      }),
    ).toEqual({ kind: "blocked", reason: "out-of-credits", key: "blocked:out-of-credits:turn-2" });

    // Switched to another provider instance: old instance's usage-limit error no longer classifies as usage-limit.
    expect(
      look({
        session: {
          status: "error",
          activeTurnId: null,
          providerInstanceId: "claudeAgent",
          lastError: "You've hit your usage limit",
        },
        modelSelection: { instanceId: "codex" },
        latestTurn: { turnId: "turn-2", state: "error", startedAt: "x", completedAt: "y" },
      }),
    ).toEqual({ kind: "blocked", reason: "failed", key: "blocked:failed:turn-2" });
  });
});

describe("spawned chat notices", () => {
  it("round-trips a notice id, including turn ids that contain colons", () => {
    const id = spawnedChatNoticeMessageId(
      "ended",
      "11111111-2222-3333-4444-555555555555",
      "ended:agy-x-2026-01-02T10:00:00.000Z-5",
    );
    expect(parseSpawnedChatNoticeMessageId(id)).toEqual({
      kind: "ended",
      childThreadId: "11111111-2222-3333-4444-555555555555",
    });
    for (const other of [
      "",
      "spawned-chat-notice:",
      "spawned-chat-notice:odd:abc:x",
      "vm-task:1",
    ]) {
      expect(parseSpawnedChatNoticeMessageId(other)).toBeNull();
    }
  });

  it("says what happened, quotes the last reply, and says the chat will not continue", () => {
    const text = spawnedChatNoticeText({
      status: { kind: "ended", outcome: "completed", key: "ended:turn-1" },
      title: "Fix the [login] test\nplease",
      threadId: "thread-child",
      interactionMode: "default",
      lastReply: "All 12 tests pass now.",
    });
    expect(text.split("\n")[0]).toBe("[Chat finished: Fix the login test please]");
    expect(text).toContain("Its last reply:\nAll 12 tests pass now.");
    expect(text).toContain("It is not in Agent mode, so it will not continue on its own.");
    expect(text).toContain("workspace_consult (threadId thread-child) with action ask");
    expect(text).toContain("You decide whether anything needs doing.");
  });

  it("bounds a long reply and words Agent mode, waiting and blocked chats differently", () => {
    const long = spawnedChatNoticeText({
      status: { kind: "ended", outcome: "completed", key: "k" },
      title: "T",
      threadId: "c",
      interactionMode: "agent",
      lastReply: "y".repeat(10_000),
    });
    expect(long.length).toBeLessThan(2_400);
    expect(long).toContain("It was in Agent mode and has stopped");
    expect(
      spawnedChatNoticeText({
        status: { kind: "waiting", on: "approval", key: "k" },
        title: "T",
        threadId: "c",
        interactionMode: "default",
      }),
    ).toContain("is waiting for an approval");
    const failed = spawnedChatNoticeText({
      status: { kind: "blocked", reason: "failed", key: "k" },
      title: "T",
      threadId: "c",
      interactionMode: "default",
      errorMessage: "quota exhausted",
    });
    expect(failed.split("\n")[0]).toBe("[Chat blocked: T]");
    expect(failed).toContain("failed and stopped: quota exhausted");

    const usageLimited = spawnedChatNoticeText({
      status: { kind: "blocked", reason: "usage-limit", key: "blocked:usage-limit:turn-1" },
      title: "Fix build",
      threadId: "c",
      interactionMode: "default",
      errorMessage: "You've hit your usage limit",
      usageLimit: {
        providerInstanceId: "claudeAgent",
        providerName: "Claude",
        accountLabel: "Work",
        model: "claude-opus",
        resetsAt: "2026-08-20T12:00:00.000Z",
        alternatives: ["Codex (codex)"],
      },
    });
    expect(usageLimited.split("\n")[0]).toBe("[Chat blocked: Fix build]");
    expect(usageLimited).toContain("paused on a usage limit on Claude (claudeAgent)");
    expect(usageLimited).toContain("Usage resets at 2026-08-20T12:00:00.000Z.");
    expect(usageLimited).toContain("Do not keep retrying");
    expect(usageLimited).toContain("Codex (codex)");
    expect(usageLimited).not.toContain("action ask sends it a message");
  });

  it("folds to a chip even though it carries a sender", () => {
    const text = spawnedChatNoticeText({
      status: { kind: "waiting", on: "question", key: "k" },
      title: "Port the importer",
      threadId: "c",
      interactionMode: "default",
    });
    expect(
      automaticMessageChip({
        id: spawnedChatNoticeMessageId("waiting", "c", "waiting:question:turn-1:0"),
        text,
        senderThreadId: "c",
      }),
    ).toEqual({ kind: "chat-waiting", label: "Chat waiting: Port the importer" });
    // Any other message another chat sent still shows its sender, not a chip.
    expect(automaticMessageChip({ id: "m1", text, senderThreadId: "c" })).toBeNull();
  });
});
