import * as Schema from "effect/Schema";

import { EnvironmentId, PortSchema } from "../baseSchemas.ts";

export interface ContextMenuItem<T extends string = string> {
  id: T;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
  /** Renders as a non-interactive section header label. Web fallback only — stripped on desktop native menus. */
  header?: boolean;
  /** Renders a horizontal divider line above this item when preceded by another item. */
  separatorBefore?: boolean;
  /** Icon keyword resolved by the web fallback. Stripped on desktop native menus. */
  icon?: string;
  children?: readonly ContextMenuItem<T>[];
}

export interface ContextMenuItemSchemaType {
  readonly id: string;
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly header?: boolean;
  readonly separatorBefore?: boolean;
  readonly icon?: string;
  readonly children?: readonly ContextMenuItemSchemaType[];
}

export const ContextMenuItemSchema: Schema.Codec<ContextMenuItemSchemaType> = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  destructive: Schema.optionalKey(Schema.Boolean),
  disabled: Schema.optionalKey(Schema.Boolean),
  header: Schema.optionalKey(Schema.Boolean),
  separatorBefore: Schema.optionalKey(Schema.Boolean),
  icon: Schema.optionalKey(Schema.String),
  children: Schema.optionalKey(
    Schema.Array(
      Schema.suspend((): Schema.Codec<ContextMenuItemSchemaType> => ContextMenuItemSchema),
    ),
  ),
});

export type DesktopRuntimeArch = "arm64" | "x64" | "other";
export type DesktopTheme = "light" | "dark" | "system";
export type DesktopAppStageLabel = "Alpha" | "Dev" | "Nightly";

export const DesktopRuntimeArchSchema = Schema.Literals(["arm64", "x64", "other"]);
export const DesktopThemeSchema = Schema.Literals(["light", "dark", "system"]);
export const DesktopAppStageLabelSchema = Schema.Literals(["Alpha", "Dev", "Nightly"]);

export interface DesktopAppBranding {
  baseName: string;
  stageLabel: DesktopAppStageLabel;
  displayName: string;
}

export const DesktopAppBrandingSchema = Schema.Struct({
  baseName: Schema.String,
  stageLabel: DesktopAppStageLabelSchema,
  displayName: Schema.String,
});

export interface DesktopRuntimeInfo {
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
}

export const DesktopRuntimeInfoSchema = Schema.Struct({
  hostArch: DesktopRuntimeArchSchema,
  appArch: DesktopRuntimeArchSchema,
  runningUnderArm64Translation: Schema.Boolean,
});

// Stable id for the Windows-native primary backend. Desktop side wraps
// this with a brand inside DesktopBackendManager; web side keeps it as
// a plain string so the env-runtime can compare against it without
// importing brand machinery from the desktop package.
export const PRIMARY_LOCAL_ENVIRONMENT_ID = "primary";

export interface DesktopEnvironmentBootstrap {
  // Stable backend instance id (e.g. "primary" or "wsl:ubuntu"). The
  // web env runtime keys local environments off this so projects
  // routed to a specific backend reopen against the same one.
  id: string;
  label: string;
  // Concrete WSL distro used by the current backend run. This stays separate
  // from id because a default-tracking instance keeps the stable
  // "wsl:default" IPC target while each run launches a specific distro.
  runningDistro?: string | null;
  httpBaseUrl: string | null;
  wsBaseUrl: string | null;
  bootstrapToken?: string;
}

export const DesktopEnvironmentBootstrapSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  runningDistro: Schema.optionalKey(Schema.NullOr(Schema.String)),
  httpBaseUrl: Schema.NullOr(Schema.String),
  wsBaseUrl: Schema.NullOr(Schema.String),
  bootstrapToken: Schema.optionalKey(Schema.String),
});

const SshTargetHostFieldSchema = Schema.String.check(
  Schema.isPattern(/^(?:$|(?!-)[^\s\p{Cc}]+)$/u),
);
const SshTargetUsernameSchema = Schema.String.check(Schema.isPattern(/^(?!-)[^\s\p{Cc}@]+$/u));

