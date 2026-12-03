import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { deduplicateLegacyAntigravityUsageSequence } from "./094_DeduplicateLegacyAntigravityTurnUsage.ts";

describe("deduplicateLegacyAntigravityUsageSequence", () => {
  it("turns corroborated cumulative totals and interleaved warm deltas into exact per-turn deltas", () => {
    const updates = deduplicateLegacyAntigravityUsageSequence([
      {
        activityId: "a1",
        createdAt: "2026-11-20T14:00:00.000Z",
        turnStepInputTotal: 1_100,
        counters: {
          inputTokens: 100,
          cachedInputTokens: 1_000,
          outputTokens: 50,
          reasoningTokens: 20,
        },
      },
      {
        activityId: "a2",
        createdAt: "2026-11-20T14:10:00.000Z",
        turnStepInputTotal: 640,
        counters: {
          inputTokens: 140,
          cachedInputTokens: 1_600,
          outputTokens: 70,
          reasoningTokens: 30,
        },
      },
      {
        // Warm-process per-turn delta (bounded by its own step total).
        activityId: "a3",
        createdAt: "2026-11-20T14:15:00.000Z",
        turnStepInputTotal: 320,
        counters: { inputTokens: 20, cachedInputTokens: 300, outputTokens: 10, reasoningTokens: 5 },
      },
      {
        // Process restarted again and re-emitted the lifetime cumulative total including a3.
        activityId: "a4",
        createdAt: "2026-11-20T14:30:00.000Z",
        turnStepInputTotal: 640,
        counters: {
          inputTokens: 200,
          cachedInputTokens: 2_500,
          outputTokens: 100,
          reasoningTokens: 45,
        },
      },
    ]);

    expect(updates).toEqual([
      {
        activityId: "a2",
        counters: {
          inputTokens: 40,
          cachedInputTokens: 600,
          outputTokens: 20,
          reasoningTokens: 10,
        },
      },
      {
        activityId: "a4",
        counters: {
          inputTokens: 40,
          cachedInputTokens: 600,
          outputTokens: 20,
          reasoningTokens: 10,
        },
      },
    ]);
  });

  it("never corrupts larger normal warm-process deltas or uncorroborated post-warm-process rows", () => {
    const updates = deduplicateLegacyAntigravityUsageSequence([
      {
        activityId: "warm-1",
        createdAt: "2026-11-20T23:12:00.000Z",
        turnStepInputTotal: 20_000,
        counters: {
          inputTokens: 10_000,
          cachedInputTokens: 0,
          outputTokens: 1_000,
          reasoningTokens: 600,
        },
      },
      {
        // Larger multi-step warm turn whose step sum corroborates it is NOT cumulative.
        activityId: "warm-2",
        createdAt: "2026-11-20T23:15:00.000Z",
        turnStepInputTotal: 1_000_000,
        counters: {
          inputTokens: 150_000,
          cachedInputTokens: 700_000,
          outputTokens: 15_000,
          reasoningTokens: 10_000,
        },
      },
      {
        // Post-warm-process row with no context-window.updated corroboration fails safe.
        activityId: "uncorroborated-3",
        createdAt: "2026-11-20T23:20:00.000Z",
        turnStepInputTotal: null,
        counters: {
          inputTokens: 200_000,
          cachedInputTokens: 900_000,
          outputTokens: 20_000,
          reasoningTokens: 12_000,
        },
      },
    ]);

    expect(updates).toEqual([]);
  });

  it("deduplicates pre-warm-process cumulative rows even without step telemetry", () => {
    const updates = deduplicateLegacyAntigravityUsageSequence([
      {
        activityId: "pre-warm-1",
        createdAt: "2026-11-20T03:00:00.000Z",
        turnStepInputTotal: null,
        counters: {
          inputTokens: 0,
          cachedInputTokens: 50_000,
          outputTokens: 100,
          reasoningTokens: 40,
        },
      },
      {
        activityId: "pre-warm-2",
        createdAt: "2026-11-20T03:10:00.000Z",
        turnStepInputTotal: null,
        counters: {
          inputTokens: 5_000,
          cachedInputTokens: 120_000,
          outputTokens: 250,
          reasoningTokens: 90,
        },
      },
    ]);

    expect(updates).toEqual([
      {
        activityId: "pre-warm-2",
        counters: {
          inputTokens: 5_000,
          cachedInputTokens: 70_000,
          outputTokens: 150,
          reasoningTokens: 50,
        },
      },
    ]);
  });
});

const layer = it.layer(NodeSqliteClient.layerMemory());

