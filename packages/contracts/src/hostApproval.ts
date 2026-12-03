import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const HostApprovalRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type HostApprovalRequestId = typeof HostApprovalRequestId.Type;

export const HostApprovalKind = Schema.Literals([
  "windows-uac",
  "macos-sudo",
  "macos-keychain",
  "macos-os-auth",
  "passkey-verification",
]);
export type HostApprovalKind = typeof HostApprovalKind.Type;

export const HostApprovalInputMode = Schema.Literals(["confirm", "password", "pin", "local-only"]);
export type HostApprovalInputMode = typeof HostApprovalInputMode.Type;

export const HostApprovalAction = Schema.Literals(["default", "unlock-keychain"]);
export type HostApprovalAction = typeof HostApprovalAction.Type;

export const HOST_KEYCHAIN_DURATION_MINUTES = [5, 15, 30, 60] as const;
export const HostKeychainPreference = Schema.Struct({
  mode: Schema.Literals(["dismiss", "remember"]),
  minutes: Schema.Literals(HOST_KEYCHAIN_DURATION_MINUTES),
});
export type HostKeychainPreference = typeof HostKeychainPreference.Type;

export const HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH = 700_000;
export const HOST_APPROVAL_SECRET_MAX_LENGTH = 1_024;
export const HOST_APPROVAL_DEFAULT_TTL_MS = 120_000;
export const HOST_APPROVAL_MAX_TTL_MS = 300_000;

/**
 * A button on a native dialog (for example a macOS Privacy prompt's "Allow"),
 * named as the dialog shows it. The host presses the button with this name.
 */
export const HOST_APPROVAL_MAX_NATIVE_CHOICES = 4;
export const HostApprovalNativeChoice = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type HostApprovalNativeChoice = typeof HostApprovalNativeChoice.Type;
export const HostApprovalNativeChoices = Schema.Array(HostApprovalNativeChoice).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(HOST_APPROVAL_MAX_NATIVE_CHOICES),
);

export const HostApprovalPrompt = Schema.Struct({
  requestId: HostApprovalRequestId,
  kind: HostApprovalKind,
  inputMode: HostApprovalInputMode,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  appName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  publisher: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  commandLine: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  /**
   * Optional cropped capture of the real OS prompt (used for Windows UAC on
   * WinSta0\\Winlogon so the person visually verifies what they are approving).
   */
  promptImageBase64: Schema.optional(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH),
    ),
  ),
  promptImageMimeType: Schema.optional(Schema.Literals(["image/png", "image/jpeg"])),
  /**
   * macOS only: when a SecurityAgent / coreautha dialog appears (common during
   * Xcode codesign builds), allow the person to unlock the default login
   * keychain with their Mac password from the same card.
   */
  canUnlockKeychainFallback: Schema.optional(Schema.Boolean),
  macosPrivacyPrompt: Schema.optional(Schema.Literal(true)),
  /** The native dialog's own buttons, in its order, pressable from the card. */
  nativeChoices: Schema.optional(HostApprovalNativeChoices),
  createdAt: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
});
export type HostApprovalPrompt = typeof HostApprovalPrompt.Type;

export const HostApprovalSnapshot = Schema.Struct({
  prompts: Schema.Array(HostApprovalPrompt),
  deferredPrompts: Schema.optional(Schema.Array(HostApprovalPrompt)),
});
export type HostApprovalSnapshot = typeof HostApprovalSnapshot.Type;

export const HostApprovalRequestInput = Schema.Struct({
  kind: HostApprovalKind,
  inputMode: HostApprovalInputMode,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  appName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  publisher: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  commandLine: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  promptImageBase64: Schema.optional(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH),
    ),
  ),
  promptImageMimeType: Schema.optional(Schema.Literals(["image/png", "image/jpeg"])),
  canUnlockKeychainFallback: Schema.optional(Schema.Boolean),
  macosPrivacyPrompt: Schema.optional(Schema.Literal(true)),
  nativeChoices: Schema.optional(HostApprovalNativeChoices),
  ttlMs: Schema.optional(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(5_000),
      Schema.isLessThanOrEqualTo(HOST_APPROVAL_MAX_TTL_MS),
    ),
  ),
  /** The desktop coordinator cancels this request when the native prompt closes. */
  deferWhileOpen: Schema.optional(Schema.Literal(true)),
  /** Optional caller-supplied id so a host can cancel a specific pending prompt. */
  requestId: Schema.optional(HostApprovalRequestId),
});
export type HostApprovalRequestInput = typeof HostApprovalRequestInput.Type;

export const HostApprovalRespondInput = Schema.Struct({
  requestId: HostApprovalRequestId,
  /** Identifies the displayed request if the same native prompt id is reused. */
  createdAt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  decision: Schema.Literals(["approve", "deny"]),
  /**
   * Write-only password or PIN. Delivered once to the waiting host or askpass
   * process and never logged, persisted, or echoed in a snapshot.
   */
  secret: Schema.optional(Schema.String.check(Schema.isMaxLength(HOST_APPROVAL_SECRET_MAX_LENGTH))),
  action: Schema.optional(HostApprovalAction),
  keychainPreference: Schema.optional(HostKeychainPreference),
  /** Press this button of the native dialog (one of the prompt's nativeChoices). */
  nativeChoice: Schema.optional(HostApprovalNativeChoice),
});
export type HostApprovalRespondInput = typeof HostApprovalRespondInput.Type;

export const HostApprovalCancelInput = Schema.Struct({
  requestId: HostApprovalRequestId,
});
export type HostApprovalCancelInput = typeof HostApprovalCancelInput.Type;

export const HostApprovalDecision = Schema.Literals(["approve", "deny", "expired", "cancelled"]);
export type HostApprovalDecision = typeof HostApprovalDecision.Type;

export const HostApprovalResolution = Schema.Struct({
  requestId: HostApprovalRequestId,
  decision: HostApprovalDecision,
  secret: Schema.optional(Schema.String.check(Schema.isMaxLength(HOST_APPROVAL_SECRET_MAX_LENGTH))),
  action: Schema.optional(HostApprovalAction),
  keychainPreference: Schema.optional(HostKeychainPreference),
  nativeChoice: Schema.optional(HostApprovalNativeChoice),
});
export type HostApprovalResolution = typeof HostApprovalResolution.Type;

export class HostApprovalDisabledError extends Schema.TaggedErrorClass<HostApprovalDisabledError>()(
  "HostApprovalDisabledError",
  {
    kind: HostApprovalKind,
  },
) {
  override get message(): string {
    return this.kind === "passkey-verification"
      ? "Interactive passkey approval is turned off in Settings on this computer."
      : "Remote elevation and verification approvals are turned off in Settings on this computer.";
  }
}

export class HostApprovalNotFoundError extends Schema.TaggedErrorClass<HostApprovalNotFoundError>()(
  "HostApprovalNotFoundError",
  {
    requestId: HostApprovalRequestId,
  },
) {
  override get message(): string {
    return "This approval prompt is no longer waiting for a response.";
  }
}

export class HostApprovalInvalidResponseError extends Schema.TaggedErrorClass<HostApprovalInvalidResponseError>()(
  "HostApprovalInvalidResponseError",
  {
    detail: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const HostApprovalError = Schema.Union([
  HostApprovalDisabledError,
  HostApprovalNotFoundError,
  HostApprovalInvalidResponseError,
]);
export type HostApprovalError = typeof HostApprovalError.Type;
