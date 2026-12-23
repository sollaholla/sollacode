import {
  PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
  PROVIDER_CAPACITY_ACTIVITY_KIND,
  ProviderCapacityActivity,
  PROVIDER_SHARED_TURN_KIND,
  ProviderSharedTurnState,
} from "@t3tools/contracts";
import { VM_AGENT_TASK_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
import * as Schema from "effect/Schema";
import type {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestrationThreadActivity,
  OrchestrationSession,
  OrchestrationThreadPendingWork,
  ThreadId,
} from "@t3tools/contracts";

import type { SlotHold } from "./slotWait.ts";

export const MESSAGE_DELIVERED_ACTIVITY_KIND = "message.delivered";
export const QUEUED_TURN_PROMOTION_SUCCEEDED_ACTIVITY_KIND = "provider.queue.promoted";
export const QUEUED_TURN_PROMOTION_FAILED_ACTIVITY_KIND = "provider.queue.promote.failed";

export type QueuedTurnPromotionOutcome =
  | {
      readonly status: "succeeded";
      readonly messageIds: ReadonlyArray<string>;
    }
  | {
      readonly status: "failed";
      readonly detail: string;
    };

export interface QueuedTurnPromotionRequest {
  readonly commandId: CommandId;
  readonly environmentId: EnvironmentId;
  readonly messageIds: ReadonlyArray<MessageId>;
  readonly serverProjectionRequiredMessageIds: ReadonlyArray<MessageId>;
  readonly threadId: ThreadId;
}

export type QueuedTurnPromotionPhase = "requested" | "awaiting-projection";

export interface QueuedTurnPromotionState extends QueuedTurnPromotionRequest {
  readonly phase: QueuedTurnPromotionPhase;
}

export interface QueuedTurnCandidateMessage<TId extends string = MessageId> {
  readonly id: TId;
  readonly role: string;
  readonly turnId: string | null;
  readonly createdAt: string;
  readonly voiceTranscript?: boolean | undefined;
}

function payloadRecord(payload: unknown): Readonly<Record<string, unknown>> | null {
  return typeof payload === "object" && payload !== null
    ? (payload as Readonly<Record<string, unknown>>)
    : null;
}

/**
 * Finds the durable terminal activity for one exact queued-turn promotion.
 *
 * Persisting the client command is only admission; the provider work happens
 * later in the reactor. The command id therefore stays with the client lock
 * until a correlated success or failure reaches projection.
 */
export function resolveQueuedTurnPromotionOutcome(input: {
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly expectedMessageIds: ReadonlyArray<string>;
  readonly requestId: string;
}): QueuedTurnPromotionOutcome | null {
  for (let index = input.activities.length - 1; index >= 0; index -= 1) {
    const activity = input.activities[index];
    if (
      activity === undefined ||
      (activity.kind !== QUEUED_TURN_PROMOTION_SUCCEEDED_ACTIVITY_KIND &&
        activity.kind !== QUEUED_TURN_PROMOTION_FAILED_ACTIVITY_KIND)
    ) {
      continue;
    }
    const payload = payloadRecord(activity.payload);
    if (payload?.requestId !== input.requestId) continue;

    if (activity.kind === QUEUED_TURN_PROMOTION_FAILED_ACTIVITY_KIND) {
      return {
        status: "failed",
        detail:
          typeof payload.detail === "string" && payload.detail.trim().length > 0
            ? payload.detail
            : "Queued messages could not be sent immediately.",
      };
    }

    const messageIds = Array.isArray(payload.messageIds)
      ? payload.messageIds.filter(
          (messageId): messageId is string => typeof messageId === "string" && messageId.length > 0,
        )
      : [];
    const promoted = new Set(messageIds);
    if (input.expectedMessageIds.some((messageId) => !promoted.has(messageId))) {
      return {
        status: "failed",
        detail: "Grok confirmed only part of the queued message batch. Try sending it again.",
      };
    }
    return { status: "succeeded", messageIds };
  }
  return null;
}

/** Idle debounce before the client starts draining Grok's native follow-up queue. */
export const QUEUED_MESSAGE_AUTO_PROMOTE_DELAY_MS = 1_000;

/** Composer lock timeout if the provider never projects a terminal promotion outcome. */
export const QUEUED_MESSAGE_PROMOTION_STALE_MS = 20_000;

export function queuedMessageAutoPromoteDelayMs(drainActive: boolean): number {
  return drainActive ? 0 : QUEUED_MESSAGE_AUTO_PROMOTE_DELAY_MS;
}

export function isQueuedTurnPromotionStale(input: {
  readonly startedAtMs: number;
  readonly nowMs: number;
  readonly staleAfterMs?: number | undefined;
}): boolean {
  const limit = input.staleAfterMs ?? QUEUED_MESSAGE_PROMOTION_STALE_MS;
  return input.nowMs - input.startedAtMs >= limit;
}

const isSharedTurnState = Schema.is(ProviderSharedTurnState);

/** A handoff for an earlier turn says nothing about its successor. */
export function sharedTurnState(
  activities: readonly Pick<OrchestrationThreadActivity, "turnId" | "kind" | "payload">[],
  activeTurnId: string | null | undefined,
): ProviderSharedTurnState | undefined {
  if (!activeTurnId) return undefined;
  let received = false;
  // A very fast reply can reach ingestion before the send receipt.
  for (let i = activities.length - 1; i >= 0; --i) {
    const entry = activities[i];
    if (entry?.turnId !== activeTurnId || entry.kind !== PROVIDER_SHARED_TURN_KIND) continue;
    const state = payloadRecord(entry.payload)?.state;
    if (state === "active") {
      received = true;
      continue;
    }
    if (received && state !== "working" && state !== "waiting" && state !== "checking") {
      return "active";
    }
    return isSharedTurnState(state) ? state : undefined;
  }
  return received ? "active" : undefined;
}

const compactSharedLabels: Partial<Record<ProviderSharedTurnState, string>> = {
  working: "Working",
  waiting: "Waiting",
  checking: "Checking",
  active: "Received",
};

/** A live host can still own the request after the persisted session lost its
 * active ID. Never borrow the most recent activity from an unrelated turn. */
export function sharedTimelineStatus(input: {
  readonly session:
    | Pick<OrchestrationSession, "activeTurnId" | "status" | "liveSharedTurn">
    | null
    | undefined;
  readonly activities: Parameters<typeof sharedTurnState>[0];
  readonly authenticationPaused: boolean;
  readonly isWorking: boolean;
  readonly startupPending: boolean;
  readonly pendingWork?: OrchestrationThreadPendingWork | null | undefined;
  /** Tasks the chat's finished turn left running. */
  readonly hasRunningBackgroundTask?: boolean;
  readonly newestUserMessageId?: string | null | undefined;
  /** When the newest message was sent, to tell its own wait from older held work's. */
  readonly newestUserMessageCreatedAt?: string | null | undefined;
}) {
  const { session, authenticationPaused } = input;
  const live = session?.liveSharedTurn;
  const current =
    !authenticationPaused &&
    session?.status !== "stopped" &&
    live &&
    (!session?.activeTurnId || session.activeTurnId === live.turnId)
      ? live
      : undefined;
  const turnId = current?.turnId ?? (session?.status === "running" ? session.activeTurnId : null);
  const receipt = authenticationPaused ? undefined : sharedTurnState(input.activities, turnId);
  const handoff =
    current?.state === "active" && isSharedTurnActive(receipt)
      ? receipt
      : (current?.state ?? receipt);
  const working = input.isWorking || isSharedTurnActive(handoff);
  const { activities, newestUserMessageId, pendingWork } = input;
  const starting = !!pendingWork || input.startupPending;
  const progress =
    turnId || starting ? providerMessageProgress(activities, newestUserMessageId, turnId) : null;
  const capacityWait =
    starting && !turnId && !authenticationPaused
      ? (providerMessageCapacityWait(activities, newestUserMessageId, turnId) ??
        activeThreadCapacityWait(activities, turnId))
      : null;
  const providerSlotWait = progress === "waiting" || capacityWait !== null;
  // A continuation resumes when the chat's own tasks report back, so while they
  // run it is them it waits for, and not a slot.
  const waitsForOwnTasks =
    pendingWork?.kind === "agent-continuation" && input.hasRunningBackgroundTask === true;
  const heldWork =
    !working &&
    !waitsForOwnTasks &&
    pendingWork?.waitingFor === PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY
      ? pendingWork
      : null;
  const waitingForSlot = !authenticationPaused && (providerSlotWait || heldWork !== null);
  // An account queue the chat already stands in is the nearer reason.
  const slotHold: SlotHold | null =
    heldWork !== null && !authenticationPaused && !providerSlotWait
      ? { wait: heldWork.slotWait ?? null }
      : null;
  // Work held by the server's own limit may be a scheduled task that messages
  // sent after it have already passed, or a continuation of an answered one.
  // Only the message that work delivers waits.
  const newestMessageWaitingForSlot =
    waitingForSlot &&
    (providerSlotWait ||
      heldWork === null ||
      (heldWork.kind === "active-turn-recovery" &&
        (input.newestUserMessageCreatedAt == null ||
          Date.parse(input.newestUserMessageCreatedAt) <= Date.parse(heldWork.since))));
  const compactLabel = handoff
    ? (compactSharedLabels[handoff] ?? null)
    : waitingForSlot
      ? "Queued"
      : null;
  return {
    compactLabel,
    progress,
    capacityWait,
    waitingForSlot,
    /** Set while the server's own limits, not an account queue, hold the chat's work. */
    slotHold,
    newestMessageWaitingForSlot,
    handoff,
    working,
    startedAt: current?.startedAt,
    visibleStartupAutoResumePending:
      input.startupPending && !authenticationPaused && !working && !waitingForSlot,
  };
}

export const SHARED_MODE_HELP =
  "Shared mode active, tool calls will not be displayed but the agent will reply here with updates as it works.";

// Use the receipt on this turn. A settings change can be deferred until the next turn.
export function isSharedTurnActive(state: ProviderSharedTurnState | undefined) {
  return state === "active" || state === "working" || state === "waiting" || state === "checking";
}

export function sharedAgentStatus(state: ProviderSharedTurnState | undefined, provider: string) {
  switch (state) {
    case "active":
      return `Received by ${provider} · Awaiting agent`;
    case "working":
      return `${provider} · Working`;
    case "waiting":
      return `${provider} · Waiting`;
    case "checking":
      return `Checking progress with ${provider}`;
    default:
      return sharedTurnNotice(state);
  }
}

export function sharedTurnNotice(state: ProviderSharedTurnState | undefined): string | undefined {
  switch (state) {
    case "switching":
      return "Switching to shared settings";
    case "restoring":
      return "Restoring this chat’s settings";
    case "background":
      return "Previous settings · Switching after background work";
    case "input":
      return "Previous settings · Waiting for your response";
    case "restricted":
      return "Previous settings · Model restricted";
    case "unavailable":
      return "Previous settings · Provider unavailable";
    case "failed":
      return "Previous settings · Switch failed";
    default:
      return undefined;
  }
}

const isCapacityActivity = Schema.is(ProviderCapacityActivity);

export interface ProviderMessageCapacityWait {
  readonly limit: number;
  readonly queuePosition: number | null;
  readonly queueTotal: number | null;
  readonly activeCount: number | null;
  readonly providerInstanceId: string | null;
}

function parseCapacityWaitPayload(
  payload: ProviderCapacityActivity,
): ProviderMessageCapacityWait | null {
  if (payload.limit === null) return null;
  const queuePosition =
    typeof payload.queuePosition === "number" && payload.queuePosition > 0
      ? payload.queuePosition
      : null;
  const queueTotal =
    typeof payload.queueTotal === "number" && payload.queueTotal > 0 ? payload.queueTotal : null;
  const activeCount =
    typeof payload.activeCount === "number" && payload.activeCount >= 0
      ? payload.activeCount
      : null;
  const providerInstanceId =
    typeof payload.providerInstanceId === "string" && payload.providerInstanceId.length > 0
      ? payload.providerInstanceId
      : null;
  return {
    limit: payload.limit,
    queuePosition,
    queueTotal,
    activeCount,
    providerInstanceId,
  };
}

/**
 * Latest capacity-wait metadata for `messageId` while no turn is active yet.
 * Returns null once the message is delivered, a turn starts, or the wait ends.
 */
export function providerMessageCapacityWait(
  activities: readonly Pick<OrchestrationThreadActivity, "turnId" | "kind" | "payload">[],
  messageId: string | null | undefined,
  activeTurnId: string | null | undefined,
): ProviderMessageCapacityWait | null {
  if (!messageId || activeTurnId) return null;
  for (let i = activities.length - 1; i >= 0; i--) {
    const activity = activities[i];
    if (!activity) continue;
    if (
      activity.kind === MESSAGE_DELIVERED_ACTIVITY_KIND &&
      payloadRecord(activity.payload)?.messageId === messageId
    ) {
      return null;
    }
    if (
      activity.kind === PROVIDER_CAPACITY_ACTIVITY_KIND &&
      isCapacityActivity(activity.payload) &&
      activity.payload.messageId === messageId
    ) {
      return parseCapacityWaitPayload(activity.payload);
    }
  }
  return null;
}

/**
 * Thread-level active capacity-wait metadata while no turn is active yet.
 * Keeps live queue position and Move-to-front visible when the user sends a
 * follow-up message while an earlier message on this thread holds the queue
 * ticket.
 */
export function activeThreadCapacityWait(
  activities: readonly Pick<OrchestrationThreadActivity, "turnId" | "kind" | "payload">[],
  activeTurnId: string | null | undefined,
): ProviderMessageCapacityWait | null {
  if (activeTurnId) return null;
  const settledMessageIds = new Set<string>();
  for (let i = activities.length - 1; i >= 0; i--) {
    const activity = activities[i];
    if (!activity) continue;
    if (
      activity.kind === MESSAGE_DELIVERED_ACTIVITY_KIND ||
      activity.kind === "queue.message-removed"
    ) {
      const settledId = payloadRecord(activity.payload)?.messageId;
      if (typeof settledId === "string" && settledId.length > 0) {
        settledMessageIds.add(settledId);
      }
      continue;
    }
    if (activity.kind === PROVIDER_CAPACITY_ACTIVITY_KIND && isCapacityActivity(activity.payload)) {
      const targetId = activity.payload.messageId;
      if (settledMessageIds.has(targetId)) continue;
      if (activity.payload.limit === null) {
        settledMessageIds.add(targetId);
        continue;
      }
      return parseCapacityWaitPayload(activity.payload);
    }
  }
  return null;
}

/** Only a receipt for this message and the current turn can claim the provider has it. */
export function providerMessageProgress(
  activities: readonly Pick<OrchestrationThreadActivity, "turnId" | "kind" | "payload">[],
  messageId: string | null | undefined,
  activeTurnId: string | null | undefined,
) {
  if (!messageId) return null;
  for (let i = activities.length - 1; i >= 0; i--) {
    const activity = activities[i];
    if (!activity) continue;
    if (
      activity.kind === MESSAGE_DELIVERED_ACTIVITY_KIND &&
      payloadRecord(activity.payload)?.messageId === messageId
    ) {
      return activeTurnId && activity.turnId === activeTurnId ? "received" : null;
    }
    if (
      activity.kind === PROVIDER_CAPACITY_ACTIVITY_KIND &&
      isCapacityActivity(activity.payload) &&
      activity.payload.messageId === messageId
    ) {
      return !activeTurnId && activity.payload.limit !== null ? "waiting" : null;
    }
  }
  return null;
}

export function collectDeliveredMessageIds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlySet<string> {
  const delivered = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== MESSAGE_DELIVERED_ACTIVITY_KIND) continue;
    const payload = payloadRecord(activity.payload);
    const messageId = payload?.messageId;
    if (typeof messageId === "string" && messageId.length > 0) delivered.add(messageId);
  }
  return delivered;
}

