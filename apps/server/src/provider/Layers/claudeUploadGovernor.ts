// @effect-diagnostics globalTimers:off - Abort-aware queue timers run outside the Effect runtime, like the proxy's retry delays.
// @effect-diagnostics globalDate:off - Queue-wait timing is wall-clock telemetry on the same non-Effect path.
import * as NodeTimers from "node:timers";

import { remoteDeviceActivity } from "../../http/remoteDeviceActivity.ts";

/**
 * Serializes large Claude upstream uploads across every session in the
 * process.
 *
 * The Claude transport proxy buffers each request body and forwards it with
 * `fetch`. Nothing limited how many of those uploads ran at once, so a burst
 * of image-heavy chats (one chat alone was measured holding 20 subagents with
 * 5–13 MB of base64 pictures each) filled the whole uplink, pushed bufferbloat
 * latency from 33 ms to ~1.7 s, and starved every other chat's small
 * interactive requests.
 *
 * Small requests always pass immediately. Others take one of a few
 * process-wide slots, FIFO. Taking turns gets the same amount through, but
 * leaves a fair share for everything else: connections compete one against
 * one, so a phone next to twenty uploads got about a twentieth of the uplink.
 *
 * A slot is released as soon as the body has been sent, when the attempt fails
 * or is aborted, or at the latest after a size-derived hold.
 * Waiters admit themselves after a capped queue wait instead of failing — a
 * queue can only delay a request, never kill it, because the CLI's first-byte
 * deadline is final.
 */

export const CLAUDE_LARGE_UPLOAD_THRESHOLD_BYTES = 64 * 1024;
export const CLAUDE_MAX_CONCURRENT_LARGE_UPLOADS = 2;
/** While a phone or another computer waits for this one, so it gets at least half. */
export const CLAUDE_MAX_CONCURRENT_UPLOADS_WHILE_REMOTE_LOADS = 1;
export const CLAUDE_UPLOAD_QUEUE_WAIT_CAP_MS = 60_000;
/**
 * Minimum spacing between over-limit admissions. Waiters that queued together
 * hit the wait cap together; without pacing they would all upload at once —
 * the exact burst the governor exists to prevent.
 */
export const CLAUDE_UPLOAD_OVER_CAP_SPACING_MS = 5_000;
/**
 * Hard ceiling on one waiter's total queue time, pacing included. The CLI's
 * first-byte deadline budgets for exactly this number, so the governor can
 * delay a request by at most this much and never kill one.
 */
export const CLAUDE_UPLOAD_QUEUE_MAX_TOTAL_WAIT_MS = 180_000;
/** Floor for the assumed sustained upload rate when deriving the hold cap. */
const ASSUMED_MIN_UPLOAD_BYTES_PER_SECOND = 250_000;
const MIN_SLOT_HOLD_MS = 15_000;
const MAX_SLOT_HOLD_MS = 240_000;

/** How long a slot may be held before it frees itself. */
export function uploadSlotHoldMs(bytes: number): number {
  const transferMs = (Math.max(0, bytes) / ASSUMED_MIN_UPLOAD_BYTES_PER_SECOND) * 1000;
  return Math.min(MAX_SLOT_HOLD_MS, Math.max(MIN_SLOT_HOLD_MS, Math.round(transferMs)));
}

export interface ClaudeUploadSlot {
  /** Whether this request counted against the large-upload slots. */
  readonly large: boolean;
  /** Milliseconds spent waiting behind other large uploads. 0 for small requests. */
  readonly queuedMs: number;
  /** Idempotent. Call as soon as the upload is known to be finished or dead. */
  readonly release: () => void;
}

export interface ClaudeUploadGovernor {
  /**
   * Waits for an upload slot. Resolves immediately for small requests and
   * rejects only when `signal` aborts while still queued.
   */
  readonly acquire: (bytes: number, signal: AbortSignal) => Promise<ClaudeUploadSlot>;
  /** Large uploads currently holding a slot (may briefly exceed the limit after a queue-wait admission). */
  readonly activeCount: () => number;
  /** Large uploads currently waiting for a slot. */
  readonly queuedCount: () => number;
}

interface Waiter {
  readonly bytes: number;
  readonly resolve: (slot: ClaudeUploadSlot) => void;
  readonly reject: (reason: unknown) => void;
  readonly enqueuedAtMs: number;
  readonly signal: AbortSignal;
  onAbort: () => void;
  waitCapTimer: NodeJS.Timeout;
}

