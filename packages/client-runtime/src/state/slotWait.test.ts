import {
  type OrchestrationThreadSlotWait,
  PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isThreadWaitingForSlot,
  sameSlotWait,
  slotWaitLabel,
  slotWaitSummary,
  unnamedSlotHolderCount,
} from "./slotWait.ts";

const NOW_MS = Date.parse("2026-12-22T12:00:00.000Z");
const wait: OrchestrationThreadSlotWait = {
  scope: "provider",
  limit: 6,
  holderCount: 7,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  holderThreadIds: [ThreadId.make("a"), ThreadId.make("b")],
};
const held = {
  session: null,
  pendingWork: { state: "pending", waitingFor: PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY },
};

describe("isThreadWaitingForSlot", () => {
  it("is true while only the limit holds the chat", () => {
    expect(isThreadWaitingForSlot(held, NOW_MS)).toBe(true);
  });

  it("is false for work held by anything else", () => {
    expect(isThreadWaitingForSlot({ ...held, pendingWork: null }, NOW_MS)).toBe(false);
    for (const state of [
      "pending",
      "sleeping",
      "claimed",
      "executing",
      "blocked-authentication",
      "waiting-approval",
      "waiting-user-input",
    ]) {
      expect(isThreadWaitingForSlot({ ...held, pendingWork: { state } }, NOW_MS)).toBe(false);
    }
  });

  it("is false once the work is claimed, whatever it waited for", () => {
    const claimed = { ...held.pendingWork, state: "claimed" };
    expect(isThreadWaitingForSlot({ ...held, pendingWork: claimed }, NOW_MS)).toBe(false);
  });

  it("is false while a turn or background tasks run in the chat", () => {
    const session = { status: "running", activeTurnId: "turn-1" };
    expect(isThreadWaitingForSlot({ ...held, session }, NOW_MS)).toBe(false);
    const at = "2026-12-22T11:59:30.000Z";
    const backgroundTasks = { count: 1, startedAt: at, lastActivityAt: at };
    expect(isThreadWaitingForSlot({ ...held, backgroundTasks }, NOW_MS)).toBe(false);
  });
});

describe("slot wait wording", () => {
  it("names the provider and its limit", () => {
    expect(slotWaitLabel("Claude", wait)).toBe(
      "Waiting for a free Claude slot · limit of 6 reached",
    );
  });

  it("does not blame one provider for the limit they all share", () => {
    const shared = { scope: "global", limit: 12 };
    expect(slotWaitSummary("Claude", shared)).toBe("Waiting for a free slot");
    expect(slotWaitLabel("Claude", shared)).toBe(
      "Waiting for a free slot · limit of 12 across all providers reached",
    );
  });

  it("still says what it waits for when the server gives no detail", () => {
    expect(slotWaitLabel("Claude", null)).toBe("Waiting for a free Claude slot");
    // A limit this client does not know yet.
    expect(slotWaitLabel("Claude", { scope: "account", limit: 3 })).toBe(
      "Waiting for a free Claude slot",
    );
  });
});

it("counts the holders the server left unnamed", () => {
  expect(unnamedSlotHolderCount(wait)).toBe(5);
  expect(unnamedSlotHolderCount({ ...wait, holderCount: 0 })).toBe(0);
});

it("tells apart any two waits that read differently", () => {
  expect(sameSlotWait(wait, { ...wait, holderThreadIds: [...wait.holderThreadIds] })).toBe(true);
  expect(sameSlotWait(undefined, undefined)).toBe(true);
  expect(sameSlotWait(wait, undefined)).toBe(false);
  for (const change of [
    { scope: "global" },
    { limit: 7 },
    { holderCount: 6 },
    { providerInstanceId: null },
    { holderThreadIds: [ThreadId.make("a")] },
    { holderThreadIds: [ThreadId.make("a"), ThreadId.make("c")] },
  ]) {
    expect(sameSlotWait(wait, { ...wait, ...change })).toBe(false);
  }
});
