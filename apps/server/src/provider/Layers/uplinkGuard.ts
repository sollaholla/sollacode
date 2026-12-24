// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Paces raw uploads outside the Effect runtime, like the proxy.
import * as NodeNet from "node:net";

/**
 * Keeps uploads from backing up the internet connection.
 *
 * Many routers queue whatever they can't send yet. One upload at full speed
 * then delays everything else on the connection by a second or more. While
 * uploads run, this times how long a new connection to the same service takes.
 * When that rises well above its usual value the queue is filling, so uploads
 * slow down until it drains, then speed up again.
 *
 * Nothing here assumes a connection speed: the rate comes from what was really
 * sent just before. Where the delay never rises, uploads are never slowed. Where
 * slowing down doesn't lower it, because the computer moved to a slower network
 * for example, that delay becomes the usual one and the limit is lifted.
 */

const TICK_MS = 2_000;
const PROBE_TIMEOUT_MS = 3_000;
/** Above normal variation on Wi-Fi and mobile links, below what feels slow. */
const QUEUED_DELAY_MS = 150;
/** The usual delay is the lowest of this many recent probes, about ten minutes. */
const BASELINE_PROBES = 300;
const SLOW_DOWN = 0.6;
const SPEED_UP = 1.25;
/** Lifted once the limit is this far above what uploads actually use. */
const LIFT_AT = 4;
/** Slowed down this long without an effect: something else causes the delay. */
const GIVE_UP_AFTER_TICKS = 5;
/** Uploads always keep moving at least this fast. */
const MIN_BYTES_PER_SECOND = 64 * 1024;

export interface UplinkGuard {
  /** Call when an upload starts; call what it returns when the upload ends. */
  readonly begin: () => () => void;
  /** Waits until `bytes` more may be sent. Returns at once while unlimited. */
  readonly waitForRoom: (bytes: number) => Promise<void>;
  readonly bytesPerSecond: () => number;
}

export function makeUplinkGuard(options: {
  /** Milliseconds a new connection took, or null when it could not be measured. */
  readonly probe: () => Promise<number | null>;
  readonly now?: () => number;
}): UplinkGuard {
  const now = options.now ?? (() => performance.now());
  let uploads = 0;
  let limit = Number.POSITIVE_INFINITY;
  let nextAt = 0;
  let sentSinceTick = 0;
  let tickedAt = 0;
  let previousDelay: number | null = null;
  let slowTicks = 0;
  let timer: NodeJS.Timeout | undefined;
  let probes: number[] = [];

  const tick = async () => {
    const delay = await options.probe().catch(() => null);
    const elapsedSeconds = Math.max(0.001, (now() - tickedAt) / 1000);
    const rate = sentSinceTick / elapsedSeconds;
    sentSinceTick = 0;
    tickedAt = now();
    if (delay !== null) {
      probes.push(delay);
      if (probes.length > BASELINE_PROBES) probes.shift();
      // Two slow probes in a row: a single one is ordinary jitter.
      const settled = previousDelay === null ? delay : Math.min(delay, previousDelay);
      previousDelay = delay;
      if (settled - Math.min(...probes) > QUEUED_DELAY_MS) {
        slowTicks += 1;
        if (slowTicks > GIVE_UP_AFTER_TICKS) {
          slowTicks = 0;
          probes = [settled];
          limit = Number.POSITIVE_INFINITY;
        } else {
          limit = Math.max(MIN_BYTES_PER_SECOND, Math.min(limit, rate) * SLOW_DOWN);
        }
      } else if (Number.isFinite(limit)) {
        slowTicks = 0;
        limit *= SPEED_UP;
        if (limit > Math.max(MIN_BYTES_PER_SECOND, rate) * LIFT_AT)
          limit = Number.POSITIVE_INFINITY;
      }
    }
    if (uploads > 0) schedule();
    else timer = undefined;
  };
  const schedule = () => {
    timer = setTimeout(() => void tick(), TICK_MS);
    timer.unref?.();
  };

  return {
    begin: () => {
      uploads += 1;
      if (timer === undefined) {
        sentSinceTick = 0;
        tickedAt = now();
        schedule();
      }
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        uploads -= 1;
      };
    },
    waitForRoom: (bytes) => {
      sentSinceTick += bytes;
      if (!Number.isFinite(limit)) return Promise.resolve();
      const startAt = Math.max(now(), nextAt);
      nextAt = startAt + (bytes / limit) * 1000;
      const waitMs = startAt - now();
      if (waitMs <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        setTimeout(resolve, waitMs);
      });
    },
    bytesPerSecond: () => limit,
  };
}

/** Times a plain TCP connection. Nothing is sent over it. */
export function connectDelayMs(host: string, port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const socket = NodeNet.connect({ host, port });
    const settle = (delay: number | null) => {
      socket.destroy();
      resolve(delay);
    };
    // Slower than any usable link: as clear a sign of a queue as a slow answer.
    socket.setTimeout(PROBE_TIMEOUT_MS, () => settle(PROBE_TIMEOUT_MS));
    socket.once("connect", () => settle(performance.now() - startedAt));
    socket.once("error", () => settle(null));
  });
}
