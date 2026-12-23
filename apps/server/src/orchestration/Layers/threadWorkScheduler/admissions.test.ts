import { MessageId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadWorkObligation } from "../../../persistence/Services/ThreadWorkObligations.ts";
import { activeTurnWorkSourceId } from "../../agentModeContinuation.ts";
import { type AdmissionState, describeSlotWait, emptyAdmissionState } from "./admissions.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");

/** Admits one automatic turn per `[chat, provider]`, parking the chats named in `parked`. */
const running = (
  chats: ReadonlyArray<readonly [string, ProviderInstanceId]>,
  parked: ReadonlyArray<string> = [],
): AdmissionState => {
  const admissions = new Map(
    chats.map(([chat, provider]) => [
      chat,
      {
        obligationId: `work-${chat}`,
        reservationAttempt: 0,
        providerKey: String(provider),
        recovery: false,
        capped: true,
      },
    ]),
  );
  const counted = chats.filter(([chat]) => !parked.includes(chat));
  return {
    ...emptyAdmissionState(),
    activeGlobal: counted.length,
    activeByProvider: new Map(
      [codex, claude].map((provider) => [
        String(provider),
        counted.filter(([, held]) => held === provider).length,
      ]),
    ),
    activeThreads: new Set(chats.map(([chat]) => ThreadId.make(chat))),
    activeAdmissions: admissions,
    parkedThreads: new Map(parked.map((chat) => [chat, admissions.get(chat)!])),
  };
};

const work = (messageId: string): ThreadWorkObligation => ({
  obligationId: "waiting-work",
  threadId: ThreadId.make("waiting-chat"),
  sourceTurnId: activeTurnWorkSourceId(MessageId.make(messageId)),
  kind: "active-turn-recovery",
  state: "pending",
  providerInstanceId: codex,
  attempt: 0,
  nextAttemptAt: null,
  claimedAt: null,
  leaseExpiresAt: null,
  blockedReason: null,
  createdAt: "2026-12-22T09:00:00.000Z",
  updatedAt: "2026-12-22T09:00:00.000Z",
});
const task = work("vm-task:nightly");

describe("describeSlotWait", () => {
  it("names the provider limit and only that provider's chats, oldest first", () => {
    const state = running([
      ["chat-b", codex],
      ["chat-other", claude],
      ["chat-a", codex],
    ]);
    expect(describeSlotWait(state, task, { maxGlobal: 12, maxPerProvider: 2 })).toEqual({
      scope: "provider",
      limit: 2,
      holderCount: 2,
      providerInstanceId: codex,
      holderThreadIds: ["chat-b", "chat-a"],
    });
  });

  it("names the limit across providers and every chat that counts toward it", () => {
    const state = running([
      ["chat-a", codex],
      ["chat-other", claude],
    ]);
    expect(describeSlotWait(state, task, { maxGlobal: 2, maxPerProvider: 2 })).toEqual({
      scope: "global",
      limit: 2,
      holderCount: 2,
      providerInstanceId: null,
      holderThreadIds: ["chat-a", "chat-other"],
    });
  });

  it("blames the provider's limit when both are reached", () => {
    const state = running([
      ["chat-a", codex],
      ["chat-other", claude],
    ]);
    expect(describeSlotWait(state, task, { maxGlobal: 2, maxPerProvider: 1 })).toMatchObject({
      scope: "provider",
      holderThreadIds: ["chat-a"],
    });
  });

  it("leaves out chats parked on a question, which gave their slot back", () => {
    const chats = [
      ["chat-parked", codex],
      ["chat-a", codex],
    ] as const;
    const caps = { maxGlobal: 12, maxPerProvider: 1 };
    expect(describeSlotWait(running(chats, ["chat-parked"]), task, caps)).toMatchObject({
      holderCount: 1,
      holderThreadIds: ["chat-a"],
    });
    expect(describeSlotWait(running(chats, ["chat-parked", "chat-a"]), task, caps)).toBeNull();
  });

  it("sends at most twelve chats and still counts the rest", () => {
    const state = running(
      Array.from({ length: 15 }, (_, index) => [`chat-${index}`, codex] as const),
    );
    const wait = describeSlotWait(state, task, { maxGlobal: 12, maxPerProvider: 6 });
    expect(wait?.holderThreadIds).toHaveLength(12);
    expect(wait).toMatchObject({ limit: 6, holderCount: 15 });
  });

  it("counts only work the limits apply to", () => {
    const state = running([
      ["chat-vibe", codex],
      ["chat-a", codex],
    ]);
    const vibe = state.activeAdmissions.get("chat-vibe")!;
    const exempt = {
      ...state,
      activeAdmissions: new Map([
        ...state.activeAdmissions,
        ["chat-vibe", { ...vibe, capped: false }],
      ]),
    };
    expect(describeSlotWait(exempt, task, { maxGlobal: 2, maxPerProvider: 2 })).toBeNull();
    expect(describeSlotWait(exempt, task, { maxGlobal: 2, maxPerProvider: 1 })).toMatchObject({
      holderCount: 1,
      holderThreadIds: ["chat-a"],
    });
  });

  it("is null for work the limits do not hold", () => {
    const state = running([["chat-a", codex]]);
    expect(describeSlotWait(state, task, { maxGlobal: 12, maxPerProvider: 2 })).toBeNull();
    expect(
      describeSlotWait(state, work("typed-1"), { maxGlobal: 1, maxPerProvider: 1 }),
    ).toBeNull();
  });
});
