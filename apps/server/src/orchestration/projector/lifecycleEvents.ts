import type { OrchestrationEvent, OrchestrationReadModel, ThreadId } from "@t3tools/contracts";
import { EventId, MessageId, OrchestrationThread, TurnId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { recordPreviousThreadTitle } from "@t3tools/shared/threadTitleAliases";

import { toSafeThreadAttachmentSegment } from "../../attachmentStore.ts";
import { type OrchestrationProjectorDecodeError } from "../Errors.ts";
import {
  ProjectCreatedPayload,
  ProjectDeletedPayload,
  ProjectMetaUpdatedPayload,
  ThreadArchivedPayload,
  ThreadCreatedPayload,
  ThreadDeletedPayload,
  ThreadForkedPayload,
  ThreadInteractionModeSetPayload,
  ThreadMetaUpdatedPayload,
  ThreadRuntimeModeSetPayload,
  ThreadSettledPayload,
  ThreadSnoozedPayload,
  ThreadUnarchivedPayload,
  ThreadUnsettledPayload,
  ThreadUnsnoozedPayload,
} from "../Schemas.ts";
import { decodeForEvent, updateThread } from "./shared.ts";

export type LifecycleOrchestrationEvent = Extract<
  OrchestrationEvent,
  {
    readonly type:
      | "project.created"
      | "project.meta-updated"
      | "project.deleted"
      | "thread.created"
      | "thread.forked"
      | "thread.deleted"
      | "thread.archived"
      | "thread.unarchived"
      | "thread.settled"
      | "thread.unsettled"
      | "thread.snoozed"
      | "thread.unsnoozed"
      | "thread.meta-updated"
      | "thread.runtime-mode-set"
      | "thread.interaction-mode-set";
  }
>;

const forkedMessageId = (threadId: ThreadId, messageId: string) =>
  MessageId.make(`${threadId}:fork:${messageId}`);
const forkedTurnId = (threadId: ThreadId, turnId: string) =>
  TurnId.make(`${threadId}:fork:${turnId}`);
const forkedActivityId = (threadId: ThreadId, activityId: string) =>
  EventId.make(`${threadId}:fork:${activityId}`);
const forkedProposedPlanId = (threadId: ThreadId, planId: string) => `${threadId}:fork:${planId}`;

function forkedAttachmentId(threadId: ThreadId, attachmentId: string): string {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  const uuidSuffix = attachmentId.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
  )?.[1];
  return threadSegment && uuidSuffix ? `${threadSegment}-${uuidSuffix}` : attachmentId;
}

