import {
  CommandId,
  TurnId,
  PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
  PROVIDER_CAPACITY_ACTIVITY_KIND,
  PROVIDER_SHARED_TURN_KIND,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceQueuedTurnPromotionAwaitingProjection,
  beginQueuedTurnPromotionRequest,
  clearQueuedTurnPromotionState,
  collectDeliveredMessageIds,
  collectPromotedQueuedMessageIds,
  evaluateQueuedTurnPromotionOutcome,
  expandDeliveredMessageIds,
  hasQueuedTurnSendNow,
  isQueuedTurnPromotionReadyForDispatch,
  isQueuedTurnPromotionStale,
  nextQueuedMessageToPromote,
  orderedQueuedTurnPromotionMessageIds,
  QUEUED_MESSAGE_AUTO_PROMOTE_DELAY_MS,
  QUEUED_MESSAGE_PROMOTION_STALE_MS,
  queuedMessageAutoPromoteDelayMs,
  queuedTurnMessageIds,
  activeThreadCapacityWait,
  providerMessageCapacityWait,
  providerMessageProgress,
  sharedTimelineStatus,
  sharedTurnState,
  sharedAgentStatus,
  isSharedTurnActive,
  sharedTurnNotice,
  resolveQueuedTurnPromotionOutcome,
  type QueuedTurnPromotionRequest,
} from "./queuedTurnPromotion.ts";

function activity(kind: string, payload: unknown): OrchestrationThreadActivity {
  return {
    id: `event-${kind}`,
    tone: kind.endsWith("failed") ? "error" : "info",
    kind,
    summary: kind,
    payload,
    turnId: null,
    createdAt: "2026-08-27T00:00:00.000Z",
  } as OrchestrationThreadActivity;
}

it("uses only live shared ownership to suppress a stale startup banner without a turn receipt", () => {
  const turnId = TurnId.make("current");
  const startedAt = "2026-12-20T00:00:00.000Z";
  const base = {
    activities: [],
    authenticationPaused: false,
    isWorking: false,
    startupPending: true,
  };
  for (const state of ["active", "working", "waiting", "checking"] as const) {
    const session = {
      status: "error" as const,
      activeTurnId: null,
      liveSharedTurn: { turnId, state, startedAt },
    };
    expect(sharedTimelineStatus({ ...base, session })).toMatchObject({
      handoff: state,
      working: true,
      visibleStartupAutoResumePending: false,
      startedAt,
    });
    expect(
      sharedTimelineStatus({ ...base, session: { ...session, status: "stopped" } }).working,
    ).toBe(false);
    expect(sharedTimelineStatus({ ...base, session, authenticationPaused: true })).toMatchObject({
      handoff: undefined,
      working: false,
      visibleStartupAutoResumePending: false,
    });
    expect(
      sharedTimelineStatus({ ...base, session: { ...session, activeTurnId: TurnId.make("new") } })
        .visibleStartupAutoResumePending,
    ).toBe(true);
  }
  const activities = [{ ...activity(PROVIDER_SHARED_TURN_KIND, { state: "working" }), turnId }];
  expect(
    sharedTimelineStatus({
      ...base,
      activities,
      session: { status: "running", activeTurnId: turnId },
    }),
  ).toMatchObject({ handoff: "working", working: true, visibleStartupAutoResumePending: false });
  expect(sharedTimelineStatus({ ...base, activities, session: null })).toMatchObject({
    handoff: undefined,
    working: false,
    visibleStartupAutoResumePending: true,
  });
});

