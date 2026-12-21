import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "../baseSchemas.ts";
import {
  PreviewAccountPrompt,
  PreviewAccountPromptAnswer,
  PreviewBrowserProfile,
} from "../previewAccounts.ts";
import type {
  PreviewAccountEvent,
  PreviewAccountLinkInput,
  PreviewAccountSignOutInput,
  PreviewAccountsSnapshot,
  PreviewBrowserProfileInventory,
} from "../previewAccounts.ts";
import {
  PreviewAutomationClickInput,
  PreviewAutomationContextMenuInput,
  PreviewAutomationCredentialFillInput,
  PreviewAutomationDragInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationPressInput,
  PreviewAutomationScrollInput,
  PreviewAutomationSelectOptionInput,
  PreviewAutomationStatus,
  PreviewAutomationTypeInput,
  PreviewAutomationUploadInput,
  PreviewAutomationWaitForDownloadInput,
  PreviewAutomationWaitForDownloadResult,
  PreviewAutomationWaitForInput,
  PreviewCredentialRemoveInput,
  PreviewCredentialSaveInput,
  PreviewDownload,
  PreviewDownloadApproval,
  PreviewPasskeyRemoveInput,
  PreviewPasskeySiteInput,
} from "../previewAutomation.ts";
import type {
  PreviewAutomationConsoleEntry,
  PreviewAutomationContextMenuResult,
  PreviewAutomationCredentialFillResult,
  PreviewAutomationNetworkEntry,
  PreviewAutomationSelectOptionResult,
  PreviewAutomationSnapshot,
  PreviewAutomationUploadResult,
  PreviewCredentialId,
  PreviewCredentialKind,
  PreviewCredentialSummary,
  PreviewPasskeysSnapshot,
} from "../previewAutomation.ts";

/**
 * Renderer-facing snapshot of a desktop preview tab. Mirrors the main-process
 * PreviewTabState shape but uses serialisable primitives only.
 */
export type DesktopPreviewNavStatus =
  | { kind: "Idle" }
  | { kind: "Loading"; url: string; title: string }
  | { kind: "Success"; url: string; title: string }
  | {
      kind: "LoadFailed";
      url: string;
      title: string;
      code: number;
      description: string;
    };

/**
 * Emulated `prefers-color-scheme` for the guest page. "system" clears the
 * override so the page follows the OS appearance.
 */
export type DesktopPreviewColorScheme = "system" | "light" | "dark";

export const DesktopPreviewColorSchemeSchema: Schema.Codec<DesktopPreviewColorScheme> =
  Schema.Literals(["system", "light", "dark"]);

export interface DesktopPreviewTabState {
  tabId: string;
  lastInteractionAt?: string;
  webContentsId: number | null;
  /**
   * Transient main-process request for the renderer to give this guest an
   * on-window compositor surface. Used only while capturing a background tab.
   */
  snapshotStageId: string | null;
  navStatus: DesktopPreviewNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Current zoom factor (1.0 = 100%). */
  zoomFactor: number;
  /** Whether this tab is currently mirrored into a desktop picture-in-picture window. */
  pictureInPicture: boolean;
  colorScheme: DesktopPreviewColorScheme;
  controller: "human" | "agent" | "none" | "waiting-for-user";
  /**
   * The tab an agent is working in, sticky between its individual actions.
   *
   * `controller` is only "agent" for the milliseconds a CDP command is in
   * flight, so a surface that watched it saw nothing between tool calls. This
   * stays set on the last tab an agent drove until it drives a different one,
   * which is what answers "which tab is it in?" while a turn runs.
   */
  agentActive: boolean;
  /**
   * Downloads this tab finished, newest first.
   *
   * Carried on the tab so the notice appears on the tab that fetched the file,
   * and so it survives a reload of the panel: a download that completed while
   * the user was elsewhere is still there when they come back.
   */
  downloads: ReadonlyArray<PreviewDownload>;
  /** Downloads paused until the user allows or denies the site. */
  pendingDownloadApprovals: ReadonlyArray<PreviewDownloadApproval>;
  /** Sign-in questions for this tab; absent when there are none. */
  accountPrompts?: ReadonlyArray<PreviewAccountPrompt>;
  /** Whether the page is making sound right now; absent until it first does. */
  audible?: boolean;
  /** Whether detached DevTools is currently open for this tab. */
  devToolsOpen?: boolean;
  /** Bounded live console entries captured for this tab (newest last). */
  consoleEntries?: ReadonlyArray<PreviewAutomationConsoleEntry>;
  /** Bounded live network entries captured for this tab (newest last). */
  networkEntries?: ReadonlyArray<PreviewAutomationNetworkEntry>;
  updatedAt: string;
}

