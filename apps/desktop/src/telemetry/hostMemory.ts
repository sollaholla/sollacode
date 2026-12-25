import type { DesktopHostMemory } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** The two fields of Electron's `process.getSystemMemoryInfo()` that matter here, in KiB. */
export interface SystemMemoryInfo {
  readonly swapFree: number;
  readonly swapTotal: number;
}

/**
 * Reads the computer's memory, or `null` where nothing is measured. `layer` sets it
 * on Windows only, so tests and other systems never sample.
 */
export const HostMemoryReader = Context.Reference<Effect.Effect<SystemMemoryInfo> | null>(
  "@t3tools/desktop/telemetry/hostMemory/HostMemoryReader",
  { defaultValue: () => null },
);

/**
 * One cheap system call that starts no process. On Windows, Electron fills
 * `swapFree` and `swapTotal` from `GlobalMemoryStatusEx`, where they are what can
 * still be promised and the commit limit, physical memory included. Room a page
 * file may still grow into is not reported, so it is not counted.
 */
export const layer = Layer.effect(
  HostMemoryReader,
  Effect.map(HostProcessPlatform, (platform) =>
    platform === "win32" ? Effect.sync(() => process.getSystemMemoryInfo()) : null,
  ),
);

/** The message for the server, or `null` for a reading that makes no sense: a bad message would end its stream. */
export function hostMemoryMessage(
  { swapFree, swapTotal }: SystemMemoryInfo,
  sampledAtUnixMs: number,
): DesktopHostMemory | null {
  const availableCommitBytes = Math.round(swapFree * 1024);
  const commitLimitBytes = Math.round(swapTotal * 1024);
  if (
    !Number.isSafeInteger(availableCommitBytes) ||
    !Number.isSafeInteger(commitLimitBytes) ||
    commitLimitBytes <= 0 ||
    availableCommitBytes < 0 ||
    availableCommitBytes > commitLimitBytes
  )
    return null;
  return {
    version: 1,
    type: "desktopHostMemory",
    sampledAtUnixMs,
    availableCommitBytes,
    commitLimitBytes,
  };
}
