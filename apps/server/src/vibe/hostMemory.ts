// @effect-diagnostics nodeBuiltinImport:off - Reads host memory via node:os and one bounded, read-only system tool.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { DesktopTelemetryReceiver } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

const PROBE_TIMEOUT_MS = 2_000;
export const HOST_MEMORY_CACHE_MS = 15_000;
/** How far free memory must climb past the low mark before new work starts again. */
const RECOVERY_MARGIN_PERCENT = 10;
// macOS counts compressed and reclaimable pages into its reading and starts
// swapping heavily well before it reaches zero.
const DARWIN_LOW_PERCENT = 25;
const DEFAULT_LOW_PERCENT = 10;
const GIB = 1024 ** 3;
/** Room for a few compilers to start at once, scaled down on smaller computers. */
const MAX_LOW_COMMIT_BYTES = 10 * GIB;
const LOW_COMMIT_SHARE = 1 / 8;
const COMMIT_RECOVERY_FACTOR = 1.5;

/**
 * What Windows can still promise to programs, out of physical memory plus the
 * page file. It refuses memory once this runs out, however much physical memory
 * is free. A page file that may still grow counts at its present size.
 */
export interface HostCommitMemory {
  readonly availableBytes: number;
  readonly limitBytes: number;
}

export interface HostMemoryReading {
  /** Memory the system can still hand out, reclaimable caches included. */
  readonly freePercent: number;
  /** Below this, more work would push this computer into swapping. */
  readonly lowPercent: number;
  /** Windows only, and absent until the desktop app has sent a reading. */
  readonly commit?: HostCommitMemory;
}

/** New work waits below `lowBytes` and starts again at `resumeBytes`. `null` for a reading that makes no sense. */
export const commitMarks = ({ availableBytes, limitBytes }: HostCommitMemory) => {
  if (!(limitBytes > 0 && availableBytes >= 0 && availableBytes <= limitBytes)) return null;
  const lowBytes = Math.min(MAX_LOW_COMMIT_BYTES, limitBytes * LOW_COMMIT_SHARE);
  return { lowBytes, resumeBytes: lowBytes * COMMIT_RECOVERY_FACTOR };
};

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

/** Only Windows refuses memory at a commit limit, so only there the desktop app's reading counts. */
export const selectHostMemoryProbe = (
  platform: NodeJS.Platform,
  readings: {
    readonly darwin: Effect.Effect<HostMemoryReading | null>;
    readonly os: Effect.Effect<HostMemoryReading | null>;
    readonly commit: Effect.Effect<Option.Option<HostCommitMemory>>;
  },
): Effect.Effect<HostMemoryReading | null> => {
  if (platform === "darwin") return readings.darwin;
  if (platform !== "win32") return readings.os;
  return Effect.zipWith(readings.os, readings.commit, (physical, commit) =>
    physical === null || Option.isNone(commit) ? physical : { ...physical, commit: commit.value },
  );
};

export const HostMemoryProbeLive = Layer.effect(
  HostMemoryProbe,
  Effect.map(DesktopTelemetryReceiver, (desktop) =>
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Picks the reading for the computer this server runs on.
    selectHostMemoryProbe(NodeOS.platform(), {
      darwin: readDarwin,
      os: readFromOs,
      // The last reading the desktop app sent: nothing to start, wait for or time out.
      commit: Effect.map(
        desktop.hostMemory,
        Option.map(({ availableCommitBytes, commitLimitBytes }) => ({
          availableBytes: availableCommitBytes,
          limitBytes: commitLimitBytes,
        })),
      ),
    }),
  ),
);

/**
 * Whether the computer is too short of memory to take on more work. Readings
 * are reused briefly, and a failed one keeps the last answer. Physical and
 * promisable memory each recover past their own mark. `promisable` leaves
 * physical memory out, so it is never true outside Windows.
 */
export const makeHostMemoryShort = (probe: Effect.Effect<HostMemoryReading | null>) => {
  let physicalShort = false;
  let commitShort = false;
  let checkedAtMs = Number.NEGATIVE_INFINITY;
  const check = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs - checkedAtMs < HOST_MEMORY_CACHE_MS) return;
    checkedAtMs = nowMs;
    const reading = yield* probe;
    if (reading !== null) {
      physicalShort =
        reading.freePercent < reading.lowPercent + (physicalShort ? RECOVERY_MARGIN_PERCENT : 0);
      const marks = reading.commit ? commitMarks(reading.commit) : null;
      if (reading.commit && marks) {
        commitShort =
          reading.commit.availableBytes < (commitShort ? marks.resumeBytes : marks.lowBytes);
      }
    }
  });
  return {
    any: Effect.map(check, () => physicalShort || commitShort),
    promisable: Effect.map(check, () => commitShort),
  };
};