/** Collects message ids confirmed in `provider.queue.promoted` activities. */
export function collectPromotedQueuedMessageIds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlySet<string> {
  const promoted = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== QUEUED_TURN_PROMOTION_SUCCEEDED_ACTIVITY_KIND) continue;
    const payload = payloadRecord(activity.payload);
    const messageIds = payload?.messageIds;
    if (!Array.isArray(messageIds)) continue;
    for (const messageId of messageIds) {
      if (typeof messageId === "string" && messageId.length > 0) promoted.add(messageId);
    }
  }
  return promoted;
}

/**
 * Expands the delivered receipt set using send order: because providers consume
 * coalesced queued prompts in order, any user message preceding the newest
 * delivered receipt was necessarily consumed as part of that prompt too.
 *
 * Scheduled task prompts are the exception: one can wait for a provider slot
 * while later messages go ahead of it. Its own receipt decides, but only after
 * an older message with a receipt: clients load recent activities only, so
 * before that point a missing receipt may just not be loaded.
 */
export function expandDeliveredMessageIds(
  orderedUserMessageIds: ReadonlyArray<string>,
  delivered: ReadonlySet<string>,
): ReadonlySet<string> {
  if (delivered.size === 0) return delivered;
  let newestDeliveredIndex = -1;
  for (const [index, messageId] of orderedUserMessageIds.entries()) {
    if (delivered.has(messageId)) newestDeliveredIndex = index;
  }
  if (newestDeliveredIndex < 0) return delivered;
  const expanded = new Set(delivered);
  let receiptsLoaded = false;
  for (const messageId of orderedUserMessageIds.slice(0, newestDeliveredIndex)) {
    if (delivered.has(messageId)) {
      receiptsLoaded = true;
    } else if (!receiptsLoaded || !messageId.startsWith(VM_AGENT_TASK_MESSAGE_ID_PREFIX)) {
      expanded.add(messageId);
    }
  }
  return expanded;
}

