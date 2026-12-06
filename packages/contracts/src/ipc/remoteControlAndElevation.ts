import * as Schema from "effect/Schema";

import {
  HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH,
  HOST_APPROVAL_SECRET_MAX_LENGTH,
  HostApprovalAction,
  HostApprovalInputMode,
  HostApprovalKind,
  HostApprovalNativeChoice,
  HostApprovalNativeChoices,
  HostApprovalRequestId,
  HostKeychainPreference,
} from "../hostApproval.ts";
import {
  REMOTE_CONTROL_CLIPBOARD_TEXT_MAX_CHARS,
  RemoteControlCursorShape,
  RemoteControlHostStatusReason,
  RemoteControlInput,
} from "../remoteControl.ts";

export const DesktopRemoteControlCaptureInputSchema = Schema.Struct({
  maxWidth: Schema.Int.check(Schema.isBetween({ minimum: 640, maximum: 1_920 })),
  jpegQuality: Schema.Int.check(Schema.isBetween({ minimum: 20, maximum: 90 })),
  // Platform display id to capture. Falls back to the primary display when
  // absent or when the requested monitor has been disconnected.
  displayId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
});
export type DesktopRemoteControlCaptureInput = typeof DesktopRemoteControlCaptureInputSchema.Type;

export const DesktopRemoteControlDisplaySchema = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(128)),
  label: Schema.String.check(Schema.isNonEmpty()),
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  isPrimary: Schema.Boolean,
  /** Physical pixels per unit of `width` and `height`. */
  scaleFactor: Schema.optional(Schema.Number),
});
export type DesktopRemoteControlDisplay = typeof DesktopRemoteControlDisplaySchema.Type;

export const DesktopRemoteControlCaptureSourceSchema = Schema.Struct({
  displayId: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(128)),
  // Chromium desktop-capture source id, fed to getUserMedia as
  // `chromeMediaSourceId` to open a live MediaStream for that monitor.
  sourceId: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(256)),
});
export type DesktopRemoteControlCaptureSource = typeof DesktopRemoteControlCaptureSourceSchema.Type;

export const DesktopRemoteControlCaptureSourcesSchema = Schema.Struct({
  displays: Schema.Array(DesktopRemoteControlDisplaySchema),
  sources: Schema.Array(DesktopRemoteControlCaptureSourceSchema),
});
export type DesktopRemoteControlCaptureSources =
  typeof DesktopRemoteControlCaptureSourcesSchema.Type;

export const DesktopRemoteControlFrameSchema = Schema.Struct({
  capturedAt: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
  mimeType: Schema.Literal("image/jpeg"),
  width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_840 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_160 })),
  data: Schema.String.check(Schema.isNonEmpty()),
  displayId: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(128)),
  displays: Schema.Array(DesktopRemoteControlDisplaySchema),
});
export type DesktopRemoteControlFrame = typeof DesktopRemoteControlFrameSchema.Type;

export const DesktopRemoteControlInputSchema = Schema.Struct({
  input: RemoteControlInput,
  // Capture source id the normalized coordinates are relative to. Without it a
  // pointer aimed at a secondary monitor is applied to the primary one, because
  // absolute mouse coordinates are per-desktop, not per-display.
  displayId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
});
export type DesktopRemoteControlInput = typeof DesktopRemoteControlInputSchema.Type;

/**
 * Outcome of one injected event.
 *
 * `blocked` is a normal, self-clearing host condition — a UAC prompt, the lock
 * screen, an elevated foreground window, or macOS secure event input — during
 * which the operating system will not deliver synthetic input to anyone. It is
 * reported as a value rather than an error precisely so callers stop treating
 * it as a session failure.
 */
export const DesktopRemoteControlInputResultSchema = Schema.Struct({
  delivered: Schema.Boolean,
  blocked: Schema.optional(RemoteControlHostStatusReason),
  // Windows only: whether UAC still draws on its secure desktop. Separates a
  // block the owner can act on from one no setting will change.
  secureDesktopPrompt: Schema.optional(Schema.Boolean),
  // Windows only: true while the elevated SYSTEM service is actively routing
  // input onto WinSta0\Winlogon so the host switches capture to Winlogon frames.
  secureDesktopActive: Schema.optional(Schema.Boolean),
});
export type DesktopRemoteControlInputResult = typeof DesktopRemoteControlInputResultSchema.Type;

/** What the host's copy shortcut put on its clipboard, for a remote Copy. */
export const DesktopRemoteControlCopyResultSchema = Schema.Struct({
  /** The clipboard changed: something was selected and copied. */
  copied: Schema.Boolean,
  /** The copied text; empty unless `copied`. */
  text: Schema.String.check(Schema.isMaxLength(REMOTE_CONTROL_CLIPBOARD_TEXT_MAX_CHARS)),
  blocked: Schema.optional(RemoteControlHostStatusReason),
});
export type DesktopRemoteControlCopyResult = typeof DesktopRemoteControlCopyResultSchema.Type;