export const DesktopSshEnvironmentTargetSchema = Schema.Struct({
  alias: SshTargetHostFieldSchema,
  hostname: SshTargetHostFieldSchema,
  username: Schema.NullOr(SshTargetUsernameSchema),
  port: Schema.NullOr(PortSchema),
});
export type DesktopSshEnvironmentTarget = typeof DesktopSshEnvironmentTargetSchema.Type;

export type DesktopSshHostSource = "ssh-config" | "known-hosts";
export const DesktopSshHostSourceSchema = Schema.Literals(["ssh-config", "known-hosts"]);

export interface DesktopDiscoveredSshHost extends DesktopSshEnvironmentTarget {
  source: DesktopSshHostSource;
}

export const DesktopDiscoveredSshHostSchema = Schema.Struct({
  alias: SshTargetHostFieldSchema,
  hostname: SshTargetHostFieldSchema,
  username: Schema.NullOr(SshTargetUsernameSchema),
  port: Schema.NullOr(PortSchema),
  source: DesktopSshHostSourceSchema,
});

export interface DesktopSshEnvironmentBootstrap {
  target: DesktopSshEnvironmentTarget;
  httpBaseUrl: string;
  wsBaseUrl: string;
  pairingToken: string | null;
  remotePort?: number;
  remoteServerKind?: "external" | "managed";
}

export const DesktopSshEnvironmentBootstrapSchema = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
  pairingToken: Schema.NullOr(Schema.String),
  remotePort: Schema.optionalKey(Schema.Number),
  remoteServerKind: Schema.optionalKey(Schema.Literals(["external", "managed"])),
});

export interface DesktopSshPasswordPromptRequest {
  requestId: string;
  destination: string;
  username: string | null;
  prompt: string;
  expiresAt: string;
}

export const DesktopSshPasswordPromptRequestSchema = Schema.Struct({
  requestId: Schema.String,
  destination: Schema.String,
  username: Schema.NullOr(Schema.String),
  prompt: Schema.String,
  expiresAt: Schema.String,
});

export const DesktopSshPasswordPromptCancelledType = "ssh-password-prompt-cancelled" as const;

export const DesktopSshPasswordPromptCancelledResultSchema = Schema.Struct({
  type: Schema.Literal(DesktopSshPasswordPromptCancelledType),
  message: Schema.String,
});

export const DesktopSshEnvironmentEnsureOptionsSchema = Schema.Struct({
  issuePairingToken: Schema.optionalKey(Schema.Boolean),
});

export const DesktopSshEnvironmentEnsureInputSchema = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  options: Schema.optionalKey(DesktopSshEnvironmentEnsureOptionsSchema),
});

export const DesktopSshEnvironmentEnsureResultSchema = Schema.Union([
  DesktopSshEnvironmentBootstrapSchema,
  DesktopSshPasswordPromptCancelledResultSchema,
]);

export const DesktopSshHttpBaseUrlInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
});

export const DesktopSshBearerRequestInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
  bearerToken: Schema.String,
});

export const DesktopSshBearerBootstrapInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
  credential: Schema.String,
});

export const DesktopSshPasswordPromptResolutionInputSchema = Schema.Struct({
  requestId: Schema.String,
  password: Schema.NullOr(Schema.String),
});

export const PersistedSavedEnvironmentRecordSchema = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  wsBaseUrl: Schema.String,
  httpBaseUrl: Schema.String,
  createdAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
  desktopSsh: Schema.optionalKey(DesktopSshEnvironmentTargetSchema),
  relayManaged: Schema.optionalKey(
    Schema.Struct({
      relayUrl: Schema.String,
    }),
  ),
});
export type PersistedSavedEnvironmentRecord = typeof PersistedSavedEnvironmentRecordSchema.Type;

export type DesktopServerExposureMode = "local-only" | "network-accessible";

export const DesktopServerExposureModeSchema = Schema.Literals([
  "local-only",
  "network-accessible",
]);