/**
 * A guest page asked to open a link in another browser tab. The source uses
 * the desktop runtime tab id so the renderer can recover the owning thread
 * before creating the durable preview session.
 */
export interface DesktopPreviewNewTabRequest {
  readonly sourceTabId: string;
  readonly url: string;
  readonly background?: true;
}

/**
 * Privacy-bounded network evidence emitted by the desktop browser host. The
 * renderer correlates the guest webContents id with its runtime preview tab;
 * no cookies, request bodies, response bodies, or header values are included.
 */
export type DesktopPreviewHumanVerificationSignal =
  | {
      readonly kind: "cf-mitigated-challenge";
      readonly webContentsId: number;
      readonly url: string;
      readonly observedAt: string;
      readonly statusCode: number;
    }
  | {
      readonly kind: "cloudflare-reachability";
      readonly webContentsId: number;
      readonly url: string;
      readonly observedAt: string;
      readonly reachable: boolean;
      readonly statusCode: number | null;
      readonly error: string | null;
    };

export const DesktopPreviewTabIdSchema = Schema.String.check(Schema.isTrimmed()).check(
  Schema.isNonEmpty(),
);

/**
 * Desktop preview automation addresses a renderer-local runtime tab id. That
 * id includes the environment, thread, server epoch, and public preview tab
 * id, so it can legitimately exceed the public PreviewTabId length bound.
 */
export const DesktopPreviewAutomationStatusSchema = Schema.Struct({
  ...PreviewAutomationStatus.fields,
  tabId: Schema.NullOr(DesktopPreviewTabIdSchema),
});
export type DesktopPreviewAutomationStatus = typeof DesktopPreviewAutomationStatusSchema.Type;

export const DesktopPreviewAutomationWaitForDownloadResultSchema = Schema.Struct({
  ...PreviewAutomationWaitForDownloadResult.fields,
  tabId: DesktopPreviewTabIdSchema,
});
export type DesktopPreviewAutomationWaitForDownloadResult =
  typeof DesktopPreviewAutomationWaitForDownloadResultSchema.Type;

export const DesktopPreviewNavStatusSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("Idle") }),
  Schema.Struct({
    kind: Schema.Literal("Loading"),
    url: Schema.String,
    title: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("Success"),
    url: Schema.String,
    title: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("LoadFailed"),
    url: Schema.String,
    title: Schema.String,
    code: Schema.Number,
    description: Schema.String,
  }),
]);

export const DesktopPreviewTabStateSchema: Schema.Codec<DesktopPreviewTabState> = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  lastInteractionAt: Schema.optionalKey(Schema.String),
  webContentsId: Schema.NullOr(Schema.Int),
  snapshotStageId: Schema.NullOr(Schema.String),
  navStatus: DesktopPreviewNavStatusSchema,
  canGoBack: Schema.Boolean,
  canGoForward: Schema.Boolean,
  zoomFactor: Schema.Number,
  pictureInPicture: Schema.Boolean,
  colorScheme: DesktopPreviewColorSchemeSchema,
  controller: Schema.Literals(["human", "agent", "none", "waiting-for-user"]),
  agentActive: Schema.Boolean,
  downloads: Schema.Array(PreviewDownload),
  pendingDownloadApprovals: Schema.Array(PreviewDownloadApproval),
  accountPrompts: Schema.optionalKey(Schema.Array(PreviewAccountPrompt)),
  audible: Schema.optionalKey(Schema.Boolean),
  updatedAt: Schema.String,
});

export interface DesktopPreviewPointerEvent {
  tabId: string;
  phase: "move" | "click";
  x: number;
  y: number;
  sequence: number;
  createdAt: string;
  /**
   * The guest's `window.innerWidth`/`innerHeight` when the point was
   * dispatched. Coordinates are in that space, so the renderer can place the
   * cursor by fraction of the drawn guest instead of guessing zoom and fit.
   */
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
}

export const DesktopPreviewPointerEventSchema: Schema.Codec<DesktopPreviewPointerEvent> =
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    phase: Schema.Literals(["move", "click"]),
    x: Schema.Number,
    y: Schema.Number,
    sequence: Schema.Int,
    createdAt: Schema.String,
    viewportWidth: Schema.optionalKey(Schema.Number),
    viewportHeight: Schema.optionalKey(Schema.Number),
  });

