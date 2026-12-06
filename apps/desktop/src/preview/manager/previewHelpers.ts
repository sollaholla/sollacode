import type {
  DesktopPreviewAnnotationTheme,
  DesktopPreviewPointerEvent,
  DesktopPreviewNewTabRequest,
  PreviewAnnotationPayload,
  PreviewAnnotationRect,
  DesktopPreviewRecordingFrame,
  DesktopPreviewRemoteFrame,
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "@t3tools/contracts";
import { BrowserWindow } from "electron";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Metric from "effect/Metric";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";

import { type ScreencastPacer } from "../remoteFrameScreencast.ts";
import { type UserInputHoldState } from "../userInputHold.ts";

import { PreviewOperationError, PreviewManagerError } from "../PreviewErrors.ts";
import { type UserFocusIntent } from "../userInputDeferral.ts";
import {
  MAX_ARTIFACT_SITE_SLUG_LENGTH,
  PICTURE_IN_PICTURE_INITIAL_HEIGHT,
  PICTURE_IN_PICTURE_INITIAL_WIDTH,
  PICTURE_IN_PICTURE_MIN_HEIGHT,
  PICTURE_IN_PICTURE_MIN_WIDTH,
  ZOOM_EPSILON,
  ZOOM_LEVELS,
  type PreviewTabState,
} from "../previewManagerHelpers.ts";

export const previewActivityLeasesCurrent = Metric.gauge("t3_preview_activity_leases_current", {
  description: "Current desktop preview activity leases grouped by consumer type.",
});

export const isRetryableAutomationSnapshotFailure = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
  return [
    "PreviewOperationError",
    "PreviewAutomationEvaluationError",
    "PreviewWebContentsNotFoundError",
    "PreviewWebviewNotInitializedError",
  ].includes(String(error._tag));
};

export const isReplacedGuestSnapshotFailure = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
  return String(error._tag) === "PreviewWebContentsNotFoundError";
};
export const encodeUnknownJson = Schema.encodeUnknownEffect(Schema.UnknownFromJsonString);
export const DEFAULT_ANNOTATION_THEME: DesktopPreviewAnnotationTheme = {
  colorScheme: "light",
  radius: "0.625rem",
  background: "white",
  foreground: "oklch(0.269 0 0)",
  popover: "white",
  popoverForeground: "oklch(0.269 0 0)",
  primary: "oklch(0.488 0.217 264)",
  primaryForeground: "white",
  muted: "rgb(0 0 0 / 4%)",
  mutedForeground: "oklch(0.556 0 0)",
  accent: "rgb(0 0 0 / 4%)",
  accentForeground: "oklch(0.269 0 0)",
  border: "rgb(0 0 0 / 8%)",
  input: "rgb(0 0 0 / 10%)",
  ring: "oklch(0.488 0.217 264)",
  fontSans: "system-ui, sans-serif",
  fontMono: "ui-monospace, monospace",
};

