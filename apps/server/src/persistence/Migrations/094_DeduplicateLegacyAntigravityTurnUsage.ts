import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const PayloadJsonSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodePayloadJson = Schema.decodeUnknownOption(PayloadJsonSchema);
const encodePayloadJson = Schema.encodeSync(PayloadJsonSchema);

/**
 * Legacy pre-ACP `stream-json` Antigravity turns emitted conversation-lifetime
 * cumulative usage whenever a new CLI process spawned because the previous-turn
 * baseline lived only in memory.
 *
 * - Before `LEGACY_ANTIGRAVITY_WARM_PROCESS_START`, every turn spawned a fresh
 *   process, so follow-up turns were always cumulative.
 * - Between `LEGACY_ANTIGRAVITY_WARM_PROCESS_START` and
 *   `LEGACY_ANTIGRAVITY_CUMULATIVE_CUTOFF` (just before local ACP builds
 *   began recording exact per-turn ACP deltas), persistent warm processes
 *   emitted true deltas while process restarts emitted cumulative totals.
 *   We corroborate cumulative repeats in that window against the turn's own
 *   `context-window.updated` step totals so warm deltas are never altered.
 */
export const LEGACY_ANTIGRAVITY_WARM_PROCESS_START = "2026-11-20T13:34:22.000Z";
export const LEGACY_ANTIGRAVITY_CUMULATIVE_CUTOFF = "2026-11-21T04:15:00.000Z";

interface LegacyAntigravityUsageRow {
  readonly activityId: string;
  readonly threadId: string;
  readonly createdAt: string;
  readonly payloadJson: string;
  readonly stepUpdateCount: number;
  readonly stepInputSum: number;
  readonly stepCachedSum: number;
}

export interface LegacyAntigravityUsageCounters {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
}

export interface LegacyAntigravityUsageSequenceEntry {
  readonly activityId: string;
  readonly createdAt: string;
  readonly counters: LegacyAntigravityUsageCounters;
  /**
   * Sum of per-step `inputTokens + cachedInputTokens` from
   * `context-window.updated` rows recorded for this turn, or `null` when none
   * exist. For a true per-turn delta, `inputTokens + cachedInputTokens` is
   * bounded by this sum; a restarted cumulative total strictly exceeds it.
   */
  readonly turnStepInputTotal: number | null;
}

const ZERO_COUNTERS: LegacyAntigravityUsageCounters = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function addCounters(
  a: LegacyAntigravityUsageCounters,
  b: LegacyAntigravityUsageCounters,
): LegacyAntigravityUsageCounters {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  };
}

function isCumulativeRepeat(
  candidate: LegacyAntigravityUsageCounters,
  baseline: LegacyAntigravityUsageCounters,
): boolean {
  return (
    candidate.inputTokens >= baseline.inputTokens &&
    candidate.cachedInputTokens >= baseline.cachedInputTokens &&
    candidate.outputTokens >= baseline.outputTokens &&
    candidate.reasoningTokens >= baseline.reasoningTokens
  );
}

function hasCorroboratedCumulativeExcess(entry: LegacyAntigravityUsageSequenceEntry): boolean {
  const reportedInputTotal = entry.counters.inputTokens + entry.counters.cachedInputTokens;
  if (entry.turnStepInputTotal !== null) {
    // A restarted cumulative row includes prior turns' tokens and therefore
    // strictly exceeds the sum of this turn's own step updates.
    return reportedInputTotal > entry.turnStepInputTotal;
  }
  // Without step-level telemetry, only pre-warm-process rows (where every turn
  // spawned a new process) can be deduplicated safely without false positives.
  return entry.createdAt < LEGACY_ANTIGRAVITY_WARM_PROCESS_START;
}

/**
 * Converts one thread's chronologically ordered pre-ACP Antigravity `turn.usage`
 * entries from mixed restarted-cumulative totals and warm-process deltas into
 * deduplicated per-turn deltas. Returns only the entries whose counters changed.
 */
export function deduplicateLegacyAntigravityUsageSequence(
  entries: ReadonlyArray<LegacyAntigravityUsageSequenceEntry>,
): ReadonlyArray<{
  readonly activityId: string;
  readonly counters: LegacyAntigravityUsageCounters;
}> {
  let highWater: LegacyAntigravityUsageCounters | null = null;
  let pendingDelta: LegacyAntigravityUsageCounters = ZERO_COUNTERS;
  const updates: Array<{
    readonly activityId: string;
    readonly counters: LegacyAntigravityUsageCounters;
  }> = [];

  for (const entry of entries) {
    const current = entry.counters;
    if (highWater === null) {
      if (current.inputTokens + current.cachedInputTokens + current.outputTokens > 0) {
        highWater = current;
      }
      continue;
    }

    const baseline = addCounters(highWater, pendingDelta);
    if (isCumulativeRepeat(current, baseline) && hasCorroboratedCumulativeExcess(entry)) {
      const delta: LegacyAntigravityUsageCounters = {
        inputTokens: current.inputTokens - baseline.inputTokens,
        cachedInputTokens: current.cachedInputTokens - baseline.cachedInputTokens,
        outputTokens: current.outputTokens - baseline.outputTokens,
        reasoningTokens: current.reasoningTokens - baseline.reasoningTokens,
      };
      updates.push({ activityId: entry.activityId, counters: delta });
      highWater = current;
      pendingDelta = ZERO_COUNTERS;
    } else {
      // Already a warm-process per-turn delta (or uncorroborated): preserve
      // as-is and fold into the baseline so a later process restart does not
      // double-count this turn.
      pendingDelta = addCounters(pendingDelta, current);
    }
  }

  return updates;
}

