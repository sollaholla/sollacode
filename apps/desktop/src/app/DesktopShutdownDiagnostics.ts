import { appendDesktopEvent } from "./desktopEventLog.ts";

const LOG_FILE = "desktop-shutdown.ndjson";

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
  appendDesktopEvent(environment, LOG_FILE, diagnostic);
}
