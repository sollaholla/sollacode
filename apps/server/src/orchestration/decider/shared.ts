import { isStalePendingRequestFailureDetail } from "@t3tools/shared/pendingRequests";
import { QUEUED_TURN_START_GRACE_MS } from "@t3tools/shared/orchestrationTiming";
import {
  EventId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type ThreadId,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";

import { type OrchestrationCommandInvariantError } from "../Errors.ts";
import { projectEvent } from "../projector.ts";

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export type PlannedOrchestrationEvent = Omit<OrchestrationEvent, "sequence">;

export type DecideOrchestrationCommandResult =
  | PlannedOrchestrationEvent
  | ReadonlyArray<PlannedOrchestrationEvent>;

export type DecideOrchestrationCommandFn = (input: {
  readonly command: OrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  readonly deletingProject?: boolean | undefined;
}) => Effect.Effect<
  DecideOrchestrationCommandResult,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
>;

/**
 * Blocked-on-you work derived from the thread's retained activities: an
 * approval or user-input request with no later resolution for the same
 * requestId. The server-side twin of the shell's hasPendingApprovals /
 * hasPendingUserInput flags, which the decider read model does not carry.
 * The clearing rules MUST match ProjectionPipeline's pending accounting —
 * resolved activities always clear, respond.failed clears only when the
 * failure detail marks the request stale/unknown — or settle would be
 * rejected on threads whose shell flags read as clear. Agent calls use the
 * same rule to tell which question a spoken answer can still fill.
 */
export function isStaleRequestFailureDetail(payload: Record<string, unknown> | null): boolean {
  return isStalePendingRequestFailureDetail(payload?.detail);
}

// Scans the read model's activities, which the projector caps at the most
// recent 500. That bound is safe here: an OPEN approval/user-input request
// blocks its turn, so the thread cannot accumulate hundreds of later
// activities while one is outstanding — a request that has scrolled out of
// the window is one whose turn kept running, i.e. it was resolved or went
// stale. (The projection pipeline's pendingApprovalCount reads the same
// capped stream and stays consistent with this view.)
export function hasOpenBlockingRequest(thread: {
  readonly activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>;
}): boolean {
  const openRequestIds = new Set<string>();
  for (const activity of thread.activities) {
    const payload =
      typeof activity.payload === "object" && activity.payload !== null
        ? (activity.payload as Record<string, unknown>)
        : null;
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : null;
    if (requestId === null) continue;
    if (activity.kind === "approval.requested" || activity.kind === "user-input.requested") {
      openRequestIds.add(requestId);
    } else if (activity.kind === "approval.resolved" || activity.kind === "user-input.resolved") {
      openRequestIds.delete(requestId);
    } else if (
      (activity.kind === "provider.approval.respond.failed" ||
        activity.kind === "provider.user-input.respond.failed") &&
      isStaleRequestFailureDetail(payload)
    ) {
      openRequestIds.delete(requestId);
    }
  }
  return openRequestIds.size > 0;
}

/**
 * A queued turn start — a user message no turn has picked up yet — is work
 * in flight even though session is still null (turn.start emits
 * message-sent + turn-start-requested; the session arrives later). Detection
 * mirrors the client's hasQueuedTurnStart: the newest user message is
 * strictly newer than every latestTurn timestamp (adoption stamps the new
 * turn's requestedAt with the message time, clearing this), and only within
 * the adoption grace window — historical threads whose last user message
 * postdates their turn timestamps (older-server data, mid-turn messages)
 * must not be blocked forever. A failed session start (status "error")
 * clears the block immediately.
 *
 * The age check is bounded on BOTH sides: message timestamps are
 * client-supplied, so a client clock ahead of the server yields a negative
 * age. Without the lower bound that negative age satisfies `<= grace` for
 * as long as the skew lasts, extending the block far past the intended two
 * minutes.
 */
export function threadHasQueuedTurnStart(
  thread: {
    readonly messages: ReadonlyArray<{
      readonly role: string;
      readonly createdAt: string;
      readonly voiceTranscript?: boolean | undefined;
    }>;
    readonly latestTurn: {
      readonly requestedAt: string;
      readonly startedAt: string | null;
      readonly completedAt: string | null;
    } | null;
    readonly session: { readonly status: string } | null;
  },
  occurredAt: string,
): boolean {
  // Voice-transcript rows are history, not a pending turn: no provider work
  // follows them, so counting them here would reject settle/snooze for the
  // whole grace window after every spoken exchange.
  const latestUserMessageAtMs = thread.messages.reduce(
    (latest, message) =>
      message.role === "user" && message.voiceTranscript !== true
        ? Math.max(latest, Date.parse(message.createdAt))
        : latest,
    Number.NEGATIVE_INFINITY,
  );
  const latestTurnAtMs =
    thread.latestTurn === null
      ? Number.NEGATIVE_INFINITY
      : Math.max(
          ...[
            thread.latestTurn.requestedAt,
            thread.latestTurn.startedAt,
            thread.latestTurn.completedAt,
          ].map((candidate) =>
            candidate == null ? Number.NEGATIVE_INFINITY : Date.parse(candidate),
          ),
        );
  const queuedAgeMs = Date.parse(occurredAt) - latestUserMessageAtMs;
  return (
    thread.session?.status !== "error" &&
    Number.isFinite(latestUserMessageAtMs) &&
    latestUserMessageAtMs > latestTurnAtMs &&
    Math.abs(queuedAgeMs) <= QUEUED_TURN_START_GRACE_MS
  );
}

export function withEventBase(
  input: Pick<OrchestrationCommand, "commandId"> & {
    readonly aggregateKind: OrchestrationEvent["aggregateKind"];
    readonly aggregateId: OrchestrationEvent["aggregateId"];
    readonly occurredAt: string;
    readonly metadata?: OrchestrationEvent["metadata"];
  },
): Effect.Effect<
  Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  PlatformError.PlatformError,
  Crypto.Crypto
> {
  return Crypto.Crypto.pipe(
    Effect.flatMap((crypto) =>
      crypto.randomUUIDv4.pipe(
        Effect.map((eventId) => ({
          eventId: EventId.make(eventId),
          aggregateKind: input.aggregateKind,
          aggregateId: input.aggregateId,
          occurredAt: input.occurredAt,
          commandId: input.commandId,
          causationEventId: null,
          correlationId: input.commandId,
          metadata: input.metadata ?? {},
        })),
      ),
    ),
  );
}

export function activeSideChatsUnder(readModel: OrchestrationReadModel, parentThreadId: ThreadId) {
  type Thread = OrchestrationReadModel["threads"][number];
  const childrenByParent = new Map<ThreadId, Thread[]>();
  for (const thread of readModel.threads) {
    if (thread.isSideChat !== true || thread.sideChatParentThreadId == null) continue;
    const siblings = childrenByParent.get(thread.sideChatParentThreadId);
    if (siblings) siblings.push(thread);
    else childrenByParent.set(thread.sideChatParentThreadId, [thread]);
  }

  const seen = new Set([parentThreadId]);
  const parents = [parentThreadId];
  const active: Thread[] = [];
  for (const parentId of parents) {
    for (const child of childrenByParent.get(parentId) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      parents.push(child.id);
      if (child.archivedAt === null && child.deletedAt === null) active.push(child);
    }
  }
  return active;
}

export const decideCommandSequence = Effect.fn("decideCommandSequence")(function* ({
  commands,
  readModel,
  deletingProject,
  decide,
}: {
  readonly commands: ReadonlyArray<OrchestrationCommand>;
  readonly readModel: OrchestrationReadModel;
  readonly deletingProject?: boolean;
  readonly decide: DecideOrchestrationCommandFn;
}): Effect.fn.Return<
  ReadonlyArray<PlannedOrchestrationEvent>,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  let nextReadModel = readModel;
  let nextSequence = readModel.snapshotSequence;
  const plannedEvents: PlannedOrchestrationEvent[] = [];

  for (const nextCommand of commands) {
    const decided = yield* decide({
      command: nextCommand,
      readModel: nextReadModel,
      deletingProject,
    });
    const nextEvents = Array.isArray(decided) ? decided : [decided];
    for (const nextEvent of nextEvents) {
      plannedEvents.push(nextEvent);
      nextSequence += 1;
      nextReadModel = yield* projectEvent(nextReadModel, {
        ...nextEvent,
        sequence: nextSequence,
      }).pipe(Effect.orDie);
    }
  }

  return plannedEvents;
});