export const DesktopRemoteControlHostStateSchema = Schema.Struct({
  locked: Schema.Boolean,
  blocked: Schema.optional(RemoteControlHostStatusReason),
  // Host OS cursor shape as a CSS cursor keyword; absent when unknown.
  cursor: Schema.optional(RemoteControlCursorShape),
  // Windows only: whether UAC still draws on its secure desktop. Separates a
  // block the owner can act on from one no setting will change.
  secureDesktopPrompt: Schema.optional(Schema.Boolean),
  // Windows only: true while the elevated SYSTEM service is actively routing
  // input onto WinSta0\Winlogon so the host switches capture to Winlogon frames.
  secureDesktopActive: Schema.optional(Schema.Boolean),
});
export type DesktopRemoteControlHostState = typeof DesktopRemoteControlHostStateSchema.Type;

export const DesktopHostElevationServiceStateSchema = Schema.Literals([
  "unsupported",
  "not-installed",
  "stopped",
  "running",
]);
export type DesktopHostElevationServiceState = typeof DesktopHostElevationServiceStateSchema.Type;

export const DesktopHostElevationStatusSchema = Schema.Struct({
  platform: Schema.Literals(["darwin", "win32", "linux", "other"]),
  windowsServiceState: DesktopHostElevationServiceStateSchema,
  windowsServiceDetail: Schema.optional(Schema.String),
  macosKeychainUnlockSupported: Schema.Boolean,
  sudoAskpassSupported: Schema.Boolean,
});
export type DesktopHostElevationStatus = typeof DesktopHostElevationStatusSchema.Type;

export const DesktopHostElevationDetectedPromptSchema = Schema.Struct({
  promptId: HostApprovalRequestId,
  kind: HostApprovalKind,
  inputMode: HostApprovalInputMode,
  title: Schema.String.check(Schema.isMinLength(1)),
  message: Schema.String.check(Schema.isMinLength(1)),
  appName: Schema.optional(Schema.String),
  publisher: Schema.optional(Schema.String),
  commandLine: Schema.optional(Schema.String),
  promptImageBase64: Schema.optional(
    Schema.String.check(Schema.isMaxLength(HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH)),
  ),
  promptImageMimeType: Schema.optional(Schema.Literals(["image/png", "image/jpeg"])),
  canUnlockKeychainFallback: Schema.optional(Schema.Boolean),
  macosPrivacyPrompt: Schema.optional(Schema.Literal(true)),
  nativeChoices: Schema.optional(HostApprovalNativeChoices),
});
export type DesktopHostElevationDetectedPrompt =
  typeof DesktopHostElevationDetectedPromptSchema.Type;

export const DesktopHostElevationApplyInputSchema = Schema.Struct({
  promptId: HostApprovalRequestId,
  kind: HostApprovalKind,
  decision: Schema.Literals(["approve", "deny"]),
  secret: Schema.optional(Schema.String.check(Schema.isMaxLength(HOST_APPROVAL_SECRET_MAX_LENGTH))),
  action: Schema.optional(HostApprovalAction),
  keychainPreference: Schema.optional(HostKeychainPreference),
  nativeChoice: Schema.optional(HostApprovalNativeChoice),
});
export type DesktopHostElevationApplyInput = typeof DesktopHostElevationApplyInputSchema.Type;

export const DesktopHostElevationApplyResultSchema = Schema.Struct({
  applied: Schema.Boolean,
  detail: Schema.optional(Schema.String),
});
export type DesktopHostElevationApplyResult = typeof DesktopHostElevationApplyResultSchema.Type;

export const DesktopPasskeyVerificationRequestSchema = Schema.Struct({
  requestId: HostApprovalRequestId,
  rpId: Schema.String.check(Schema.isMinLength(1)),
  operation: Schema.Literals(["get", "create"]),
  accountName: Schema.optional(Schema.String),
  origin: Schema.optional(Schema.String),
});
export type DesktopPasskeyVerificationRequest = typeof DesktopPasskeyVerificationRequestSchema.Type;

export interface DesktopHostElevationBridge {
  getStatus: () => Promise<DesktopHostElevationStatus>;
  installWindowsService: () => Promise<DesktopHostElevationStatus>;
  uninstallWindowsService: () => Promise<DesktopHostElevationStatus>;
  pollPrompt: (options?: {
    readonly enabled: boolean;
  }) => Promise<DesktopHostElevationDetectedPrompt | null>;
  applyPromptResponse: (
    input: DesktopHostElevationApplyInput,
  ) => Promise<DesktopHostElevationApplyResult>;
  setPasskeyApprovalRequired: (required: boolean) => Promise<void>;
  onPasskeyVerificationRequested: (
    listener: (request: DesktopPasskeyVerificationRequest) => void,
  ) => () => void;
  resolvePasskeyVerification: (requestId: string, approved: boolean) => Promise<void>;
}