/**
 * Deduplicate historical pre-ACP Antigravity `turn.usage` rows in
 * `projection_thread_activities` where process restarts re-recorded
 * conversation-lifetime cumulative totals.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<LegacyAntigravityUsageRow>`
    SELECT
      u.activity_id AS "activityId",
      u.thread_id AS "threadId",
      u.created_at AS "createdAt",
      u.payload_json AS "payloadJson",
      (
        SELECT COUNT(*)
        FROM projection_thread_activities AS c
        WHERE c.thread_id = u.thread_id
          AND c.turn_id = u.turn_id
          AND c.kind = 'context-window.updated'
          AND json_valid(c.payload_json)
      ) AS "stepUpdateCount",
      (
        SELECT COALESCE(
          SUM(
            COALESCE(
              json_extract(c.payload_json, '$.lastInputTokens'),
              json_extract(c.payload_json, '$.inputTokens'),
              0
            )
          ),
          0
        )
        FROM projection_thread_activities AS c
        WHERE c.thread_id = u.thread_id
          AND c.turn_id = u.turn_id
          AND c.kind = 'context-window.updated'
          AND json_valid(c.payload_json)
      ) AS "stepInputSum",
      (
        SELECT COALESCE(
          SUM(
            COALESCE(
              json_extract(c.payload_json, '$.lastCachedInputTokens'),
              json_extract(c.payload_json, '$.cachedInputTokens'),
              0
            )
          ),
          0
        )
        FROM projection_thread_activities AS c
        WHERE c.thread_id = u.thread_id
          AND c.turn_id = u.turn_id
          AND c.kind = 'context-window.updated'
          AND json_valid(c.payload_json)
      ) AS "stepCachedSum"
    FROM projection_thread_activities AS u
    WHERE u.kind = 'turn.usage'
      AND u.created_at < ${LEGACY_ANTIGRAVITY_CUMULATIVE_CUTOFF}
      AND json_valid(u.payload_json)
      AND json_extract(u.payload_json, '$.provider') = 'antigravity'
    ORDER BY u.thread_id ASC, u.created_at ASC, u.activity_id ASC
  `;

  if (rows.length === 0) return;

  const byThread = new Map<
    string,
    Array<
      LegacyAntigravityUsageSequenceEntry & {
        readonly payload: Record<string, unknown>;
      }
    >
  >();

  for (const row of rows) {
    const decoded = decodePayloadJson(row.payloadJson);
    if (Option.isNone(decoded)) {
      continue;
    }
    const payload = decoded.value;
    const list = byThread.get(row.threadId) ?? [];
    const stepCount = nonNegativeInt(row.stepUpdateCount);
    const turnStepInputTotal =
      stepCount > 0 ? nonNegativeInt(row.stepInputSum) + nonNegativeInt(row.stepCachedSum) : null;
    list.push({
      activityId: row.activityId,
      createdAt: row.createdAt,
      payload,
      turnStepInputTotal,
      counters: {
        inputTokens: nonNegativeInt(payload.inputTokens),
        cachedInputTokens: nonNegativeInt(payload.cachedInputTokens),
        outputTokens: nonNegativeInt(payload.outputTokens),
        reasoningTokens: nonNegativeInt(payload.reasoningTokens),
      },
    });
    byThread.set(row.threadId, list);
  }

  for (const threadEntries of byThread.values()) {
    const payloadByActivityId = new Map(
      threadEntries.map((entry) => [entry.activityId, entry.payload] as const),
    );
    const updates = deduplicateLegacyAntigravityUsageSequence(threadEntries);
    for (const update of updates) {
      const payload = payloadByActivityId.get(update.activityId);
      if (!payload) continue;
      const nextPayload: Record<string, unknown> = {
        ...payload,
        inputTokens: update.counters.inputTokens,
        cachedInputTokens: update.counters.cachedInputTokens,
        outputTokens: update.counters.outputTokens,
      };
      if ("reasoningTokens" in payload || update.counters.reasoningTokens > 0) {
        nextPayload.reasoningTokens = Math.min(
          update.counters.reasoningTokens,
          update.counters.outputTokens,
        );
      }
      yield* sql`
        UPDATE projection_thread_activities
        SET payload_json = ${encodePayloadJson(nextPayload)}
        WHERE activity_id = ${update.activityId}
      `;
    }
  }
});
