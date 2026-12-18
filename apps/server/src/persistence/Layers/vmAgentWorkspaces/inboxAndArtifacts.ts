import {
  VmAgentArtifact,
  VmAgentArtifactDefinition,
  VmAgentAttentionItem,
  VmAgentBlocker,
  VmAgentInboxCursor,
  VM_AGENT_INBOX_PAGE_SIZE,
  type VmAgentAttentionSnapshot,
  VmAgentNotification,
  VmAgentNotificationPreferences,
  VmAgentTask,
  VmAgentTaskRunId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import type {
  CreateVmAgentNotificationInput,
  RaiseVmAgentBlockerInput,
  ResolveVmAgentBlockerInput,
  UpsertVmAgentArtifactInput,
  VmAgentWorkspaceStoreShape,
} from "../../Services/VmAgentWorkspaces.ts";
import { AgentRef, mapWorkspaceSqlError } from "./shared.ts";

const VmAgentArtifactDb = VmAgentArtifact.mapFields(
  Struct.assign({
    definition: Schema.fromJsonString(VmAgentArtifactDefinition),
  }),
);

export const PreferencesDb = Schema.Struct({
  vmAgentId: VmAgentNotificationPreferences.fields.vmAgentId,
  enabled: Schema.Int,
  taskCompletions: Schema.Int,
  taskFailures: Schema.Int,
  agentMessages: Schema.Int,
  autoApproveTasks: Schema.Int,
  updatedAt: VmAgentNotificationPreferences.fields.updatedAt,
});

const AttentionDb = Schema.Struct({
  vmAgentId: VmAgentNotification.fields.vmAgentId,
  unreadNotificationCount: Schema.Int,
  openBlockerCount: Schema.Int,
});

const NotificationRef = Schema.Struct({
  vmAgentId: VmAgentTask.fields.vmAgentId,
  notificationId: VmAgentNotification.fields.notificationId,
  readAt: VmAgentNotification.fields.createdAt,
});

export const preferenceFromDb = (
  row: Schema.Schema.Type<typeof PreferencesDb>,
): VmAgentNotificationPreferences => ({
  vmAgentId: row.vmAgentId,
  enabled: row.enabled !== 0,
  taskCompletions: row.taskCompletions !== 0,
  taskFailures: row.taskFailures !== 0,
  agentMessages: row.agentMessages !== 0,
  autoApproveTasks: row.autoApproveTasks !== 0,
  updatedAt: row.updatedAt,
});

export function makeVmAgentInboxAndArtifactsStore(sql: SqlClient.SqlClient) {
  const listArtifacts = SqlSchema.findOneOption({
    Request: AgentRef,
    Result: VmAgentArtifactDb,
    execute: ({ vmAgentId }) => sql`
      SELECT artifact_id AS "artifactId", vm_agent_id AS "vmAgentId", title,
             definition_json AS "definition", revision, created_at AS "createdAt", updated_at AS "updatedAt"
      FROM vm_agent_artifacts
      WHERE vm_agent_id = ${vmAgentId}
    `,
  });

  const insertDefaultArtifact = SqlSchema.void({
    Request: VmAgentArtifactDb,
    execute: (artifact) => sql`
      INSERT INTO vm_agent_artifacts (
        artifact_id, vm_agent_id, title, definition_json, revision, created_at, updated_at
      ) VALUES (
        ${artifact.artifactId}, ${artifact.vmAgentId}, ${artifact.title},
        ${artifact.definition}, ${artifact.revision}, ${artifact.createdAt}, ${artifact.updatedAt}
      )
      ON CONFLICT (vm_agent_id) DO NOTHING
    `,
  });

  const upsertArtifactRow = SqlSchema.void({
    Request: VmAgentArtifactDb,
    execute: (artifact) => sql`
      INSERT INTO vm_agent_artifacts (
        artifact_id, vm_agent_id, title, definition_json, revision, created_at, updated_at
      ) VALUES (
        ${artifact.artifactId}, ${artifact.vmAgentId}, ${artifact.title},
        ${artifact.definition}, ${artifact.revision}, ${artifact.createdAt}, ${artifact.updatedAt}
      )
      ON CONFLICT (vm_agent_id) DO UPDATE SET
        title = excluded.title,
        definition_json = excluded.definition_json,
        revision = vm_agent_artifacts.revision + 1,
        updated_at = excluded.updated_at
    `,
  });

  // Old generated outcomes can outlive the task that identified their schedule.
  const showNotification = sql`NOT (
    notification.kind IN ('task-completed', 'task-failed')
    AND (
      (notification.task_id IS NULL AND notification.notification_id LIKE 'task-run:%')
      OR EXISTS (
        SELECT 1 FROM vm_agent_tasks task
        WHERE task.task_id = notification.task_id AND task.schedule_json IS NOT NULL
      )
    )
  )`;

  const listNotifications = SqlSchema.findAll({
    Request: AgentRef,
    Result: VmAgentNotification,
    execute: ({ vmAgentId }) => sql`
      SELECT notification_id AS "notificationId", vm_agent_id AS "vmAgentId",
             task_id AS "taskId", run_id AS "runId", kind, title, body,
             deep_link AS "deepLink", read_at AS "readAt",
             archived_at AS "archivedAt", created_at AS "createdAt"
      FROM vm_agent_notifications notification
      WHERE vm_agent_id = ${vmAgentId} AND ${showNotification}
      ORDER BY (archived_at IS NULL) DESC, created_at DESC
      LIMIT 200
    `,
  });

  const listAttention = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AttentionDb,
    execute: () => sql`
      SELECT
        agent.vm_agent_id AS "vmAgentId",
        CAST((
          SELECT COUNT(*)
          FROM vm_agent_notifications notification
          WHERE notification.vm_agent_id = agent.vm_agent_id
            AND notification.read_at IS NULL
            AND notification.archived_at IS NULL
            AND ${showNotification}
        ) AS INTEGER) AS "unreadNotificationCount",
        CAST((
          SELECT COUNT(*)
          FROM vm_agent_blockers blocker
          WHERE blocker.vm_agent_id = agent.vm_agent_id
            AND blocker.resolved_at IS NULL
        ) AS INTEGER) AS "openBlockerCount"
      FROM vm_agents agent
      ORDER BY agent.created_at ASC, agent.vm_agent_id ASC
    `,
  });

  const listInboxItems = SqlSchema.findAll({
    Request: Schema.NullOr(VmAgentInboxCursor),
    Result: Schema.Struct({ ...VmAgentAttentionItem.fields, inboxTotal: Schema.Number }),
    execute: (before) => sql`
      SELECT *, COUNT(*) OVER () AS "inboxTotal" FROM (
        SELECT notification.notification_id AS id, agent.vm_agent_id AS "vmAgentId",
               agent.thread_id AS "threadId", 'agent-alert' AS kind, notification.title,
               SUBSTR(notification.body, 1, 480) AS preview, notification.created_at AS "occurredAt"
        FROM vm_agent_notifications notification
        JOIN vm_agents agent ON agent.vm_agent_id = notification.vm_agent_id
        WHERE agent.thread_id IS NOT NULL AND notification.archived_at IS NULL
          AND ${showNotification}
          AND (notification.kind != 'task-blocked' OR notification.title NOT LIKE 'Waiting on you:%')
        UNION ALL
        SELECT blocker.blocker_id AS id, agent.vm_agent_id AS "vmAgentId",
               agent.thread_id AS "threadId", 'blocker' AS kind, blocker.title,
               SUBSTR(blocker.detail, 1, 480) AS preview, blocker.created_at AS "occurredAt"
        FROM vm_agent_blockers blocker
        JOIN vm_agents agent ON agent.vm_agent_id = blocker.vm_agent_id
        WHERE agent.thread_id IS NOT NULL AND blocker.resolved_at IS NULL
      )
      ${
        before === null
          ? sql``
          : sql`
        WHERE "occurredAt" < ${before.occurredAt}
          OR ("occurredAt" = ${before.occurredAt} AND (kind, id) > (${before.kind}, ${before.id}))
      `
      }
      ORDER BY "occurredAt" DESC, kind ASC, id ASC
      LIMIT ${VM_AGENT_INBOX_PAGE_SIZE}
    `,
  });

  const insertNotification = SqlSchema.void({
    Request: Schema.Struct({
      notificationId: VmAgentNotification.fields.notificationId,
      vmAgentId: VmAgentNotification.fields.vmAgentId,
      taskId: VmAgentNotification.fields.taskId,
      runId: VmAgentNotification.fields.runId,
      kind: VmAgentNotification.fields.kind,
      title: VmAgentNotification.fields.title,
      body: VmAgentNotification.fields.body,
      deepLink: VmAgentNotification.fields.deepLink,
      dedupeKey: Schema.String,
      createdAt: VmAgentNotification.fields.createdAt,
    }),
    execute: (notification) => sql`
      INSERT INTO vm_agent_notifications (
        notification_id, vm_agent_id, task_id, run_id, kind, title, body,
        deep_link, dedupe_key, read_at, created_at
      ) VALUES (
        ${notification.notificationId}, ${notification.vmAgentId}, ${notification.taskId},
        ${notification.runId}, ${notification.kind}, ${notification.title},
        ${notification.body}, ${notification.deepLink}, ${notification.dedupeKey},
        NULL, ${notification.createdAt}
      )
      ON CONFLICT (dedupe_key) DO NOTHING
    `,
  });

  const markNotificationReadRow = SqlSchema.void({
    Request: NotificationRef,
    execute: ({ vmAgentId, notificationId, readAt }) => sql`
      UPDATE vm_agent_notifications
      SET read_at = COALESCE(read_at, ${readAt})
      WHERE vm_agent_id = ${vmAgentId} AND notification_id = ${notificationId}
    `,
  });

  const archiveNotificationsThroughRow = SqlSchema.void({
    Request: Schema.Struct({
      vmAgentId: VmAgentNotification.fields.vmAgentId,
      through: VmAgentNotification.fields.createdAt,
      archivedAt: VmAgentNotification.fields.createdAt,
    }),
    execute: ({ vmAgentId, through, archivedAt }) => sql`
      UPDATE vm_agent_notifications
      SET read_at = COALESCE(read_at, ${archivedAt}),
          archived_at = ${archivedAt}
      WHERE vm_agent_id = ${vmAgentId}
        AND archived_at IS NULL
        AND created_at <= ${through}
    `,
  });

  const updateNotificationRow = SqlSchema.void({
    Request: Schema.Struct({
      vmAgentId: VmAgentNotification.fields.vmAgentId,
      notificationId: VmAgentNotification.fields.notificationId,
      updateRead: Schema.Int,
      readAt: Schema.NullOr(VmAgentNotification.fields.createdAt),
      updateArchived: Schema.Int,
      archivedAt: Schema.NullOr(VmAgentNotification.fields.createdAt),
    }),
    execute: ({ vmAgentId, notificationId, updateRead, readAt, updateArchived, archivedAt }) => sql`
      UPDATE vm_agent_notifications
      SET read_at = CASE WHEN ${updateRead} = 1 THEN ${readAt} ELSE read_at END,
          archived_at = CASE
            WHEN ${updateArchived} = 1 THEN ${archivedAt}
            ELSE archived_at
          END
      WHERE vm_agent_id = ${vmAgentId} AND notification_id = ${notificationId}
    `,
  });

  // Open blockers first (each is a live "waiting on you" card), then the most
  // recently resolved for context; ancient history is not worth streaming.
  const listBlockers = SqlSchema.findAll({
    Request: AgentRef,
    Result: VmAgentBlocker,
    execute: ({ vmAgentId }) => sql`
      SELECT blocker_id AS "blockerId", vm_agent_id AS "vmAgentId", title, detail, url,
             created_at AS "createdAt", updated_at AS "updatedAt",
             resolved_at AS "resolvedAt", resolved_by AS "resolvedBy"
      FROM vm_agent_blockers
      WHERE vm_agent_id = ${vmAgentId}
      ORDER BY (resolved_at IS NULL) DESC, created_at DESC
      LIMIT 50
    `,
  });

  const raiseBlockerRow = SqlSchema.findOne({
    Request: Schema.Struct({
      blockerId: VmAgentBlocker.fields.blockerId,
      vmAgentId: VmAgentBlocker.fields.vmAgentId,
      title: Schema.String,
      detail: Schema.String,
      url: Schema.NullOr(Schema.String),
      now: VmAgentBlocker.fields.createdAt,
    }),
    Result: VmAgentBlocker,
    execute: (input) => sql`
      INSERT INTO vm_agent_blockers (
        blocker_id, vm_agent_id, title, detail, url,
        created_at, updated_at, resolved_at, resolved_by
      ) VALUES (
        ${input.blockerId}, ${input.vmAgentId}, ${input.title}, ${input.detail},
        ${input.url}, ${input.now}, ${input.now}, NULL, NULL
      )
      ON CONFLICT (vm_agent_id, title) WHERE resolved_at IS NULL DO UPDATE SET
        detail = excluded.detail,
        url = excluded.url,
        updated_at = excluded.updated_at
      RETURNING blocker_id AS "blockerId", vm_agent_id AS "vmAgentId", title, detail, url,
                created_at AS "createdAt", updated_at AS "updatedAt",
                resolved_at AS "resolvedAt", resolved_by AS "resolvedBy"
    `,
  });

  const resolveBlockerRow = SqlSchema.findOneOption({
    Request: Schema.Struct({
      vmAgentId: VmAgentBlocker.fields.vmAgentId,
      blockerId: VmAgentBlocker.fields.blockerId,
      resolvedBy: Schema.Literals(["user", "agent", "dismissed"]),
      now: VmAgentBlocker.fields.createdAt,
    }),
    Result: VmAgentBlocker,
    execute: ({ vmAgentId, blockerId, resolvedBy, now }) => sql`
      UPDATE vm_agent_blockers
      SET resolved_at = ${now}, resolved_by = ${resolvedBy}, updated_at = ${now}
      WHERE vm_agent_id = ${vmAgentId} AND blocker_id = ${blockerId} AND resolved_at IS NULL
      RETURNING blocker_id AS "blockerId", vm_agent_id AS "vmAgentId", title, detail, url,
                created_at AS "createdAt", updated_at AS "updatedAt",
                resolved_at AS "resolvedAt", resolved_by AS "resolvedBy"
    `,
  });

  const getPreferences = SqlSchema.findOneOption({
    Request: AgentRef,
    Result: PreferencesDb,
    execute: ({ vmAgentId }) => sql`
      SELECT vm_agent_id AS "vmAgentId", enabled,
             task_completions AS "taskCompletions", task_failures AS "taskFailures",
             agent_messages AS "agentMessages", auto_approve_tasks AS "autoApproveTasks",
             updated_at AS "updatedAt"
      FROM vm_agent_notification_preferences
      WHERE vm_agent_id = ${vmAgentId}
    `,
  });

  const upsertPreferences = SqlSchema.void({
    Request: PreferencesDb,
    execute: (preferences) => sql`
      INSERT INTO vm_agent_notification_preferences (
        vm_agent_id, enabled, task_completions, task_failures, agent_messages,
        auto_approve_tasks, updated_at
      ) VALUES (
        ${preferences.vmAgentId}, ${preferences.enabled}, ${preferences.taskCompletions},
        ${preferences.taskFailures}, ${preferences.agentMessages},
        ${preferences.autoApproveTasks}, ${preferences.updatedAt}
      )
      ON CONFLICT (vm_agent_id) DO UPDATE SET
        enabled = excluded.enabled,
        task_completions = excluded.task_completions,
        task_failures = excluded.task_failures,
        agent_messages = excluded.agent_messages,
        auto_approve_tasks = excluded.auto_approve_tasks,
        updated_at = excluded.updated_at
    `,
  });

  /** The same retention rule as run history for the alerts those runs raised. */
  const pruneNotifications = SqlSchema.void({
    Request: Schema.Struct({
      runId: VmAgentTaskRunId,
      cutoff: VmAgentNotification.fields.createdAt,
      keep: Schema.Int,
    }),
    execute: ({ runId, cutoff, keep }) => sql`
      DELETE FROM vm_agent_notifications
      WHERE vm_agent_id = (SELECT vm_agent_id FROM vm_agent_task_runs WHERE run_id = ${runId})
        AND created_at < ${cutoff}
        AND notification_id NOT IN (
          SELECT notification_id FROM vm_agent_notifications
          WHERE vm_agent_id = (SELECT vm_agent_id FROM vm_agent_task_runs WHERE run_id = ${runId})
          ORDER BY created_at DESC
          LIMIT ${keep}
        )
    `,
  });

  /**
   * Archived mail is short-lived by design: unlike run-count pruning above,
   * expiry is purely age-based, keyed on when the user archived — not when the
   * alert was created — so a freshly archived old alert still gets its full
   * grace period.
   */
  const purgeExpiredArchivedNotificationsRow = SqlSchema.void({
    Request: Schema.Struct({
      vmAgentId: VmAgentNotification.fields.vmAgentId,
      cutoff: VmAgentNotification.fields.createdAt,
    }),
    execute: ({ vmAgentId, cutoff }) => sql`
      DELETE FROM vm_agent_notifications
      WHERE vm_agent_id = ${vmAgentId}
        AND archived_at IS NOT NULL
        AND archived_at < ${cutoff}
    `,
  });

  const attentionSnapshot: VmAgentWorkspaceStoreShape["attentionSnapshot"] = () =>
    Effect.all({
      agents: listAttention(undefined),
      rows: listInboxItems(null),
    }).pipe(
      mapWorkspaceSqlError("attentionSnapshot"),
      Effect.map(
        ({ agents, rows }): VmAgentAttentionSnapshot => ({
          type: "snapshot",
          agents,
          items: rows.map(({ inboxTotal: _total, ...item }) => item),
          inboxTotal: rows[0]?.inboxTotal ?? 0,
        }),
      ),
    );

  const inboxPage: VmAgentWorkspaceStoreShape["inboxPage"] = (before) =>
    listInboxItems(before).pipe(
      mapWorkspaceSqlError("inboxPage"),
      Effect.map((rows) => rows.map(({ inboxTotal: _total, ...item }) => item)),
    );

  const createNotification: VmAgentWorkspaceStoreShape["createNotification"] = (
    input: CreateVmAgentNotificationInput,
  ) => insertNotification(input).pipe(mapWorkspaceSqlError("createNotification"));

  const markNotificationRead: VmAgentWorkspaceStoreShape["markNotificationRead"] = (input) =>
    markNotificationReadRow(input).pipe(mapWorkspaceSqlError("markNotificationRead"));

  const updateNotification: VmAgentWorkspaceStoreShape["updateNotification"] = (input) =>
    updateNotificationRow({
      vmAgentId: input.vmAgentId,
      notificationId: input.notificationId,
      updateRead: input.readAt === undefined ? 0 : 1,
      readAt: input.readAt ?? null,
      updateArchived: input.archivedAt === undefined ? 0 : 1,
      archivedAt: input.archivedAt ?? null,
    }).pipe(mapWorkspaceSqlError("updateNotification"));

  const archiveNotificationsThrough: VmAgentWorkspaceStoreShape["archiveNotificationsThrough"] = (
    input,
  ) =>
    archiveNotificationsThroughRow(input).pipe(mapWorkspaceSqlError("archiveNotificationsThrough"));

  const purgeExpiredArchivedNotifications: VmAgentWorkspaceStoreShape["purgeExpiredArchivedNotifications"] =
    (input) =>
      purgeExpiredArchivedNotificationsRow(input).pipe(
        mapWorkspaceSqlError("purgeExpiredArchivedNotifications"),
      );

  const updateNotificationPreferences: VmAgentWorkspaceStoreShape["updateNotificationPreferences"] =
    (preferences) =>
      upsertPreferences({
        ...preferences,
        enabled: preferences.enabled ? 1 : 0,
        taskCompletions: preferences.taskCompletions ? 1 : 0,
        taskFailures: preferences.taskFailures ? 1 : 0,
        agentMessages: preferences.agentMessages ? 1 : 0,
        // Optional on the wire (older peers omit it); stored as int with the
        // default ON.
        autoApproveTasks: (preferences.autoApproveTasks ?? true) ? 1 : 0,
      }).pipe(mapWorkspaceSqlError("updateNotificationPreferences"), Effect.as(preferences));

  const upsertArtifact: VmAgentWorkspaceStoreShape["upsertArtifact"] = (
    input: UpsertVmAgentArtifactInput,
  ) =>
    listArtifacts({ vmAgentId: input.vmAgentId }).pipe(
      mapWorkspaceSqlError("upsertArtifact.read"),
      Effect.flatMap((current) => {
        const artifact: VmAgentArtifact = {
          artifactId: Option.match(current, {
            onNone: () => input.artifactId,
            onSome: (value) => value.artifactId,
          }),
          vmAgentId: input.vmAgentId,
          title: input.title,
          definition: input.definition,
          revision: Option.match(current, {
            onNone: () => 1,
            onSome: (value) => value.revision + 1,
          }),
          createdAt: Option.match(current, {
            onNone: () => input.updatedAt,
            onSome: (value) => value.createdAt,
          }),
          updatedAt: input.updatedAt,
        };
        return upsertArtifactRow(artifact).pipe(
          mapWorkspaceSqlError("upsertArtifact.write"),
          Effect.as(artifact),
        );
      }),
    );

  const raiseBlocker: VmAgentWorkspaceStoreShape["raiseBlocker"] = (
    input: RaiseVmAgentBlockerInput,
  ) => raiseBlockerRow(input).pipe(mapWorkspaceSqlError("raiseBlocker"));

  const resolveBlocker: VmAgentWorkspaceStoreShape["resolveBlocker"] = (
    input: ResolveVmAgentBlockerInput,
  ) => resolveBlockerRow(input).pipe(mapWorkspaceSqlError("resolveBlocker"));

  return {
    listArtifacts,
    insertDefaultArtifact,
    listNotifications,
    getPreferences,
    upsertPreferences,
    listBlockers,
    pruneNotifications,
    attentionSnapshot,
    inboxPage,
    createNotification,
    markNotificationRead,
    updateNotification,
    archiveNotificationsThrough,
    purgeExpiredArchivedNotifications,
    updateNotificationPreferences,
    upsertArtifact,
    raiseBlocker,
    resolveBlocker,
  };
}
