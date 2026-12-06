// @effect-diagnostics globalDate:off - Electron webRequest callbacks are
// synchronous with no Effect context to draw a clock from.
import type { Session } from "electron";
import * as Effect from "effect/Effect";

import type { PreviewAutomationNetworkEntry } from "@t3tools/contracts";

import { classifyPreviewNetworkResponse } from "./CloudflareChallenge.ts";
import {
  DESKTOP_DEVELOPMENT_SCHEME,
  DESKTOP_HOST,
  DESKTOP_PRODUCTION_SCHEME,
} from "../electron/ElectronProtocol.ts";

// Permissions granted to preview web content. `clipboard-sanitized-write` is the
// Electron permission behind `navigator.clipboard.writeText()` — note it is NOT
// `clipboard-write`, which is not a valid Electron permission name. Async
// clipboard writes are gated by the permission *check* handler (not only the
// request handler), so both handlers must allow it; otherwise built-in "Copy"
// buttons — e.g. the Next.js / Vercel error overlay — fail with
// `Failed to execute 'writeText' on 'Clipboard': Write permission denied`.
const ALLOWED_PREVIEW_PERMISSIONS: ReadonlySet<string> = new Set([
  "clipboard-read",
  "clipboard-sanitized-write",
  "notifications",
  "geolocation",
]);

const DESKTOP_APP_PROTOCOLS: ReadonlySet<string> = new Set([
  `${DESKTOP_PRODUCTION_SCHEME}:`,
  `${DESKTOP_DEVELOPMENT_SCHEME}:`,
]);

/**
 * The app window capturing a tab's sound for a remote listener. Chromium asks
 * the CAPTURED tab's session about a tab capture, so without this the guest
 * rules below refused it ("NotAllowedError: Permission denied") and remote
 * viewers heard nothing. `securityOrigin` is the frame that asked, which a
 * page inside the tab can never be; pages keep being denied the microphone.
 */
export function isAppTabAudioCapture(permission: string, details: unknown): boolean {
  if (permission !== "media" || typeof details !== "object" || details === null) return false;
  const { securityOrigin, mediaTypes } = details as {
    readonly securityOrigin?: unknown;
    readonly mediaTypes?: ReadonlyArray<unknown>;
  };
  if (!(mediaTypes ?? []).every((type) => type === "audio")) return false;
  if (typeof securityOrigin !== "string") return false;
  try {
    const origin = new URL(securityOrigin);
    return DESKTOP_APP_PROTOCOLS.has(origin.protocol) && origin.hostname === DESKTOP_HOST;
  } catch {
    return false;
  }
}

export interface BrowserSessionNetworkEvent {
  readonly webContentsId: number;
  readonly entry: PreviewAutomationNetworkEntry;
}

const boundDiagnosticString = (value: string, maxChars: number): string =>
  value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;

export function makeBrowserSessionInstrumentation(options: {
  readonly runFork: (effect: Effect.Effect<void>) => unknown;
}) {
  const { runFork } = options;
  /**
   * Permissions already reported as denied, so one stubborn page cannot fill
   * the log with the same line.
   *
   * Agents have hit refusals here that are invisible from inside the page —
   * most recently a repeated "multi-download block" whose actual permission
   * name nobody could name. Electron's typed permission union has no entry for
   * automatic downloads, so rather than allow a guessed string, record what is
   * genuinely being asked for and refused.
   */
  const reportedDeniedPermissions = new Set<string>();
  const networkEventListeners = new Set<(event: BrowserSessionNetworkEvent) => void>();

  const publishNetworkEvent = (event: BrowserSessionNetworkEvent) => {
    for (const listener of networkEventListeners) {
      try {
        listener(event);
      } catch {
        // One bad listener must not break network capture for others.
      }
    }
  };

  const denyPermission = (permission: string): boolean => {
    if (!reportedDeniedPermissions.has(permission)) {
      reportedDeniedPermissions.add(permission);
      runFork(Effect.logWarning("Denied a guest preview permission request.", { permission }));
    }
    return false;
  };

  const attach = (browserSession: Session): void => {
    browserSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
      callback(
        ALLOWED_PREVIEW_PERMISSIONS.has(permission) ||
          isAppTabAudioCapture(permission, details) ||
          denyPermission(permission),
      );
    });
    browserSession.setPermissionCheckHandler(
      (_webContents, permission) =>
        ALLOWED_PREVIEW_PERMISSIONS.has(permission) || denyPermission(permission),
    );
    if (!browserSession.webRequest) return;
    browserSession.webRequest.onCompleted((details) => {
      if (typeof details.webContentsId !== "number" || !/^https?:/i.test(details.url)) {
        return;
      }
      const classification = classifyPreviewNetworkResponse(
        details.statusCode,
        details.responseHeaders,
      );
      const isInteractiveRequest =
        details.resourceType === "xhr" ||
        details.resourceType === "mainFrame" ||
        details.resourceType === "subFrame";
      if (!classification.record && !isInteractiveRequest) return;
      publishNetworkEvent({
        webContentsId: details.webContentsId,
        entry: {
          url: boundDiagnosticString(details.url, 2_048),
          method: boundDiagnosticString(details.method, 32),
          status: details.statusCode,
          failed: classification.failed,
          ...(classification.cfMitigated ? { cfMitigated: true } : {}),
          timestamp: new Date(
            Number.isFinite(details.timestamp) ? details.timestamp : Date.now(),
          ).toISOString(),
        },
      });
    });
    browserSession.webRequest.onErrorOccurred((details) => {
      if (
        typeof details.webContentsId !== "number" ||
        !/^https?:/i.test(details.url) ||
        details.error === "net::ERR_ABORTED"
      ) {
        return;
      }
      publishNetworkEvent({
        webContentsId: details.webContentsId,
        entry: {
          url: boundDiagnosticString(details.url, 2_048),
          method: boundDiagnosticString(details.method, 32),
          status: null,
          failed: true,
          errorText: boundDiagnosticString(details.error || "Network request failed", 512),
          timestamp: new Date(
            Number.isFinite(details.timestamp) ? details.timestamp : Date.now(),
          ).toISOString(),
        },
      });
    });
  };

  return {
    attach,
    onNetworkEvent: (listener: (event: BrowserSessionNetworkEvent) => void) => {
      networkEventListeners.add(listener);
    },
  };
}