export function projectLifecycleEvent(
  nextBase: OrchestrationReadModel,
  event: LifecycleOrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  switch (event.type) {
    case "project.created":
      return decodeForEvent(ProjectCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = nextBase.projects.find((entry) => entry.id === payload.projectId);
          const nextProject = {
            id: payload.projectId,
            title: payload.title,
            workspaceRoot: payload.workspaceRoot,
            defaultModelSelection: payload.defaultModelSelection,
            scripts: payload.scripts,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          };

          return {
            ...nextBase,
            projects: existing
              ? nextBase.projects.map((entry) =>
                  entry.id === payload.projectId ? nextProject : entry,
                )
              : [...nextBase.projects, nextProject],
          };
        }),
      );

    case "project.meta-updated":
      return decodeForEvent(ProjectMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  ...(payload.title !== undefined ? { title: payload.title } : {}),
                  ...(payload.workspaceRoot !== undefined
                    ? { workspaceRoot: payload.workspaceRoot }
                    : {}),
                  ...(payload.defaultModelSelection !== undefined
                    ? { defaultModelSelection: payload.defaultModelSelection }
                    : {}),
                  ...(payload.scripts !== undefined ? { scripts: payload.scripts } : {}),
                  updatedAt: payload.updatedAt,
                }
              : project,
          ),
        })),
      );

    case "project.deleted":
      return decodeForEvent(ProjectDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  deletedAt: payload.deletedAt,
                  updatedAt: payload.deletedAt,
                }
              : project,
          ),
        })),
      );

    case "thread.created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread: OrchestrationThread = yield* decodeForEvent(
          OrchestrationThread,
          {
            id: payload.threadId,
            projectId: payload.projectId,
            title: payload.title,
            ...(payload.createdByThreadId !== undefined
              ? { createdByThreadId: payload.createdByThreadId }
              : {}),
            ...(payload.browserProfileThreadId !== undefined
              ? { browserProfileThreadId: payload.browserProfileThreadId }
              : {}),
            isSideChat: payload.isSideChat === true,
            sideChatParentThreadId:
              payload.isSideChat === true ? (payload.sideChatParentThreadId ?? null) : null,
            modelSelection: payload.modelSelection,
            runtimeMode: payload.runtimeMode,
            interactionMode: payload.interactionMode,
            branch: payload.branch,
            worktreePath: payload.worktreePath,
            latestTurn: null,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            archivedAt: null,
            pinnedAt: null,
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            deletedAt: null,
            messages: [],
            activities: [],
            checkpoints: [],
            session: null,
          },
          event.type,
          "thread",
        );
        const existing = nextBase.threads.find((entry) => entry.id === thread.id);
        return {
          ...nextBase,
          threads: existing
            ? nextBase.threads.map((entry) => (entry.id === thread.id ? thread : entry))
            : [...nextBase.threads, thread],
        };
      });

    case "thread.forked":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadForkedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const source = nextBase.threads.find((entry) => entry.id === payload.sourceThreadId);
        if (!source) {
          return nextBase;
        }
        const copiesVisibleHistory = payload.isSideChat !== true;
        const mapTurnId = (turnId: TurnId | null) =>
          turnId === null ? null : forkedTurnId(payload.threadId, turnId);
        const mapMessageId = (messageId: MessageId | null) =>
          messageId === null ? null : forkedMessageId(payload.threadId, messageId);
        const thread: OrchestrationThread = yield* decodeForEvent(
          OrchestrationThread,
          {
            id: payload.threadId,
            projectId: payload.projectId,
            title: payload.title,
            ...(payload.createdByThreadId !== undefined
              ? { createdByThreadId: payload.createdByThreadId }
              : {}),
            ...(payload.browserProfileThreadId !== undefined
              ? { browserProfileThreadId: payload.browserProfileThreadId }
              : {}),
            isSideChat: payload.isSideChat === true,
            sideChatParentThreadId:
              payload.isSideChat === true
                ? (payload.sideChatParentThreadId ?? payload.sourceThreadId)
                : null,
            modelSelection: payload.modelSelection,
            runtimeMode: payload.runtimeMode,
            interactionMode: payload.interactionMode,
            branch: payload.branch,
            worktreePath: payload.worktreePath,
            latestTurn:
              !copiesVisibleHistory || source.latestTurn === null
                ? null
                : {
                    ...source.latestTurn,
                    turnId: forkedTurnId(payload.threadId, source.latestTurn.turnId),
                    state:
                      source.latestTurn.state === "running"
                        ? "incomplete"
                        : source.latestTurn.state,
                    assistantMessageId: mapMessageId(source.latestTurn.assistantMessageId),
                  },
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            archivedAt: null,
            pinnedAt: null,
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            deletedAt: null,
            messages: copiesVisibleHistory
              ? source.messages.map((message) => ({
                  ...message,
                  id: forkedMessageId(payload.threadId, message.id),
                  turnId: mapTurnId(message.turnId),
                  streaming: false,
                  ...(message.attachments !== undefined
                    ? {
                        attachments: message.attachments.map((attachment) => ({
                          ...attachment,
                          id: forkedAttachmentId(
                            payload.threadId,
                            attachment.id,
                          ) as typeof attachment.id,
                        })),
                      }
                    : {}),
                }))
              : [],
            proposedPlans: copiesVisibleHistory
              ? source.proposedPlans.map((plan) => ({
                  ...plan,
                  id: forkedProposedPlanId(payload.threadId, plan.id),
                  turnId: mapTurnId(plan.turnId),
                }))
              : [],
            activities: copiesVisibleHistory
              ? source.activities.map((activity) => ({
                  ...activity,
                  id: forkedActivityId(payload.threadId, activity.id),
                  turnId: mapTurnId(activity.turnId),
                }))
              : [],
            checkpoints: copiesVisibleHistory
              ? source.checkpoints.map((checkpoint) => ({
                  ...checkpoint,
                  turnId: forkedTurnId(payload.threadId, checkpoint.turnId),
                  assistantMessageId: mapMessageId(checkpoint.assistantMessageId),
                }))
              : [],
            session: null,
          },
          event.type,
          "thread",
        );
        const existing = nextBase.threads.find((entry) => entry.id === thread.id);
        return {
          ...nextBase,
          threads: existing
            ? nextBase.threads.map((entry) => (entry.id === thread.id ? thread : entry))
            : [...nextBase.threads, thread],
        };
      });

    case "thread.deleted":
      return decodeForEvent(ThreadDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            deletedAt: payload.deletedAt,
            updatedAt: payload.deletedAt,
          }),
        })),
      );

    case "thread.archived":
      return decodeForEvent(ThreadArchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: payload.archivedAt,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.unarchived":
      return decodeForEvent(ThreadUnarchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.settled":
      return decodeForEvent(ThreadSettledPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            settledOverride: "settled",
            settledAt: payload.settledAt,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.unsettled":
      return decodeForEvent(ThreadUnsettledPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            settledOverride: payload.reason === "user" ? "active" : null,
            settledAt: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.snoozed":
      return decodeForEvent(ThreadSnoozedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            snoozedUntil: payload.snoozedUntil,
            snoozedAt: payload.snoozedAt,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.unsnoozed":
      return decodeForEvent(ThreadUnsnoozedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.meta-updated":
      return decodeForEvent(ThreadMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = nextBase.threads.find((thread) => thread.id === payload.threadId);
          const nextPreviousTitles =
            payload.previousTitles !== undefined
              ? payload.previousTitles
              : existing !== undefined && payload.title !== undefined
                ? recordPreviousThreadTitle({
                    currentTitle: existing.title,
                    nextTitle: payload.title,
                    previousTitles: existing.previousTitles,
                  })
                : existing?.previousTitles;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              ...(payload.title !== undefined ? { title: payload.title } : {}),
              ...(nextPreviousTitles !== undefined && nextPreviousTitles.length > 0
                ? { previousTitles: nextPreviousTitles }
                : {}),
              ...(payload.isSideChat !== undefined ? { isSideChat: payload.isSideChat } : {}),
              ...(payload.isSideChat === false
                ? { isSideChat: false, sideChatParentThreadId: null, deletedAt: null }
                : {}),
              ...(payload.pinnedAt !== undefined ? { pinnedAt: payload.pinnedAt } : {}),
              ...(payload.modelSelection !== undefined
                ? { modelSelection: payload.modelSelection }
                : {}),
              ...(payload.branch !== undefined ? { branch: payload.branch } : {}),
              ...(payload.worktreePath !== undefined ? { worktreePath: payload.worktreePath } : {}),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.runtime-mode-set":
      return decodeForEvent(ThreadRuntimeModeSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            runtimeMode: payload.runtimeMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.interaction-mode-set":
      return decodeForEvent(
        ThreadInteractionModeSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            interactionMode: payload.interactionMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );
  }
}
