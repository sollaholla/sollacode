import { describe, expect, it } from "vite-plus/test";

import { makeClaudeUploadGovernor, uploadSlotHoldMs } from "./claudeUploadGovernor.ts";

const LARGE = 4 * 1024 * 1024;
const neverAborts = new AbortController().signal;

async function settled<T>(promise: Promise<T>): Promise<boolean> {
  const marker = Symbol("pending");
  const result = await Promise.race([promise, Promise.resolve(marker)]);
  return result !== marker;
}

describe("claudeUploadGovernor", () => {
  it("shares the large-upload slots across all acquirers", async () => {
    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 2,
      maxQueueWaitMs: 60_000,
    });
    const first = await governor.acquire(LARGE, neverAborts);
    const second = await governor.acquire(LARGE, neverAborts);
    const third = governor.acquire(LARGE, neverAborts);
    expect(await settled(third)).toBe(false);
    expect(governor.activeCount()).toBe(2);
    expect(governor.queuedCount()).toBe(1);

    first.release();
    const granted = await third;
    expect(granted.large).toBe(true);
    expect(governor.activeCount()).toBe(2);
    expect(governor.queuedCount()).toBe(0);
    second.release();
    granted.release();
    expect(governor.activeCount()).toBe(0);
  });

  it("asks for the current limit at every admission", async () => {
    let limit = 2;
    const governor = makeClaudeUploadGovernor({ maxConcurrentLargeUploads: () => limit });
    const first = await governor.acquire(LARGE, neverAborts);
    const second = await governor.acquire(LARGE, neverAborts);
    limit = 1;
    const third = governor.acquire(LARGE, neverAborts);
    first.release();
    expect(await settled(third)).toBe(false);
    second.release();
    (await third).release();
    expect(governor.activeCount()).toBe(0);
  });

  it("lets small requests pass while every large slot is held", async () => {
    const governor = makeClaudeUploadGovernor({ maxConcurrentLargeUploads: 1 });
    const large = await governor.acquire(LARGE, neverAborts);
    const small = await governor.acquire(16 * 1024, neverAborts);
    expect(small.large).toBe(false);
    expect(small.queuedMs).toBe(0);
    expect(governor.activeCount()).toBe(1);
    small.release();
    large.release();
  });

  it("rejects a queued waiter when its request aborts, and frees the queue", async () => {
    const governor = makeClaudeUploadGovernor({ maxConcurrentLargeUploads: 1 });
    const holder = await governor.acquire(LARGE, neverAborts);
    const aborter = new AbortController();
    const queued = governor.acquire(LARGE, aborter.signal);
    expect(governor.queuedCount()).toBe(1);
    aborter.abort(new Error("turn stopped"));
    await expect(queued).rejects.toThrow("turn stopped");
    expect(governor.queuedCount()).toBe(0);
    // The abandoned waiter must not have consumed the slot.
    holder.release();
    const next = await governor.acquire(LARGE, neverAborts);
    next.release();
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const governor = makeClaudeUploadGovernor();
    const aborted = new AbortController();
    aborted.abort(new Error("already stopped"));
    await expect(governor.acquire(LARGE, aborted.signal)).rejects.toThrow("already stopped");
    expect(governor.activeCount()).toBe(0);
  });

  it("admits a waiter past the limit once the queue-wait cap expires", async () => {
    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 1,
      maxQueueWaitMs: 20,
      overCapSpacingMs: 1,
    });
    const holder = await governor.acquire(LARGE, neverAborts);
    const overflow = await governor.acquire(LARGE, neverAborts);
    expect(overflow.large).toBe(true);
    expect(overflow.queuedMs).toBeGreaterThanOrEqual(10);
    expect(governor.activeCount()).toBe(2);
    overflow.release();
    holder.release();
    expect(governor.activeCount()).toBe(0);
  });

  it("admits every co-queued waiter by the total-wait ceiling, pacing or not", async () => {
    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 1,
      maxQueueWaitMs: 20,
      overCapSpacingMs: 200,
      maxTotalQueueWaitMs: 120,
    });
    // Held throughout: all five waiters must come in over the cap, and the
    // 200 ms spacing alone would push the last one to ~800 ms.
    await governor.acquire(LARGE, neverAborts);
    const waiters = await Promise.all(
      Array.from({ length: 5 }, () => governor.acquire(LARGE, neverAborts)),
    );
    for (const slot of waiters) {
      expect(slot.queuedMs).toBeLessThanOrEqual(120 + 100);
      slot.release();
    }
  });

  it("paces over-cap admissions instead of releasing the queue as one burst", async () => {
    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 1,
      maxQueueWaitMs: 20,
      overCapSpacingMs: 120,
    });
    // Held for the whole test: every waiter can only enter via the wait cap.
    await governor.acquire(LARGE, neverAborts);
    const [first, second] = await Promise.all([
      governor.acquire(LARGE, neverAborts),
      governor.acquire(LARGE, neverAborts),
    ]);
    const waits = [first.queuedMs, second.queuedMs].toSorted((a, b) => a - b);
    // Both queued at the same instant and capped at ~20 ms, but the second
    // admission had to wait out the spacing interval after the first.
    expect(waits[1]! - waits[0]!).toBeGreaterThanOrEqual(60);
    first.release();
    second.release();
  });

  it("frees a slot on its own after the size-derived hold cap", async () => {
    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 1,
      maxSlotHoldMs: () => 15,
      maxQueueWaitMs: 60_000,
    });
    // Never released by its owner: simulates headers that never arrive.
    await governor.acquire(LARGE, neverAborts);
    const queued = await governor.acquire(LARGE, neverAborts);
    expect(queued.queuedMs).toBeGreaterThanOrEqual(5);
    queued.release();
    expect(governor.activeCount()).toBe(0);
  });

  it("treats release as idempotent", async () => {
    const governor = makeClaudeUploadGovernor({ maxConcurrentLargeUploads: 2 });
    const slot = await governor.acquire(LARGE, neverAborts);
    slot.release();
    slot.release();
    expect(governor.activeCount()).toBe(0);
  });

  it("derives the hold cap from the request size within fixed bounds", () => {
    expect(uploadSlotHoldMs(0)).toBe(15_000);
    expect(uploadSlotHoldMs(10 * 1024 * 1024)).toBe(41_943);
    expect(uploadSlotHoldMs(1024 * 1024 * 1024)).toBe(240_000);
  });
});