it("keeps a deferred switch visible only for its original turn and requires confirmation", () => {
  const old = TurnId.make("old");
  const next = TurnId.make("next");
  const deferred = { ...activity(PROVIDER_SHARED_TURN_KIND, { state: "background" }), turnId: old };
  const switched = { ...activity(PROVIDER_SHARED_TURN_KIND, { state: "active" }), turnId: next };
  expect(sharedTurnNotice(sharedTurnState([deferred], old))).toContain("Previous settings");
  expect(sharedTurnState([deferred], next)).toBeUndefined();
  expect(sharedTurnState([deferred, switched], next)).toBe("active");
  expect(sharedTurnNotice("active")).toBeUndefined();
  const working = { ...switched, payload: { state: "working" } };
  expect(sharedTurnState([working, switched], next)).toBe("working");
  expect(sharedTurnState([{ ...deferred, turnId: next }, switched], next)).toBe("active");
  expect(sharedAgentStatus("active", "Codex")).toBe("Received by Codex · Awaiting agent");
  expect(sharedAgentStatus("working", "Codex")).toBe("Codex · Working");
  expect(sharedAgentStatus("waiting", "Codex")).toBe("Codex · Waiting");
  expect(sharedAgentStatus("checking", "Codex")).toContain("Checking progress");
  expect(sharedTurnState([switched], null)).toBeUndefined();
  expect(sharedTurnState([{ ...switched, payload: { state: "invalid" } }], next)).toBeUndefined();
});

it("shows a wait only until admission and confirms receipt only for the matching active turn", () => {
  const queued = activity(PROVIDER_CAPACITY_ACTIVITY_KIND, { messageId: "next", limit: 1 });
  const cleared = activity(PROVIDER_CAPACITY_ACTIVITY_KIND, { messageId: "next", limit: null });
  const received = {
    ...activity("message.delivered", { messageId: "next" }),
    turnId: TurnId.make("active"),
  };
  expect(providerMessageProgress([queued], "next", null)).toBe("waiting");
  expect(providerMessageProgress([queued], "different", null)).toBeNull();
  expect(providerMessageProgress([queued, cleared], "next", null)).toBeNull();
  expect(providerMessageProgress([queued, cleared, received], "next", "active")).toBe("received");
  expect(providerMessageProgress([received], "next", "previous")).toBeNull();
  expect(providerMessageProgress([received], "other", "active")).toBeNull();
});

it("extracts live queue position and slot metadata with legacy fallback", () => {
  const rich = activity(PROVIDER_CAPACITY_ACTIVITY_KIND, {
    messageId: "m1",
    limit: 6,
    queuePosition: 2,
    queueTotal: 5,
    activeCount: 6,
    providerInstanceId: "antigravity",
  });
  const updated = activity(PROVIDER_CAPACITY_ACTIVITY_KIND, {
    messageId: "m1",
    limit: 6,
    queuePosition: 1,
    queueTotal: 4,
    activeCount: 6,
    providerInstanceId: "antigravity",
  });
  const legacy = activity(PROVIDER_CAPACITY_ACTIVITY_KIND, {
    messageId: "m2",
    limit: 3,
  });
  expect(providerMessageCapacityWait([rich], "m1", null)).toEqual({
    limit: 6,
    queuePosition: 2,
    queueTotal: 5,
    activeCount: 6,
    providerInstanceId: "antigravity",
  });
  expect(providerMessageCapacityWait([rich, updated], "m1", null)).toEqual({
    limit: 6,
    queuePosition: 1,
    queueTotal: 4,
    activeCount: 6,
    providerInstanceId: "antigravity",
  });
  expect(providerMessageCapacityWait([legacy], "m2", null)).toEqual({
    limit: 3,
    queuePosition: null,
    queueTotal: null,
    activeCount: null,
    providerInstanceId: null,
  });
  expect(providerMessageCapacityWait([rich], "m1", "active-turn")).toBeNull();
});

