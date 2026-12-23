// @effect-diagnostics nodeBuiltinImport:off - Reads host memory via node:os and one bounded, read-only system tool.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const PROBE_TIMEOUT_MS = 2_000;
export const HOST_MEMORY_CACHE_MS = 15_000;
/** How far free memory must climb past the low mark before new work starts again. */
const RECOVERY_MARGIN_PERCENT = 10;
// macOS counts compressed and reclaimable pages into its reading and starts
// swapping heavily well before it reaches zero.
const DARWIN_LOW_PERCENT = 25;
const DEFAULT_LOW_PERCENT = 10;

export interface HostMemoryReading {
  /** Memory the system can still hand out, reclaimable caches included. */
  readonly freePercent: number;
  /** Below this, more work would push this computer into swapping. */
  readonly lowPercent: number;
}

/** `null` when it cannot be read. Unset outside the real server, so tests never depend on the computer they run on. */
export const HostMemoryProbe = Context.Reference<Effect.Effect<HostMemoryReading | null>>(
  "@t3tools/server/vibe/hostMemory/HostMemoryProbe",
  { defaultValue: () => Effect.succeed(null) },
);

/** Reads `kern.memorystatus_level`. `os.freemem()` misses reclaimable memory on macOS. */
export const parseDarwinFreePercent = (stdout: string): number | null => {
  const text = stdout.trim();
  if (!/^\d{1,3}$/u.test(text)) return null;
  const percent = Number(text);
  return percent <= 100 ? percent : null;
};

const readDarwin = Effect.callback<HostMemoryReading | null>((resume) => {
  const child = NodeChildProcess.execFile(
    "/usr/sbin/sysctl",
    ["-n", "kern.memorystatus_level"],
    { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 },
    (error, stdout) => {
      const freePercent = error ? null : parseDarwinFreePercent(stdout);
      resume(
        Effect.succeed(
          freePercent === null ? null : { freePercent, lowPercent: DARWIN_LOW_PERCENT },
        ),
      );
    },
  );
  return Effect.sync(() => child.kill());
});

const readFromOs = Effect.sync((): HostMemoryReading | null => {
  const total = NodeOS.totalmem();
  return total > 0
    ? { freePercent: (NodeOS.freemem() / total) * 100, lowPercent: DEFAULT_LOW_PERCENT }
    : null;
});

export const HostMemoryProbeLive = Layer.succeed(
  HostMemoryProbe,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Picks the reading for the computer this server runs on.
  NodeOS.platform() === "darwin" ? readDarwin : readFromOs,
);

/**
 * Whether the computer is too short of memory to take on more work. Readings
 * are reused briefly, and a failed one keeps the last answer.
 */
export const makeHostMemoryShort = (probe: Effect.Effect<HostMemoryReading | null>) => {
  let short = false;
  let checkedAtMs = Number.NEGATIVE_INFINITY;
  return Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs - checkedAtMs < HOST_MEMORY_CACHE_MS) return short;
    checkedAtMs = nowMs;
    const reading = yield* probe;
    if (reading !== null) {
      short = reading.freePercent < reading.lowPercent + (short ? RECOVERY_MARGIN_PERCENT : 0);
    }
    return short;
  });
};