/**
 * Static config a renderer needs to mount a preview `<webview>`. Returned
 * atomically by `DesktopPreviewBridge.getPreviewConfig()` so the renderer
 * doesn't have to wait on three separate IPC round-trips before the webview
 * can attach.
 */
export interface DesktopPreviewWebviewConfig {
  /** `persist:t3code-preview` (or whatever the desktop chose). */
  partition: string;
  /**
   * Canonical `<webview webpreferences="...">` string. Encodes the hardened
   * guest security posture (sandboxed, contextIsolation enabled, and
   * nodeIntegration disabled). Always present.
   */
  webPreferences: string;
  /**
   * Absolute `file://`-style URL to the picker preload bundle. Set to null
   * when the bundle isn't present (older builds, broken install) — the
   * renderer must then disable element-pick affordances.
   */
  preloadUrl: string | null;
}

export const DesktopPreviewWebviewConfigSchema: Schema.Codec<DesktopPreviewWebviewConfig> =
  Schema.Struct({
    partition: Schema.String,
    webPreferences: Schema.String,
    preloadUrl: Schema.NullOr(Schema.String),
  });

export interface DesktopPreviewAnnotationTheme {
  colorScheme: "light" | "dark";
  radius: string;
  background: string;
  foreground: string;
  popover: string;
  popoverForeground: string;
  primary: string;
  primaryForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  border: string;
  input: string;
  ring: string;
  fontSans: string;
  fontMono: string;
}

export const DesktopPreviewAnnotationThemeSchema: Schema.Codec<DesktopPreviewAnnotationTheme> =
  Schema.Struct({
    colorScheme: Schema.Literals(["light", "dark"]),
    radius: Schema.String,
    background: Schema.String,
    foreground: Schema.String,
    popover: Schema.String,
    popoverForeground: Schema.String,
    primary: Schema.String,
    primaryForeground: Schema.String,
    muted: Schema.String,
    mutedForeground: Schema.String,
    accent: Schema.String,
    accentForeground: Schema.String,
    border: Schema.String,
    input: Schema.String,
    ring: Schema.String,
    fontSans: Schema.String,
    fontMono: Schema.String,
  });

export interface DesktopPreviewRecordingFrame {
  tabId: string;
  data: string;
  width: number;
  height: number;
  receivedAt: string;
}

export const DesktopPreviewRecordingFrameSchema: Schema.Codec<DesktopPreviewRecordingFrame> =
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    data: Schema.String,
    width: Schema.Number,
    height: Schema.Number,
    receivedAt: Schema.String,
  });

/**
 * One picture of a tab a remote viewer is watching, straight from Chromium's
 * screencast: sent when the page draws, sized to fit what the viewer asked for.
 */
export type DesktopPreviewRemoteFrame = {
  tabId: string;
  /** Wall-clock milliseconds when the main process received it. */
  receivedAt: number;
} & (
  | { /** Base64 JPEG. */ data: string; unavailable?: never }
  | {
      /** Capture lost its debugger or guest; viewers must fall back. */ unavailable: string;
      data?: never;
    }
);

export const DesktopPreviewRemoteFrameStartInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  /** The largest picture worth sending, in device pixels. */
  maxWidth: Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 8192 })),
  maxHeight: Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 8192 })),
});
export type DesktopPreviewRemoteFrameStartInput =
  typeof DesktopPreviewRemoteFrameStartInputSchema.Type;