/**
 * Server-persisted user messages that are still waiting behind an active turn.
 * Local outbox rows are tracked separately because they have not reached the
 * server yet and must drain before promotion is dispatched.
 */
export function queuedTurnMessageIds<TId extends string = MessageId>(input: {
  readonly messages: ReadonlyArray<QueuedTurnCandidateMessage<TId>>;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly activeWorkStartedAt: string | null;
  readonly excludeMessageIds?: ReadonlySet<string> | undefined;
}): ReadonlyArray<TId> {
  const orderedUserMessageIds = input.messages
    .filter((message) => message.role === "user" && message.voiceTranscript !== true)
    .map((message) => message.id);
  const delivered = expandDeliveredMessageIds(
    orderedUserMessageIds,
    collectDeliveredMessageIds(input.activities),
  );
  const promoted = collectPromotedQueuedMessageIds(input.activities);

  return input.messages
    .filter(
      (message) =>
        message.role === "user" &&
        message.voiceTranscript !== true &&
        message.turnId === null &&
        (input.activeWorkStartedAt === null || message.createdAt > input.activeWorkStartedAt) &&
        !delivered.has(message.id) &&
        !promoted.has(message.id) &&
        !(input.excludeMessageIds?.has(message.id) ?? false),
    )
    .map((message) => message.id);
}

