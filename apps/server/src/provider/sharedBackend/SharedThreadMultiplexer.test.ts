import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { makeSharedThreadMultiplexer } from "./SharedThreadMultiplexer.ts";
import type { SharedMuxTurnSubmission } from "./types.ts";

const poolId = SharedBackendPoolId.make("pool-test-1");
const instanceId = ProviderInstanceId.make("antigravity");
const projectId = ProjectId.make("project-acme");

function makeSubmission(
  index: number,
  overrides: Partial<SharedMuxTurnSubmission> = {},
): SharedMuxTurnSubmission {
  const worktreePath = `/Users/me/.solla/worktrees/acme/wt-${index}`;
  return {
    threadId: ThreadId.make(`thread-${index}`),
    turnId: TurnId.make(`turn-${index}`),
    prompt: `Solve task #${index}`,
    workingDirectory: worktreePath,
    worktreePath,
    projectWorkspaceRoot: "/Users/me/acme",
    branch: `feat/task-${index}`,
    projectId,
    surface: "chat",
    submittedAt: "2026-12-15T12:00:00.000Z",
    ...overrides,
  };
}

describe("SharedThreadMultiplexer", () => {
  it.effect("hands attached image paths to the pool agent", () =>
    Effect.gen(function* () {
      const mux = yield* makeSharedThreadMultiplexer({
        poolId,
        instanceId,
        initialMaxActiveThreads: 2,
      });
      const attachment = {
        name: "screenshot.png",
        mimeType: "image/png",
        path: "/Users/me/.solla/attachments/thread-1-image.png",
      };
      yield* mux.submitTurn(makeSubmission(1, { prompt: "", attachments: [attachment] }));
      yield* mux.submitTurn(makeSubmission(2));

      const listed = yield* mux.listActiveThreads();
      expect(listed.activeThreads[0]?.attachments).toEqual([attachment]);
      expect(listed.activeThreads[1]?.attachments).toEqual([]);
      // History-free listings still carry the current turn's images.
      const withoutHistory = yield* mux.listActiveThreads({ includeHistory: false });
      expect(withoutHistory.activeThreads[0]?.attachments).toEqual([attachment]);
    }),
  );

  it.effect("reports each turn once, when the pool agent first sees its prompt", () =>
    Effect.gen(function* () {
      const announced: string[] = [];
      const mux = yield* makeSharedThreadMultiplexer({
        poolId,
        instanceId,
        initialMaxActiveThreads: 1,
        callbacks: {
          onAnnounced: (submission) => Effect.sync(() => announced.push(submission.turnId)),
        },
      });
      yield* mux.submitTurn(makeSubmission(1));
      yield* mux.submitTurn(makeSubmission(2));
      // Admission alone is not receipt: the agent has not read anything yet.
      expect(announced).toEqual([]);

      yield* mux.listActiveThreads();
      expect(announced).toEqual(["turn-1"]);
      yield* mux.readThread(ThreadId.make("thread-1"));
      yield* mux.postUpdate({ threadId: ThreadId.make("thread-1"), progress: "Reading" });
      yield* mux.getStatus();
      expect(announced).toEqual(["turn-1"]);

      // Completing hands the queued turn to the agent in `newlyAdmitted`.
      yield* mux.completeThread({ threadId: ThreadId.make("thread-1"), response: "Done" });
      expect(announced).toEqual(["turn-1", "turn-2"]);
      // A violation changes no entry and reports nothing.
      yield* mux.readThread(ThreadId.make("thread-1"));
      expect(announced).toEqual(["turn-1", "turn-2"]);
    }),
  );

  it.effect(
    "enforces FIFO concurrency, scales UP immediately, scales DOWN gracefully with 0 ceiling violations, and tracks multi-worktree metadata",
    () =>
      Effect.gen(function* () {
        const mux = yield* makeSharedThreadMultiplexer({
          poolId,
          instanceId,
          initialMaxActiveThreads: 2,
        });

        const s1 = yield* mux.submitTurn(makeSubmission(1));
        const s2 = yield* mux.submitTurn(makeSubmission(2));
        const s3 = yield* mux.submitTurn(makeSubmission(3));
        const s4 = yield* mux.submitTurn(makeSubmission(4));
        const s5 = yield* mux.submitTurn(makeSubmission(5));

        expect(s1.phase).toBe("active");
        expect(s2.phase).toBe("active");
        expect(s3.phase).toBe("queued");
        expect(s3.queuePosition).toBe(1);
        expect(s4.queuePosition).toBe(2);
        expect(s5.queuePosition).toBe(3);

        const listed = yield* mux.listActiveThreads();
        expect(listed.activeThreads.map((t) => t.threadId)).toEqual(["thread-1", "thread-2"]);
        expect(listed.activeThreads[0]?.workingDirectory).toBe(
          "/Users/me/.solla/worktrees/acme/wt-1",
        );
        expect(listed.activeThreads[1]?.workingDirectory).toBe(
          "/Users/me/.solla/worktrees/acme/wt-2",
        );
        expect(listed.activeThreads[1]?.branch).toBe("feat/task-2");

        // Scale UP 2 -> 4: immediately admits thread-3 and thread-4 in FIFO order
        const scaledUp = yield* mux.setMaxActiveThreads(4);
        expect(scaledUp.newlyAdmittedCount).toBe(2);
        expect(scaledUp.concurrency.activeCount).toBe(4);
        expect(scaledUp.concurrency.queuedCount).toBe(1);

        // Scale DOWN 4 -> 2 while 4 are active: drains gracefully with 0 drops
        const scaledDown = yield* mux.setMaxActiveThreads(2);
        expect(scaledDown.concurrency.activeCount).toBe(4);
        expect(scaledDown.concurrency.drainingOverLimit).toBe(true);

        // Completing thread-1 drops active 4 -> 3 (still > 2), so thread-5 stays queued
        const c1 = yield* mux.completeThread({
          threadId: ThreadId.make("thread-1"),
          response: "Answer 1",
        });
        expect(c1.ok).toBe(true);
        if (!c1.ok) return;
        expect(c1.concurrency.activeCount).toBe(3);
        expect(c1.concurrency.queuedCount).toBe(1);
        expect(c1.concurrency.drainingOverLimit).toBe(true);

        // Completing thread-2 drops active 3 -> 2 (== limit), thread-5 still waits
        const c2 = yield* mux.completeThread({
          threadId: ThreadId.make("thread-2"),
          response: "Answer 2",
        });
        expect(c2.ok).toBe(true);
        if (!c2.ok) return;
        expect(c2.concurrency.activeCount).toBe(2);
        expect(c2.concurrency.queuedCount).toBe(1);
        expect(c2.concurrency.drainingOverLimit).toBe(false);

        // Completing thread-3 drops active 2 -> 1 (< limit), immediately admits thread-5!
        const c3 = yield* mux.completeThread({
          threadId: ThreadId.make("thread-3"),
          response: "Answer 3",
        });
        expect(c3.ok).toBe(true);
        if (!c3.ok) return;
        expect(c3.concurrency.activeCount).toBe(2);
        expect(c3.concurrency.queuedCount).toBe(0);
        expect(c3.newlyAdmitted.map((t) => t.threadId)).toEqual(["thread-5"]);

        yield* mux.completeThread({ threadId: ThreadId.make("thread-4"), response: "Answer 4" });
        const c5 = yield* mux.completeThread({
          threadId: ThreadId.make("thread-5"),
          response: "Answer 5",
        });
        expect(c5.ok).toBe(true);
        if (c5.ok) expect(c5.allDone).toBe(true);

        const snap = yield* mux.getSnapshot();
        expect(snap.completedTurns).toBe(5);
        expect(snap.ceilingViolations).toBe(0);
        expect(yield* Deferred.await(s5.completion)).toEqual({
          status: "completed",
          response: "Answer 5",
        });
      }),
  );

  it.effect(
    "supports per-thread cancellation without affecting siblings and rejects routing violations cleanly",
    () =>
      Effect.gen(function* () {
        const mux = yield* makeSharedThreadMultiplexer({
          poolId,
          instanceId,
          initialMaxActiveThreads: 2,
        });

        const s1 = yield* mux.submitTurn(makeSubmission(1));
        const s2 = yield* mux.submitTurn(makeSubmission(2));
        const s3 = yield* mux.submitTurn(makeSubmission(3));

        // Reading a queued (unadmitted) thread is rejected as THREAD_NOT_ACTIVE
        const readQueued = yield* mux.readThread(ThreadId.make("thread-3"));
        expect(readQueued.ok).toBe(false);
        if (!readQueued.ok) expect(readQueued.errorCode).toBe("THREAD_NOT_ACTIVE");

        // Unknown thread is rejected as UNKNOWN_THREAD
        const readUnknown = yield* mux.readThread(ThreadId.make("thread-999"));
        expect(readUnknown.ok).toBe(false);
        if (!readUnknown.ok) expect(readUnknown.errorCode).toBe("UNKNOWN_THREAD");

        // Empty response is rejected as EMPTY_RESPONSE
        const emptyResp = yield* mux.completeThread({
          threadId: ThreadId.make("thread-1"),
          response: "   ",
        });
        expect(emptyResp.ok).toBe(false);
        if (!emptyResp.ok) expect(emptyResp.errorCode).toBe("EMPTY_RESPONSE");

        // Cancel active thread-1 -> immediately admits queued thread-3, thread-2 unaffected
        const cancelled = yield* mux.cancelThread(ThreadId.make("thread-1"), "User stopped");
        expect(cancelled.cancelled).toBe(true);
        expect(cancelled.wasActive).toBe(true);
        expect(yield* Deferred.await(s1.completion)).toEqual({
          status: "interrupted",
          reason: "User stopped",
        });

        // Late completion for cancelled thread-1 returns THREAD_CANCELLED
        const lateComplete = yield* mux.completeThread({
          threadId: ThreadId.make("thread-1"),
          response: "Late answer",
        });
        expect(lateComplete.ok).toBe(false);
        if (!lateComplete.ok) expect(lateComplete.errorCode).toBe("THREAD_CANCELLED");

        // Complete sibling thread-2 and newly-admitted thread-3 cleanly
        const c2 = yield* mux.completeThread({
          threadId: ThreadId.make("thread-2"),
          response: "Answer 2",
        });
        expect(c2.ok).toBe(true);

        // Duplicate completion returns ALREADY_COMPLETED
        const dup2 = yield* mux.completeThread({
          threadId: ThreadId.make("thread-2"),
          response: "Duplicate 2",
        });
        expect(dup2.ok).toBe(false);
        if (!dup2.ok) expect(dup2.errorCode).toBe("ALREADY_COMPLETED");

        const c3 = yield* mux.completeThread({
          threadId: ThreadId.make("thread-3"),
          response: "Answer 3",
        });
        expect(c3.ok).toBe(true);
        expect(yield* Deferred.await(s2.completion)).toEqual({
          status: "completed",
          response: "Answer 2",
        });
        expect(yield* Deferred.await(s3.completion)).toEqual({
          status: "completed",
          response: "Answer 3",
        });

        const snap = yield* mux.getSnapshot();
        expect(snap.violations).toEqual({
          unknownThread: 1,
          threadNotActive: 1,
          alreadyCompleted: 1,
          threadCancelled: 1,
          emptyResponse: 1,
          poolMismatch: 0,
        });
      }),
  );

  it.effect(
    "drains queued turns on rotation and re-dispatches ONLY active uncompleted turns on crash recovery",
    () =>
      Effect.gen(function* () {
        const mux = yield* makeSharedThreadMultiplexer({
          poolId,
          instanceId,
          initialMaxActiveThreads: 2,
        });

        yield* mux.submitTurn(makeSubmission(1));
        yield* mux.submitTurn(makeSubmission(2));
        yield* mux.submitTurn(makeSubmission(3));

        // Announce initial active threads
        yield* mux.listActiveThreads();
        expect((yield* mux.getStatus()).newlyAdmitted).toHaveLength(0);

        // Complete thread-1 -> thread-3 gets admitted; submit thread-4 (queued)
        yield* mux.completeThread({ threadId: ThreadId.make("thread-1"), response: "Done 1" });
        yield* mux.submitTurn(makeSubmission(4));

        // Crash recovery: marks ONLY currently active uncompleted threads (thread-2, thread-3)
        const redispatch = yield* mux.markAllActiveForRedispatch();
        expect(redispatch.map((t) => t.threadId)).toEqual(["thread-2", "thread-3"]);

        // Rotation drain: extracts queued thread-4 for successor pool, keeps active thread-2 & thread-3
        const drained = yield* mux.beginDraining({ extractQueued: true });
        expect(drained.activeCount).toBe(2);
        expect(drained.migratedSubmissions.map((s) => s.threadId)).toEqual(["thread-4"]);
      }),
  );
});
