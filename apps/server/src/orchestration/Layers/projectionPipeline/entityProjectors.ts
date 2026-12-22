import { MESSAGE_ERASED_ACTIVITY_KIND, erasedMessageId } from "@t3tools/shared/messageErase";
import { MessageId, type OrchestrationEvent, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { appendAgentStreamText } from "@t3tools/shared/agentMode";
import { recordPreviousThreadTitle } from "@t3tools/shared/threadTitleAliases";

import { toolCallIdOfToolActivityPayload } from "../../toolRawOutputTrim.ts";
import { toPersistenceSqlError } from "../../../persistence/Errors.ts";
import { type ProjectionTurn } from "../../../persistence/Services/ProjectionTurns.ts";
import { type AttachmentSideEffects } from "../ProjectionAttachmentSideEffects.ts";
import {
  collectThreadAttachmentRelativePaths,
  forkedProjectionActivityId,
  forkedProjectionAttachment,
  forkedProjectionMessageId,
  forkedProjectionProposedPlanId,
  forkedProjectionTurnId,
  materializeAttachmentsForProjection,
  retainProjectionActivitiesAfterRevert,
  retainProjectionMessagesAfterRevert,
  retainProjectionProposedPlansAfterRevert,
  type ProjectionPipelineContext,
  type ProjectorDefinition,
} from "./pipelineContext.ts";

/** An attachment ID in a stored payload, including inside a tool's JSON text result. */
const ATTACHMENT_ID_REFERENCE_PATTERN = /attachmentId\\*"\s*:\s*\\*"([\w.:-]+)/gu;

export function makeEntityProjectors(ctx: ProjectionPipelineContext) {
  const {
    sql,
    projectionProjectRepository,
    projectionThreadRepository,
    projectionThreadMessageRepository,
    projectionThreadProposedPlanRepository,
    projectionThreadActivityRepository,
    activityFullOutputRepository,
    projectionTurnRepository,
    refreshPendingApprovalSummary,
    refreshPendingUserInputSummary,
    refreshActionableProposedPlanSummary,
    refreshBackgroundTaskSummary,
    refreshThreadShellSummary,
  } = ctx;

  const applyProjectsProjection: ProjectorDefinition["apply"] = Effect.fn(
    "applyProjectsProjection",
  )(function* (event, _attachmentSideEffects) {
    switch (event.type) {
      case "project.created":
        yield* projectionProjectRepository.upsert({
          projectId: event.payload.projectId,
          title: event.payload.title,
          workspaceRoot: event.payload.workspaceRoot,
          defaultModelSelection: event.payload.defaultModelSelection,
          scripts: event.payload.scripts,
          createdAt: event.payload.createdAt,
          updatedAt: event.payload.updatedAt,
          deletedAt: null,
        });
        return;

      case "project.meta-updated": {
        const existingRow = yield* projectionProjectRepository.getById({
          projectId: event.payload.projectId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionProjectRepository.upsert({
          ...existingRow.value,
          ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
          ...(event.payload.workspaceRoot !== undefined
            ? { workspaceRoot: event.payload.workspaceRoot }
            : {}),
          ...(event.payload.defaultModelSelection !== undefined
            ? { defaultModelSelection: event.payload.defaultModelSelection }
            : {}),
          ...(event.payload.scripts !== undefined ? { scripts: event.payload.scripts } : {}),
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "project.deleted": {
        const existingRow = yield* projectionProjectRepository.getById({
          projectId: event.payload.projectId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionProjectRepository.upsert({
          ...existingRow.value,
          deletedAt: event.payload.deletedAt,
          updatedAt: event.payload.deletedAt,
        });
        return;
      }

      default:
        return;
    }
  });

  const applyThreadsProjection = Effect.fn("applyThreadsProjection")(function* (
    event: OrchestrationEvent,
    attachmentSideEffects: AttachmentSideEffects,
    deferThreadShellSummary: boolean,
  ) {
    const refreshThreadShellSummaryForEvent = (threadId: ThreadId) =>
      deferThreadShellSummary ? Effect.void : refreshThreadShellSummary(threadId);

    switch (event.type) {
      case "thread.created":
        yield* projectionThreadRepository.upsert({
          threadId: event.payload.threadId,
          projectId: event.payload.projectId,
          title: event.payload.title,
          createdByThreadId: event.payload.createdByThreadId ?? null,
          browserProfileThreadId: event.payload.browserProfileThreadId ?? null,
          isSideChat: event.payload.isSideChat === true,
          sideChatParentThreadId:
            event.payload.isSideChat === true
              ? (event.payload.sideChatParentThreadId ?? null)
              : null,
          modelSelection: event.payload.modelSelection,
          runtimeMode: event.payload.runtimeMode,
          interactionMode: event.payload.interactionMode,
          branch: event.payload.branch,
          worktreePath: event.payload.worktreePath,
          latestTurnId: null,
          createdAt: event.payload.createdAt,
          updatedAt: event.payload.updatedAt,
          archivedAt: null,
          pinnedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          latestUserMessageAt: null,
          pendingApprovalCount: 0,
          pendingUserInputCount: 0,
          hasActionableProposedPlan: 0,
          deletedAt: null,
        });
        return;

      case "thread.forked": {
        const source = yield* projectionThreadRepository.getById({
          threadId: event.payload.sourceThreadId,
        });
        if (Option.isNone(source)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...source.value,
          threadId: event.payload.threadId,
          projectId: event.payload.projectId,
          title: event.payload.title,
          createdByThreadId: event.payload.createdByThreadId ?? null,
          browserProfileThreadId: event.payload.browserProfileThreadId ?? null,
          isSideChat: event.payload.isSideChat === true,
          sideChatParentThreadId:
            event.payload.isSideChat === true
              ? (event.payload.sideChatParentThreadId ?? event.payload.sourceThreadId)
              : null,
          modelSelection: event.payload.modelSelection,
          runtimeMode: event.payload.runtimeMode,
          interactionMode: event.payload.interactionMode,
          branch: event.payload.branch,
          worktreePath: event.payload.worktreePath,
          latestTurnId:
            event.payload.isSideChat === true || source.value.latestTurnId === null
              ? null
              : forkedProjectionTurnId(event.payload.threadId, source.value.latestTurnId),
          createdAt: event.payload.createdAt,
          updatedAt: event.payload.updatedAt,
          archivedAt: null,
          pinnedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          pendingApprovalCount: 0,
          pendingUserInputCount: 0,
          hasActionableProposedPlan: 0,
          deletedAt: null,
        });
        yield* refreshThreadShellSummaryForEvent(event.payload.threadId);
        return;
      }

      case "thread.archived": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          archivedAt: event.payload.archivedAt,
          updatedAt: event.payload.updatedAt,
        });
        if (event.payload.scheduledSideChatCleanup === true) {
          yield* sql`
            UPDATE vm_agent_scheduled_side_chats
            SET auto_archived_at = ${event.payload.archivedAt}
            WHERE thread_id = ${event.payload.threadId}
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("applyThreadsProjection:markScheduledSideChatArchived"),
            ),
          );
        }
        return;
      }

      case "thread.unarchived": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          archivedAt: null,
          updatedAt: event.payload.updatedAt,
        });
        // Restoring an archived scheduled side chat protects it from future
        // automatic archiving so the user's explicit restore is never undone.
        yield* sql`
          UPDATE vm_agent_scheduled_side_chats
          SET restored_at = ${event.payload.updatedAt}
          WHERE thread_id = ${event.payload.threadId}
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("applyThreadsProjection:markScheduledSideChatRestored"),
          ),
        );
        return;
      }

      case "thread.settled": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          settledOverride: "settled",
          settledAt: event.payload.settledAt,
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "thread.unsettled": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          settledOverride: event.payload.reason === "user" ? "active" : null,
          settledAt: null,
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "thread.snoozed": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          snoozedUntil: event.payload.snoozedUntil,
          snoozedAt: event.payload.snoozedAt,
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "thread.unsnoozed": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          snoozedUntil: null,
          snoozedAt: null,
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "thread.meta-updated": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        const nextPreviousTitles =
          event.payload.previousTitles !== undefined
            ? event.payload.previousTitles
            : event.payload.title !== undefined
              ? recordPreviousThreadTitle({
                  currentTitle: existingRow.value.title,
                  nextTitle: event.payload.title,
                  previousTitles: existingRow.value.previousTitles,
                })
              : existingRow.value.previousTitles;
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
          ...(nextPreviousTitles !== undefined ? { previousTitles: nextPreviousTitles } : {}),
          ...(event.payload.isSideChat !== undefined
            ? { isSideChat: event.payload.isSideChat }
            : {}),
          ...(event.payload.isSideChat === false
            ? { isSideChat: false, sideChatParentThreadId: null, deletedAt: null }
            : {}),
          ...(event.payload.pinnedAt !== undefined ? { pinnedAt: event.payload.pinnedAt } : {}),
          ...(event.payload.modelSelection !== undefined
            ? { modelSelection: event.payload.modelSelection }
            : {}),
          ...(event.payload.branch !== undefined ? { branch: event.payload.branch } : {}),
          ...(event.payload.worktreePath !== undefined
            ? { worktreePath: event.payload.worktreePath }
            : {}),
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "thread.runtime-mode-set": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          runtimeMode: event.payload.runtimeMode,
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "thread.interaction-mode-set": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          interactionMode: event.payload.interactionMode,
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "thread.deleted": {
        const messages = yield* projectionThreadMessageRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        attachmentSideEffects.deletedThreadRelativePaths.set(
          event.payload.threadId,
          collectThreadAttachmentRelativePaths(event.payload.threadId, messages),
        );
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          deletedAt: event.payload.deletedAt,
          updatedAt: event.payload.deletedAt,
        });
        return;
      }

      case "thread.message-sent": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          // Voice-transcript rows must not count as user activity: this
          // timestamp gates the agent continuation, boot recovery, and
          // settle/snooze, all of which expect a message that started (or
          // will start) provider work — a spoken exchange never does.
          latestUserMessageAt:
            event.payload.role === "user" &&
            event.payload.voiceTranscript !== true &&
            (existingRow.value.latestUserMessageAt === null ||
              event.payload.createdAt > existingRow.value.latestUserMessageAt)
              ? event.payload.createdAt
              : existingRow.value.latestUserMessageAt,
          updatedAt: event.occurredAt,
        });
        return;
      }

      case "thread.proposed-plan-upserted": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          updatedAt: event.occurredAt,
        });
        if (!deferThreadShellSummary) {
          yield* refreshActionableProposedPlanSummary(event.payload.threadId);
        }
        return;
      }

      case "thread.activity-appended": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          updatedAt: event.occurredAt,
        });
        if (deferThreadShellSummary) {
          return;
        }
        if (
          event.payload.activity.kind === "approval.requested" ||
          event.payload.activity.kind === "approval.resolved" ||
          event.payload.activity.kind === "provider.approval.respond.failed"
        ) {
          yield* refreshPendingApprovalSummary(event.payload.threadId);
        }
        if (
          event.payload.activity.kind === "user-input.requested" ||
          event.payload.activity.kind === "user-input.resolved" ||
          event.payload.activity.kind === "provider.user-input.respond.failed"
        ) {
          yield* refreshPendingUserInputSummary(event.payload.threadId);
        }
        if (
          event.payload.activity.kind === "task.started" ||
          event.payload.activity.kind === "task.progress" ||
          event.payload.activity.kind === "task.completed"
        ) {
          yield* refreshBackgroundTaskSummary(event.payload.threadId);
        }
        return;
      }

      case "thread.approval-response-requested": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          updatedAt: event.occurredAt,
        });
        if (!deferThreadShellSummary) {
          yield* refreshPendingApprovalSummary(event.payload.threadId);
        }
        return;
      }

      case "thread.user-input-response-requested": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          updatedAt: event.occurredAt,
        });
        return;
      }

      case "thread.session-set": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          latestTurnId: event.payload.session.activeTurnId ?? existingRow.value.latestTurnId,
          updatedAt: event.occurredAt,
        });
        if (!deferThreadShellSummary) {
          yield* refreshActionableProposedPlanSummary(event.payload.threadId);
        }
        return;
      }

      case "thread.turn-diff-completed": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }
        // Checkpoint capture is asynchronous and can arrive after a newer
        // provider turn has already completed. Never let that late diff move
        // the thread's latest-turn pointer backward; doing so makes clients
        // inspect an older reply and display a false auto-resume state.
        const keepsCurrentLatestTurn =
          existingRow.value.latestTurnId !== null &&
          existingRow.value.latestTurnId !== event.payload.turnId;
        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          latestTurnId: keepsCurrentLatestTurn
            ? existingRow.value.latestTurnId
            : event.payload.turnId,
          updatedAt: event.occurredAt,
        });
        if (!deferThreadShellSummary) {
          yield* refreshActionableProposedPlanSummary(event.payload.threadId);
        }
        return;
      }

      case "thread.reverted": {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingRow)) {
          return;
        }

        const retainedTurns = yield* projectionTurnRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        let latestTurnId: ProjectionTurn["turnId"] = null;
        let latestCheckpointTurnCount = -1;
        for (let index = 0; index < retainedTurns.length; index += 1) {
          const turn = retainedTurns[index];
          if (
            !turn ||
            turn.turnId === null ||
            turn.checkpointTurnCount === null ||
            turn.checkpointTurnCount > event.payload.turnCount
          ) {
            continue;
          }
          if (turn.checkpointTurnCount > latestCheckpointTurnCount) {
            latestCheckpointTurnCount = turn.checkpointTurnCount;
            latestTurnId = turn.turnId;
          }
        }

        yield* projectionThreadRepository.upsert({
          ...existingRow.value,
          latestTurnId,
          updatedAt: event.occurredAt,
        });
        yield* refreshThreadShellSummaryForEvent(event.payload.threadId);
        return;
      }

      default:
        return;
    }
  });

  /** Attachments still shown by the tool rows that survive a revert to `turnCount`, read in one pass. */
  const attachmentIdsInKeptToolRows = Effect.fn("attachmentIdsInKeptToolRows")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnCount: number;
  }) {
    const rows = yield* sql<{ readonly payloadJson: string }>`
      SELECT activity.payload_json AS "payloadJson"
      FROM projection_thread_activities AS activity
      WHERE activity.thread_id = ${input.threadId}
        AND activity.kind = 'tool.completed'
        AND (
          activity.turn_id IS NULL
          OR activity.turn_id IN (
            SELECT turn.turn_id FROM projection_turns AS turn
            WHERE turn.thread_id = ${input.threadId}
              AND turn.turn_id IS NOT NULL
              AND turn.checkpoint_turn_count <= ${input.turnCount}
          )
        )
        AND instr(activity.payload_json, 'attachmentId') > 0
    `.pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionPipeline.revert:attachmentReferences")),
    );
    const attachmentIds = new Set<string>();
    for (const row of rows) {
      for (const match of row.payloadJson.matchAll(ATTACHMENT_ID_REFERENCE_PATTERN)) {
        attachmentIds.add(match[1]!);
      }
    }
    return attachmentIds;
  });

  const applyThreadMessagesProjection: ProjectorDefinition["apply"] = Effect.fn(
    "applyThreadMessagesProjection",
  )(function* (event, attachmentSideEffects) {
    switch (event.type) {
      case "thread.activity-appended": {
        if (event.payload.activity.kind !== MESSAGE_ERASED_ACTIVITY_KIND) return;
        const messageId = erasedMessageId(event.payload.activity.payload);
        if (messageId === null) return;
        // Recorded with the event, so the scrub that follows survives a restart.
        yield* sql`
          INSERT OR IGNORE INTO message_erasures (message_id, thread_id, requested_at)
          VALUES (${messageId}, ${event.payload.threadId}, ${event.payload.activity.createdAt})
        `.pipe(Effect.mapError(toPersistenceSqlError("ProjectionPipeline.messageErasure:record")));
        const existing = yield* projectionThreadMessageRepository.getByMessageId({
          messageId: MessageId.make(messageId),
        });
        if (Option.isNone(existing) || existing.value.threadId !== event.payload.threadId) {
          return;
        }
        // The freed page is zeroed, so the text does not stay in the file.
        const secureDelete = yield* sql<{ readonly secure_delete: number }>`
          PRAGMA secure_delete
        `.pipe(Effect.mapError(toPersistenceSqlError("ProjectionPipeline.messageErasure:pragma")));
        yield* sql`PRAGMA secure_delete = ON`.pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionPipeline.messageErasure:pragma")),
        );
        yield* projectionThreadMessageRepository
          .deleteByMessageId({
            threadId: event.payload.threadId,
            messageId: MessageId.make(messageId),
          })
          .pipe(
            Effect.ensuring(
              (secureDelete[0]?.secure_delete === 1
                ? sql`PRAGMA secure_delete = ON`
                : sql`PRAGMA secure_delete = OFF`
              ).pipe(Effect.ignore),
            ),
          );
        // Its pictures and files go with it.
        const removedPaths = collectThreadAttachmentRelativePaths(event.payload.threadId, [
          existing.value,
        ]);
        if (removedPaths.size > 0) {
          const pruned =
            attachmentSideEffects.prunedThreadRelativePaths.get(event.payload.threadId) ??
            new Set<string>();
          for (const path of removedPaths) pruned.add(path);
          attachmentSideEffects.prunedThreadRelativePaths.set(event.payload.threadId, pruned);
        }
        return;
      }

      case "thread.forked": {
        if (event.payload.isSideChat === true) return;
        const sourceRows = yield* projectionThreadMessageRepository.listByThreadId({
          threadId: event.payload.sourceThreadId,
        });
        yield* Effect.forEach(
          sourceRows,
          (message) => {
            const attachments = message.attachments?.map((attachment) => {
              const target = forkedProjectionAttachment(event.payload.threadId, attachment);
              attachmentSideEffects.forkedAttachments.push({ source: attachment, target });
              return target;
            });
            return projectionThreadMessageRepository.upsert({
              ...message,
              messageId: forkedProjectionMessageId(event.payload.threadId, message.messageId),
              threadId: event.payload.threadId,
              turnId:
                message.turnId === null
                  ? null
                  : forkedProjectionTurnId(event.payload.threadId, message.turnId),
              isStreaming: false,
              ...(attachments !== undefined ? { attachments } : {}),
            });
          },
          { concurrency: 1 },
        );
        return;
      }

      case "thread.message-sent": {
        const existingMessage = yield* projectionThreadMessageRepository.getByMessageId({
          messageId: event.payload.messageId,
        });
        const previousMessage = Option.getOrUndefined(existingMessage);
        const nextText = Option.match(existingMessage, {
          onNone: () => event.payload.text,
          onSome: (message) => {
            if (event.payload.textMode === "replace") return event.payload.text;
            if (event.payload.streaming) {
              return appendAgentStreamText(message.text, event.payload.text);
            }
            if (event.payload.text.length === 0) {
              return message.text;
            }
            return event.payload.text;
          },
        });
        const nextAttachments =
          event.payload.attachments !== undefined
            ? yield* materializeAttachmentsForProjection({
                attachments: event.payload.attachments,
              })
            : previousMessage?.attachments;
        yield* projectionThreadMessageRepository.upsert({
          messageId: event.payload.messageId,
          threadId: event.payload.threadId,
          turnId: event.payload.turnId,
          role: event.payload.role,
          text: nextText,
          ...(event.payload.senderThreadId !== undefined
            ? { senderThreadId: event.payload.senderThreadId }
            : {}),
          ...(event.payload.senderThreadTitle !== undefined
            ? { senderThreadTitle: event.payload.senderThreadTitle }
            : {}),
          ...(event.payload.inputOrigin !== undefined
            ? { inputOrigin: event.payload.inputOrigin }
            : previousMessage?.inputOrigin !== undefined
              ? { inputOrigin: previousMessage.inputOrigin }
              : {}),
          ...(event.payload.delegationId !== undefined
            ? { delegationId: event.payload.delegationId }
            : previousMessage?.delegationId !== undefined
              ? { delegationId: previousMessage.delegationId }
              : {}),
          ...(event.payload.voiceTranscript === true || previousMessage?.voiceTranscript === true
            ? { voiceTranscript: true }
            : {}),
          ...(event.payload.replyTo !== undefined
            ? { replyTo: event.payload.replyTo }
            : previousMessage?.replyTo !== undefined
              ? { replyTo: previousMessage.replyTo }
              : {}),
          ...(nextAttachments !== undefined ? { attachments: [...nextAttachments] } : {}),
          isStreaming: event.payload.streaming,
          createdAt: previousMessage?.createdAt ?? event.payload.createdAt,
          updatedAt: event.payload.updatedAt,
        });
        return;
      }

      case "thread.reverted": {
        const existingRows = yield* projectionThreadMessageRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        if (existingRows.length === 0) {
          return;
        }

        const existingTurns = yield* projectionTurnRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        const keptRows = retainProjectionMessagesAfterRevert(
          existingRows,
          existingTurns,
          event.payload.turnCount,
        );
        if (keptRows.length === existingRows.length) {
          return;
        }

        yield* projectionThreadMessageRepository.deleteByThreadId({
          threadId: event.payload.threadId,
        });
        yield* Effect.forEach(keptRows, projectionThreadMessageRepository.upsert, {
          concurrency: 1,
        }).pipe(Effect.asVoid);
        const existingAttachmentPaths = collectThreadAttachmentRelativePaths(
          event.payload.threadId,
          existingRows,
        );
        const keptAttachmentPaths = collectThreadAttachmentRelativePaths(
          event.payload.threadId,
          keptRows,
        );
        const removedPaths = [...existingAttachmentPaths].filter(
          (relativePath) => !keptAttachmentPaths.has(relativePath),
        );
        // An image a tool made and then displayed is one file. The displayed
        // message has no turn, so it can go while the tool row stays. Uploads
        // never share a file with a tool, so reverting them skips the read.
        const displayedPaths = collectThreadAttachmentRelativePaths(
          event.payload.threadId,
          existingRows.filter((row) => row.role === "assistant"),
        );
        const keptAttachmentIds = removedPaths.some((path) => displayedPaths.has(path))
          ? yield* attachmentIdsInKeptToolRows(event.payload)
          : new Set<string>();
        const prunedPaths = removedPaths.filter(
          (path) => !keptAttachmentIds.has(path.slice(0, path.lastIndexOf("."))),
        );
        attachmentSideEffects.prunedThreadRelativePaths.set(
          event.payload.threadId,
          new Set(prunedPaths),
        );
        return;
      }

      default:
        return;
    }
  });

  const applyThreadProposedPlansProjection: ProjectorDefinition["apply"] = Effect.fn(
    "applyThreadProposedPlansProjection",
  )(function* (event, _attachmentSideEffects) {
    switch (event.type) {
      case "thread.forked": {
        if (event.payload.isSideChat === true) return;
        const sourceRows = yield* projectionThreadProposedPlanRepository.listByThreadId({
          threadId: event.payload.sourceThreadId,
        });
        yield* Effect.forEach(
          sourceRows,
          (plan) =>
            projectionThreadProposedPlanRepository.upsert({
              ...plan,
              planId: forkedProjectionProposedPlanId(event.payload.threadId, plan.planId),
              threadId: event.payload.threadId,
              turnId:
                plan.turnId === null
                  ? null
                  : forkedProjectionTurnId(event.payload.threadId, plan.turnId),
            }),
          { concurrency: 1 },
        );
        return;
      }

      case "thread.proposed-plan-upserted":
        yield* projectionThreadProposedPlanRepository.upsert({
          planId: event.payload.proposedPlan.id,
          threadId: event.payload.threadId,
          turnId: event.payload.proposedPlan.turnId,
          planMarkdown: event.payload.proposedPlan.planMarkdown,
          implementedAt: event.payload.proposedPlan.implementedAt,
          implementationThreadId: event.payload.proposedPlan.implementationThreadId,
          closedAt: event.payload.proposedPlan.closedAt,
          createdAt: event.payload.proposedPlan.createdAt,
          updatedAt: event.payload.proposedPlan.updatedAt,
        });
        return;

      case "thread.reverted": {
        const existingRows = yield* projectionThreadProposedPlanRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        if (existingRows.length === 0) {
          return;
        }

        const existingTurns = yield* projectionTurnRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        const keptRows = retainProjectionProposedPlansAfterRevert(
          existingRows,
          existingTurns,
          event.payload.turnCount,
        );
        if (keptRows.length === existingRows.length) {
          return;
        }

        yield* projectionThreadProposedPlanRepository.deleteByThreadId({
          threadId: event.payload.threadId,
        });
        yield* Effect.forEach(keptRows, projectionThreadProposedPlanRepository.upsert, {
          concurrency: 1,
        }).pipe(Effect.asVoid);
        return;
      }

      default:
        return;
    }
  });

  const applyThreadActivitiesProjection: ProjectorDefinition["apply"] = Effect.fn(
    "applyThreadActivitiesProjection",
  )(function* (event, _attachmentSideEffects) {
    switch (event.type) {
      case "thread.forked": {
        if (event.payload.isSideChat === true) return;
        const sourceRows = yield* projectionThreadActivityRepository.listByThreadId({
          threadId: event.payload.sourceThreadId,
        });
        yield* Effect.forEach(
          sourceRows,
          (activity) =>
            projectionThreadActivityRepository.upsert({
              ...activity,
              activityId: forkedProjectionActivityId(event.payload.threadId, activity.activityId),
              threadId: event.payload.threadId,
              turnId:
                activity.turnId === null
                  ? null
                  : forkedProjectionTurnId(event.payload.threadId, activity.turnId),
            }),
          { concurrency: 1 },
        );
        yield* activityFullOutputRepository.copyForFork({
          sourceThreadId: event.payload.sourceThreadId,
          targetThreadId: event.payload.threadId,
          activityIdPairs: sourceRows.map((activity) => ({
            sourceActivityId: activity.activityId,
            targetActivityId: forkedProjectionActivityId(
              event.payload.threadId,
              activity.activityId,
            ),
          })),
        });
        return;
      }

      case "thread.activity-appended": {
        yield* projectionThreadActivityRepository.upsert(
          {
            activityId: event.payload.activity.id,
            threadId: event.payload.threadId,
            turnId: event.payload.activity.turnId,
            tone: event.payload.activity.tone,
            kind: event.payload.activity.kind,
            summary: event.payload.activity.summary,
            payload: event.payload.activity.payload,
            ...(event.payload.activity.sequence !== undefined
              ? { sequence: event.payload.activity.sequence }
              : {}),
            createdAt: event.payload.activity.createdAt,
          },
          { preserveChronology: event.payload.historicalReplay === true },
        );
        // A completion supersedes its call's progressive tool.updated
        // frames — each one is a second stored copy of text the completed
        // row already carries (33% of a heavy snapshot when measured, and
        // snapshot reads have dropped them since 0.1.278). Delete them the
        // moment the completion projects so they stop accumulating. The
        // one-hour created_at window keeps the delete on the
        // (thread_id, kind, created_at) index; an interrupted tool has no
        // completion and keeps its last frame.
        if (event.payload.activity.kind === "tool.completed") {
          const toolCallId = toolCallIdOfToolActivityPayload(event.payload.activity.payload);
          const completedAt = DateTime.make(event.payload.activity.createdAt);
          if (toolCallId !== null && Option.isSome(completedAt)) {
            yield* projectionThreadActivityRepository.deleteSupersededToolUpdates({
              threadId: event.payload.threadId,
              toolCallId,
              sinceCreatedAt: DateTime.formatIso(
                DateTime.subtract(completedAt.value, { hours: 1 }),
              ),
            });
          }
        } else if (
          event.payload.activity.kind === "context-window.updated" ||
          event.payload.activity.kind === "provider.usage.updated"
        ) {
          yield* projectionThreadActivityRepository.deleteSupersededEphemeralTelemetry({
            threadId: event.payload.threadId,
            kind: event.payload.activity.kind,
            keepActivityId: event.payload.activity.id,
          });
        }
        return;
      }

      case "thread.reverted": {
        const existingRows = yield* projectionThreadActivityRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        if (existingRows.length === 0) {
          return;
        }
        const existingTurns = yield* projectionTurnRepository.listByThreadId({
          threadId: event.payload.threadId,
        });
        const keptRows = retainProjectionActivitiesAfterRevert(
          existingRows,
          existingTurns,
          event.payload.turnCount,
        );
        if (keptRows.length === existingRows.length) {
          return;
        }
        yield* projectionThreadActivityRepository.deleteByThreadId({
          threadId: event.payload.threadId,
        });
        yield* Effect.forEach(keptRows, (row) => projectionThreadActivityRepository.upsert(row), {
          concurrency: 1,
        }).pipe(Effect.asVoid);
        yield* activityFullOutputRepository.retainActivityIds({
          threadId: event.payload.threadId,
          activityIds: keptRows.map((row) => row.activityId),
        });
        return;
      }

      default:
        return;
    }
  });

  return {
    applyProjectsProjection,
    applyThreadsProjection,
    applyThreadMessagesProjection,
    applyThreadProposedPlansProjection,
    applyThreadActivitiesProjection,
  };
}