export const DesktopTailscaleServeStatusSchema = Schema.Literals([
  "disabled",
  "checking",
  "available",
  "tailscale-not-installed",
  "tailscale-not-running",
  "tailscale-not-authenticated",
  "https-consent-required",
  "port-conflict",
  "serve-failed",
  "endpoint-unreachable",
]);
export type DesktopTailscaleServeStatus = typeof DesktopTailscaleServeStatusSchema.Type;

export interface DesktopServerExposureState {
  mode: DesktopServerExposureMode;
  endpointUrl: string | null;
  advertisedHost: string | null;
  tailscaleServeRequested: boolean;
  tailscaleServeEffective: boolean;
  tailscaleServeStatus: DesktopTailscaleServeStatus;
  tailscaleServeConsentUrl: string | null;
  tailscaleServePort: number;
}

export const DesktopServerExposureStateSchema = Schema.Struct({
  mode: DesktopServerExposureModeSchema,
  endpointUrl: Schema.NullOr(Schema.String),
  advertisedHost: Schema.NullOr(Schema.String),
  tailscaleServeRequested: Schema.Boolean,
  tailscaleServeEffective: Schema.Boolean,
  tailscaleServeStatus: DesktopTailscaleServeStatusSchema,
  tailscaleServeConsentUrl: Schema.NullOr(Schema.String),
  tailscaleServePort: Schema.Number,
});

export interface DesktopLanPeer {
  readonly id: string;
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly backendUrl: string;
  readonly lastSeenAt: number;
}

export const DesktopLanPeerSchema = Schema.Struct({
  id: Schema.String,
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.String,
  backendUrl: Schema.String,
  lastSeenAt: Schema.Number,
});

export const DesktopLanDiscoveryIssueKindSchema = Schema.Literals([
  "permission-denied",
  "port-unavailable",
  "network-unavailable",
  "unknown",
]);
export type DesktopLanDiscoveryIssueKind = typeof DesktopLanDiscoveryIssueKindSchema.Type;

export interface DesktopLanDiscoveryIssue {
  readonly kind: DesktopLanDiscoveryIssueKind;
  readonly title: string;
  readonly detail: string;
}

export const DesktopLanDiscoveryIssueSchema = Schema.Struct({
  kind: DesktopLanDiscoveryIssueKindSchema,
  title: Schema.String,
  detail: Schema.String,
});

export interface DesktopLanDiscoveryState {
  readonly status: "ready" | "retrying";
  readonly peers: ReadonlyArray<DesktopLanPeer>;
  readonly issue: DesktopLanDiscoveryIssue | null;
}

export const DesktopLanDiscoveryStateSchema = Schema.Struct({
  status: Schema.Literals(["ready", "retrying"]),
  peers: Schema.Array(DesktopLanPeerSchema),
  issue: Schema.NullOr(DesktopLanDiscoveryIssueSchema),
});

export interface DesktopLanPairingRequestInput {
  readonly peerId: string;
  readonly initiatorPairingUrl: string;
}

export const DesktopLanPairingRequestInputSchema = Schema.Struct({
  peerId: Schema.String,
  initiatorPairingUrl: Schema.String,
});

export interface DesktopLanPairingRequestResult {
  readonly requestId: string;
  readonly responderPairingUrl: string;
}

export const DesktopLanPairingRequestResultSchema = Schema.Struct({
  requestId: Schema.String,
  responderPairingUrl: Schema.String,
});

export interface DesktopLanPairingCompletionInput {
  readonly requestId: string;
  readonly responderPairingUrl?: string;
  readonly error?: string;
}

