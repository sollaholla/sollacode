import { PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import {
  ListPendingUserDeliveriesBeforeInput,
  ListSchedulableProviderIdsInput,
  ListSchedulableThreadWorkInput,
  ListThreadWorkByStateInput,
  ListUndeliveredUserDeliveriesInput,
  QUEUED_MESSAGE_REMOVED_REASON,
  STOPPED_BEFORE_SEND_REASON,
  ThreadWorkObligation,
  ThreadWorkObligationKey,
  ThreadWorkObligationSummary,
  ThreadWorkQueueSummary,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../../Services/ThreadWorkObligations.ts";
import { notTextingNudge } from "../../notTextingNudge.ts";
import {
  GetByIdInput,
  ReturnedId,
  ReturnedProviderInstanceId,
  SummarizeSchedulableInput,
  iso,
  isoOrNull,
} from "./shared.ts";

/**
 * One provider's scheduling page; see `listSchedulable`. The scheduler runs it
 * at least once a second, so it must keep searching by provider and state: the
 * flat state list is implied by the conditions below it and is there for the
 * index.
 */
export const schedulableWorkQuery = (
  sql: SqlClient.SqlClient,
  {
    providerInstanceId,
    now,
    limit,
  }: { readonly providerInstanceId: string; readonly now: string; readonly limit: number },
) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        slot_wait_json AS "slotWaitJson",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM (
        SELECT
          scheduled.*,
          ROW_NUMBER() OVER (
            PARTITION BY scheduled.scheduler_priority
            ORDER BY scheduled.created_at ASC, scheduled.obligation_id ASC
          ) AS priority_rank
        FROM (
        SELECT
          ranked.*,
          ROW_NUMBER() OVER (
            PARTITION BY ranked.thread_id, ranked.held_for_capacity
            ORDER BY ranked.thread_rank ASC
          ) AS lane_rank
        FROM (
        SELECT
          candidate.*,
          CASE
            WHEN candidate.state = 'pending'
              AND candidate.blocked_reason IS ${WAITING_FOR_PROVIDER_CAPACITY_REASON}
            THEN 1
            ELSE 0
          END AS held_for_capacity,
          CASE candidate.kind
            WHEN 'active-turn-recovery' THEN 1
            WHEN 'authentication-resume' THEN 2
            WHEN 'provider-retry' THEN 2
            WHEN 'agent-continuation' THEN 3
            WHEN 'startup-resume' THEN 4
            ELSE 5
          END AS scheduler_priority,
          ROW_NUMBER() OVER (
            PARTITION BY candidate.thread_id
            ORDER BY
              CASE candidate.kind
                WHEN 'active-turn-recovery' THEN 1
                WHEN 'authentication-resume' THEN 2
                WHEN 'provider-retry' THEN 2
                WHEN 'agent-continuation' THEN 3
                WHEN 'startup-resume' THEN 4
                ELSE 5
              END ASC,
              candidate.created_at ASC,
              candidate.obligation_id ASC
          ) AS thread_rank
        FROM thread_work_obligations AS candidate
        WHERE candidate.provider_instance_id = ${providerInstanceId}
          AND candidate.state IN ('pending', 'sleeping', 'claimed', 'executing')
          AND (
            candidate.state = 'pending'
            OR (
              candidate.state = 'sleeping'
              AND candidate.next_attempt_at IS NOT NULL
              AND candidate.next_attempt_at <= ${now}
            )
            OR (
              candidate.state IN ('claimed', 'executing')
              AND candidate.lease_expires_at IS NOT NULL
              AND candidate.lease_expires_at <= ${now}
            )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM thread_work_obligations AS active
            WHERE active.thread_id = candidate.thread_id
              AND active.obligation_id <> candidate.obligation_id
              AND active.state IN (
                'claimed',
                'executing',
                'sleeping',
                'blocked-authentication',
                'waiting-approval',
                'waiting-user-input'
              )
          )
          -- A texting nudge yields to a cut-off turn still waiting to resume.
          -- Its own turn would become the newest one, and the resume of the
          -- older turn would then be dropped as superseded.
          AND (
            ${notTextingNudge(sql, sql`substr(candidate.source_turn_id, length('turn-start:') + 1)`)}
            OR NOT EXISTS (
              SELECT 1
              FROM thread_work_obligations AS active
              WHERE active.thread_id = candidate.thread_id
                AND active.kind IN ('startup-resume', 'authentication-resume')
                AND active.state = 'pending'
            )
          )
        ) AS ranked
        ) AS scheduled
        WHERE scheduled.thread_rank = 1
          OR (
            scheduled.held_for_capacity = 0
            AND scheduled.lane_rank = 1
            AND scheduled.kind = 'active-turn-recovery'
          )
      ) AS fair
      ORDER BY
        CAST((priority_rank - 1) / 3 AS INTEGER) ASC,
        scheduler_priority ASC,
        priority_rank ASC,
        created_at ASC,
        obligation_id ASC
      LIMIT ${Math.max(0, Math.min(256, limit))}
    `;

export function makeThreadWorkReadAndInsertQueries(sql: SqlClient.SqlClient) {
  const insertRow = SqlSchema.findOneOption({
    Request: ThreadWorkObligation,
    Result: ReturnedId,
    execute: (row) => sql`
      INSERT INTO thread_work_obligations (
        obligation_id,
        thread_id,
        source_turn_id,
        kind,
        state,
        provider_instance_id,
        attempt,
        next_attempt_at,
        claimed_at,
        lease_expires_at,
        blocked_reason,
        created_at,
        updated_at
      ) VALUES (
        ${row.obligationId},
        ${row.threadId},
        ${row.sourceTurnId},
        ${row.kind},
        ${row.state},
        ${row.providerInstanceId},
        ${row.attempt},
        ${isoOrNull(row.nextAttemptAt)},
        ${isoOrNull(row.claimedAt)},
        ${isoOrNull(row.leaseExpiresAt)},
        ${row.blockedReason},
        ${iso(row.createdAt)},
        ${iso(row.updatedAt)}
      )
      ON CONFLICT (thread_id, source_turn_id, kind) DO NOTHING
      RETURNING obligation_id AS "obligationId"
    `,
  });

  // Retry recovery after transient cancellation, preserving deliberate Stop,
  // deletion, settlement, and agent sign-off. Completed and live rows also
  // win the conflict, so a thread recovered once is not recovered twice.
  const insertOrReviveRowWith = (options: {
    readonly reviveUndeliveredCompleted: boolean;
    readonly reviveSleeping: boolean;
  }) =>
    SqlSchema.findOneOption({
      Request: ThreadWorkObligation,
      Result: ReturnedId,
      execute: (row) => sql`
      INSERT INTO thread_work_obligations (
        obligation_id,
        thread_id,
        source_turn_id,
        kind,
        state,
        provider_instance_id,
        attempt,
        next_attempt_at,
        claimed_at,
        lease_expires_at,
        blocked_reason,
        created_at,
        updated_at
      ) VALUES (
        ${row.obligationId},
        ${row.threadId},
        ${row.sourceTurnId},
        ${row.kind},
        ${row.state},
        ${row.providerInstanceId},
        ${row.attempt},
        ${isoOrNull(row.nextAttemptAt)},
        ${isoOrNull(row.claimedAt)},
        ${isoOrNull(row.leaseExpiresAt)},
        ${row.blockedReason},
        ${iso(row.createdAt)},
        ${iso(row.updatedAt)}
      )
      ON CONFLICT (thread_id, source_turn_id, kind) DO UPDATE SET
        state = 'pending',
        provider_instance_id = excluded.provider_instance_id,
        attempt = 0,
        next_attempt_at = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        blocked_reason = NULL,
        updated_at = excluded.updated_at
      WHERE (
          thread_work_obligations.state = 'cancelled'
          AND COALESCE(thread_work_obligations.blocked_reason, '') NOT IN (
            'thread.turn-interrupt-requested',
            'thread.deleted',
            'thread.settled',
            'agent signed off with AGENT_STOP',
            ${QUEUED_MESSAGE_REMOVED_REASON}
          )
        )
        ${options.reviveSleeping ? sql`OR thread_work_obligations.state = 'sleeping'` : sql``}
        ${
          options.reviveUndeliveredCompleted
            ? sql`OR thread_work_obligations.state = 'completed'`
            : sql``
        }
      RETURNING obligation_id AS "obligationId"
    `,
    });

  const insertOrReviveRow = insertOrReviveRowWith({
    reviveUndeliveredCompleted: false,
    reviveSleeping: false,
  });
  const insertOrReviveSleepingRow = insertOrReviveRowWith({
    reviveUndeliveredCompleted: false,
    reviveSleeping: true,
  });
  // Only for a queued message the caller has proven never reached the
  // provider: its row ended `completed` because a turn the provider started on
  // its own was mistaken for this message's turn.
  const insertOrReviveUndeliveredRow = insertOrReviveRowWith({
    reviveUndeliveredCompleted: true,
    reviveSleeping: false,
  });
  const insertOrReviveUndeliveredSleepingRow = insertOrReviveRowWith({
    reviveUndeliveredCompleted: true,
    reviveSleeping: true,
  });

  const getByIdRow = SqlSchema.findOneOption({
    Request: GetByIdInput,
    Result: ThreadWorkObligation,
    execute: ({ obligationId }) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM thread_work_obligations
      WHERE obligation_id = ${obligationId}
    `,
  });

  const getByKeyRow = SqlSchema.findOneOption({
    Request: ThreadWorkObligationKey,
    Result: ThreadWorkObligation,
    execute: ({ threadId, sourceTurnId, kind }) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM thread_work_obligations
      WHERE thread_id = ${threadId}
        AND source_turn_id = ${sourceTurnId}
        AND kind = ${kind}
    `,
  });

  const listSchedulableRows = SqlSchema.findAll({
    Request: ListSchedulableThreadWorkInput,
    Result: ThreadWorkObligation,
    execute: (input) => schedulableWorkQuery(sql, input),
  });

  const listRowsByState = SqlSchema.findAll({
    Request: ListThreadWorkByStateInput,
    Result: ThreadWorkObligation,
    execute: (input) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM thread_work_obligations
      WHERE provider_instance_id = ${input.providerInstanceId}
        AND state = ${input.state}
        AND (
          ${input.afterUpdatedAt} IS NULL
          OR updated_at > ${input.afterUpdatedAt}
          OR (
            updated_at = ${isoOrNull(input.afterUpdatedAt)}
            AND obligation_id > COALESCE(${input.afterObligationId}, '')
          )
        )
      ORDER BY updated_at ASC, obligation_id ASC
      LIMIT ${Math.max(0, Math.min(256, input.limit))}
    `,
  });

  const summarizeRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ThreadWorkObligationSummary,
    execute: () => sql`
      SELECT
        provider_instance_id AS "providerInstanceId",
        kind,
        state,
        COUNT(*) AS "count",
        MIN(created_at) AS "oldestCreatedAt",
        MIN(updated_at) AS "oldestUpdatedAt"
      FROM thread_work_obligations
      GROUP BY provider_instance_id, kind, state
      ORDER BY provider_instance_id ASC, kind ASC, state ASC
    `,
  });

  const summarizeSchedulableRows = SqlSchema.findAll({
    Request: SummarizeSchedulableInput,
    Result: ThreadWorkQueueSummary,
    execute: ({ now }) => sql`
      SELECT
        provider_instance_id AS "providerInstanceId",
        kind,
        COUNT(*) AS "count",
        MIN(created_at) AS "oldestCreatedAt"
      FROM thread_work_obligations
      WHERE state = 'pending'
        OR (state = 'sleeping' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ${now})
        OR (
          state IN ('claimed', 'executing')
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at <= ${now}
        )
      GROUP BY provider_instance_id, kind
      ORDER BY provider_instance_id ASC, kind ASC
    `,
  });

  const listSchedulableProviderIdRows = SqlSchema.findAll({
    Request: ListSchedulableProviderIdsInput,
    Result: ReturnedProviderInstanceId,
    execute: ({ now, afterProviderInstanceId, limit }) => sql`
      SELECT DISTINCT candidate.provider_instance_id AS "providerInstanceId"
      FROM thread_work_obligations AS candidate
      WHERE (
          candidate.state = 'pending'
          OR (
            candidate.state = 'sleeping'
            AND candidate.next_attempt_at IS NOT NULL
            AND candidate.next_attempt_at <= ${now}
          )
          OR (
            candidate.state IN ('claimed', 'executing')
            AND candidate.lease_expires_at IS NOT NULL
            AND candidate.lease_expires_at <= ${now}
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM thread_work_obligations AS active
          WHERE active.thread_id = candidate.thread_id
            AND active.obligation_id <> candidate.obligation_id
            AND active.state IN (
              'claimed',
              'executing',
              'sleeping',
              'blocked-authentication',
              'waiting-approval',
              'waiting-user-input'
            )
        )
        AND (
          ${afterProviderInstanceId} IS NULL
          OR candidate.provider_instance_id > ${afterProviderInstanceId}
        )
      ORDER BY candidate.provider_instance_id ASC
      LIMIT ${Math.max(0, Math.min(256, limit))}
    `,
  });

  const listPendingUserDeliveriesBeforeRows = SqlSchema.findAll({
    Request: ListPendingUserDeliveriesBeforeInput,
    Result: ThreadWorkObligation,
    execute: (input) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM thread_work_obligations
      WHERE thread_id = ${input.threadId}
        AND kind = 'active-turn-recovery'
        AND state IN ('pending', 'sleeping')
        AND source_turn_id <> ${input.excludeSourceTurnId}
        -- Work held for a provider slot waits for that slot, not for this turn.
        AND NOT (
          state = 'pending'
          AND blocked_reason IS ${WAITING_FOR_PROVIDER_CAPACITY_REASON}
        )
        AND created_at <= ${iso(input.beforeCreatedAt)}
        AND source_turn_id NOT LIKE 'turn-start:response-request-nudge:%'
        AND source_turn_id NOT LIKE 'turn-start:browser-tab-cleanup:%'
        AND source_turn_id NOT LIKE ${`turn-start:${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}%`}
      ORDER BY created_at ASC, obligation_id ASC
      LIMIT 32
    `,
  });

  const listUndeliveredUserDeliveriesRows = SqlSchema.findAll({
    Request: ListUndeliveredUserDeliveriesInput,
    Result: ThreadWorkObligation,
    execute: (input) => sql`
      SELECT
        obligation_id AS "obligationId",
        thread_id AS "threadId",
        source_turn_id AS "sourceTurnId",
        kind,
        state,
        provider_instance_id AS "providerInstanceId",
        attempt,
        next_attempt_at AS "nextAttemptAt",
        claimed_at AS "claimedAt",
        lease_expires_at AS "leaseExpiresAt",
        blocked_reason AS "blockedReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM thread_work_obligations
      WHERE thread_id = ${input.threadId}
        AND kind = 'active-turn-recovery'
        AND (
          state IN ('pending', 'sleeping', 'claimed', 'executing')
          OR (
            state = 'cancelled'
            AND blocked_reason IN (${STOPPED_BEFORE_SEND_REASON}, ${QUEUED_MESSAGE_REMOVED_REASON})
          )
        )
      ORDER BY created_at ASC, obligation_id ASC
      LIMIT 64
    `,
  });

  return {
    insertRow,
    insertOrReviveRow,
    insertOrReviveSleepingRow,
    insertOrReviveUndeliveredRow,
    insertOrReviveUndeliveredSleepingRow,
    getByIdRow,
    getByKeyRow,
    listSchedulableRows,
    listRowsByState,
    listPendingUserDeliveriesBeforeRows,
    listUndeliveredUserDeliveriesRows,
    summarizeRows,
    summarizeSchedulableRows,
    listSchedulableProviderIdRows,
  };
}