it("keeps thread-level capacity wait active when a queued follow-up is sent behind an earlier waiting message", () => {
  const waitingFirst = activity(PROVIDER_CAPACITY_ACTIVITY_KIND, {
    messageId: "m1",
    limit: 6,
    queuePosition: 2,
    queueTotal: 3,
    activeCount: 6,
    providerInstanceId: "codex",
  });
  const clearedFirst = activity(PROVIDER_CAPACITY_ACTIVITY_KIND, {
    messageId: "m1",
    limit: null,
  });
  const deliveredFirst = {
    ...activity("message.delivered", { messageId: "m1" }),
    turnId: TurnId.make("turn-1"),
  };

  // Follow-up m2 is now newestUserMessageId, so per-message lookup is null,
  // but thread-level lookup preserves m1's active queue position and slot data.
  const pending = {
    activities: [waitingFirst],
    authenticationPaused: false,
    isWorking: false,
    session: null,
    newestUserMessageId: "m2",
    startupPending: true,
  };
  expect(sharedTimelineStatus(pending)).toMatchObject({
    waitingForSlot: true,
    capacityWait: { queuePosition: 2 },
    visibleStartupAutoResumePending: false,
  });
  expect(
    sharedTimelineStatus({ ...pending, activities: [waitingFirst, clearedFirst] }),
  ).toMatchObject({ waitingForSlot: false, visibleStartupAutoResumePending: true });
  expect(providerMessageCapacityWait([waitingFirst], "m2", null)).toBeNull();
  expect(activeThreadCapacityWait([waitingFirst], null)).toEqual({
    limit: 6,
    queuePosition: 2,
    queueTotal: 3,
    activeCount: 6,
    providerInstanceId: "codex",
  });
  // Once m1's wait clears, delivers, or a turn becomes active, thread-level wait clears.
  expect(activeThreadCapacityWait([waitingFirst, clearedFirst], null)).toBeNull();
  expect(activeThreadCapacityWait([waitingFirst, deliveredFirst], null)).toBeNull();
  expect(activeThreadCapacityWait([waitingFirst], "turn-1")).toBeNull();
});

it("says a message waits for a slot only when the held work is that message", () => {
  const since = "2026-12-22T21:21:08.000Z";
  const held = {
    activities: [],
    authenticationPaused: false,
    isWorking: false,
    session: null,
    startupPending: false,
    pendingWork: {
      kind: "active-turn-recovery" as const,
      state: "pending" as const,
      since,
      waitingFor: PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
    },
  };
  // The held scheduled task is itself the newest message.
  expect(
    sharedTimelineStatus({
      ...held,
      newestUserMessageId: "vm-task:nightly",
      newestUserMessageCreatedAt: since,
    }),
  ).toMatchObject({
    waitingForSlot: true,
    newestMessageWaitingForSlot: true,
    slotHold: { wait: null },
  });
  // A held continuation follows a message that was answered already.
  expect(
    sharedTimelineStatus({
      ...held,
      pendingWork: { ...held.pendingWork, kind: "agent-continuation" },
      newestUserMessageId: "typed-0",
      newestUserMessageCreatedAt: "2026-12-22T21:20:00.000Z",
    }),
  ).toMatchObject({ waitingForSlot: true, newestMessageWaitingForSlot: false });
  // A message typed after it was answered already; the chat still says what waits.
  const typedLater = {
    ...held,
    newestUserMessageId: "typed-1",
    newestUserMessageCreatedAt: "2026-12-22T21:22:26.000Z",
  };
  expect(sharedTimelineStatus(typedLater)).toMatchObject({
    waitingForSlot: true,
    newestMessageWaitingForSlot: false,
  });
  // Shared mode's own queue position is about the chat, and keeps its label.
  const numbered = activity(PROVIDER_CAPACITY_ACTIVITY_KIND, {
    messageId: "typed-1",
    limit: 6,
    queuePosition: 2,
    queueTotal: 3,
    activeCount: 6,
    providerInstanceId: "codex",
  });
  expect(sharedTimelineStatus({ ...typedLater, activities: [numbered] })).toMatchObject({
    capacityWait: { queuePosition: 2 },
    newestMessageWaitingForSlot: true,
    slotHold: null,
  });
});