export interface DesktopPreviewRecordingArtifact {
  id: string;
  tabId: string;
  path: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

export const DesktopPreviewRecordingArtifactSchema: Schema.Codec<DesktopPreviewRecordingArtifact> =
  Schema.Struct({
    id: Schema.String,
    tabId: DesktopPreviewTabIdSchema,
    path: Schema.String,
    mimeType: Schema.String,
    sizeBytes: Schema.Int,
    createdAt: Schema.String,
  });

export interface DesktopPreviewScreenshotArtifact {
  id: string;
  tabId: string;
  path: string;
  mimeType: "image/png";
  sizeBytes: number;
  createdAt: string;
}

export const DesktopPreviewScreenshotArtifactSchema: Schema.Codec<DesktopPreviewScreenshotArtifact> =
  Schema.Struct({
    id: Schema.String,
    tabId: DesktopPreviewTabIdSchema,
    path: Schema.String,
    mimeType: Schema.Literal("image/png"),
    sizeBytes: Schema.Int,
    createdAt: Schema.String,
  });

/**
 * Single stack frame captured by react-grab's `getElementContext`. We surface
 * the source file/line so coding agents can jump straight to the JSX that
 * produced the picked DOM node.
 */
export interface PickedElementStackFrame {
  functionName: string | null;
  fileName: string | null;
  lineNumber: number | null;
  columnNumber: number | null;
}

export const PickedElementStackFrameSchema: Schema.Codec<PickedElementStackFrame> = Schema.Struct({
  functionName: Schema.NullOr(Schema.String),
  fileName: Schema.NullOr(Schema.String),
  lineNumber: Schema.NullOr(Schema.Number),
  columnNumber: Schema.NullOr(Schema.Number),
});

/**
 * A successful element pick from the preview webview. All fields are
 * best-effort — pages that don't ship a React fiber tree (or aren't running
 * in dev) will still produce a usable payload (selector + html preview),
 * just without component / source attribution.
 */
export interface PickedElementPayload {
  /** URL of the page the element was picked on. */
  pageUrl: string;
  /** Optional `<title>` of that page (best-effort). */
  pageTitle: string | null;
  /** Lowercase tag name, e.g. `"button"`. */
  tagName: string;
  /** CSS selector resolving back to the element on a re-render. */
  selector: string | null;
  /** Truncated outer-HTML preview (matches react-grab's `htmlPreview`). */
  htmlPreview: string;
  /** Nearest React component display name, or null when unavailable. */
  componentName: string | null;
  /** First source-mapped stack frame (file + line of the JSX source). */
  source: PickedElementStackFrame | null;
  /** Full owner-stack frames; can be empty. Useful for richer context. */
  stack: ReadonlyArray<PickedElementStackFrame>;
  /** Author CSS only (UA defaults stripped) — react-grab's `styles`. */
  styles: string;
  /** Wall-clock pick time as ISO-8601 string. */
  pickedAt: string;
}

export const PickedElementPayloadSchema: Schema.Codec<PickedElementPayload> = Schema.Struct({
  pageUrl: Schema.String,
  pageTitle: Schema.NullOr(Schema.String),
  tagName: Schema.String,
  selector: Schema.NullOr(Schema.String),
  htmlPreview: Schema.String,
  componentName: Schema.NullOr(Schema.String),
  source: Schema.NullOr(PickedElementStackFrameSchema),
  stack: Schema.Array(PickedElementStackFrameSchema),
  styles: Schema.String,
  pickedAt: Schema.String,
});

export interface PreviewAnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const PreviewAnnotationRectSchema: Schema.Codec<PreviewAnnotationRect> = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

export interface PreviewAnnotationPoint {
  x: number;
  y: number;
}

export const PreviewAnnotationPointSchema: Schema.Codec<PreviewAnnotationPoint> = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});

export interface PreviewAnnotationElementTarget {
  id: string;
  element: PickedElementPayload;
  rect: PreviewAnnotationRect;
}

