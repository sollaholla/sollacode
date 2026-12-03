import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { EventId, ThreadId } from "@t3tools/contracts";

import { runActivityFullOutputCompressionPass } from "../../orchestration/Layers/ActivityFullOutputCompression.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import {
  ACTIVITY_FULL_OUTPUT_MAX_CHARS,
  ActivityFullOutputRepository,
} from "../Services/ActivityFullOutputs.ts";
import { ActivityFullOutputRepositoryLive } from "./ActivityFullOutputs.ts";

const layer = it.layer(
  ActivityFullOutputRepositoryLive.pipe(Layer.provideMerge(NodeSqliteClient.layerMemory())),
);

layer("ActivityFullOutputRepository", (it) => {
  it.effect(
    "stores uncompressed output, compresses old rows with gzip, and decompresses on read",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const repo = yield* ActivityFullOutputRepository;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-activity-full-output");
        const oldActivityId = EventId.make("activity-old-report");
        const freshActivityId = EventId.make("activity-fresh-report");
        const tinyActivityId = EventId.make("activity-tiny");

        const repeatedReport = [
          "## Design Review Summary",
          "",
          ...Array.from(
            { length: 40 },
            (_, index) =>
              `${index + 1}. **Check item ${index + 1}:** Verify spacing, typography contrast, and keyboard navigation across desktop and mobile panels.`,
          ),
        ].join("\n");

        const oldResult = yield* repo.upsert({
          threadId,
          activityId: oldActivityId,
          content: repeatedReport,
          format: "markdown",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        assert.strictEqual(oldResult.truncated, false);
        assert.isAbove(oldResult.byteLength, 2_000);

        yield* repo.upsert({
          threadId,
          activityId: freshActivityId,
          content: repeatedReport,
          format: "markdown",
          createdAt: "2026-01-05T12:00:00.000Z",
        });

        // Tiny incompressible payload should be marked checked without switching encoding.
        yield* repo.upsert({
          threadId,
          activityId: tinyActivityId,
          content: "ok",
          format: "plain",
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        const beforeCompress = yield* repo.get({ threadId, activityId: oldActivityId });
        assert.isTrue(Option.isSome(beforeCompress));
        if (Option.isSome(beforeCompress)) {
          assert.strictEqual(beforeCompress.value.content, repeatedReport);
          assert.strictEqual(beforeCompress.value.format, "markdown");
          assert.strictEqual(beforeCompress.value.compressed, false);
          assert.strictEqual(beforeCompress.value.truncated, false);
        }

        const summary = yield* repo.compressOlderThan({
          olderThanIso: "2026-01-03T00:00:00.000Z",
          nowIso: "2026-01-05T12:30:00.000Z",
          limit: 50,
        });
        assert.strictEqual(summary.scannedRows, 2);
        assert.strictEqual(summary.compressedRows, 1);
        assert.strictEqual(summary.skippedRows, 1);
        assert.isAbove(summary.bytesSaved, 1_000);

        // Re-running the sweep skips already-compressed and already-checked rows.
        const secondSweep = yield* repo.compressOlderThan({
          olderThanIso: "2026-01-03T00:00:00.000Z",
          nowIso: "2026-01-05T12:35:00.000Z",
          limit: 50,
        });
        assert.strictEqual(secondSweep.scannedRows, 0);

        const afterCompress = yield* repo.get({ threadId, activityId: oldActivityId });
        assert.isTrue(Option.isSome(afterCompress));
        if (Option.isSome(afterCompress)) {
          assert.strictEqual(afterCompress.value.content, repeatedReport);
          assert.strictEqual(afterCompress.value.format, "markdown");
          assert.strictEqual(afterCompress.value.compressed, true);
          assert.strictEqual(afterCompress.value.byteLength, oldResult.byteLength);
        }

        const freshAfter = yield* repo.get({ threadId, activityId: freshActivityId });
        assert.isTrue(Option.isSome(freshAfter));
        if (Option.isSome(freshAfter)) {
          assert.strictEqual(freshAfter.value.compressed, false);
        }

        const rows = yield* sql<{
          readonly activityId: string;
          readonly encoding: string;
          readonly blobBytes: number;
        }>`
        SELECT activity_id AS "activityId", encoding, LENGTH(content_blob) AS "blobBytes"
        FROM activity_full_outputs
        WHERE thread_id = ${threadId}
      `;
        const compressedRow = rows.find((row) => row.activityId === oldActivityId);
        const freshRow = rows.find((row) => row.activityId === freshActivityId);
        assert.strictEqual(compressedRow?.encoding, "gzip");
        assert.strictEqual(freshRow?.encoding, "utf8");
        assert.isBelow(compressedRow?.blobBytes ?? Infinity, freshRow?.blobBytes ?? 0);
      }),
  );

  it.effect("caps oversized outputs, copies on fork, retains on revert, and purges on delete", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const repo = yield* ActivityFullOutputRepository;
      const sourceThreadId = ThreadId.make("thread-source-lifecycle");
      const forkThreadId = ThreadId.make("thread-fork-lifecycle");
      const keepId = EventId.make("activity-keep");
      const dropId = EventId.make("activity-drop");
      const forkedKeepId = EventId.make("activity-keep-forked");

      const oversized = "a".repeat(ACTIVITY_FULL_OUTPUT_MAX_CHARS + 500);
      const upsertInfo = yield* repo.upsert({
        threadId: sourceThreadId,
        activityId: keepId,
        content: oversized,
        format: "plain",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      assert.strictEqual(upsertInfo.truncated, true);

      yield* repo.upsert({
        threadId: sourceThreadId,
        activityId: dropId,
        content: "Temporary output to prune on revert",
        format: "plain",
        createdAt: "2026-01-01T00:05:00.000Z",
      });

      const readOversized = yield* repo.get({ threadId: sourceThreadId, activityId: keepId });
      assert.isTrue(Option.isSome(readOversized));
      if (Option.isSome(readOversized)) {
        assert.strictEqual(readOversized.value.truncated, true);
        assert.strictEqual(readOversized.value.content.length, ACTIVITY_FULL_OUTPUT_MAX_CHARS);
      }

      yield* repo.copyForFork({
        sourceThreadId,
        targetThreadId: forkThreadId,
        activityIdPairs: [{ sourceActivityId: keepId, targetActivityId: forkedKeepId }],
      });
      const readForked = yield* repo.get({ threadId: forkThreadId, activityId: forkedKeepId });
      assert.isTrue(Option.isSome(readForked));

      yield* repo.retainActivityIds({ threadId: sourceThreadId, activityIds: [keepId] });
      assert.isTrue(
        Option.isSome(yield* repo.get({ threadId: sourceThreadId, activityId: keepId })),
      );
      assert.isTrue(
        Option.isNone(yield* repo.get({ threadId: sourceThreadId, activityId: dropId })),
      );

      yield* repo.deleteByThreadId({ threadId: sourceThreadId });
      assert.isTrue(
        Option.isNone(yield* repo.get({ threadId: sourceThreadId, activityId: keepId })),
      );
    }),
  );

  it.effect("background compression pass compresses aged rows in batches", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM activity_full_outputs`;
      const repo = yield* ActivityFullOutputRepository;
      const threadId = ThreadId.make("thread-batch-compress");
      const longBody = "Repeated diagnostic output line for compression testing.\n".repeat(60);

      for (let i = 0; i < 5; i += 1) {
        yield* repo.upsert({
          threadId,
          activityId: EventId.make(`activity-batch-${i}`),
          content: longBody,
          format: "plain",
          createdAt: "2020-01-01T00:00:00.000Z",
        });
      }

      yield* TestClock.setTime(Date.parse("2026-01-05T00:00:00.000Z"));
      const pass = yield* runActivityFullOutputCompressionPass({
        olderThanMs: 1_000,
        batchLimit: 2,
        batchPauseMs: 0,
      });
      assert.strictEqual(pass.compressedRows, 5);
      assert.isAbove(pass.bytesSaved, 1_000);

      const loaded = yield* repo.get({ threadId, activityId: EventId.make("activity-batch-3") });
      assert.isTrue(Option.isSome(loaded));
      if (Option.isSome(loaded)) {
        assert.strictEqual(loaded.value.compressed, true);
        assert.strictEqual(loaded.value.content, longBody);
      }
    }),
  );
});