it("reports the limit and its holders only while they are what holds the chat", () => {
  const slotWait = {
    scope: "provider",
    limit: 2,
    holderCount: 2,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    holderThreadIds: [ThreadId.make("holder-a"), ThreadId.make("holder-b")],
  };
  const held = {
    activities: [],
    authenticationPaused: false,
    isWorking: false,
    session: null,
    startupPending: false,
    pendingWork: {
      kind: "active-turn-recovery" as const,
      state: "pending" as const,
      since: "2026-12-22T21:21:08.000Z",
      waitingFor: PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
      slotWait,
    },
  };
  expect(sharedTimelineStatus(held).slotHold).toEqual({ wait: slotWait });
  expect(sharedTimelineStatus({ ...held, isWorking: true }).slotHold).toBeNull();
  expect(sharedTimelineStatus({ ...held, authenticationPaused: true }).slotHold).toBeNull();
  // A continuation waits for the chat's own tasks first; a scheduled task does not.
  const continuation = { ...held.pendingWork, kind: "agent-continuation" as const };
  expect(sharedTimelineStatus({ ...held, pendingWork: continuation }).slotHold).toEqual({
    wait: slotWait,
  });
  expect(
    sharedTimelineStatus({ ...held, pendingWork: continuation, hasRunningBackgroundTask: true }),
  ).toMatchObject({ slotHold: null, waitingForSlot: false });
  expect(sharedTimelineStatus({ ...held, hasRunningBackgroundTask: true }).slotHold).toEqual({
    wait: slotWait,
  });
  const { waitingFor: _, slotWait: __, ...claimed } = held.pendingWork;
  expect(
    sharedTimelineStatus({ ...held, pendingWork: { ...claimed, state: "claimed" } }).slotHold,
  ).toBeNull();
});

describe("resolveQueuedTurnPromotionOutcome", () => {
  it("resolves only the exact correlated success", () => {
    expect(
      resolveQueuedTurnPromotionOutcome({
        requestId: "request-b",
        expectedMessageIds: ["message-b"],
        activities: [
          activity("provider.queue.promoted", {
            requestId: "request-a",
            messageIds: ["message-a"],
          }),
          activity("provider.queue.promoted", {
            requestId: "request-b",
            messageIds: ["message-b"],
          }),
        ],
      }),
    ).toEqual({ status: "succeeded", messageIds: ["message-b"] });
  });

  it("returns a retryable client failure for a correlated provider rejection", () => {
    expect(
      resolveQueuedTurnPromotionOutcome({
        requestId: "request-a",
        expectedMessageIds: ["message-a"],
        activities: [
          activity("provider.queue.promote.failed", {
            requestId: "request-a",
            detail: "The Grok session is no longer running.",
          }),
        ],
      }),
    ).toEqual({ status: "failed", detail: "The Grok session is no longer running." });
  });

  it("fails closed when a correlated success covers only part of the requested batch", () => {
    expect(
      resolveQueuedTurnPromotionOutcome({
        requestId: "request-a",
        expectedMessageIds: ["message-a", "message-b"],
        activities: [
          activity("provider.queue.promoted", {
            requestId: "request-a",
            messageIds: ["message-a"],
          }),
        ],
      }),
    ).toEqual({
      status: "failed",
      detail: "Grok confirmed only part of the queued message batch. Try sending it again.",
    });
  });
});

describe("nextQueuedMessageToPromote", () => {
  it("holds the next row until the previous read receipt lands", () => {
    expect(
      nextQueuedMessageToPromote({
        queuedMessageIds: ["message-a", "message-b"],
        deliveredMessageIds: new Set(),
        promotionInFlight: false,
        awaitingDeliveryMessageIds: [],
      }),
    ).toBe("message-a");
    expect(
      nextQueuedMessageToPromote({
        queuedMessageIds: ["message-a", "message-b"],
        deliveredMessageIds: new Set(),
        promotionInFlight: true,
        awaitingDeliveryMessageIds: ["message-a"],
      }),
    ).toBeNull();
    expect(
      nextQueuedMessageToPromote({
        queuedMessageIds: ["message-b"],
        deliveredMessageIds: new Set(),
        promotionInFlight: false,
        awaitingDeliveryMessageIds: ["message-a"],
      }),
    ).toBeNull();
    expect(
      nextQueuedMessageToPromote({
        queuedMessageIds: ["message-b"],
        deliveredMessageIds: new Set(["message-a"]),
        promotionInFlight: false,
        awaitingDeliveryMessageIds: ["message-a"],
      }),
    ).toBe("message-b");
  });

  it("debounces the first drain and sends later rows immediately", () => {
    expect(queuedMessageAutoPromoteDelayMs(false)).toBe(QUEUED_MESSAGE_AUTO_PROMOTE_DELAY_MS);
    expect(queuedMessageAutoPromoteDelayMs(true)).toBe(0);
    expect(QUEUED_MESSAGE_AUTO_PROMOTE_DELAY_MS).toBe(1_000);
  });

  it("collects exact message.delivered and provider.queue.promoted receipts", () => {
    const activities = [
      activity("message.delivered", { messageId: "message-a" }),
      activity("provider.queue.promoted", { messageIds: ["message-b", "", 42] }),
      activity("message.delivered", { messageId: "" }),
    ];
    expect(collectDeliveredMessageIds(activities)).toEqual(new Set(["message-a"]));
    expect(collectPromotedQueuedMessageIds(activities)).toEqual(new Set(["message-b"]));
  });
});

