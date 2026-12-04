// @effect-diagnostics nodeBuiltinImport:off - Native shutdown callbacks must write before returning.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";

const LOG_FILE = "desktop-shutdown.ndjson";
const MAX_LOG_BYTES = 64 * 1024;

type ShutdownDiagnostic =
  | { readonly event: "startup" | "before-quit" | "shutdown-handler-settled" | "will-quit" }
  | { readonly event: "process-exit"; readonly exitCode: number }
  | { readonly event: "uncaught-exception"; readonly origin: NodeJS.UncaughtExceptionOrigin }
  | {
      readonly event: "quit-requested";
      readonly source:
        | "main-window-close"
        | "all-windows-closed"
        | "file-menu"
        | "tray-menu"
        | "second-instance-quit-command"
        | "startup-failure"
        | "settings-relaunch"
        | "renderer-recovery";
    }
  | {
      readonly event: "window-close";
      readonly windowId: number;
      readonly parentWindowId: number | null;
      readonly role: "main" | "auxiliary" | "other";
      readonly action: "hide" | "allow" | "quit";
    }
  | {
      readonly event: "preview-popup-close-requested";
      readonly windowId: number;
      readonly source: "tab-cleanup" | "orphan-cleanup";
    }
  | {
      readonly event: "query-session-end" | "session-end";
      readonly windowId: number;
      readonly reasons: ReadonlyArray<"shutdown" | "close-app" | "critical" | "logoff">;
    };

export function recordWindowsDesktopShutdown(
  environment: {
    readonly platform: NodeJS.Platform;
    readonly logDir: string;
    readonly appVersion: string;
  },
  diagnostic: ShutdownDiagnostic,
): void {
  if (environment.platform !== "win32") return;
  const filePath = NodePath.join(environment.logDir, LOG_FILE);
  const line =
    JSON.stringify({
      timestamp: DateTime.formatIso(DateTime.nowUnsafe()),
      pid: process.pid,
      version: environment.appVersion,
      ...diagnostic,
    }) + "\n";

  // Quit and session-end can finish before the batched trace writer flushes.
  // Keep a small local record and never let a log failure interrupt shutdown.
  try {
    NodeFS.mkdirSync(environment.logDir, { recursive: true });
    const size = NodeFS.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
    if (size + Buffer.byteLength(line) > MAX_LOG_BYTES) {
      NodeFS.renameSync(filePath, `${filePath}.1`);
    }
    NodeFS.appendFileSync(filePath, line, { mode: 0o600 });
  } catch {
    // The log directory may be unavailable during shutdown.
  }
}