export const PreviewAnnotationElementTargetSchema: Schema.Codec<PreviewAnnotationElementTarget> =
  Schema.Struct({
    id: Schema.String,
    element: PickedElementPayloadSchema,
    rect: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationRegionTarget {
  id: string;
  rect: PreviewAnnotationRect;
}

export const PreviewAnnotationRegionTargetSchema: Schema.Codec<PreviewAnnotationRegionTarget> =
  Schema.Struct({
    id: Schema.String,
    rect: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationStrokeTarget {
  id: string;
  color: string;
  width: number;
  points: ReadonlyArray<PreviewAnnotationPoint>;
  bounds: PreviewAnnotationRect;
}

export const PreviewAnnotationStrokeTargetSchema: Schema.Codec<PreviewAnnotationStrokeTarget> =
  Schema.Struct({
    id: Schema.String,
    color: Schema.String,
    width: Schema.Number,
    points: Schema.Array(PreviewAnnotationPointSchema),
    bounds: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationStyleChange {
  targetId: string;
  selector: string | null;
  property: string;
  previousValue: string;
  value: string;
}

export const PreviewAnnotationStyleChangeSchema: Schema.Codec<PreviewAnnotationStyleChange> =
  Schema.Struct({
    targetId: Schema.String,
    selector: Schema.NullOr(Schema.String),
    property: Schema.String,
    previousValue: Schema.String,
    value: Schema.String,
  });

export interface PreviewAnnotationScreenshot {
  dataUrl: string;
  width: number;
  height: number;
  cropRect: PreviewAnnotationRect;
}

export const PreviewAnnotationScreenshotSchema: Schema.Codec<PreviewAnnotationScreenshot> =
  Schema.Struct({
    dataUrl: Schema.String,
    width: Schema.Number,
    height: Schema.Number,
    cropRect: PreviewAnnotationRectSchema,
  });

/**
 * A submitted preview annotation. One annotation may reference multiple DOM
 * elements, freeform regions, and ink strokes. The desktop main process adds
 * the screenshot after the guest preload submits the structured draft.
 */
export interface PreviewAnnotationPayload {
  id: string;
  pageUrl: string;
  pageTitle: string | null;
  comment: string;
  elements: ReadonlyArray<PreviewAnnotationElementTarget>;
  regions: ReadonlyArray<PreviewAnnotationRegionTarget>;
  strokes: ReadonlyArray<PreviewAnnotationStrokeTarget>;
  styleChanges: ReadonlyArray<PreviewAnnotationStyleChange>;
  screenshot: PreviewAnnotationScreenshot | null;
  createdAt: string;
}

export const PreviewAnnotationPayloadSchema: Schema.Codec<PreviewAnnotationPayload> = Schema.Struct(
  {
    id: Schema.String,
    pageUrl: Schema.String,
    pageTitle: Schema.NullOr(Schema.String),
    comment: Schema.String,
    elements: Schema.Array(PreviewAnnotationElementTargetSchema),
    regions: Schema.Array(PreviewAnnotationRegionTargetSchema),
    strokes: Schema.Array(PreviewAnnotationStrokeTargetSchema),
    styleChanges: Schema.Array(PreviewAnnotationStyleChangeSchema),
    screenshot: Schema.NullOr(PreviewAnnotationScreenshotSchema),
    createdAt: Schema.String,
  },
);

export const DesktopPreviewTabInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
});

export const DesktopPreviewRegisterWebviewInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  webContentsId: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const DesktopPreviewUiActivityInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  leaseId: Schema.String.check(Schema.isTrimmed())
    .check(Schema.isNonEmpty())
    .check(Schema.isMaxLength(200)),
  active: Schema.Boolean,
});

export const DesktopPreviewNavigateInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  url: Schema.String,
});

export const DesktopPreviewConfigInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  /** Thread hosting the webview. */
  threadId: Schema.optional(ThreadId),
  /** Whose cookies, logins and cache this tab uses: a project's or an agent's. */
  browserProfile: Schema.optional(PreviewBrowserProfile),
});

/**
 * Where downloads from this thread's browser tabs should be written.
 *
 * The renderer supplies it because only it knows which workspace a thread is
 * working in; the desktop side sees an opaque partition scope and nothing else.
 */
export const DesktopPreviewSetDownloadDirectoryInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: Schema.optional(ThreadId),
  browserProfile: Schema.optional(PreviewBrowserProfile),
  directory: Schema.String,
});

export const DesktopPreviewSetColorSchemeInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  colorScheme: DesktopPreviewColorSchemeSchema,
});

export const DesktopPreviewAnnotationThemeInputSchema = Schema.Struct({
  theme: DesktopPreviewAnnotationThemeSchema,
});

export const DesktopPreviewArtifactInputSchema = Schema.Struct({
  path: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
});

export const DesktopPreviewRecordingSaveInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  mimeType: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
  data: Schema.Uint8Array,
});

const DesktopPreviewAutomationExpiryFields = {
  /** Absolute renderer deadline. Main-process input work is cancelled after it. */
  expiresAt: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
};

const DesktopPreviewInputSourceFields = {
  remoteUserInput: Schema.optional(Schema.Literal(true)),
};

export const DesktopPreviewAutomationClickInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationClickInput,
  ...DesktopPreviewAutomationExpiryFields,
  ...DesktopPreviewInputSourceFields,
});

export const DesktopPreviewAutomationDragInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationDragInput,
  ...DesktopPreviewAutomationExpiryFields,
  ...DesktopPreviewInputSourceFields,
});

export const DesktopPreviewAutomationContextMenuInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationContextMenuInput,
  ...DesktopPreviewAutomationExpiryFields,
  ...DesktopPreviewInputSourceFields,
});

export const DesktopPreviewAutomationTypeInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationTypeInput,
  ...DesktopPreviewAutomationExpiryFields,
  ...DesktopPreviewInputSourceFields,
});

