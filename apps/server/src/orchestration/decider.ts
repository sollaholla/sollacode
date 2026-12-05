import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import {
  isOrchestratorProjectId,
  isQuickChatProjectId,
  isOrchestratorThreadId,
} from "@t3tools/shared/orchestratorIds";
import {
  MESSAGE_ERASED_ACTIVITY_KIND,
  messageErasedActivityId,
} from "@t3tools/shared/messageErase";
import { isHeldMessageId } from "@t3tools/shared/heldMessages";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import { waitingProposedPlan } from "@t3tools/shared/proposedPlans";
import { isResumePrompt } from "@t3tools/shared/resumePrompt";
import { recordPreviousThreadTitle } from "@t3tools/shared/threadTitleAliases";
import {
  AGENT_BUILDER_THREAD_ID,
  EventId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import {
  listThreadsByProjectId,
  requireActiveProjectWorkspaceRootAbsent,
  requireProject,
  requireProjectAbsent,
  requireThread,
  requireThreadArchived,
  requireThreadAbsent,
  requireThreadNotDeleted,
  requireThreadNotArchived,
} from "./commandInvariants.ts";
import { projectEvent } from "./projector.ts";
import { trimActivityToolRawOutputForStorage } from "./toolRawOutputTrim.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

// Session adoption takes seconds; a user message still unadopted after this
// window is a failed/stale start, not pending work. Mirrors the client's
// QUEUED_TURN_START_GRACE_MS in client-runtime threadSettled.ts.
const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;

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
  const detail = typeof payload?.detail === "string" ? payload.detail.toLowerCase() : null;
  if (detail === null) return false;
  return (
    detail.includes("stale pending approval request") ||
    detail.includes("unknown pending approval request") ||
    detail.includes("unknown pending codex approval request") ||
    detail.includes("unknown pending permission request") ||
    detail.includes("stale pending user-input request") ||
    detail.includes("unknown pending user-input request") ||
    detail.includes("unknown pending user input request") ||
    detail.includes("unknown pending codex user input request") ||
    // The session died before the answer arrived. The reactor now delivers
    // that answer as a plain user message and resolves the request, but the
    // failure activity alone must also read as settled or an old row keeps a
    // thread flagged "waiting for your input" forever (observed 2026-08-29:
    // an agent's sidebar badge stuck on a request whose re-ask had long been
    // answered).
    detail.includes("no active provider session is bound")
  );
}