export const planThreadArchives = Effect.fn("planThreadArchives")(function* ({
  readModel,
  command,
  threads,
  occurredAt,
  decide,
  scheduledSideChatCleanup,
}: {
  readonly readModel: OrchestrationReadModel;
  readonly command: Extract<OrchestrationCommand, { type: "thread.archive" | "thread.delete" }>;
  readonly threads: OrchestrationReadModel["threads"];
  readonly occurredAt: string;
  readonly decide: DecideOrchestrationCommandFn;
  readonly scheduledSideChatCleanup?: boolean | undefined;
}) {
  const stops = yield* decideCommandSequence({
    readModel,
    decide,
    commands: threads
      .filter(
        (thread) =>
          (thread.id !== command.threadId || scheduledSideChatCleanup === true) &&
          thread.session !== null &&
          thread.session.status !== "stopped",
      )
      .map((thread) => ({
        type: "thread.session.stop",
        commandId: command.commandId,
        threadId: thread.id,
        createdAt: occurredAt,
      })),
  });
  const archives = yield* Effect.forEach(threads, (thread) =>
    withEventBase({
      aggregateKind: "thread",
      aggregateId: thread.id,
      occurredAt,
      commandId: command.commandId,
    }).pipe(
      Effect.map((base) => ({
        ...base,
        type: "thread.archived" as const,
        payload: {
          threadId: thread.id,
          archivedAt: occurredAt,
          updatedAt: occurredAt,
          ...(thread.id === command.threadId
            ? {}
            : { archivedWithParentThreadId: command.threadId }),
          ...(scheduledSideChatCleanup === true ? { scheduledSideChatCleanup: true as const } : {}),
        },
      })),
    ),
  );
  return [...stops, ...archives];
});