export function makeClaudeUploadGovernor(options?: {
  /** A function is asked again at every admission. */
  readonly maxConcurrentLargeUploads?: number | (() => number);
  readonly largeUploadThresholdBytes?: number;
  readonly maxQueueWaitMs?: number;
  readonly maxSlotHoldMs?: (bytes: number) => number;
  readonly overCapSpacingMs?: number;
  readonly maxTotalQueueWaitMs?: number;
}): ClaudeUploadGovernor {
  const limit = options?.maxConcurrentLargeUploads ?? CLAUDE_MAX_CONCURRENT_LARGE_UPLOADS;
  const maxConcurrent = () => Math.max(1, typeof limit === "function" ? limit() : limit);
  const thresholdBytes = options?.largeUploadThresholdBytes ?? CLAUDE_LARGE_UPLOAD_THRESHOLD_BYTES;
  const maxQueueWaitMs = options?.maxQueueWaitMs ?? CLAUDE_UPLOAD_QUEUE_WAIT_CAP_MS;
  const overCapSpacingMs = options?.overCapSpacingMs ?? CLAUDE_UPLOAD_OVER_CAP_SPACING_MS;
  const maxTotalWaitMs = Math.max(
    maxQueueWaitMs,
    options?.maxTotalQueueWaitMs ?? CLAUDE_UPLOAD_QUEUE_MAX_TOTAL_WAIT_MS,
  );
  const slotHoldMs = options?.maxSlotHoldMs ?? uploadSlotHoldMs;

  let active = 0;
  let lastOverCapAdmissionMs = 0;
  const queue: Waiter[] = [];

  const makeSlot = (bytes: number, queuedMs: number): ClaudeUploadSlot => {
    active += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      NodeTimers.clearTimeout(holdTimer);
      active -= 1;
      admitNext();
    };
    // A wedged connection may never finish sending. The hold cap frees the
    // uplink for the next waiter.
    const holdTimer = NodeTimers.setTimeout(release, slotHoldMs(bytes));
    holdTimer.unref?.();
    return { large: true, queuedMs, release };
  };

  const dropWaiter = (waiter: Waiter) => {
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    NodeTimers.clearTimeout(waiter.waitCapTimer);
  };

  const admitNext = () => {
    while (queue.length > 0) {
      if (active >= maxConcurrent()) return;
      const waiter = queue.shift();
      if (!waiter) return;
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      NodeTimers.clearTimeout(waiter.waitCapTimer);
      waiter.resolve(makeSlot(waiter.bytes, Date.now() - waiter.enqueuedAtMs));
    }
  };

  return {
    acquire: (bytes, signal) => {
      if (signal.aborted) return Promise.reject(toAbortError(signal.reason));
      if (bytes < thresholdBytes) {
        return Promise.resolve({ large: false, queuedMs: 0, release: () => undefined });
      }
      if (active < maxConcurrent()) {
        return Promise.resolve(makeSlot(bytes, 0));
      }
      return new Promise<ClaudeUploadSlot>((resolve, reject) => {
        const waiter: Waiter = {
          bytes,
          resolve,
          reject,
          enqueuedAtMs: Date.now(),
          signal,
          onAbort: () => {
            dropWaiter(waiter);
            reject(toAbortError(signal.reason));
          },
          // The queue must only ever delay a request: the CLI's first-byte
          // deadline is final, so an over-limit admission beats a dead turn.
          // Paced, though — co-queued waiters cap out together, and admitting
          // them as one burst would recreate the saturation being prevented.
          waitCapTimer: NodeTimers.setTimeout(function fireWaitCap() {
            const waitedMs = Date.now() - waiter.enqueuedAtMs;
            const sinceLast = Date.now() - lastOverCapAdmissionMs;
            // Pacing yields only until the total-wait ceiling; past it the
            // waiter is admitted no matter what, so queueing stays a bounded
            // delay the CLI's first-byte deadline already budgets for.
            if (sinceLast < overCapSpacingMs && waitedMs < maxTotalWaitMs) {
              waiter.waitCapTimer = NodeTimers.setTimeout(
                fireWaitCap,
                Math.min(overCapSpacingMs - sinceLast, maxTotalWaitMs - waitedMs),
              );
              waiter.waitCapTimer.unref?.();
              return;
            }
            lastOverCapAdmissionMs = Date.now();
            dropWaiter(waiter);
            resolve(makeSlot(bytes, Date.now() - waiter.enqueuedAtMs));
          }, maxQueueWaitMs),
        };
        waiter.waitCapTimer.unref?.();
        signal.addEventListener("abort", waiter.onAbort, { once: true });
        queue.push(waiter);
      });
    },
    activeCount: () => active,
    queuedCount: () => queue.length,
  };
}

function toAbortError(reason: unknown): unknown {
  return reason ?? new Error("Claude upload aborted while waiting for an upload slot.");
}

/** One governor per process: the uplink the slots protect is shared by every chat. */
export const defaultClaudeUploadGovernor = makeClaudeUploadGovernor({
  maxConcurrentLargeUploads: () =>
    remoteDeviceActivity.isLoading()
      ? CLAUDE_MAX_CONCURRENT_UPLOADS_WHILE_REMOTE_LOADS
      : CLAUDE_MAX_CONCURRENT_LARGE_UPLOADS,
});
