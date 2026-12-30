import { VibeItemId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import type { VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import {
  type ComputerWaits,
  VIBE_RUNNER_ATTEMPT_MAX_MS,
  VIBE_RUNNER_ATTEMPT_MS,
  VIBE_RUNNER_RETRY_MAX_MS,
  VIBE_RUNNER_RETRY_MS,
  computerWaitAttemptMs,
  currentComputerWait,
  endComputerWait,
  restComputerWait,
} from "./computerWaits.ts";
import type { RunnerGateInput } from "./verification/VibeVerification.ts";

const item = {
  itemId: VibeItemId.make("vibe-item-1"),
  status: "merging",
  submittedAt: "2026-06-01T12:00:00.000Z",
  activeReviewId: null,
} as VibeItemRecord;
const gate = (commit: string) => ({ commit, worktreePath: "/work/tree" }) as RunnerGateInput;

describe("computer waits", () => {
  it("asks less and less often, with more time each time, up to a limit", () => {
    const waits: ComputerWaits = new Map();
    const rests: Array<number> = [];
    const limits: Array<number> = [];
    for (let attempt = 0; attempt < 400; attempt++) {
      const wait = restComputerWait(waits, item, gate("a"), 1_000);
      rests.push(wait.retryAtMs - 1_000);
      limits.push(computerWaitAttemptMs(wait));
    }
    assert.deepStrictEqual(rests.slice(0, 3), [
      VIBE_RUNNER_RETRY_MS,
      2 * VIBE_RUNNER_RETRY_MS,
      4 * VIBE_RUNNER_RETRY_MS,
    ]);
    assert.deepStrictEqual(limits.slice(0, 2), [
      VIBE_RUNNER_ATTEMPT_MS,
      2 * VIBE_RUNNER_ATTEMPT_MS,
    ]);
    assert.strictEqual(rests.at(-1), VIBE_RUNNER_RETRY_MAX_MS);
    assert.strictEqual(limits.at(-1), VIBE_RUNNER_ATTEMPT_MAX_MS);
  });

  it("starts from the short limits for another commit, and keeps how long it waited", () => {
    const waits: ComputerWaits = new Map();
    restComputerWait(waits, item, gate("a"), 1_000);
    restComputerWait(waits, item, gate("a"), 2_000);
    const wait = restComputerWait(waits, item, gate("b"), 3_000);
    assert.strictEqual(wait.sinceMs, 1_000);
    assert.strictEqual(wait.retryAtMs, 3_000 + VIBE_RUNNER_RETRY_MS);
    assert.strictEqual(computerWaitAttemptMs(wait), VIBE_RUNNER_ATTEMPT_MS);
  });

  it("belongs to one hand-in, review or merge", () => {
    const waits: ComputerWaits = new Map();
    let stopped = 0;
    restComputerWait(waits, item, gate("a"), 1_000).stop = () => stopped++;
    const reviewing: VibeItemRecord = { ...item, status: "reviewing" };
    assert.ok(currentComputerWait(waits, item));
    assert.isUndefined(currentComputerWait(waits, reviewing));

    // The next step waits on its own, and the old attempt stops.
    assert.strictEqual(restComputerWait(waits, reviewing, gate("a"), 9_000).sinceMs, 9_000);
    assert.strictEqual(stopped, 1);
    assert.isTrue(endComputerWait(waits, item.itemId));
    assert.isUndefined(currentComputerWait(waits, reviewing));
    assert.isFalse(endComputerWait(waits, item.itemId));
  });
});