layer("094_DeduplicateLegacyAntigravityTurnUsage", (it) => {
  it.effect(
    "deduplicates legacy pre-ACP Antigravity rows while preserving warm deltas, ACP rows, and other providers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 93 });

        yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES
          ('pre-1', 'thread-agy', 't1', 'info', 'turn.usage', 'Turn usage',
           '{"provider":"antigravity","inputTokens":500,"cachedInputTokens":5000,"cacheWriteTokens":0,"outputTokens":100,"reasoningTokens":40,"model":"gemini"}',
           '2026-11-20T03:00:00.000Z'),
          ('pre-2', 'thread-agy', 't2', 'info', 'turn.usage', 'Turn usage',
           '{"provider":"antigravity","inputTokens":700,"cachedInputTokens":9000,"cacheWriteTokens":0,"outputTokens":160,"reasoningTokens":65,"model":"gemini"}',
           '2026-11-20T04:00:00.000Z'),
          ('warm-delta-3', 'thread-agy', 't3', 'info', 'turn.usage', 'Turn usage',
           '{"provider":"antigravity","inputTokens":800,"cachedInputTokens":12000,"cacheWriteTokens":0,"outputTokens":200,"reasoningTokens":90,"model":"gemini"}',
           '2026-11-20T18:00:00.000Z'),
          ('cw-t3', 'thread-agy', 't3', 'info', 'context-window.updated', 'Context window updated',
           '{"lastInputTokens":800,"lastCachedInputTokens":12000}',
           '2026-11-20T18:00:00.000Z'),
          ('restart-4', 'thread-agy', 't4', 'info', 'turn.usage', 'Turn usage',
           '{"provider":"antigravity","inputTokens":1600,"cachedInputTokens":25000,"cacheWriteTokens":0,"outputTokens":400,"reasoningTokens":170,"model":"gemini"}',
           '2026-11-20T19:00:00.000Z'),
          ('cw-t4', 'thread-agy', 't4', 'info', 'context-window.updated', 'Context window updated',
           '{"lastInputTokens":100,"lastCachedInputTokens":4000}',
           '2026-11-20T19:00:00.000Z'),
          ('post-acp-1', 'thread-agy', 't5', 'info', 'turn.usage', 'Turn usage',
           '{"provider":"antigravity","inputTokens":2000,"cachedInputTokens":30000,"cacheWriteTokens":0,"outputTokens":500,"reasoningTokens":200,"model":"gemini"}',
           '2026-11-21T04:30:00.000Z'),
          ('claude-1', 'thread-claude', 'c1', 'info', 'turn.usage', 'Turn usage',
           '{"provider":"claudeAgent","inputTokens":100,"cachedInputTokens":2000,"cacheWriteTokens":50,"outputTokens":80}',
           '2026-11-20T03:00:00.000Z'),
          ('claude-2', 'thread-claude', 'c2', 'info', 'turn.usage', 'Turn usage',
           '{"provider":"claudeAgent","inputTokens":200,"cachedInputTokens":4000,"cacheWriteTokens":60,"outputTokens":120}',
           '2026-11-20T04:00:00.000Z')
      `;

        yield* runMigrations({ toMigrationInclusive: 94 });

        const rows = yield* sql<{ readonly activityId: string; readonly payloadJson: string }>`
        SELECT activity_id AS "activityId", payload_json AS "payloadJson"
        FROM projection_thread_activities
        WHERE kind = 'turn.usage'
        ORDER BY activity_id ASC
      `;
        const byId = new Map(
          rows.map((r) => [r.activityId, JSON.parse(r.payloadJson) as Record<string, unknown>]),
        );

        assert.strictEqual(byId.get("pre-1")?.inputTokens, 500);
        assert.strictEqual(byId.get("pre-1")?.cachedInputTokens, 5000);
        assert.strictEqual(byId.get("pre-2")?.inputTokens, 200);
        assert.strictEqual(byId.get("pre-2")?.cachedInputTokens, 4000);
        assert.strictEqual(byId.get("pre-2")?.outputTokens, 60);
        assert.strictEqual(byId.get("pre-2")?.reasoningTokens, 25);
        // Warm delta t3 preserved untouched despite being larger than pre-2.
        assert.strictEqual(byId.get("warm-delta-3")?.inputTokens, 800);
        assert.strictEqual(byId.get("warm-delta-3")?.cachedInputTokens, 12000);
        // Corroborated restart t4 subtracts pre-2 highWater + warm-delta-3 = (1500, 21000, 360, 155).
        assert.strictEqual(byId.get("restart-4")?.inputTokens, 100);
        assert.strictEqual(byId.get("restart-4")?.cachedInputTokens, 4000);
        assert.strictEqual(byId.get("restart-4")?.outputTokens, 40);
        assert.strictEqual(byId.get("restart-4")?.reasoningTokens, 15);
        // Post-ACP Antigravity row untouched.
        assert.strictEqual(byId.get("post-acp-1")?.inputTokens, 2000);
        assert.strictEqual(byId.get("post-acp-1")?.cachedInputTokens, 30000);
        // Non-Antigravity rows untouched.
        assert.strictEqual(byId.get("claude-2")?.inputTokens, 200);
        assert.strictEqual(byId.get("claude-2")?.cachedInputTokens, 4000);
      }),
  );
});