export const DesktopLanPairingCompletionInputSchema = Schema.Struct({
  requestId: Schema.String,
  responderPairingUrl: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

export interface DesktopLanPairingApprovedEvent {
  readonly type: "approved-request";
  readonly requestId: string;
  readonly initiatorLabel: string;
  readonly initiatorPairingUrl: string;
}

export const DesktopLanPairingApprovedEventSchema = Schema.Struct({
  type: Schema.Literal("approved-request"),
  requestId: Schema.String,
  initiatorLabel: Schema.String,
  initiatorPairingUrl: Schema.String,
});

export interface PickFolderOptions {
  initialPath?: string | null;
  // When set, the desktop dialog opens against the named backend's
  // filesystem instead of the primary's. Used by callers that already
  // know which local environment they're targeting (e.g. opening a
  // project that lives inside WSL). Omitting it keeps the historical
  // behavior so non-WSL users never see a different picker.
  targetEnvironmentId?: string;
}

export const PickFolderOptionsSchema = Schema.Struct({
  initialPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  targetEnvironmentId: Schema.optionalKey(Schema.String),
});

export type DesktopLaunchAtStartupUnavailableReason = "unsupported-platform" | "packaged-only";

export const DesktopLaunchAtStartupUnavailableReasonSchema = Schema.Literals([
  "unsupported-platform",
  "packaged-only",
]);

export interface DesktopLaunchAtStartupState {
  readonly supported: boolean;
  /** True when the OS is configured to launch Solla Code at sign-in and has not deactivated it. */
  readonly enabled: boolean;
  /**
   * True when an OS login entry exists but is blocked by system settings
   * (disabled in Windows Startup Apps / Task Manager, or awaiting approval in macOS Login Items).
   */
  readonly disabledBySystem: boolean;
  readonly unavailableReason: DesktopLaunchAtStartupUnavailableReason | null;
}

export const DesktopLaunchAtStartupStateSchema = Schema.Struct({
  supported: Schema.Boolean,
  enabled: Schema.Boolean,
  disabledBySystem: Schema.Boolean,
  unavailableReason: Schema.NullOr(DesktopLaunchAtStartupUnavailableReasonSchema),
});

export interface DesktopWslDistro {
  name: string;
  isDefault: boolean;
  version: 1 | 2;
}

export const DesktopWslDistroSchema = Schema.Struct({
  name: Schema.String,
  isDefault: Schema.Boolean,
  version: Schema.Literals([1, 2]),
});

export interface DesktopWslState {
  // True when the user has opted the WSL backend in; the actual backend
  // process is registered with the desktop pool independently of this
  // flag and may take a moment to come up after the user enables it.
  enabled: boolean;
  // null means "track the current WSL default distro".
  distro: string | null;
  available: boolean;
  // When true (and `enabled` is also true) the desktop runs only the
  // WSL backend as the primary; the Windows-side Node backend is not
  // started. Toggling this requires an app restart because the
  // primary backend's spec is captured once at layer init.
  wslOnly: boolean;
  distros: readonly DesktopWslDistro[];
  // Reason the dual-mode WSL backend last failed preflight (no node, wrong
  // version, missing build tools), or null. Surfaced inline in Connections
  // settings. Always null in wsl-only mode — that path shows a dialog and
  // falls back to Windows instead.
  preflightError: string | null;
}

export const DesktopWslStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  distro: Schema.NullOr(Schema.String),
  available: Schema.Boolean,
  wslOnly: Schema.Boolean,
  distros: Schema.Array(DesktopWslDistroSchema),
  preflightError: Schema.NullOr(Schema.String),
});

/**
 * Clipboard representations for moving a composer draft between desktop tabs.
 * Electron writes these together so macOS and Windows retain both the bitmap
 * and the HTML transfer marker instead of choosing only one representation.
 */
export const DesktopComposerClipboardInputSchema = Schema.Struct({
  text: Schema.String,
  html: Schema.String,
  imagePng: Schema.Uint8Array,
});
export type DesktopComposerClipboardInput = typeof DesktopComposerClipboardInputSchema.Type;

/**
 * Mono signed 16-bit PCM captured by the renderer for macOS SpeechAnalyzer.
 * Keeping this as PCM avoids sending a lossy WebM recording through a second
 * codec before Apple's native speech model sees it.
 */
export const DesktopVoiceTranscriptionInputSchema = Schema.Struct({
  pcm16: Schema.Uint8Array,
  sampleRate: Schema.Int.check(Schema.isBetween({ minimum: 8_000, maximum: 48_000 })),
  locale: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
  contextualStrings: Schema.Array(
    Schema.String.check(Schema.isTrimmed())
      .check(Schema.isNonEmpty())
      .check(Schema.isMaxLength(80)),
  ).check(Schema.isMaxLength(100)),
});
export type DesktopVoiceTranscriptionInput = typeof DesktopVoiceTranscriptionInputSchema.Type;

export const DesktopVoiceTranscriptionResultSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("success"),
    text: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: Schema.String,
  }),
]);
export type DesktopVoiceTranscriptionResult = typeof DesktopVoiceTranscriptionResultSchema.Type;

/**
 * How the main window's page is getting on with the server on this computer.
 * `offline` means it isn't trying to connect, and `blocked` that it was refused.
 */
export const DesktopPrimaryConnectionPhase = Schema.Literals([
  "connected",
  "waiting",
  "offline",
  "blocked",
]);
export type DesktopPrimaryConnectionPhase = typeof DesktopPrimaryConnectionPhase.Type;

/** One chat the macOS menu bar names. */
export interface DesktopMenuBarChat {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly status: "working" | "waiting" | "paused";
}

/** What the app window reports about every computer's chats. */
export interface DesktopMenuBarStats {
  readonly notificationCount?: number;
  readonly working: number;
  readonly waiting: number;
  readonly paused: number;
  readonly chats: ReadonlyArray<DesktopMenuBarChat>;
}

/**
 * Mirror of the voice session the floating bubble renders. Published by the
 * main window's renderer (the only place the WebRTC session lives), relayed by
 * the main process to the bubble window.
 */
export interface DesktopOrchestratorBubbleState {
  /**
   * `working` is not a voice-session state — it is the orb's own reading of
   * "the assistant has the floor but is not making a sound", i.e. a tool call
   * between sentences. Without it the orb showed a live microphone through
   * that entire window, which says "talk now" at the one moment the session
   * cannot hear you.
   */
  readonly status: "idle" | "connecting" | "listening" | "speaking" | "working" | "error";
  /** Instantaneous microphone level, 0..1. */
  readonly micLevel: number;
  /** Instantaneous orchestrator playback level, 0..1. */
  readonly assistantLevel: number;
}

/**
 * The always-on-top voice orb. Present iff the renderer is hosted by the
 * Electron desktop build. The same bridge serves both windows: the main window
 * publishes state and toggles visibility, the bubble window subscribes, drags
 * itself, and asks for the orchestrator thread to be opened.
 */
export interface DesktopOrchestratorBubbleBridge {
  /** Create or destroy the bubble window. Idempotent. */
  setVisible: (visible: boolean) => Promise<void>;
  /** Push the live voice-session state; the main process relays and latches it. */
  publishState: (state: DesktopOrchestratorBubbleState) => Promise<void>;
  /** Fires with the latched state immediately, then on every publish. */
  onState: (listener: (state: DesktopOrchestratorBubbleState) => void) => () => void;
  /** Move the bubble window (absolute screen coordinates, top-left origin). */
  move: (position: { readonly x: number; readonly y: number }) => Promise<void>;
  /**
   * Latch the OS-cursor grab offset before move events. Optional on older
   * preloads; without it Windows DPI can freeze the orb in place.
   */
  beginDrag?: () => Promise<void>;
  /** Persist the bubble's resting position after a drag. */
  dragEnd: () => Promise<void>;
  /**
   * Let clicks through the bubble window's empty area, or take them back.
   * The window is far larger than the orb so the orb can swell without being
   * clipped by the window rectangle; without this the transparent remainder
   * would eat every click aimed at whatever sits behind it. Optional on older
   * preloads.
   */
  setInteractive?: (interactive: boolean) => Promise<void>;
  /** Reveal the main window and navigate it to the orchestrator thread. */
  open: () => Promise<void>;
  /**
   * Start or stop the voice session. Routed to the main window, which owns the
   * only WebRTC session — deliberately without revealing it, so tapping the orb
   * to talk never yanks the app in front of whatever the user is doing.
   */
  toggleVoice: () => Promise<void>;
  /** Main-window side of {@link toggleVoice}. */
  onVoiceToggleRequested: (listener: () => void) => () => void;
}