/**
 * Combines native-queue rows already projected by the server with local outbox
 * rows that must be projected before promotion. Creation time is the shared
 * ordering key across both stores; if the same message exists in both, the
 * server copy wins the tie because it has already reached native admission.
 */
export function orderedQueuedTurnPromotionMessageIds<TId extends string = MessageId>(input: {
  readonly localMessages: ReadonlyArray<{
    readonly messageId: TId;
    readonly createdAt: string;
  }>;
  readonly serverMessages: ReadonlyArray<{
    readonly id: TId;
    readonly createdAt: string;
  }>;
  readonly serverQueuedMessageIds: ReadonlyArray<TId>;
}): ReadonlyArray<TId> {
  const serverQueuedIds = new Set<string>(input.serverQueuedMessageIds);
  const candidates = [
    ...input.serverMessages
      .filter((message) => serverQueuedIds.has(message.id))
      .map((message, sourceIndex) => ({
        messageId: message.id,
        createdAt: message.createdAt,
        sourceRank: 0,
        sourceIndex,
      })),
    ...input.localMessages.map((message, sourceIndex) => ({
      messageId: message.messageId,
      createdAt: message.createdAt,
      sourceRank: 1,
      sourceIndex,
    })),
  ].sort((left, right) => {
    if (left.createdAt !== right.createdAt) {
      return left.createdAt < right.createdAt ? -1 : 1;
    }
    if (left.sourceRank !== right.sourceRank) {
      return left.sourceRank - right.sourceRank;
    }
    return left.sourceIndex - right.sourceIndex;
  });
  const seen = new Set<string>();
  return candidates.flatMap((candidate) => {
    if (seen.has(candidate.messageId)) return [];
    seen.add(candidate.messageId);
    return [candidate.messageId];
  });
}