export const DesktopPreviewAccountsSnapshotInputSchema = Schema.Struct({
  refresh: Schema.optionalKey(Schema.Boolean),
});

export const DesktopPreviewAccountPromptAnswerInputSchema = Schema.Struct({
  id: Schema.String,
  answer: PreviewAccountPromptAnswer,
  fillForTab: Schema.optionalKey(DesktopPreviewTabIdSchema),
});

export const DesktopPreviewCredentialSaveInputSchema = PreviewCredentialSaveInput;
export const DesktopPreviewPasskeySiteInputSchema = PreviewPasskeySiteInput;
export const DesktopPreviewPasskeyRemoveInputSchema = PreviewPasskeyRemoveInput;

export const DesktopPreviewCredentialRemoveInputSchema = PreviewCredentialRemoveInput;

export const DesktopPreviewCredentialListForTabInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
});

export const DesktopPreviewCredentialFillInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationCredentialFillInput,
  ...DesktopPreviewAutomationExpiryFields,
});

export const DesktopPreviewAutomationUploadInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationUploadInput,
});

export const DesktopPreviewAutomationSelectOptionInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationSelectOptionInput,
});

export const DesktopPreviewAutomationPressInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationPressInput,
  ...DesktopPreviewAutomationExpiryFields,
  ...DesktopPreviewInputSourceFields,
});

export const DesktopPreviewAutomationScrollInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationScrollInput,
});

export const DesktopPreviewAutomationEvaluateInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationEvaluateInput,
});

export const DesktopPreviewAutomationWaitForInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationWaitForInput,
});

export const DesktopPreviewAutomationWaitForDownloadInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  input: PreviewAutomationWaitForDownloadInput,
});

/** The selected input surface and its CSS viewport, before encoder downscaling. */
export const DesktopPreviewVideoSourceSchema = Schema.Struct({
  sourceId: Schema.String.check(Schema.isNonEmpty()),
  webContentsId: Schema.Int.check(Schema.isGreaterThan(0)),
  width: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
  height: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
  devicePixelRatio: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
});
export type DesktopPreviewVideoSource = typeof DesktopPreviewVideoSourceSchema.Type;

