// @effect-diagnostics nodeBuiltinImport:off - Native callbacks must write before the process they report on is gone.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";

/** Each log keeps this much, plus one older file of the same size. */
export const MAX_EVENT_LOG_BYTES = 64 * 1024;

export interface DesktopEventLogEnvironment {
  readonly logDir: string;
  readonly appVersion: string;
}

/**
 * Appends one line to a small local log that survives a restart. It writes at
 * once, because quitting or a crash can come before the batched trace writer
 * flushes, and a log failure never interrupts the caller.
 */
export function appendDesktopEvent(
  environment: DesktopEventLogEnvironment,
  fileName: string,
  event: Readonly<Record<string, unknown>>,
): void {
  const filePath = NodePath.join(environment.logDir, fileName);
  const line =
    JSON.stringify({
      timestamp: DateTime.formatIso(DateTime.nowUnsafe()),
      pid: process.pid,
      version: environment.appVersion,
      ...event,
    }) + "\n";
  try {
    NodeFS.mkdirSync(environment.logDir, { recursive: true });
    const size = NodeFS.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
    if (size + Buffer.byteLength(line) > MAX_EVENT_LOG_BYTES) {
      NodeFS.renameSync(filePath, `${filePath}.1`);
    }
    NodeFS.appendFileSync(filePath, line, { mode: 0o600 });
  } catch {
    // The log directory may be unavailable, most often during shutdown.
  }
}
