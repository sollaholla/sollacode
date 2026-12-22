import { MessageId, ProviderInstanceId, ThreadId, TurnId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ProjectionTurnRepository } from "../Services/ProjectionTurns.ts";
import { ThreadWorkObligationRepository } from "../Services/ThreadWorkObligations.ts";
import { ProjectionTurnRepositoryLive } from "./ProjectionTurns.ts";
import { SqlitePersistenceMemory } from "./Sqlite.ts";
import { ThreadWorkObligationRepositoryLive } from "./ThreadWorkObligations.ts";

it.layer(
  Layer.merge(ProjectionTurnRepositoryLive, ThreadWorkObligationRepositoryLive).pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
  ),
)("ProjectionTurnRepository pending queue", (it) => {
  it.effect("upserts exact messages and consumes the deterministic FIFO head", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionTurnRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-pending-queue");
      const messageB = MessageId.make("message-b");
      const messageA = MessageId.make("message-a");
      const requestedAt = "2026-08-24T20:00:00.000Z";

      yield* repository.upsertPendingTurnStart({
        threadId,
        messageId: messageB,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        requestedAt,
      });
      yield* repository.upsertPendingTurnStart({
        threadId,
        messageId: messageA,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        requestedAt,
      });
      // Replaying B refreshes B only; it cannot replace or duplicate A.
      yield* repository.upsertPendingTurnStart({
        threadId,
        messageId: messageB,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: "plan-b",
        requestedAt,
      });

      const rows = yield* sql<{ readonly messageId: string }>`
          SELECT pending_message_id AS "messageId"
          FROM projection_turns
          WHERE thread_id = ${threadId} AND turn_id IS NULL AND state = 'pending'
          ORDER BY pending_message_id ASC
        `;
      assert.deepEqual(rows, [{ messageId: messageA }, { messageId: messageB }]);

      const oldest = yield* repository.getOldestPendingTurnStartByThreadId({ threadId });
      assert.equal(Option.getOrThrow(oldest).messageId, messageA);
      const exactB = yield* repository.getPendingTurnStart({
        threadId,
        messageId: messageB,
      });
      assert.equal(Option.getOrThrow(exactB).sourceProposedPlanId, "plan-b");

      yield* repository.deletePendingTurnStart({ threadId, messageId: messageA });
      assert.equal(
        Option.getOrThrow(yield* repository.getOldestPendingTurnStartByThreadId({ threadId }))
          .messageId,
        messageB,
      );
    }),
  );

  it.effect("skips a queued start that is held for a provider slot until it is claimed", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionTurnRepository;
      const obligations = yield* ThreadWorkObligationRepository;
      const threadId = ThreadId.make("thread-held-start");
      const task = MessageId.make("vm-task:nightly");
      const typed = MessageId.make("typed-after-task");
      const queue = (messageId: MessageId, requestedAt: string) =>
        Effect.gen(function* () {
          yield* repository.upsertPendingTurnStart({
            threadId,
            messageId,
            sourceProposedPlanThreadId: null,
            sourceProposedPlanId: null,
            requestedAt,
          });
          yield* obligations.insert({
            obligationId: `work:${messageId}`,
            threadId,
            sourceTurnId: TurnId.make(`turn-start:${messageId}`),
            kind: "active-turn-recovery",
            state: "pending",
            providerInstanceId: ProviderInstanceId.make("codex"),
            attempt: 0,
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: null,
            createdAt: requestedAt,
            updatedAt: requestedAt,
          });
        });
      const oldest = repository.getOldestPendingTurnStartByThreadId({ threadId }).pipe(
        Effect.map(Option.getOrNull),
        Effect.map((start) => start?.messageId ?? null),
      );

      yield* queue(task, "2026-08-24T20:00:00.000Z");
      yield* queue(typed, "2026-08-24T20:01:00.000Z");
      assert.equal(yield* oldest, task);

      yield* obligations.markProviderCapacityWait({
        obligationId: `work:${task}`,
        expectedAttempt: 0,
        waiting: true,
      });
      // The next turn to start is the typed message's, never the held task's.
      assert.equal(yield* oldest, typed);
      yield* repository.deletePendingTurnStart({ threadId, messageId: typed });
      assert.isNull(yield* oldest);

      // Admitting the task clears the mark, so its own turn binds to it.
      yield* obligations.claim({
        obligationId: `work:${task}`,
        now: "2026-08-24T20:02:00.000Z",
        leaseExpiresAt: "2026-08-24T20:03:00.000Z",
      });
      assert.equal(yield* oldest, task);
    }),
  );
});