export interface DesktopPreviewBridge {
  createTab: (tabId: string) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  registerWebview: (tabId: string, webContentsId: number) => Promise<void>;
  setUiActivity: (tabId: string, leaseId: string, active: boolean) => Promise<void>;
  navigate: (tabId: string, url: string) => Promise<void>;
  goBack: (tabId: string) => Promise<void>;
  goForward: (tabId: string) => Promise<void>;
  refresh: (tabId: string) => Promise<void>;
  zoomIn: (tabId: string) => Promise<void>;
  zoomOut: (tabId: string) => Promise<void>;
  resetZoom: (tabId: string) => Promise<void>;
  /** Reload bypassing the HTTP cache. */
  hardReload: (tabId: string) => Promise<void>;
  /**
   * Emulate `prefers-color-scheme` on the guest page ("system" clears the
   * override). Persists per tab and is re-applied across webview swaps.
   */
  setColorScheme: (tabId: string, colorScheme: DesktopPreviewColorScheme) => Promise<void>;
  /** Open the guest webview's DevTools (detached). */
  openDevTools: (tabId: string) => Promise<void>;
  /** Toggle the guest webview's DevTools open or closed. */
  toggleDevTools?: (tabId: string) => Promise<void>;
  /** Clear buffered console and network diagnostics for this tab. */
  clearDiagnostics?: (tabId: string) => Promise<void>;
  /** Drop cookies + storage data for the preview partition (all tabs). */
  clearCookies: () => Promise<void>;
  /** Drop the HTTP cache for the preview partition (all tabs). */
  clearCache: () => Promise<void>;
  /**
   * Forget every site the user answered "Allow for this domain" for, so the
   * next download from each of them asks again.
   */
  forgetDownloadDomains: () => Promise<void>;
  credentials: {
    /** Metadata only. Passwords remain encrypted in the Electron main process. */
    list: () => Promise<readonly PreviewCredentialSummary[]>;
    save: (input: {
      id?: PreviewCredentialId;
      label: string;
      origin: string;
      /** Omit with an existing `id` to keep that entry's kind. */
      kind?: PreviewCredentialKind;
      username?: string;
      /** Omit with an existing `id` to keep that entry's saved password. */
      secret?: string;
      /** Use for one sign-in without saving: never written to disk. */
      ephemeral?: boolean;
    }) => Promise<PreviewCredentialSummary>;
    remove: (id: PreviewCredentialId) => Promise<void>;
    listForTab: (tabId: string) => Promise<readonly PreviewCredentialSummary[]>;
    fill: (
      tabId: string,
      input: PreviewAutomationCredentialFillInput,
      expiresAt?: number,
    ) => Promise<PreviewAutomationCredentialFillResult>;
  };
  /** Passkeys Solla holds for chosen sites. Their private keys stay in the main process. */
  passkeys: {
    snapshot: () => Promise<PreviewPasskeysSnapshot>;
    setSite: (input: PreviewPasskeySiteInput) => Promise<PreviewPasskeysSnapshot>;
    remove: (input: PreviewPasskeyRemoveInput) => Promise<PreviewPasskeysSnapshot>;
  };
  /**
   * One-shot config for mounting a preview `<webview>`. Replaces three
   * earlier round-trip calls (`getBrowserPartition`, `getWebviewPreferences`,
   * `getPickPreloadPath`) so adding a new field here only requires touching
   * the contract + main, not the renderer's mount logic.
   */
  getPreviewConfig: (
    environmentId: EnvironmentId,
    threadId?: ThreadId,
    browserProfile?: PreviewBrowserProfile,
  ) => Promise<DesktopPreviewWebviewConfig>;
  /**
   * Report what exists in an environment. The first report folds its old
   * per-thread folders into per-project ones, so guests wait for it; later ones
   * let the desktop retire profiles whose project or agent is gone.
   */
  reconcileBrowserProfiles: (inventory: PreviewBrowserProfileInventory) => Promise<void>;
  accounts: {
    /** Who is signed in where. `refresh` asks the sites again instead of using what is known. */
    snapshot: (input?: { refresh?: boolean }) => Promise<PreviewAccountsSnapshot>;
    signOut: (input: PreviewAccountSignOutInput) => Promise<void>;
    link: (input: PreviewAccountLinkInput) => Promise<void>;
    answerPrompt: (
      id: string,
      answer: PreviewAccountPromptAnswer,
      fillForTab?: string,
    ) => Promise<void>;
    /** A sign-in or sign-out in any browser profile. */
    onEvent: (listener: (event: PreviewAccountEvent) => void) => () => void;
  };
  /**
   * Point this thread's downloads at its own workspace, so a file an agent
   * fetches lands where that agent is working instead of in the app's
   * artifacts folder.
   */
  setPreviewDownloadDirectory: (
    directory: string,
    environmentId: EnvironmentId,
    threadId?: ThreadId,
    browserProfile?: PreviewBrowserProfile,
  ) => Promise<void>;
  setAnnotationTheme: (theme: DesktopPreviewAnnotationTheme) => Promise<void>;
  /**
   * Activate the in-page element picker for the given tab. Resolves with
   * the picked payload, or `null` when the user cancels (Escape / nav). The
   * promise rejects if the picker can't be activated (no webview, etc.).
   */
  pickElement: (tabId: string) => Promise<PreviewAnnotationPayload | null>;
  /** Cancel an in-flight preview annotation session. */
  cancelPickElement: (tabId: string) => Promise<void>;
  captureScreenshot: (tabId: string) => Promise<DesktopPreviewScreenshotArtifact>;
  /**
   * A one-shot id for capturing the tab's sound in the window that shows it
   * (`getUserMedia` with `chromeMediaSource: "tab"`). Valid for about ten
   * seconds; null when the tab has no live page.
   */
  getTabAudioSource?: (tabId: string) => Promise<string | null>;
  /** Captures the same page or OAuth child used by preview input and status. */
  getTabVideoSource?: (tabId: string) => Promise<DesktopPreviewVideoSource | null>;
  /** Re-fetch the one-shot video descriptor after source or viewport changes. */
  onTabVideoSourceChanged?: (listener: (tabId: string) => void) => () => void;
  revealArtifact: (path: string) => Promise<void>;
  /** Show a finished download in Finder / File Explorer. */
  revealPreviewDownload: (path: string) => Promise<void>;
  /**
   * Tells the desktop who the server says controls a tab. "user" (the person
   * took it over) cancels agent actions already queued or running on it, so
   * an action admitted before the takeover cannot land after it. "agent"
   * hands the keyboard back to the app, so the person's keys cannot reach a
   * page an agent is driving. Absent on desktops that predate explicit control.
   */
  setTabController?: (tabId: string, controller: "agent" | "user" | null) => Promise<void>;
  /** Answer a held download: allow this site from now on, allow one file, or deny. */
  answerPreviewDownloadApproval: (
    id: string,
    decision: "allow-domain" | "allow-once" | "deny",
  ) => Promise<void>;
  copyArtifactToClipboard: (path: string) => Promise<void>;
  /** Fires when a guest link targets a new browser tab. */
  onNewTabRequested: (listener: (request: DesktopPreviewNewTabRequest) => void) => () => void;
  /** Reports Challenge Page headers and Cloudflare challenge-host reachability. */
  onHumanVerificationSignal: (
    listener: (signal: DesktopPreviewHumanVerificationSignal) => void,
  ) => () => void;
  pictureInPicture: {
    open: (tabId: string) => Promise<void>;
    close: (tabId: string) => Promise<void>;
  };
  recording: {
    startScreencast: (tabId: string) => Promise<void>;
    stopScreencast: (tabId: string) => Promise<void>;
    save: (
      tabId: string,
      mimeType: string,
      data: Uint8Array,
    ) => Promise<DesktopPreviewRecordingArtifact>;
    onFrame: (listener: (frame: DesktopPreviewRecordingFrame) => void) => () => void;
  };
  /**
   * Pictures of tabs remote viewers are watching, pushed as the page draws.
   * Absent on desktops that predate the frame stream; their viewers poll.
   */
  remoteFrames?: {
    /** Starts (or resizes) the stream; keeps the guest drawing while watched. */
    start: (tabId: string, size: { maxWidth: number; maxHeight: number }) => Promise<void>;
    stop: (tabId: string) => Promise<void>;
    /** Asks the guest to draw once, so the next picture is of the page as it is now. */
    refresh: (tabId: string) => Promise<void>;
    onFrame: (listener: (frame: DesktopPreviewRemoteFrame) => void) => () => void;
  };
  automation: {
    /** Keep every preview guest running as foreground while an agent is actively using it. */
    renewForeground: () => Promise<void>;
    status: (tabId: string) => Promise<DesktopPreviewAutomationStatus>;
    snapshot: (tabId: string, thumbnail?: true) => Promise<PreviewAutomationSnapshot>;
    click: (
      tabId: string,
      input: PreviewAutomationClickInput,
      expiresAt?: number,
      remoteUserInput?: true,
    ) => Promise<void>;
    drag: (
      tabId: string,
      input: PreviewAutomationDragInput,
      expiresAt?: number,
      remoteUserInput?: true,
    ) => Promise<void>;
    /** Remote-viewer right-click: returns the guest's menu target instead of a native host menu. */
    contextMenu: (
      tabId: string,
      input: PreviewAutomationContextMenuInput,
      expiresAt?: number,
      remoteUserInput?: true,
    ) => Promise<PreviewAutomationContextMenuResult>;
    type: (
      tabId: string,
      input: PreviewAutomationTypeInput,
      expiresAt?: number,
      remoteUserInput?: true,
    ) => Promise<void>;
    upload: (
      tabId: string,
      input: PreviewAutomationUploadInput,
    ) => Promise<PreviewAutomationUploadResult>;
    /** Chooses in a `<select>` without opening its list. */
    selectOption: (
      tabId: string,
      input: PreviewAutomationSelectOptionInput,
    ) => Promise<PreviewAutomationSelectOptionResult>;
    press: (
      tabId: string,
      input: PreviewAutomationPressInput,
      expiresAt?: number,
      remoteUserInput?: true,
    ) => Promise<void>;
    scroll: (tabId: string, input: PreviewAutomationScrollInput) => Promise<void>;
    evaluate: (tabId: string, input: PreviewAutomationEvaluateInput) => Promise<unknown>;
    waitFor: (tabId: string, input: PreviewAutomationWaitForInput) => Promise<void>;
    /** Resolves once a download this tab started finishes, or its hold is answered. */
    waitForDownload: (
      tabId: string,
      input: PreviewAutomationWaitForDownloadInput,
    ) => Promise<DesktopPreviewAutomationWaitForDownloadResult>;
  };
  onStateChange: (listener: (tabId: string, state: DesktopPreviewTabState) => void) => () => void;
  onPointerEvent: (listener: (event: DesktopPreviewPointerEvent) => void) => () => void;
}
