// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import {
  CheckpointRef,
  MessageId,
  isVibeDeployThreadId,
  isVibeIntakeThreadId,
  isVibeSteerThreadId,
  type OrchestrationThreadShell,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { readImageToolOutputPath } from "@t3tools/shared/filePreview";
import { normalizeEmbeddedWindowsAbsolutePath } from "@t3tools/shared/path";
import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import { normalizeToolActivityPayload } from "@t3tools/shared/toolActivity";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isGitRepository } from "../../../git/Utils.ts";
import { usageReportPredatesAccount } from "../../../provider/providerAccountHistory.ts";
import { sanitizeProviderFailureText } from "../../../provider/providerFailureMessage.ts";
import { extractRuntimeEventFullOutput } from "../../activityFullOutput.ts";
import { storeSnapshotImages } from "../../snapshotImageAttachments.ts";
import {
  hasCheckpointForTurn,
  maxCheckpointTurnCount,
  runtimeEventToActivities,
  sameId,
  toTurnId,
} from "./eventMapping.ts";
import {
  STRICT_PROVIDER_LIFECYCLE_GUARD,
  type ProviderRuntimeIngestionContext,
} from "./ingestionContext.ts";
import type { RuntimeEventLifecycleState } from "./runtimeEventLifecycle.ts";

