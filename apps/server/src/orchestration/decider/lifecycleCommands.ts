import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import {
  isOrchestratorProjectId,
  isQuickChatProjectId,
  isOrchestratorThreadId,
} from "@t3tools/shared/orchestratorIds";
import { recordPreviousThreadTitle } from "@t3tools/shared/threadTitleAliases";
import {
  AGENT_BUILDER_THREAD_ID,
  ORCHESTRATOR_THREAD_TITLE,
  VIBE_STEER_THREAD_TITLE,
  isVibeSteerThreadId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type ThreadId,
} from "@t3tools/contracts";
import type * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";

import { OrchestrationCommandInvariantError } from "../Errors.ts";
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
} from "../commandInvariants.ts";
import {
  activeSideChatsUnder,
  decideCommandSequence,
  type DecideOrchestrationCommandFn,
  type DecideOrchestrationCommandResult,
  hasOpenBlockingRequest,
  nowIso,
  planThreadArchives,
  threadHasQueuedTurnStart,
  withEventBase,
} from "./shared.ts";

export type LifecycleOrchestrationCommand = Extract<
  OrchestrationCommand,
  {
    type:
      | "project.create"
      | "project.meta.update"
      | "project.delete"
      | "thread.create"
      | "thread.fork"
      | "thread.delete"
      | "thread.archive"
      | "thread.unarchive"
      | "thread.settle"
      | "thread.unsettle"
      | "thread.snooze"
      | "thread.unsnooze"
      | "thread.meta.update"
      | "thread.runtime-mode.set"
      | "thread.interaction-mode.set";
  }
>;

export const decideLifecycleCommand = Effect.fn("decideLifecycleCommand")(function* ({
  command,
  readModel,
  deletingProject,
  decide,
}: {
  readonly command: LifecycleOrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  readonly deletingProject?: boolean | undefined;
  readonly decide: DecideOrchestrationCommandFn;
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
          decide,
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
      let resolvedSideChatParentThreadId: ThreadId | undefined;
      if (command.isSideChat === true) {
        if (command.sideChatParentThreadId === undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Side chats created with thread.create must specify sideChatParentThreadId.",
          });
        }
        const parent = yield* requireThreadNotDeleted({
          readModel,
          command,
          threadId: command.sideChatParentThreadId,
        });
        resolvedSideChatParentThreadId =
          parent.isSideChat === true && parent.sideChatParentThreadId !== null
            ? parent.sideChatParentThreadId
            : parent.id;
      }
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
          ...(command.isSideChat === true && resolvedSideChatParentThreadId !== undefined
            ? {
                isSideChat: true,
                sideChatParentThreadId: resolvedSideChatParentThreadId,
              }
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
        decide,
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
      if (command.scheduledSideChatCleanup !== undefined) {
        if (archiving.archivedAt !== null) return [];
        const cleanup = command.scheduledSideChatCleanup;
        const occurredAt = yield* nowIso;
        if (
          archiving.isSideChat !== true ||
          archiving.sideChatParentThreadId !== cleanup.expectedParentThreadId
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The side chat's parent ownership changed before scheduled cleanup.",
          });
        }
        if (archiving.pinnedAt != null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Pinned side chats are protected from scheduled cleanup.",
          });
        }
        if (
          archiving.session?.status === "starting" ||
          archiving.session?.status === "running" ||
          archiving.session?.status === "error" ||
          archiving.session?.activeTurnId != null ||
          archiving.session?.liveSharedTurn !== undefined
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The side chat session is active or in an error state.",
          });
        }
        if (
          hasOpenBlockingRequest(archiving) ||
          archiving.proposedPlans.some(
            (plan) => plan.implementedAt === null && plan.closedAt === null,
          )
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The side chat is awaiting user input, approval, or plan review.",
          });
        }
        if (archiving.pendingWork != null || threadHasQueuedTurnStart(archiving, occurredAt)) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The side chat has pending or queued work.",
          });
        }
        if (
          archiving.latestTurn === null ||
          archiving.latestTurn.state !== "completed" ||
          archiving.latestTurn.turnId !== cleanup.expectedCompletedTurnId ||
          archiving.latestTurn.completedAt !== cleanup.expectedCompletedAt ||
          archiving.updatedAt !== cleanup.expectedUpdatedAt
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The side chat's completion or state changed before scheduled cleanup.",
          });
        }
        const expectedCompletedAtMs = Date.parse(cleanup.expectedCompletedAt);
        if (!Number.isFinite(expectedCompletedAtMs)) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The side chat's completion timestamp is invalid.",
          });
        }
        const hasNewerUserMessage = archiving.messages.some(
          (message) =>
            message.role === "user" &&
            message.voiceTranscript !== true &&
            Date.parse(message.createdAt) > expectedCompletedAtMs,
        );
        if (hasNewerUserMessage) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The side chat received a new user message after its completed turn.",
          });
        }
        return yield* planThreadArchives({
          readModel,
          command,
          threads: [archiving],
          occurredAt,
          decide,
          scheduledSideChatCleanup: true,
        });
      }
      const sideChats =
        archiving.isSideChat === true ? [] : activeSideChatsUnder(readModel, archiving.id);
      const threads = archiving.archivedAt === null ? [...sideChats, archiving] : sideChats;
      if (threads.length === 0) return [];
      const occurredAt = yield* nowIso;
      return yield* planThreadArchives({ readModel, command, threads, occurredAt, decide });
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
      // The orchestrator and board steering chat keep their canonical titles.
      // A client's first message or automatic title generator must never retitle
      // them to something arbitrary; other metadata updates (model, etc.) still
      // apply, and resetting back to the canonical title is always allowed.
      const title =
        (isOrchestratorThreadId(command.threadId) && command.title !== ORCHESTRATOR_THREAD_TITLE) ||
        (isVibeSteerThreadId(command.threadId) && command.title !== VIBE_STEER_THREAD_TITLE)
          ? undefined
          : command.title;
      const previousTitles =
        title !== undefined
          ? recordPreviousThreadTitle({
              currentTitle: thread.title,
              nextTitle: title,
              previousTitles: thread.previousTitles,
            })
          : undefined;
      const pinnedAt =
        command.pinned === undefined
          ? undefined
          : command.pinned
            ? (thread.pinnedAt ?? occurredAt)
            : null;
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
          ...(title !== undefined ? { title } : {}),
          ...(previousTitles !== undefined && previousTitles.length > 0 ? { previousTitles } : {}),
          ...(command.isSideChat !== undefined ? { isSideChat: command.isSideChat } : {}),
          ...(pinnedAt !== undefined ? { pinnedAt } : {}),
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
  }
});
