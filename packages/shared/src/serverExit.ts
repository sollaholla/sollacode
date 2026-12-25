import type { ServerOutOfMemoryExit } from "@t3tools/contracts";

import { formatBytes } from "./formatBytes.ts";

/** 0xE0000008: how Chromium, and so Electron, exits on Windows when memory is refused. */
const WINDOWS_OUT_OF_MEMORY_EXIT_CODE = 3_758_096_392;

/** Every other code stays a number: guessing a reason would mislead. */
export function isOutOfMemoryExitCode(code: number | null): boolean {
  return code === WINDOWS_OUT_OF_MEMORY_EXIT_CODE;
}

/** The exit in words, for the log, the chats it interrupted and the notice after the restart. */
export function describeOutOfMemoryExit(exit: ServerOutOfMemoryExit): string {
  const reason = "Solla Code's server ran out of memory.";
  return exit.availableMemoryBytes === undefined
    ? reason
    : `${reason} At the last reading, Windows could give programs ${formatBytes(exit.availableMemoryBytes)} more.`;
}