// Scans the read model's activities, which the projector caps at the most
// recent 500. That bound is safe here: an OPEN approval/user-input request
// blocks its turn, so the thread cannot accumulate hundreds of later
// activities while one is outstanding — a request that has scrolled out of
// the window is one whose turn kept running, i.e. it was resolved or went
// stale. (The projection pipeline's pendingApprovalCount reads the same
// capped stream and stays consistent with this view.)
function hasOpenBlockingRequest(thread: {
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
function threadHasQueuedTurnStart(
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

function withEventBase(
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

type PlannedOrchestrationEvent = Omit<OrchestrationEvent, "sequence">;

type DecideOrchestrationCommandResult =
  | PlannedOrchestrationEvent
  | ReadonlyArray<PlannedOrchestrationEvent>;

function activeSideChatsUnder(readModel: OrchestrationReadModel, parentThreadId: ThreadId) {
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

const decideCommandSequence = Effect.fn("decideCommandSequence")(function* ({
  commands,
  readModel,
  deletingProject,
}: {
  readonly commands: ReadonlyArray<OrchestrationCommand>;
  readonly readModel: OrchestrationReadModel;
  readonly deletingProject?: boolean;
}): Effect.fn.Return<
  ReadonlyArray<PlannedOrchestrationEvent>,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  let nextReadModel = readModel;
  let nextSequence = readModel.snapshotSequence;
  const plannedEvents: PlannedOrchestrationEvent[] = [];

  for (const nextCommand of commands) {
    const decided = yield* decideOrchestrationCommand({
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

const planThreadArchives = Effect.fn("planThreadArchives")(function* ({
  readModel,
  command,
  threads,
  occurredAt,
}: {
  readonly readModel: OrchestrationReadModel;
  readonly command: Extract<OrchestrationCommand, { type: "thread.archive" | "thread.delete" }>;
  readonly threads: OrchestrationReadModel["threads"];
  readonly occurredAt: string;
}) {
  const stops = yield* decideCommandSequence({
    readModel,
    commands: threads
      .filter(
        (thread) =>
          thread.id !== command.threadId &&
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
        },
      })),
    ),
  );
  return [...stops, ...archives];
});

export const decideOrchestrationCommand = Effect.fn("decideOrchestrationCommand")(function* ({
  command,
  readModel,
  deletingProject,
}: {
  readonly command: OrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  readonly deletingProject?: boolean | undefined;
}): Effect.fn.Return<
  DecideOrchestrationCommandResult,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  switch (command.type) {
    case "project.create": {
      yield* requireProjectAbsent({
        readModel,
        command,
        projectId: command.projectId,
      });
      yield* requireActiveProjectWorkspaceRootAbsent({
        readModel,
        command,
        workspaceRoot: command.workspaceRoot,
        exceptProjectId: command.projectId,
      });

      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "project.created",
        payload: {
          projectId: command.projectId,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          defaultModelSelection: command.defaultModelSelection ?? null,
          scripts: [],
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "project.meta.update": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (command.workspaceRoot !== undefined) {
        yield* requireActiveProjectWorkspaceRootAbsent({
          readModel,
          command,
          workspaceRoot: command.workspaceRoot,
          exceptProjectId: command.projectId,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.workspaceRoot !== undefined ? { workspaceRoot: command.workspaceRoot } : {}),
          ...(command.defaultModelSelection !== undefined
            ? { defaultModelSelection: command.defaultModelSelection }
            : {}),
          ...(command.scripts !== undefined ? { scripts: command.scripts } : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "project.delete": {
      // The orchestrator owns a dedicated project so that no ordinary project
      // deletion can cascade into it (a forced delete synthesizes a
      // `thread.delete` for every active thread it owns). Refusing here keeps
      // that cascade from ever being constructed.
      if (isOrchestratorProjectId(command.projectId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The orchestrator project cannot be deleted.",
        });
      }
      if (isQuickChatProjectId(command.projectId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The quick chat workspace cannot be deleted.",
        });
      }
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const activeThreads = listThreadsByProjectId(readModel, command.projectId).filter(
        (thread) => thread.deletedAt === null,
      );
      if (activeThreads.length > 0 && command.force !== true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not empty and cannot be deleted without force=true.`,
        });
      }
      if (activeThreads.length > 0) {
        return yield* decideCommandSequence({
          readModel,
          deletingProject: true,
          commands: [
            ...activeThreads.map(
              (thread): Extract<OrchestrationCommand, { type: "thread.delete" }> => ({
                type: "thread.delete",
                commandId: command.commandId,
                threadId: thread.id,
              }),
            ),
            {
              type: "project.delete",
              commandId: command.commandId,
              projectId: command.projectId,
            },
          ],
        });
      }

      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.deleted" as const,
        payload: {
          projectId: command.projectId,
          deletedAt: occurredAt,
        },
      };
    }

    case "thread.create": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.created",
        payload: {
          threadId: command.threadId,
          projectId: command.projectId,
          title: command.title,
          ...(command.createdByThreadId !== undefined
            ? { createdByThreadId: command.createdByThreadId }
            : {}),
          ...(command.browserProfileThreadId !== undefined
            ? { browserProfileThreadId: command.browserProfileThreadId }
            : {}),
          modelSelection: command.modelSelection,
          runtimeMode: command.runtimeMode,
          interactionMode: command.interactionMode,
          branch: command.branch,
          worktreePath: command.worktreePath,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.fork": {
      const sourceThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.sourceThreadId,
      });
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.threadId,
      });
      let sideChatParentThreadId: ThreadId | undefined;
      if (command.isSideChat === true) {
        // Side chats always hang off the owning root chat. Forking from a
        // side chat must hoist to that side chat's parent — otherwise the new
        // thread is invisible to the root panel's child filter and the spawn
        // silently never surfaces in the UI.
        const owningParentThreadId =
          sourceThread.isSideChat === true
            ? (sourceThread.sideChatParentThreadId ?? sourceThread.id)
            : sourceThread.id;
        sideChatParentThreadId = command.sideChatParentThreadId ?? owningParentThreadId;
        if (sideChatParentThreadId !== owningParentThreadId) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Side chat parent '${sideChatParentThreadId}' is not the source chat's owning parent.`,
          });
        }
        if (sideChatParentThreadId !== sourceThread.id) {
          yield* requireThreadNotArchived({
            readModel,
            command,
            threadId: sideChatParentThreadId,
          });
        }
      } else if (command.sideChatParentThreadId !== undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A non-side-chat fork cannot declare a side-chat parent.",
        });
      }
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.forked",
        payload: {
          threadId: command.threadId,
          sourceThreadId: command.sourceThreadId,
          projectId: sourceThread.projectId,
          title: command.title ?? `${sourceThread.title} (fork)`,
          ...(command.createdByThreadId !== undefined
            ? { createdByThreadId: command.createdByThreadId }
            : {}),
          ...(command.browserProfileThreadId !== undefined
            ? { browserProfileThreadId: command.browserProfileThreadId }
            : {}),
          isSideChat: command.isSideChat ?? false,
          ...(sideChatParentThreadId !== undefined ? { sideChatParentThreadId } : {}),
          modelSelection: command.modelSelection ?? sourceThread.modelSelection,
          runtimeMode: command.runtimeMode ?? sourceThread.runtimeMode,
          interactionMode: command.interactionMode ?? sourceThread.interactionMode,
          branch: sourceThread.branch,
          worktreePath: sourceThread.worktreePath,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.delete": {
      // The orchestrator thread is permanent. This guard is not merely a UX
      // nicety: `requireThreadAbsent` consults a read model that retains
      // soft-deleted rows, so a single successful delete would burn the
      // reserved id forever — the seed could never recreate it.
      if (isOrchestratorThreadId(command.threadId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The orchestrator thread cannot be deleted.",
        });
      }
      // Same burn hazard for the singleton Agent Builder chat (exact id only —
      // legacy per-prompt builder threads stay deletable).
      if (command.threadId === AGENT_BUILDER_THREAD_ID) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The Agent Builder thread cannot be deleted.",
        });
      }
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        ((command.archivedBefore !== undefined || command.archiveSnapshotSequence !== undefined) &&
          thread.archivedAt === null) ||
        (command.archivedBefore !== undefined &&
          thread.archivedAt !== null &&
          Date.parse(thread.archivedAt) > Date.parse(command.archivedBefore))
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The thread is no longer eligible for archive retention cleanup.",
        });
      }
      const occurredAt = yield* nowIso;
      const deletion = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.deleted" as const,
        payload: {
          threadId: command.threadId,
          deletedAt: occurredAt,
        },
      };
      // A project deletion already deletes every chat it owns. A single chat
      // deletion keeps its side-chat history in Archive.
      if (deletingProject) return deletion;
      const sideChats = activeSideChatsUnder(readModel, thread.id);
      if (sideChats.length === 0) return deletion;
      const archives = yield* planThreadArchives({
        readModel,
        command,
        threads: sideChats,
        occurredAt,
      });
      return [...archives, deletion];
    }

    case "thread.archive": {
      // Archiving emits `thread-removed` on the shell stream exactly like a
      // delete does, so an archived orchestrator would vanish from every
      // client. Same reasoning as `thread.delete` above.
      if (isOrchestratorThreadId(command.threadId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The orchestrator thread cannot be archived.",
        });
      }
      if (command.threadId === AGENT_BUILDER_THREAD_ID) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The Agent Builder thread cannot be archived.",
        });
      }
      const archiving = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const sideChats =
        archiving.isSideChat === true ? [] : activeSideChatsUnder(readModel, archiving.id);
      const threads = archiving.archivedAt === null ? [...sideChats, archiving] : sideChats;
      if (threads.length === 0) return [];
      const occurredAt = yield* nowIso;
      return yield* planThreadArchives({ readModel, command, threads, occurredAt });
    }

    case "thread.unarchive": {
      const thread = yield* requireThreadArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const parent =
        thread.isSideChat === true && thread.sideChatParentThreadId != null
          ? readModel.threads.find((candidate) => candidate.id === thread.sideChatParentThreadId)
          : undefined;
      if (parent && parent.deletedAt === null && parent.archivedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Unarchive the parent chat before restoring its side chat.",
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unarchived",
        payload: {
          threadId: command.threadId,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.settle": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        isOrchestratorThreadId(thread.id) ||
        isAgentBuilderThreadId(thread.id) ||
        isAgentsProjectId(thread.projectId)
      ) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} is a persistent control chat and cannot be settled`,
          }),
        );
      }
      if (thread.isSideChat === true) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} is a side chat and cannot be settled until it is promoted`,
          }),
        );
      }
      // Server-side twin of the client's canSettle session check: a stale
      // or raced client must not settle a thread whose session is coming
      // alive or working.
      if (thread.session?.status === "starting" || thread.session?.status === "running") {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} has an active session and cannot be settled`,
          }),
        );
      }
      // Pending approval / user-input requests are blocked-on-you work: a
      // raced or stale client must not park them behind a settled override
      // that would surface only after the request resolves.
      if (hasOpenBlockingRequest(thread)) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} has a pending approval or user-input request and cannot be settled`,
          }),
        );
      }
      const occurredAt = yield* nowIso;
      // Settling inside the adoption window would hide just-requested work.
      if (threadHasQueuedTurnStart(thread, occurredAt)) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} has a queued turn start and cannot be settled`,
          }),
        );
      }
      // Settling an already-settled thread re-emits with the original
      // settledAt: the engine rejects zero-event commands, and bulk-settle /
      // double-click must stay silent no-ops rather than surface errors.
      const alreadySettled = thread.settledOverride === "settled" && thread.settledAt !== null;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.settled",
        payload: {
          threadId: command.threadId,
          settledAt: alreadySettled ? thread.settledAt : occurredAt,
          // A re-emission is a projected no-op: keep the existing updatedAt
          // so duplicate settles neither rewind nor churn ordering. A fresh
          // settle stamps the command time.
          updatedAt: alreadySettled ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.unsettle": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Idempotent by re-emission (see thread.settle): reducing the event a
      // second time lands on the same override state. A re-emission keeps
      // the existing updatedAt so duplicates do not churn ordering.
      const alreadyPinnedActive = thread.settledOverride === "active";
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unsettled",
        payload: {
          threadId: command.threadId,
          reason: command.reason,
          updatedAt: alreadyPinnedActive ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.snooze": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      // A wake time in the past would create a thread that is snoozed and
      // woken at once — the row would never leave the inbox but still carry
      // snooze state. Reject instead of silently normalizing. The negated
      // comparison also catches unparseable wake times (IsoDateTime is
      // structurally just a string): NaN fails every comparison, and an
      // unparseable snoozedUntil must never persist.
      if (!(Date.parse(command.snoozedUntil) > Date.parse(occurredAt))) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} snooze wake time ${command.snoozedUntil} is not in the future`,
          }),
        );
      }
      // Blocked-on-you work must not be snoozed away: a pending approval or
      // user-input request is the agent waiting on the user, and hiding it
      // defeats the request. (A running session IS snoozable — snooze only
      // affects visibility, never the agent.)
      if (hasOpenBlockingRequest(thread)) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} has a pending approval or user-input request and cannot be snoozed`,
          }),
        );
      }
      // A queued turn start — a user message no turn has adopted yet — is
      // invisible pending work: no session, no pending flags. Snoozing in
      // that window would hide a just-requested turn exactly the way settle
      // would.
      if (threadHasQueuedTurnStart(thread, occurredAt)) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} has a queued turn start and cannot be snoozed`,
          }),
        );
      }
      // Re-snoozing an already-snoozed thread to the SAME wake time is a
      // duplicate (double-click, raced clients): re-emit with the original
      // timestamps so the projection is a no-op. A different wake time is a
      // real change and stamps fresh.
      const existingSnoozedAt =
        thread.snoozedUntil === command.snoozedUntil && thread.snoozedAt != null
          ? thread.snoozedAt
          : null;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.snoozed",
        payload: {
          threadId: command.threadId,
          snoozedUntil: command.snoozedUntil,
          snoozedAt: existingSnoozedAt ?? occurredAt,
          updatedAt: existingSnoozedAt !== null ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.unsnooze": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Idempotent by re-emission (see thread.settle): waking a thread that
      // is not snoozed lands on the same null state without churning
      // updatedAt.
      const alreadyAwake = thread.snoozedUntil == null;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unsnoozed",
        payload: {
          threadId: command.threadId,
          reason: command.reason,
          updatedAt: alreadyAwake ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.meta.update": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (command.isSideChat === false && isAgentsProjectId(thread.projectId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Side chats belonging to agents cannot be promoted to standalone threads.",
        });
      }
      const promotesSideChat = thread.isSideChat === true && command.isSideChat === false;
      const restoresDeletedSideChat = thread.deletedAt !== null && promotesSideChat;
      if (thread.deletedAt !== null && !restoresDeletedSideChat) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is already deleted and cannot handle command '${command.type}'.`,
        });
      }
      const branch =
        command.branch !== undefined &&
        command.expectedBranch !== undefined &&
        thread.branch !== command.expectedBranch
          ? thread.branch
          : command.branch;
      const occurredAt = yield* nowIso;
      const previousTitles =
        command.title !== undefined
          ? recordPreviousThreadTitle({
              currentTitle: thread.title,
              nextTitle: command.title,
              previousTitles: thread.previousTitles,
            })
          : undefined;
      const metaUpdatedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(previousTitles !== undefined && previousTitles.length > 0 ? { previousTitles } : {}),
          ...(command.isSideChat !== undefined ? { isSideChat: command.isSideChat } : {}),
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(branch !== undefined ? { branch } : {}),
          ...(command.worktreePath !== undefined ? { worktreePath: command.worktreePath } : {}),
          updatedAt: occurredAt,
        },
      };
      if (!promotesSideChat) {
        return metaUpdatedEvent;
      }
      // Promoting a side chat is an explicit user action to pull it into the
      // Active thread list. Side chats are exempt from settlement while nested,
      // so pin settledOverride to "active" (and wake any stale snooze) rather
      // than letting an older last-turn timestamp auto-settle it immediately.
      const promotionEvents: Array<Omit<OrchestrationEvent, "sequence">> = [metaUpdatedEvent];
      if (thread.settledOverride !== "active") {
        promotionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          })),
          type: "thread.unsettled",
          payload: {
            threadId: command.threadId,
            reason: "user",
            updatedAt: occurredAt,
          },
        });
      }
      if (thread.snoozedUntil != null) {
        promotionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          })),
          type: "thread.unsnoozed",
          payload: {
            threadId: command.threadId,
            reason: "user",
            updatedAt: occurredAt,
          },
        });
      }
      return promotionEvents;
    }

    case "thread.runtime-mode.set": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.runtime-mode-set",
        payload: {
          threadId: command.threadId,
          runtimeMode: command.runtimeMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.interaction-mode.set": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.interaction-mode-set",
        payload: {
          threadId: command.threadId,
          interactionMode: command.interactionMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.queued-message.remove": {
      yield* requireThreadNotDeleted({
        command,
        readModel,
        threadId: command.threadId,
      });
      if (!isHeldMessageId(command.messageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Only a queued message can be removed from the queue.",
        });
      }
      // The engine checks this message's durable delivery state in the
      // transaction. The command read model can omit messages from before startup.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: {
            id: EventId.make(`queue-remove:${command.commandId}`),
            kind: "queue.message-removed",
            tone: "info",
            summary: "Queued message removed",
            payload: { messageId: command.messageId },
            turnId: null,
            createdAt: command.createdAt,
          },
        },
      };
    }

    case "thread.message.erase": {
      const thread = yield* requireThreadNotDeleted({
        command,
        readModel,
        threadId: command.threadId,
      });
      // Always stop any live turn or queued/retrying send before erasing so the
      // user never has to click Stop first, and so a pending obligation created
      // after server boot (which `readModel.pendingWork` does not track) cannot
      // race the transcript scrub. Only attach `turnId` when a turn is actually
      // running so an already-completed turn keeps its status.
      const activeTurnId =
        thread.session?.status === "running" && thread.session.activeTurnId !== null
          ? thread.session.activeTurnId
          : undefined;
      // No "does the message exist?" check: the command read model boots with
      // empty message lists (see the queued-message remove above). The reactor
      // re-reads durable state and does nothing for a message that is gone.
      return [
        {
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.turn-interrupt-requested",
          payload: {
            threadId: command.threadId,
            ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
            createdAt: command.createdAt,
          },
        },
        {
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.activity-appended",
          payload: {
            threadId: command.threadId,
            activity: {
              id: EventId.make(messageErasedActivityId(command.messageId)),
              kind: MESSAGE_ERASED_ACTIVITY_KIND,
              tone: "info",
              summary: "Message deleted",
              payload: { messageId: command.messageId },
              turnId: null,
              createdAt: command.createdAt,
            },
          },
        },
      ];
    }

    case "thread.queued-message.send-now": {
      yield* requireThreadNotDeleted({
        command,
        readModel,
        threadId: command.threadId,
      });
      // Any message id: besides a queued message, this is "Send again" for a
      // delivery that failed for good, and those have ordinary ids. The
      // reactor revives only a queued message or a cancelled delivery.
      //
      // No "is it still queued?" check, for the same reason the remove case
      // above skips one: the command read model boots with empty message
      // lists, so any message from before the last restart reads as absent and
      // the command would fail as an invariant violation — and a long-parked
      // queued message is exactly what someone reaches for this button to
      // rescue. The reactor re-reads durable state and no-ops if there is
      // nothing left to send.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.queued-message-send-now-requested",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.turn.start": {
      const storageCleanup = isProjectStorageCleanupMessageId(command.message.messageId);
      const requireTarget = storageCleanup ? requireThreadNotArchived : requireThreadNotDeleted;
      const targetThread = yield* requireTarget({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        storageCleanup &&
        (targetThread.settledOverride === "settled" ||
          (targetThread.snoozedUntil && targetThread.snoozedUntil > command.createdAt) ||
          waitingProposedPlan(targetThread.proposedPlans) !== null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This chat is paused or waiting on a plan decision.",
        });
      }
      // A start meant only for work in progress (moving a working chat to
      // another model) is refused once that turn is over. The client decided
      // from a snapshot; by the time the command lands the chat may have
      // stopped, and starting it then would resume a stopped chat. Refusing,
      // rather than quietly recording nothing, lets the client report that the
      // chat was changed but not moved.
      if (
        command.expectedActiveTurnId !== undefined &&
        (targetThread.session?.status !== "running" ||
          targetThread.session.activeTurnId !== command.expectedActiveTurnId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This chat is no longer working on the turn this was meant for.",
        });
      }
      const expectedResume = command.expectedResumeSource;
      if (
        expectedResume !== undefined &&
        (targetThread.latestTurn?.turnId !== expectedResume.turnId ||
          targetThread.session?.updatedAt !== expectedResume.sessionUpdatedAt ||
          (targetThread.messages.findLast((message) => message.role === "user")?.id ?? null) !==
            expectedResume.latestUserMessageId ||
          targetThread.settledOverride === "settled")
      )
        return [];
      const sourceProposedPlan = command.sourceProposedPlan;
      const sourceThread = sourceProposedPlan
        ? yield* requireThreadNotDeleted({
            readModel,
            command,
            threadId: sourceProposedPlan.threadId,
          })
        : null;
      const sourcePlan =
        sourceProposedPlan && sourceThread
          ? sourceThread.proposedPlans.find((entry) => entry.id === sourceProposedPlan.planId)
          : null;
      if (sourceProposedPlan && !sourcePlan) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan.planId}' does not exist on thread '${sourceProposedPlan.threadId}'.`,
        });
      }
      if (sourceThread && sourceThread.projectId !== targetThread.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan?.planId}' belongs to thread '${sourceThread.id}' in a different project.`,
        });
      }
      // A person who answers a waiting plan with a Build or Agent message has
      // approved it: "go ahead", or switching modes and continuing, is how most
      // plans get built (both cases in the 2026-10-10 report), and switching
      // back to Build is the documented way to apply a plan. It is recorded at
      // once and the turn carries the plan, so every client shows it as the
      // work in progress and it never comes back as the plan to approve.
      // Implementing a different plan instead closes the waiting one. Plan mode
      // keeps refining. Only the person decides, typing or through the
      // orchestrator that relays them: housekeeping (agent-loop), resumes
      // ("pick up where you left off" is not an answer), delegated runs, and
      // another agent's question never settle a plan.
      // Rule: @t3tools/shared/proposedPlans.
      const sentByPerson =
        command.message.inputOrigin !== "agent-loop" &&
        expectedResume === undefined &&
        // Moving a working chat to another model is not an answer to its plan.
        command.expectedActiveTurnId === undefined &&
        !isResumePrompt(command.message.text) &&
        command.message.delegationId === undefined &&
        (command.message.senderThreadId === undefined ||
          isOrchestratorThreadId(command.message.senderThreadId));
      const waitingPlan =
        targetThread.interactionMode !== "plan" && sentByPerson
          ? waitingProposedPlan(targetThread.proposedPlans)
          : null;
      const implementsWaitingPlanImplicitly =
        waitingPlan !== null && sourceProposedPlan === undefined;
      const implementsAnotherPlan =
        waitingPlan !== null &&
        sourceProposedPlan !== undefined &&
        !(
          sourceProposedPlan.threadId === targetThread.id &&
          sourceProposedPlan.planId === waitingPlan.id
        );
      const turnSourceProposedPlan =
        sourceProposedPlan ??
        (implementsWaitingPlanImplicitly && waitingPlan !== null
          ? { threadId: targetThread.id, planId: waitingPlan.id }
          : undefined);
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          ...(command.message.senderThreadId !== undefined
            ? { senderThreadId: command.message.senderThreadId }
            : {}),
          ...(command.message.senderThreadTitle !== undefined
            ? { senderThreadTitle: command.message.senderThreadTitle }
            : {}),
          ...(command.message.inputOrigin !== undefined
            ? { inputOrigin: command.message.inputOrigin }
            : {}),
          ...(command.message.delegationId !== undefined
            ? { delegationId: command.message.delegationId }
            : {}),
          attachments: command.message.attachments,
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const turnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        causationEventId: userMessageEvent.eventId,
        type: "thread.turn-start-requested",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(command.titleSeed !== undefined ? { titleSeed: command.titleSeed } : {}),
          runtimeMode: targetThread.runtimeMode,
          interactionMode: targetThread.interactionMode,
          ...(turnSourceProposedPlan !== undefined
            ? { sourceProposedPlan: turnSourceProposedPlan }
            : {}),
          createdAt: command.createdAt,
        },
      };
      // Real activity resets ANY override: it wakes an explicitly settled
      // thread, and it clears a keep-active pin back to neutral so the
      // thread can auto-settle again after this burst of work goes stale.
      // A snooze clears the same way — sending a message to a snoozed
      // thread is the user re-engaging, so the return ticket is spent.
      const lifecycleResetEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      if (!storageCleanup && targetThread.settledOverride !== null) {
        lifecycleResetEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.unsettled",
          payload: {
            threadId: command.threadId,
            reason: "activity",
            updatedAt: command.createdAt,
          },
        });
      }
      if (!storageCleanup && targetThread.snoozedUntil != null) {
        lifecycleResetEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.unsnoozed",
          payload: {
            threadId: command.threadId,
            reason: "activity",
            updatedAt: command.createdAt,
          },
        });
      }
      const planDecisionEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      if (waitingPlan !== null && (implementsWaitingPlanImplicitly || implementsAnotherPlan)) {
        planDecisionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          causationEventId: turnStartRequestedEvent.eventId,
          type: "thread.proposed-plan-upserted",
          payload: {
            threadId: command.threadId,
            proposedPlan: implementsWaitingPlanImplicitly
              ? {
                  ...waitingPlan,
                  implementedAt: command.createdAt,
                  implementationThreadId: targetThread.id,
                  updatedAt: command.createdAt,
                }
              : { ...waitingPlan, closedAt: command.createdAt, updatedAt: command.createdAt },
          },
        });
      }
      return [
        ...lifecycleResetEvents,
        userMessageEvent,
        turnStartRequestedEvent,
        ...planDecisionEvents,
      ];
    }

    case "thread.turn.interrupt": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.turn-interrupt-requested",
        payload: {
          threadId: command.threadId,
          ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.queued-turn.promote": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.queued-turn-promote-requested",
        payload: {
          threadId: command.threadId,
          ...(command.messageIds !== undefined ? { messageIds: command.messageIds } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.task.stop": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Deliberately no check that the task is still known to the read model:
      // the task list is folded from an append-only activity stream on the
      // client, and refusing a stop for a task we cannot see would turn a
      // harmless no-op into a failed command exactly when the user is trying
      // to kill something that has gone off the rails.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            taskId: command.taskId,
          },
        })),
        type: "thread.task-stop-requested",
        payload: {
          threadId: command.threadId,
          taskId: command.taskId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.approval.respond": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        })),
        type: "thread.approval-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          decision: command.decision,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.user-input.respond": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        })),
        type: "thread.user-input-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          answers: command.answers,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.checkpoint.revert": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.checkpoint-revert-requested",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.stop": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.session-stop-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.plan.refresh": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.plan-refresh-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.proposed-plan.close":
    case "thread.proposed-plan.reopen": {
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const plan = thread.proposedPlans.find((candidate) => candidate.id === command.planId);
      if (plan === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Plan '${command.planId}' does not exist on thread '${command.threadId}'.`,
        });
      }
      // An implemented plan is history either way: its work already started.
      if (plan.implementedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Plan '${command.planId}' was already implemented.`,
        });
      }
      const closing = command.type === "thread.proposed-plan.close";
      // Repeating either is harmless: a second tap must not fail or append.
      if ((plan.closedAt !== null) === closing) return [];
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: {
            ...plan,
            closedAt: closing ? command.createdAt : null,
            updatedAt: command.createdAt,
          },
        },
      };
    }

    case "thread.voice-transcript.record": {
      // Only the orchestrator thread has a voice conversation to mirror, and
      // keeping the surface this narrow means no other thread can ever grow
      // provider-less messages through this command.
      if (!isOrchestratorThreadId(command.threadId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Voice transcripts can only be recorded on the orchestrator thread, not '${command.threadId}'.`,
        });
      }
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Plain message-sent events with no turn: the spoken reply already
      // happened, so nothing here may start provider work. Turn-sensitive
      // consumers all guard on a non-null turnId.
      return yield* Effect.forEach(command.entries, (entry) =>
        Effect.map(
          withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          (eventBase): Omit<OrchestrationEvent, "sequence"> => ({
            ...eventBase,
            type: "thread.message-sent",
            payload: {
              threadId: command.threadId,
              messageId: entry.messageId,
              role: entry.role,
              text: entry.text,
              // The user rows carry the same origin dictation uses, so the
              // existing "Transcribed" badge renders without new UI.
              ...(entry.role === "user" ? { inputOrigin: "transcription" as const } : {}),
              voiceTranscript: true,
              turnId: null,
              streaming: false,
              createdAt: command.createdAt,
              updatedAt: command.createdAt,
            },
          }),
        ),
      );
    }

    case "thread.session.set": {
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.expectedSession !== undefined &&
        (thread.session?.updatedAt !== command.expectedSession.updatedAt ||
          thread.session.activeTurnId !== command.expectedSession.activeTurnId)
      ) {
        return [];
      }
      if (
        command.atomicFollowupTurn !== undefined &&
        (command.session.status !== "ready" || command.session.activeTurnId !== null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "An atomic follow-up turn requires a ready session with no active turn.",
        });
      }
      const sessionSetEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        })),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          session: command.session,
        },
      };
      // Only a session coming alive is activity worth waking a settled thread
      // for — status writes like ready/stopped/error arrive after the fact and
      // must not fight a user's explicit settle. Snooze is deliberately NOT
      // cleared here: snooze never pauses the agent, so its session starting
      // or erroring is not the user re-engaging. Blocked/failed work still
      // surfaces immediately — effectiveSnoozed refuses to classify a thread
      // with a raised hand (approval / input / failure / fresh completion)
      // as snoozed, without spending the return ticket.
      const isSessionActivity =
        command.session.status === "starting" || command.session.status === "running";
      // The provider completion is observed before this command is decided.
      // Stop or a newer turn may win in that gap. Keep the lifecycle settlement,
      // but only enqueue housekeeping while its successful source turn is still
      // current; a late cleanup prompt must never resurrect interrupted work.
      const atomicFollowupIsCurrent =
        command.atomicFollowupTurn !== undefined &&
        thread.latestTurn?.turnId === command.atomicFollowupTurn.sourceTurnId &&
        (thread.latestTurn.state === "running" || thread.latestTurn.state === "completed");
      const followupEvents = atomicFollowupIsCurrent
        ? yield* decideOrchestrationCommand({
            readModel,
            command: {
              type: "thread.turn.start",
              commandId: command.commandId,
              threadId: command.threadId,
              message: command.atomicFollowupTurn.message,
              ...(command.atomicFollowupTurn.modelSelection === undefined
                ? {}
                : { modelSelection: command.atomicFollowupTurn.modelSelection }),
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              createdAt: command.createdAt,
            },
          }).pipe(Effect.map((events) => (Array.isArray(events) ? events : [events])))
        : [];
      // Real activity resets ANY override (settled wakes, active unpins).
      if (thread.settledOverride === null || !isSessionActivity) {
        return followupEvents.length === 0 ? sessionSetEvent : [sessionSetEvent, ...followupEvents];
      }
      const unsettledEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.unsettled",
        payload: {
          threadId: command.threadId,
          reason: "activity",
          updatedAt: command.createdAt,
        },
      };
      return [unsettledEvent, sessionSetEvent, ...followupEvents];
    }

    case "thread.message.assistant.delta": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.delta,
          ...(command.textMode === "replace" ? { textMode: "replace" as const } : {}),
          turnId: command.turnId ?? null,
          streaming: true,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.complete": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: "",
          turnId: command.turnId ?? null,
          streaming: false,
          ...(command.historicalReplay ? { historicalReplay: true as const } : {}),
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.reply.post": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      // No turn: a reply can land mid-turn or after one, and turn-sensitive
      // consumers (Agent mode, turn completion, Spark summaries) all guard on a
      // non-null turnId, so none of them reads it as a turn's final reply.
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.text,
          replyTo: command.replyTo,
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.proposed-plan.upsert": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: command.proposedPlan,
        },
      };
    }

    case "thread.turn.diff.complete": {
      yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.turn-diff-completed",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          checkpointTurnCount: command.checkpointTurnCount,
          checkpointRef: command.checkpointRef,
          status: command.status,
          files: command.files,
          assistantMessageId: command.assistantMessageId ?? null,
          completedAt: command.completedAt,
        },
      };
    }

    case "thread.revert.complete": {
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const revertedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.reverted",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
        },
      };
      // The turns after `turnCount` are gone, and so is any answer they gave
      // a plan: a plan they implemented here or closed is waiting again, so
      // the person decides it afresh instead of it reading as built. A plan
      // implemented in another thread was built there and stays that way.
      const retainedCheckpoints = thread.checkpoints.filter(
        (checkpoint) => checkpoint.checkpointTurnCount <= command.turnCount,
      );
      const retainedTurnIds = new Set<string>(
        retainedCheckpoints.map((checkpoint) => checkpoint.turnId),
      );
      const keptUntil = retainedCheckpoints.reduce(
        (latest, checkpoint) => (checkpoint.completedAt > latest ? checkpoint.completedAt : latest),
        "",
      );
      const reopenedPlans = thread.proposedPlans.flatMap((plan) => {
        if (plan.turnId !== null && !retainedTurnIds.has(plan.turnId)) return [];
        const undoImplemented =
          plan.implementedAt !== null &&
          plan.implementedAt > keptUntil &&
          plan.implementationThreadId === thread.id;
        const undoClosed = plan.closedAt !== null && plan.closedAt > keptUntil;
        if (!undoImplemented && !undoClosed) return [];
        return [
          {
            ...plan,
            ...(undoImplemented ? { implementedAt: null, implementationThreadId: null } : {}),
            ...(undoClosed ? { closedAt: null } : {}),
            updatedAt: command.createdAt,
          },
        ];
      });
      if (reopenedPlans.length === 0) return revertedEvent;
      const reopenEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      for (const proposedPlan of reopenedPlans) {
        reopenEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          causationEventId: revertedEvent.eventId,
          type: "thread.proposed-plan-upserted",
          payload: { threadId: command.threadId, proposedPlan },
        });
      }
      return [revertedEvent, ...reopenEvents];
    }

    case "thread.activity.append": {
      const thread = yield* requireThreadNotDeleted({
        readModel,
        command,
        threadId: command.threadId,
      });
      const requestId =
        typeof command.activity.payload === "object" &&
        command.activity.payload !== null &&
        "requestId" in command.activity.payload &&
        typeof (command.activity.payload as { requestId?: unknown }).requestId === "string"
          ? ((command.activity.payload as { requestId: string })
              .requestId as OrchestrationEvent["metadata"]["requestId"])
          : undefined;
      const activityAppendedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          ...(requestId !== undefined ? { metadata: { requestId } } : {}),
        })),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          // Cap oversized tool rawOutput before the payload is persisted —
          // every byte stored here lands in BOTH the event store and the
          // activity projection, forever.
          activity: trimActivityToolRawOutputForStorage(command.activity),
          ...(command.historicalReplay ? { historicalReplay: true as const } : {}),
        },
      };
      // An approval or user-input request is blocked-on-you work — it must
      // never stay hidden inside a settled slim row.
      const wakesSettledThread =
        command.activity.kind === "approval.requested" ||
        command.activity.kind === "user-input.requested";
      // Real activity resets ANY override (settled wakes, active unpins).
      if (thread.settledOverride === null || !wakesSettledThread) {
        return activityAppendedEvent;
      }
      const unsettledEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.unsettled",
        payload: {
          threadId: command.threadId,
          reason: "activity",
          updatedAt: command.createdAt,
        },
      };
      return [unsettledEvent, activityAppendedEvent];
    }

    default: {
      command satisfies never;
      const fallback = command as never as { type: string };
      return yield* new OrchestrationCommandInvariantError({
        commandType: fallback.type,
        detail: `Unknown command type: ${fallback.type}`,
      });
    }
  }
});