export function makeRuntimeEventActivityProcessor(ctx: ProviderRuntimeIngestionContext) {
  const {
    orchestrationEngine,
    projectionSnapshotQuery,
    providerRegistry,
    activityFullOutputRepository,
    serverConfig,
    sql,
    providerCommandId,
    registerBrowserTabCleanupTurn,
    rememberTaskDescription,
    lookupTaskDescription,
    resolveThreadIngestionContext,
    isDeferredRecoveryError,
  } = ctx;

  const processActivityEvent = (input: {
    readonly event: ProviderRuntimeEvent;
    readonly thread: OrchestrationThreadShell;
    readonly lifecycle: RuntimeEventLifecycleState;
  }) =>
    Effect.gen(function* () {
      const { event, thread, lifecycle } = input;
      const {
        now,
        eventTurnId,
        activeTurnId,
        eventMatchesSession,
        lifecycleWasStopped,
        shouldApplyThreadLifecycle,
      } = lifecycle;

      // A runtime error a retry owns leaves neither a session error nor a
      // work-log card behind. Computed once for the lifecycle write and the
      // activity fan-out below.
      const runtimeErrorIsDeferredRecovery =
        event.type === "runtime.error" ? yield* isDeferredRecoveryError({ event, thread }) : false;

      if (event.type === "runtime.error") {
        // Providers hand us their own wording, and it lands straight on the
        // thread banner. Strip the plumbing here so no adapter has to remember
        // to: 2026-09-18 this surfaced "Provider adapter request failed (grok)
        // for session/prompt: …" in front of an otherwise readable sentence.
        const runtimeErrorMessage = sanitizeProviderFailureText(event.payload.message);

        const shouldApplyRuntimeError =
          eventMatchesSession &&
          !lifecycle.isLateSupersededTurnEvent &&
          (!STRICT_PROVIDER_LIFECYCLE_GUARD ||
            (!lifecycleWasStopped &&
              (activeTurnId === null ||
                eventTurnId === undefined ||
                sameId(activeTurnId, eventTurnId))));

        if (shouldApplyRuntimeError && !runtimeErrorIsDeferredRecovery) {
          yield* orchestrationEngine.dispatch({
            type: "thread.session.set",
            commandId: yield* providerCommandId(event, "runtime-error-session-set"),
            threadId: thread.id,
            ...(thread.session
              ? {
                  expectedSession: {
                    updatedAt: thread.session.updatedAt,
                    activeTurnId: thread.session.activeTurnId,
                  },
                }
              : {}),
            session: {
              threadId: thread.id,
              status: "error",
              providerName: event.provider,
              ...(event.providerInstanceId !== undefined
                ? { providerInstanceId: event.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              activeTurnId: eventTurnId ?? null,
              lastError: runtimeErrorMessage,
              failureKind: event.payload.failureKind ?? null,
              updatedAt: now,
            },
            createdAt: now,
          });
        }
      }

      if (
        event.type === "thread.metadata.updated" &&
        event.payload.name &&
        !isVibeSteerThreadId(thread.id) &&
        !isVibeIntakeThreadId(thread.id) &&
        !isVibeDeployThreadId(thread.id)
      ) {
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: yield* providerCommandId(event, "thread-meta-update"),
          threadId: thread.id,
          title: event.payload.name,
        });
      }

      if (event.type === "turn.diff.updated") {
        const turnId = toTurnId(event.turnId);
        const checkpointContext = turnId
          ? yield* projectionSnapshotQuery
              .getThreadCheckpointContext(thread.id)
              .pipe(Effect.map(Option.getOrUndefined))
          : undefined;
        const workspaceCwd =
          checkpointContext?.worktreePath ?? checkpointContext?.workspaceRoot ?? undefined;
        if (
          turnId &&
          checkpointContext &&
          workspaceCwd &&
          (yield* Effect.promise(() => isGitRepository(workspaceCwd)))
        ) {
          // Skip if a checkpoint already exists for this turn. A real
          // (non-placeholder) capture from CheckpointReactor should not
          // be clobbered, and dispatching a duplicate placeholder for the
          // same turnId would produce an unstable checkpointTurnCount.
          if (hasCheckpointForTurn(checkpointContext.checkpoints, turnId)) {
            // Already tracked; no-op.
          } else {
            const assistantMessageId = MessageId.make(
              `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
            );
            yield* orchestrationEngine.dispatch({
              type: "thread.turn.diff.complete",
              commandId: yield* providerCommandId(event, "thread-turn-diff-complete"),
              threadId: thread.id,
              turnId,
              completedAt: now,
              checkpointRef: CheckpointRef.make(`provider-diff:${event.eventId}`),
              status: "missing",
              files: [],
              assistantMessageId,
              checkpointTurnCount: maxCheckpointTurnCount(checkpointContext.checkpoints) + 1,
              createdAt: now,
            });
          }
        }
      }

      if (
        (event.type === "task.progress" || event.type === "task.completed") &&
        event.payload.title
      ) {
        // Explicit identity can arrive after discovery; unlike description it is not a current step.
        yield* rememberTaskDescription(thread.id, event.payload.taskId, event.payload.title);
      }
      if (event.type === "task.started" || event.type === "task.progress") {
        const description = event.payload.description?.trim();
        // task.started names the task; task.progress carries the subagent's
        // current step ("Running <tool>"). Keep the first name so the
        // completion row is titled after the task, not after its last step.
        if (
          description &&
          (event.type === "task.started" ||
            (yield* lookupTaskDescription(thread.id, event.payload.taskId)) === undefined)
        ) {
          yield* rememberTaskDescription(thread.id, event.payload.taskId, description);
        }
      }
      let taskTitle: string | undefined;
      if (event.type === "task.completed") {
        taskTitle = yield* lookupTaskDescription(thread.id, event.payload.taskId);
        if (!taskTitle) {
          const taskContext = yield* resolveThreadIngestionContext(thread.id, event.payload.taskId);
          taskTitle = taskContext?.taskTitle ?? undefined;
        }
      }

      // Some providers send usage without a turn id, so the thread's latest turn
      // stands for the one reporting: none that is still reporting began later.
      const reportingTurnStartedAt =
        thread.latestTurn?.startedAt ?? thread.latestTurn?.requestedAt ?? undefined;
      const usageInstanceId =
        event.providerInstanceId ?? defaultInstanceIdForDriver(event.provider);
      // The account was replaced while this turn ran; its usage is the old one's.
      const isPreviousAccountUsage =
        event.type === "account.rate-limits.updated" &&
        usageReportPredatesAccount(
          (yield* providerRegistry.getProviders).find(
            (provider) => provider.instanceId === usageInstanceId,
          )?.accountSince,
          reportingTurnStartedAt,
        );

      const activities =
        runtimeErrorIsDeferredRecovery ||
        isPreviousAccountUsage ||
        (event.type === "runtime.error" && lifecycle.isLateSupersededTurnEvent)
          ? []
          : runtimeEventToActivities(event, taskTitle);
      let snapshotWorkspaceRoot: string | undefined = thread.worktreePath ?? undefined;
      if (
        snapshotWorkspaceRoot === undefined &&
        activities.some((activity) => {
          const rawPayload =
            activity.payload !== null &&
            typeof activity.payload === "object" &&
            !Array.isArray(activity.payload)
              ? (activity.payload as Record<string, unknown>)
              : null;
          if (!rawPayload) return false;
          const normalized = normalizeToolActivityPayload(rawPayload) ?? rawPayload;
          const readPath = readImageToolOutputPath(normalized);
          return (
            readPath !== null &&
            !NodePath.isAbsolute(normalizeEmbeddedWindowsAbsolutePath(readPath))
          );
        })
      ) {
        const [projectRow] = yield* sql<{ readonly workspaceRoot: string }>`
          SELECT workspace_root AS "workspaceRoot"
          FROM projection_projects
          WHERE project_id = ${thread.projectId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly workspaceRoot: string }>));
        snapshotWorkspaceRoot = projectRow?.workspaceRoot ?? undefined;
      }
      yield* Effect.forEach(activities, (activity) =>
        Effect.all([
          providerCommandId(event, "thread-activity-append"),
          storeSnapshotImages({
            activity,
            threadId: thread.id,
            attachmentsDir: serverConfig.attachmentsDir,
            ...(snapshotWorkspaceRoot ? { workspaceRoot: snapshotWorkspaceRoot } : {}),
          }),
        ]).pipe(
          Effect.flatMap(([commandId, imageStoredActivity]) =>
            Effect.gen(function* () {
              const fullOutput = extractRuntimeEventFullOutput(event, imageStoredActivity);
              let storedActivity = imageStoredActivity;
              if (fullOutput !== null) {
                const persisted = yield* activityFullOutputRepository
                  .upsert({
                    threadId: thread.id,
                    activityId: imageStoredActivity.id,
                    content: fullOutput.content,
                    format: fullOutput.format,
                    createdAt: imageStoredActivity.createdAt,
                  })
                  .pipe(
                    Effect.as(true),
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.failCause(cause)
                        : Effect.logWarning("activity full output could not be stored", {
                            threadId: thread.id,
                            activityId: imageStoredActivity.id,
                            cause: Cause.pretty(cause),
                          }).pipe(Effect.as(false)),
                    ),
                  );
                if (
                  persisted &&
                  imageStoredActivity.payload !== null &&
                  typeof imageStoredActivity.payload === "object" &&
                  !Array.isArray(imageStoredActivity.payload)
                ) {
                  storedActivity = {
                    ...imageStoredActivity,
                    payload: {
                      ...(imageStoredActivity.payload as Record<string, unknown>),
                      hasFullOutput: true,
                      outputFormat: fullOutput.format,
                    },
                  };
                }
              }
              return yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId,
                threadId: thread.id,
                activity: storedActivity,
                ...(event.historicalReplay ? { historicalReplay: true as const } : {}),
                createdAt: storedActivity.createdAt,
              });
            }),
          ),
        ),
      ).pipe(Effect.asVoid);

      if (
        event.type === "turn.started" &&
        shouldApplyThreadLifecycle &&
        eventTurnId !== undefined
      ) {
        yield* registerBrowserTabCleanupTurn(thread.id, eventTurnId, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("browser-tab-cleanup.turn-register-failed", {
              threadId: thread.id,
              turnId: eventTurnId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }

      if (event.type === "account.rate-limits.updated" && !isPreviousAccountUsage) {
        yield* providerRegistry.recordAccountUsage({
          instanceId: usageInstanceId,
          driver: event.provider,
          accountUsage: event.payload.rateLimits,
          reportedAt: event.createdAt,
          turnStartedAt: reportingTurnStartedAt,
        });
      }
    });

  return { processActivityEvent };
}