/** Whether a running Grok session has local or server-queued follow-ups eligible to send now. */
export function hasQueuedTurnSendNow(input: {
  readonly activeThreadBusy: boolean;
  readonly providerName: string | null | undefined;
  readonly localQueueCount: number;
  readonly serverQueuedCount: number;
}): boolean {
  return (
    input.activeThreadBusy &&
    input.providerName?.toLowerCase() === "grok" &&
    (input.localQueueCount > 0 || input.serverQueuedCount > 0)
  );
}

/** Pure reducer: locks a thread into a new promotion request if none is already active. */
export function beginQueuedTurnPromotionRequest(
  requests: Readonly<Record<string, QueuedTurnPromotionState>>,
  threadKey: string,
  request: QueuedTurnPromotionRequest,
): Record<string, QueuedTurnPromotionState> {
  if (requests[threadKey] !== undefined) {
    return requests as Record<string, QueuedTurnPromotionState>;
  }
  return {
    ...requests,
    [threadKey]: { ...request, phase: "requested" },
  };
}

/** Pure reducer: moves a requested promotion to awaiting projection after RPC admission. */
export function advanceQueuedTurnPromotionAwaitingProjection(
  requests: Readonly<Record<string, QueuedTurnPromotionState>>,
  threadKey: string,
): Record<string, QueuedTurnPromotionState> {
  const existing = requests[threadKey];
  if (!existing || existing.phase === "awaiting-projection") {
    return requests as Record<string, QueuedTurnPromotionState>;
  }
  return {
    ...requests,
    [threadKey]: { ...existing, phase: "awaiting-projection" },
  };
}