export const buildPreviewPictureInPictureDataUrl = (): string => {
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    >
    <meta name="color-scheme" content="dark">
    <style>
      html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; background: #111; }
      body { display: grid; place-items: center; }
      img { width: 100%; height: 100%; object-fit: contain; user-select: none; -webkit-user-drag: none; }
    </style>
  </head>
  <body>
    <img id="preview-frame" alt="Live browser preview">
    <script>
      const frame = document.getElementById("preview-frame");
      window.previewPictureInPicture.onFrame((next) => {
        frame.src = "data:image/jpeg;base64," + next.data;
      });
    </script>
  </body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

export const fitPictureInPictureContentSize = (
  current: ReadonlyArray<number>,
  aspectRatio: number,
): readonly [width: number, height: number] => {
  const currentWidth = Math.max(1, current[0] ?? PICTURE_IN_PICTURE_INITIAL_WIDTH);
  const currentHeight = Math.max(1, current[1] ?? PICTURE_IN_PICTURE_INITIAL_HEIGHT);
  const currentArea = currentWidth * currentHeight;
  let width = Math.sqrt(currentArea * aspectRatio);
  let height = width / aspectRatio;
  const minimumScale = Math.max(
    1,
    PICTURE_IN_PICTURE_MIN_WIDTH / width,
    PICTURE_IN_PICTURE_MIN_HEIGHT / height,
  );
  width *= minimumScale;
  height *= minimumScale;
  return [Math.round(width), Math.round(height)];
};

export const artifactSiteSlug = (rawUrl: string): string => {
  try {
    const url = new URL(rawUrl);
    const slug = url.hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_ARTIFACT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

export interface CdpEvaluationResult {
  readonly result?: {
    readonly value?: unknown;
    readonly description?: string;
    readonly objectId?: string;
  };
  readonly exceptionDetails?: {
    readonly text?: string;
    readonly exception?: { readonly description?: string };
  };
}

export interface PreviewOperationContext {
  readonly operation: string;
  readonly tabId?: string;
  readonly webContentsId?: number;
  readonly artifactPath?: string;
}

export const normalizeCaptureRect = (value: unknown): PreviewAnnotationRect | null => {
  if (typeof value !== "object" || value === null) return null;
  const rect = value as Record<string, unknown>;
  const x = rect["x"];
  const y = rect["y"];
  const width = rect["width"];
  const height = rect["height"];
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    x: Math.max(0, Math.floor(x)),
    y: Math.max(0, Math.floor(y)),
    width: Math.max(1, Math.ceil(width)),
    height: Math.max(1, Math.ceil(height)),
  };
};

export const captureAnnotationScreenshot = (
  tabId: string,
  wc: Electron.WebContents,
  cropRect: PreviewAnnotationRect | null,
): Effect.Effect<PreviewAnnotationPayload["screenshot"], PreviewManagerError> =>
  Effect.tryPromise({
    try: () =>
      wc.capturePage(
        cropRect
          ? {
              x: cropRect.x,
              y: cropRect.y,
              width: cropRect.width,
              height: cropRect.height,
            }
          : undefined,
      ),
    catch: (cause) =>
      new PreviewOperationError({
        operation: "captureAnnotationScreenshot",
        tabId,
        webContentsId: wc.id,
        cause,
      }),
  }).pipe(
    Effect.map((image) => {
      const size = image.getSize();
      return {
        dataUrl: image.toDataURL(),
        width: size.width,
        height: size.height,
        cropRect: cropRect ?? { x: 0, y: 0, width: size.width, height: size.height },
      };
    }),
  );

export const findZoomStep = (current: number): number => {
  const index = ZOOM_LEVELS.findIndex(
    (level) => Math.abs(level - current) < ZOOM_EPSILON || level > current,
  );
  if (index < 0) return ZOOM_LEVELS.length - 1;
  return Math.abs(ZOOM_LEVELS[index]! - current) < ZOOM_EPSILON ? index : index - 1;
};

export const nextZoomLevel = (current: number, direction: "in" | "out"): number => {
  const step = findZoomStep(current);
  if (direction === "in") {
    return ZOOM_LEVELS[Math.min(step + 1, ZOOM_LEVELS.length - 1)] ?? current;
  }
  return ZOOM_LEVELS[Math.max(step - 1, 0)] ?? current;
};

export type Listener = (tabId: string, state: PreviewTabState) => Effect.Effect<void>;
export type VideoSourceListener = (tabId: string) => Effect.Effect<void>;
export type RecordingFrameListener = (frame: DesktopPreviewRecordingFrame) => Effect.Effect<void>;
export type RemoteFrameListener = (frame: DesktopPreviewRemoteFrame) => Effect.Effect<void>;
export type NewTabRequestListener = (request: DesktopPreviewNewTabRequest) => Effect.Effect<void>;

/**
 * A tab a remote viewer is watching. Its screencast runs on the tab's control
 * session for as long as the session lives; `webContentsId` is the guest it
 * was started on, so a replaced guest is noticed and the screencast restarted.
 */
export interface RemoteFrameSession {
  readonly maxWidth: number;
  readonly maxHeight: number;
  webContentsId: number | null;
  pacer: ScreencastPacer | null;
}

/**
 * The stage a watched background tab rests on: it keeps the guest drawing at
 * the compositor alpha (see `snapshotStageId`) so its screencast has frames.
 */
export const REMOTE_VIEW_STAGE_ID = "remote-view";
export const REMOTE_VIEW_LEASE_ID = "remote-view";

export type PreviewInputSignal =
  | {
      readonly kind: "pointer";
      readonly x: number;
      readonly y: number;
      readonly button: number;
      readonly directNewTabUrl?: string | null;
    }
  | {
      readonly kind: "key";
      readonly key: string;
      readonly code: string;
      /** A keyboard auto-repeat rather than a fresh press. */
      readonly repeat?: boolean;
      readonly directNewTabUrl?: string | null;
    }
  /**
   * The guest's own editor (the annotation comment box the pick preload
   * draws) gained or lost focus. While it holds focus every key belongs to
   * the guest, whatever the user's last click said about focus intent.
   */
  | { readonly kind: "editor-focus"; readonly focused: boolean };

export interface ManagedListeners {
  readonly scope: Scope.Closeable;
  /** Completes before this guest is detached, replaced, closed, or destroyed. */
  readonly unavailable: Deferred.Deferred<void>;
}

export interface PopupWindowSession {
  readonly window: BrowserWindow;
  readonly webContents: Electron.WebContents;
  readonly sourceWebContentsId: number;
}

export type FrameCaptureConsumer = "picture-in-picture" | "recording";

export interface FrameCaptureSession {
  readonly scope: Scope.Closeable;
  readonly consumers: ReadonlySet<FrameCaptureConsumer>;
}

export interface PictureInPictureSession {
  readonly window: BrowserWindow;
  readonly webContentsId: number;
  readonly ready: Deferred.Deferred<void, PreviewManagerError>;
  readonly initializationScope: Scope.Closeable;
}

export interface PickSession {
  readonly cancel: Effect.Effect<void>;
}

export interface BrowserControlSession {
  readonly webContentsId: number;
  readonly semaphore: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  debuggerAttachedByManager: boolean;
  detachRequested: boolean;
  /**
   * Cross-origin iframes this session has auto-attached to, by frame id
   * (a frame target's id is its frame id), so mouse input can be sent to the
   * frame directly. See `frameInputRouting.ts`.
   */
  readonly frameSessions: Map<string, string>;
  /** Sessions ("" for the page itself) that already auto-attach their iframes. */
  readonly frameAutoAttachSessions: Set<string>;
  readonly onMessage: (
    event: Electron.Event,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ) => void;
  readonly onDetach: (event: Electron.Event, reason: string) => void;
}

export interface PlaywrightExecutionContext {
  readonly webContentsId: number;
  readonly executionContextId: number;
}

export interface DebuggerEvaluationOptions {
  readonly returnByValue: boolean;
  readonly awaitPromise?: boolean;
  readonly userGesture?: boolean;
  readonly contextId?: number | undefined;
  /** Evaluate in an auto-attached child session, such as a cross-origin iframe. */
  readonly sessionId?: string | undefined;
}

export interface BrowserDiagnostics {
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  /** Failed or challenged network requests surfaced in `automationSnapshot`. */
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  /** Live in-app Network drawer entries (failed/challenged + interactive XHR/Fetch/Document). */
  readonly liveNetworkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly requests: ReadonlyMap<string, { url: string; method: string }>;
}

export const MAX_DIAGNOSTIC_TEXT_CHARS = 2_048;
export const MAX_DIAGNOSTIC_SOURCE_CHARS = 512;
export const MAX_DIAGNOSTIC_URL_CHARS = 2_048;
export const MAX_DIAGNOSTIC_ERROR_CHARS = 512;

export function boundDiagnosticString(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}

export function emptyBrowserDiagnostics(): BrowserDiagnostics {
  return {
    consoleEntries: [],
    networkEntries: [],
    liveNetworkEntries: [],
    requests: new Map(),
  };
}

export function isInteractiveCdpResourceType(resourceType: unknown): boolean {
  return resourceType === "Document" || resourceType === "XHR" || resourceType === "Fetch";
}

export type PointerEventListener = (event: DesktopPreviewPointerEvent) => Effect.Effect<void>;

export interface ExpectedAgentInput {
  readonly signal: PreviewInputSignal;
  readonly expiresAt: number;
}

export interface AppForwardedShortcut {
  readonly key: string;
  readonly code?: string;
  readonly mod: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}

export const APP_FORWARDED_SHORTCUTS: ReadonlyArray<AppForwardedShortcut> = Object.freeze([
  // mod+shift+J → preview.toggle
  { key: "j", code: "KeyJ", mod: true, shift: true, alt: false },
  // mod+shift+C → preview.pickElement
  { key: "c", code: "KeyC", mod: true, shift: true, alt: false },
  // mod+shift+E → preview.toggleDeviceToolbar
  { key: "e", code: "KeyE", mod: true, shift: true, alt: false },
  // mod+alt+I → preview.toggleDevTools
  { key: "i", code: "KeyI", mod: true, shift: false, alt: true },
  // mod+alt+J → preview.toggleConsole
  { key: "j", code: "KeyJ", mod: true, shift: false, alt: true },
  // mod+K → command palette
  { key: "k", code: "KeyK", mod: true, shift: false, alt: false },
  // mod+, → settings (macOS convention)
  { key: ",", code: "Comma", mod: true, shift: false, alt: false },
  // mod+W → close tab/panel
  { key: "w", code: "KeyW", mod: true, shift: false, alt: false },
]);

export const LEGACY_CONSOLE_LEVELS = ["debug", "info", "warning", "error"] as const;

export function parseWebContentsConsoleMessage(
  first: unknown,
  legacyLevel?: unknown,
  legacyMessage?: unknown,
  legacyLine?: unknown,
  legacySourceId?: unknown,
): Omit<PreviewAutomationConsoleEntry, "timestamp"> | null {
  if (typeof first === "object" && first !== null && "message" in first) {
    const details = first as {
      readonly level?: unknown;
      readonly message?: unknown;
      readonly lineNumber?: unknown;
      readonly sourceId?: unknown;
    };
    const text =
      typeof details.message === "string" ? details.message : String(details.message ?? "");
    const level =
      typeof details.level === "string"
        ? details.level
        : typeof details.level === "number"
          ? (LEGACY_CONSOLE_LEVELS[details.level] ?? "log")
          : "log";
    const sourceId = typeof details.sourceId === "string" ? details.sourceId.trim() : "";
    const lineNumber =
      typeof details.lineNumber === "number" &&
      Number.isFinite(details.lineNumber) &&
      details.lineNumber > 0
        ? details.lineNumber
        : null;
    const source = sourceId ? (lineNumber ? `${sourceId}:${lineNumber}` : sourceId) : "console";
    return {
      level: boundDiagnosticString(level, 32),
      text: boundDiagnosticString(text, MAX_DIAGNOSTIC_TEXT_CHARS),
      source: boundDiagnosticString(source, MAX_DIAGNOSTIC_SOURCE_CHARS),
    };
  }
  if (typeof legacyMessage === "string") {
    const level =
      typeof legacyLevel === "number"
        ? (LEGACY_CONSOLE_LEVELS[legacyLevel] ?? "log")
        : typeof legacyLevel === "string"
          ? legacyLevel
          : "log";
    const sourceId = typeof legacySourceId === "string" ? legacySourceId.trim() : "";
    const lineNumber =
      typeof legacyLine === "number" && Number.isFinite(legacyLine) && legacyLine > 0
        ? legacyLine
        : null;
    const source = sourceId ? (lineNumber ? `${sourceId}:${lineNumber}` : sourceId) : "console";
    return {
      level: boundDiagnosticString(level, 32),
      text: boundDiagnosticString(legacyMessage, MAX_DIAGNOSTIC_TEXT_CHARS),
      source: boundDiagnosticString(source, MAX_DIAGNOSTIC_SOURCE_CHARS),
    };
  }
  return null;
}

export const isPreviewInputSignal = (value: unknown): value is PreviewInputSignal => {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  if (value.kind === "pointer") {
    return (
      "x" in value &&
      typeof value.x === "number" &&
      "y" in value &&
      typeof value.y === "number" &&
      "button" in value &&
      typeof value.button === "number"
    );
  }
  if (value.kind === "editor-focus") {
    return "focused" in value && typeof value.focused === "boolean";
  }
  return (
    value.kind === "key" &&
    "key" in value &&
    typeof value.key === "string" &&
    "code" in value &&
    typeof value.code === "string"
  );
};

/** The page's own session unless a child session is named. */
export const sendDebuggerCommand = (
  wc: Electron.WebContents,
  method: string,
  commandParams: Record<string, unknown> | undefined,
  sessionId: string | undefined,
): Promise<unknown> =>
  sessionId === undefined
    ? wc.debugger.sendCommand(method, commandParams)
    : wc.debugger.sendCommand(method, commandParams, sessionId);

export const inputSignalsMatch = (left: PreviewInputSignal, right: PreviewInputSignal): boolean => {
  if (left.kind !== right.kind) return false;
  if (left.kind === "pointer" && right.kind === "pointer") {
    return (
      Math.abs(left.x - right.x) <= 1 &&
      Math.abs(left.y - right.y) <= 1 &&
      left.button === right.button
    );
  }
  return (
    left.kind === "key" &&
    right.kind === "key" &&
    left.key === right.key &&
    left.code === right.code
  );
};

export type SendCommand = (
  method: string,
  commandParams?: Record<string, unknown>,
  /** A child target's flattened session, such as an auto-attached iframe. */
  sessionId?: string,
) => Effect.Effect<unknown, PreviewManagerError>;

export interface PreviewMutableState {
  mainWindowForPopups: BrowserWindow | null;
  userFocusIntent: UserFocusIntent;
  lastUserGuestClick: { readonly tabId: string; readonly atMs: number } | null;
  forwardedPushToTalkActive: boolean;
  mainWindowFocused: boolean;
  pushToTalkInputActive: boolean;
  pushToTalkInputGeneration: number;
  userInputHold: UserInputHoldState;
  userInputGeneration: number;
  automationForegroundActive: boolean;
  automationForegroundExpiryFiber: Fiber.Fiber<void, never> | undefined;
}

export interface PreviewLateHooks {
  syncPasskeysForGuest: (
    tabId: string,
    wc: Electron.WebContents,
    url: string,
  ) => Effect.Effect<void, never>;
  activateAutomationForegroundForTab: (
    tabId: string,
    wc: Electron.WebContents,
  ) => Effect.Effect<void, PreviewManagerError>;
  refreshRemoteFrame: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
  holdFileChoosersForAgent: (
    tabId: string,
    wc: Electron.WebContents,
    send: SendCommand,
  ) => Effect.Effect<void, PreviewManagerError>;
}

/** What a guest reports about a person signing in. The password never leaves the desktop. */
export type SignInSignal =
  | {
      readonly kind: "username";
      readonly webContentsId: number;
      readonly tabId: string;
      readonly directory: string;
      readonly origin: string;
      readonly username: string;
    }
  | {
      readonly kind: "attempt";
      readonly webContentsId: number;
      readonly tabId: string;
      readonly directory: string;
      readonly origin: string;
      readonly username: string;
      readonly password: string;
    }
  | {
      readonly kind: "page";
      readonly webContentsId: number;
      readonly tabId: string;
      readonly directory: string;
      readonly origin: string;
      readonly hasPasswordField: boolean;
    }
  | { readonly kind: "guest-closed"; readonly webContentsId: number }
  | { readonly kind: "tab-closed"; readonly tabId: string };

/** A runtime tab id is `[environmentId, threadId, epoch, tabId]`; see `previewRuntimeTabId`. */
export function threadIdOfRuntimeTab(tabId: string): string | null {
  try {
    const parsed = JSON.parse(tabId) as unknown;
    return Array.isArray(parsed) && typeof parsed[1] === "string" ? parsed[1] : null;
  } catch {
    return null;
  }
}