describe("queued turn eligibility, ordering, and state reducers", () => {
  it("expands delivered receipts across earlier coalesced user messages", () => {
    const empty = new Set<string>();
    expect(expandDeliveredMessageIds(["m1", "m2", "m3"], empty)).toBe(empty);
    expect(expandDeliveredMessageIds(["m1", "m2", "m3"], new Set(["m2"]))).toEqual(
      new Set(["m1", "m2"]),
    );
  });

  it("does not call a scheduled task delivered because a message that passed it was", () => {
    const order = ["m1", "m2", "vm-task:nightly", "m3", "m4"];
    expect(expandDeliveredMessageIds(order, new Set(["m2", "m4"]))).toEqual(
      new Set(["m1", "m2", "m3", "m4"]),
    );
    // Its own receipt still counts.
    expect(expandDeliveredMessageIds(order, new Set(["m2", "vm-task:nightly", "m4"]))).toEqual(
      new Set(order),
    );
  });

  it("does not bring back an old scheduled task whose receipt is not loaded", () => {
    const order = ["vm-task:last-week", "m1", "m2"];
    expect(expandDeliveredMessageIds(order, new Set(["m2"]))).toEqual(new Set(order));
  });

  it("derives queued server messages excluding delivered, promoted, voice, and excluded ids", () => {
    const m1 = MessageId.make("m1");
    const m2 = MessageId.make("m2");
    const m3 = MessageId.make("m3");
    const m4 = MessageId.make("m4");
    const m5 = MessageId.make("m5");
    const m6 = MessageId.make("m6");

    const result = queuedTurnMessageIds({
      activeWorkStartedAt: "2026-08-27T10:00:00.000Z",
      messages: [
        { id: m1, role: "user", turnId: null, createdAt: "2026-08-27T09:59:00.000Z" },
        { id: m2, role: "user", turnId: null, createdAt: "2026-08-27T10:01:00.000Z" },
        { id: m3, role: "user", turnId: null, createdAt: "2026-08-27T10:02:00.000Z" },
        {
          id: m4,
          role: "user",
          turnId: null,
          createdAt: "2026-08-27T10:03:00.000Z",
          voiceTranscript: true,
        },
        { id: m5, role: "user", turnId: null, createdAt: "2026-08-27T10:04:00.000Z" },
        { id: m6, role: "user", turnId: null, createdAt: "2026-08-27T10:05:00.000Z" },
      ],
      activities: [
        activity("message.delivered", { messageId: m2 }),
        activity("provider.queue.promoted", { messageIds: [m3] }),
      ],
      excludeMessageIds: new Set([m5]),
    });

    expect(result).toEqual([m6]);
  });

  it("orders and deduplicates server and local queued messages with server tie priority", () => {
    const s1 = MessageId.make("server-1");
    const shared = MessageId.make("shared");
    const l1 = MessageId.make("local-1");
    expect(
      orderedQueuedTurnPromotionMessageIds({
        serverQueuedMessageIds: [s1, shared],
        serverMessages: [
          { id: s1, createdAt: "2026-08-27T10:01:00.000Z" },
          { id: shared, createdAt: "2026-08-27T10:02:00.000Z" },
        ],
        localMessages: [
          { messageId: l1, createdAt: "2026-08-27T10:03:00.000Z" },
          { messageId: shared, createdAt: "2026-08-27T10:02:00.000Z" },
        ],
      }),
    ).toEqual([s1, shared, l1]);
  });

  it("evaluates send-now eligibility, dispatch readiness, and stale timeouts", () => {
    expect(
      hasQueuedTurnSendNow({
        activeThreadBusy: true,
        providerName: "Grok",
        localQueueCount: 0,
        serverQueuedCount: 1,
      }),
    ).toBe(true);
    expect(
      hasQueuedTurnSendNow({
        activeThreadBusy: true,
        providerName: "codex",
        localQueueCount: 1,
        serverQueuedCount: 0,
      }),
    ).toBe(false);
    expect(
      isQueuedTurnPromotionReadyForDispatch({
        request: { phase: "requested" },
        hasLocalQueuedMessages: false,
        environmentConnected: true,
      }),
    ).toBe(true);
    expect(
      isQueuedTurnPromotionReadyForDispatch({
        request: { phase: "requested" },
        hasLocalQueuedMessages: true,
        environmentConnected: true,
      }),
    ).toBe(false);
    expect(
      isQueuedTurnPromotionStale({
        startedAtMs: 1_000,
        nowMs: 1_000 + QUEUED_MESSAGE_PROMOTION_STALE_MS - 1,
      }),
    ).toBe(false);
    expect(
      isQueuedTurnPromotionStale({
        startedAtMs: 1_000,
        nowMs: 1_000 + QUEUED_MESSAGE_PROMOTION_STALE_MS,
      }),
    ).toBe(true);
  });

  it("transitions promotion state immutably and gates outcome on required projections", () => {
    const request: QueuedTurnPromotionRequest = {
      commandId: CommandId.make("cmd-1"),
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageIds: [MessageId.make("local-1")],
      serverProjectionRequiredMessageIds: [MessageId.make("local-1")],
    };
    const key = "env-1:thread-1";
    const initial = {};
    const requested = beginQueuedTurnPromotionRequest(initial, key, request);
    expect(requested[key]?.phase).toBe("requested");
    expect(beginQueuedTurnPromotionRequest(requested, key, request)).toBe(requested);

    const awaiting = advanceQueuedTurnPromotionAwaitingProjection(requested, key);
    expect(awaiting[key]?.phase).toBe("awaiting-projection");
    expect(advanceQueuedTurnPromotionAwaitingProjection(awaiting, key)).toBe(awaiting);

    const terminalActivities = [
      activity("provider.queue.promoted", {
        requestId: "cmd-1",
        messageIds: ["local-1"],
      }),
    ];
    expect(
      evaluateQueuedTurnPromotionOutcome({
        state: requested[key]!,
        projectedMessageIds: [MessageId.make("local-1")],
        activities: terminalActivities,
      }),
    ).toBeNull();
    expect(
      evaluateQueuedTurnPromotionOutcome({
        state: awaiting[key]!,
        projectedMessageIds: [],
        activities: terminalActivities,
      }),
    ).toBeNull();
    expect(
      evaluateQueuedTurnPromotionOutcome({
        state: awaiting[key]!,
        projectedMessageIds: [MessageId.make("local-1")],
        activities: terminalActivities,
      }),
    ).toEqual({ status: "succeeded", messageIds: ["local-1"] });

    const cleared = clearQueuedTurnPromotionState(awaiting, key);
    expect(cleared).toEqual({});
    expect(clearQueuedTurnPromotionState(cleared, key)).toBe(cleared);
  });
});

it("only advertises Shared Mode for a confirmed shared turn", () => {
  for (const state of ["active", "waiting", "working", "checking"] as const) {
    expect(isSharedTurnActive(state)).toBe(true);
  }
  for (const state of [
    undefined,
    "switching",
    "restoring",
    "restricted",
    "background",
    "input",
  ] as const) {
    expect(isSharedTurnActive(state)).toBe(false);
  }
});