/** Pure reducer: releases the promotion lock for a thread once settled or failed. */
export function clearQueuedTurnPromotionState(
  requests: Readonly<Record<string, QueuedTurnPromotionState>>,
  threadKey: string,
): Record<string, QueuedTurnPromotionState> {
  if (requests[threadKey] === undefined) {
    return requests as Record<string, QueuedTurnPromotionState>;
  }
  const next = { ...requests };
  delete next[threadKey];
  return next;
}

/** Whether a requested promotion can now be dispatched over the wire. */
export function isQueuedTurnPromotionReadyForDispatch(input: {
  readonly request: Pick<QueuedTurnPromotionState, "phase">;
  readonly hasLocalQueuedMessages: boolean;
  readonly environmentConnected: boolean;
}): boolean {
  return (
    input.request.phase === "requested" &&
    !input.hasLocalQueuedMessages &&
    input.environmentConnected
  );
}

/**
 * Evaluates a promotion request against projected messages and activities.
 * Returns null while awaiting RPC admission, while required local messages have
 * not yet appeared in server projection, or before a correlated terminal arrives.
 */
export function evaluateQueuedTurnPromotionOutcome(input: {
  readonly state: QueuedTurnPromotionState;
  readonly projectedMessageIds: ReadonlyArray<MessageId>;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
}): QueuedTurnPromotionOutcome | null {
  if (input.state.phase !== "awaiting-projection") return null;
  const projectedMessageIds = new Set<string>(input.projectedMessageIds);
  if (
    input.state.serverProjectionRequiredMessageIds.some(
      (messageId) => !projectedMessageIds.has(messageId),
    )
  ) {
    return null;
  }
  return resolveQueuedTurnPromotionOutcome({
    activities: input.activities,
    expectedMessageIds: input.state.messageIds,
    requestId: input.state.commandId,
  });
}

/**
 * Next Grok follow-up to interject. Returns null while a promote is in flight
 * or the previous row still lacks its `message.delivered` read receipt —
 * sending the whole queued batch at once stalls Grok.
 */
export function nextQueuedMessageToPromote(input: {
  readonly queuedMessageIds: ReadonlyArray<string>;
  readonly deliveredMessageIds: ReadonlySet<string>;
  readonly promotionInFlight: boolean;
  readonly awaitingDeliveryMessageIds: ReadonlyArray<string>;
}): string | null {
  if (input.promotionInFlight) return null;
  for (const messageId of input.awaitingDeliveryMessageIds) {
    if (!input.deliveredMessageIds.has(messageId)) return null;
  }
  const awaiting = new Set(input.awaitingDeliveryMessageIds);
  for (const messageId of input.queuedMessageIds) {
    if (awaiting.has(messageId) || input.deliveredMessageIds.has(messageId)) continue;
    return messageId;
  }
  return null;
}
