import type { VmAgentWorkspaceSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  VmAgentWorkspaceStore,
  type VmAgentWorkspaceStoreShape,
} from "../Services/VmAgentWorkspaces.ts";
import {
  makeVmAgentInboxAndArtifactsStore,
  preferenceFromDb,
} from "./vmAgentWorkspaces/inboxAndArtifacts.ts";
import {
  ARCHIVED_NOTIFICATION_RETENTION_HOURS,
  MISSED_OCCURRENCE_ATTEMPTS,
  MISSED_OCCURRENCE_BACKOFF_MINUTES,
  NOTIFICATION_KEEP_RECENT,
  RUN_HISTORY_KEEP_RECENT,
  RUN_HISTORY_RETENTION_DAYS,
  mapWorkspaceSqlError,
} from "./vmAgentWorkspaces/shared.ts";
import { makeVmAgentTasksAndRunsStore } from "./vmAgentWorkspaces/tasksAndRuns.ts";

export {
  ARCHIVED_NOTIFICATION_RETENTION_HOURS,
  MISSED_OCCURRENCE_ATTEMPTS,
  MISSED_OCCURRENCE_BACKOFF_MINUTES,
  NOTIFICATION_KEEP_RECENT,
  RUN_HISTORY_KEEP_RECENT,
  RUN_HISTORY_RETENTION_DAYS,
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const inboxAndArtifacts = makeVmAgentInboxAndArtifactsStore(sql);
  const tasksAndRuns = makeVmAgentTasksAndRunsStore(sql, {
    pruneNotifications: inboxAndArtifacts.pruneNotifications,
  });

  const ensureDefaults: VmAgentWorkspaceStoreShape["ensureDefaults"] = (input) =>
    sql
      .withTransaction(
        Effect.all([
          inboxAndArtifacts.insertDefaultArtifact({
            artifactId: input.artifactId,
            vmAgentId: input.vmAgentId,
            title: "Schedule",
            definition: { kind: "schedule" },
            revision: 1,
            createdAt: input.now,
            updatedAt: input.now,
          }),
          inboxAndArtifacts
            .upsertPreferences({
              vmAgentId: input.vmAgentId,
              enabled: 1,
              taskCompletions: 1,
              taskFailures: 1,
              agentMessages: 1,
              autoApproveTasks: 1,
              updatedAt: input.now,
            })
            .pipe(
              Effect.when(
                inboxAndArtifacts
                  .getPreferences({ vmAgentId: input.vmAgentId })
                  .pipe(Effect.map(Option.isNone)),
              ),
            ),
        ]),
      )
      .pipe(mapWorkspaceSqlError("ensureDefaults"), Effect.asVoid);

  const snapshot: VmAgentWorkspaceStoreShape["snapshot"] = (vmAgentId) =>
    Effect.all({
      tasks: tasksAndRuns.listTasks({ vmAgentId }),
      runs: tasksAndRuns.listRuns({ vmAgentId }),
      artifact: inboxAndArtifacts.listArtifacts({ vmAgentId }),
      notifications: inboxAndArtifacts.listNotifications({ vmAgentId }),
      preferences: inboxAndArtifacts.getPreferences({ vmAgentId }),
      blockers: inboxAndArtifacts.listBlockers({ vmAgentId }),
    }).pipe(
      mapWorkspaceSqlError("snapshot"),
      Effect.map(({ tasks, runs, artifact, notifications, preferences, blockers }) => {
        const fallbackUpdatedAt = artifact.pipe(
          Option.map((value) => value.updatedAt),
          Option.getOrElse(() => "1970-01-01T00:00:00.000Z"),
        );
        return {
          type: "snapshot" as const,
          vmAgentId,
          tasks,
          runs,
          artifact: Option.getOrNull(artifact),
          notifications,
          blockers,
          notificationPreferences: Option.match(preferences, {
            onNone: () => ({
              vmAgentId,
              enabled: true,
              taskCompletions: true,
              taskFailures: true,
              agentMessages: true,
              updatedAt: fallbackUpdatedAt,
            }),
            onSome: preferenceFromDb,
          }),
        } satisfies VmAgentWorkspaceSnapshot;
      }),
    );

  return {
    ensureDefaults,
    snapshot,
    attentionSnapshot: inboxAndArtifacts.attentionSnapshot,
    inboxPage: inboxAndArtifacts.inboxPage,
    getTask: tasksAndRuns.getTask,
    createTask: tasksAndRuns.createTask,
    updateTask: tasksAndRuns.updateTask,
    deleteTask: tasksAndRuns.deleteTask,
    purgeCompletedTasks: tasksAndRuns.purgeCompletedTasks,
    runTaskNow: tasksAndRuns.runTaskNow,
    prepareResume: tasksAndRuns.prepareResume,
    claimNextDue: tasksAndRuns.claimNextDue,
    setRunBooting: tasksAndRuns.setRunBooting,
    setRunRunning: tasksAndRuns.setRunRunning,
    completeRun: tasksAndRuns.completeRun,
    listRunObservations: tasksAndRuns.listRunObservations,
    createNotification: inboxAndArtifacts.createNotification,
    markNotificationRead: inboxAndArtifacts.markNotificationRead,
    updateNotification: inboxAndArtifacts.updateNotification,
    archiveNotificationsThrough: inboxAndArtifacts.archiveNotificationsThrough,
    purgeExpiredArchivedNotifications: inboxAndArtifacts.purgeExpiredArchivedNotifications,
    updateNotificationPreferences: inboxAndArtifacts.updateNotificationPreferences,
    upsertArtifact: inboxAndArtifacts.upsertArtifact,
    raiseBlocker: inboxAndArtifacts.raiseBlocker,
    resolveBlocker: inboxAndArtifacts.resolveBlocker,
  } satisfies VmAgentWorkspaceStoreShape;
});

export const VmAgentWorkspaceStoreLive = Layer.effect(VmAgentWorkspaceStore, make);
