import {
  PREVIEW_AUTOMATION_REASON_MAX_LENGTH,
  PreviewAutomationControlInterruptedError,
  PreviewAutomationExecutionError,
  PreviewAutomationForeignAgentTabError,
  PreviewAutomationHumanVerificationRequiredError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationRemoteUnavailableError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationTabNotFoundError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationTimeoutError,
  PreviewAutomationUnsupportedClientError,
  PreviewAutomationUserInControlError,
  PreviewCredentialVaultError,
  PreviewHumanVerification,
  PreviewTabId,
  type PreviewAutomationError,
  type PreviewAutomationResponse,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  CREDENTIAL_VAULT_MESSAGE_MAX_LENGTH,
  type PreviewAutomationRequestErrorContext,
} from "./types.ts";

export const isPreviewTabId = Schema.is(PreviewTabId);
const isPreviewHumanVerification = Schema.is(PreviewHumanVerification);

function sanitizeControlCharacters(value: string): string {
  let out = "";
  let inControlRun = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!inControlRun) {
        out += " ";
        inControlRun = true;
      }
    } else {
      inControlRun = false;
      out += value[i];
    }
  }
  return out.trim();
}

export const credentialVaultError = (
  reason: PreviewCredentialVaultError["reason"],
  message: string,
): PreviewCredentialVaultError => new PreviewCredentialVaultError({ reason, message });

export const desktopDisconnectedError = () =>
  credentialVaultError(
    "desktopDisconnected",
    "The desktop app disconnected before it answered. Try again.",
  );

/**
 * The desktop's own words for why a vault change failed, such as a site that
 * is not HTTPS. They reach a person, not a model, but are still bounded and
 * kept to one line.
 */
export const credentialVaultRejection = (message: string): PreviewCredentialVaultError => {
  const text = sanitizeControlCharacters(message);
  return credentialVaultError(
    "rejected",
    text.length === 0
      ? "The desktop app could not change the saved passwords."
      : text.length > CREDENTIAL_VAULT_MESSAGE_MAX_LENGTH
        ? `${text.slice(0, CREDENTIAL_VAULT_MESSAGE_MAX_LENGTH - 1)}…`
        : text,
  );
};

export const selectorDiagnosticsFromInput = (
  input: unknown,
): Pick<PreviewAutomationRequestErrorContext, "selectorKind" | "selectorLength"> => {
  if (typeof input !== "object" || input === null) return {};
  if ("locator" in input && typeof input.locator === "string") {
    return { selectorKind: "locator", selectorLength: input.locator.length };
  }
  if ("selector" in input && typeof input.selector === "string") {
    return { selectorKind: "selector", selectorLength: input.selector.length };
  }
  return {};
};

type RemoteDetailKind = "null" | "array" | "object" | "string" | "number" | "boolean";

function remoteDetailKind(detail: unknown): RemoteDetailKind {
  if (detail === null) return "null";
  if (Array.isArray(detail)) return "array";
  switch (typeof detail) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "object";
  }
}

/**
 * The client composes `detail.reason` from its error's structured fields (never
 * page text); it is the one remote string allowed into a model-facing message,
 * bounded and stripped of control characters here again.
 */
const remoteReason = (detail: unknown): string | undefined => {
  if (typeof detail !== "object" || detail === null || !("reason" in detail)) return undefined;
  const raw = (detail as { reason?: unknown }).reason;
  if (typeof raw !== "string") return undefined;
  const text = sanitizeControlCharacters(raw);
  if (text.length === 0) return undefined;
  return text.length > PREVIEW_AUTOMATION_REASON_MAX_LENGTH
    ? `${text.slice(0, PREVIEW_AUTOMATION_REASON_MAX_LENGTH - 1)}…`
    : text;
};

export const classifyResponseError = (
  context: PreviewAutomationRequestErrorContext,
  error: NonNullable<PreviewAutomationResponse["error"]>,
): PreviewAutomationError => {
  const reason = remoteReason(error.detail);
  const executionReason = reason === undefined ? {} : { reason };
  const remoteDiagnostics = {
    remoteTag: error._tag,
    remoteMessageLength: error.message.length,
    ...(error.detail === undefined ? {} : { remoteDetailKind: remoteDetailKind(error.detail) }),
    cause: error,
  };
  switch (error._tag) {
    case "PreviewAutomationNoAvailableHostError":
      return new PreviewAutomationNoAvailableHostError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationUnsupportedClientError":
      return new PreviewAutomationUnsupportedClientError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationTabNotFoundError":
      return new PreviewAutomationTabNotFoundError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationForeignAgentTabError":
      return new PreviewAutomationForeignAgentTabError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationTimeoutError":
      return new PreviewAutomationTimeoutError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationControlInterruptedError":
      return new PreviewAutomationControlInterruptedError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationHumanVerificationRequiredError": {
      const detail =
        typeof error.detail === "object" && error.detail !== null ? error.detail : undefined;
      const verification =
        detail && "verification" in detail && isPreviewHumanVerification(detail.verification)
          ? detail.verification
          : undefined;
      return verification
        ? new PreviewAutomationHumanVerificationRequiredError({
            ...context,
            ...remoteDiagnostics,
            verification,
          })
        : new PreviewAutomationExecutionError({
            ...context,
            ...remoteDiagnostics,
            ...executionReason,
          });
    }
    case "PreviewAutomationInvalidSelectorError": {
      return new PreviewAutomationInvalidSelectorError({
        ...context,
        ...remoteDiagnostics,
      });
    }
    case "PreviewAutomationTargetNotEditableError": {
      const detail =
        typeof error.detail === "object" && error.detail !== null ? error.detail : undefined;
      const remoteSelectorKind =
        detail &&
        "selectorKind" in detail &&
        (detail.selectorKind === "focused-element" ||
          detail.selectorKind === "locator" ||
          detail.selectorKind === "selector")
          ? detail.selectorKind
          : undefined;
      const remoteSelectorLength =
        detail &&
        "selectorLength" in detail &&
        typeof detail.selectorLength === "number" &&
        Number.isInteger(detail.selectorLength) &&
        detail.selectorLength >= 0
          ? detail.selectorLength
          : undefined;
      const remoteNativeMenu =
        detail && "nativeMenu" in detail && typeof detail.nativeMenu === "boolean"
          ? detail.nativeMenu
          : undefined;
      return new PreviewAutomationTargetNotEditableError({
        ...context,
        ...remoteDiagnostics,
        ...(remoteNativeMenu === undefined ? {} : { nativeMenu: remoteNativeMenu }),
        ...(remoteSelectorKind === undefined && context.selectorKind === undefined
          ? {}
          : { selectorKind: remoteSelectorKind ?? context.selectorKind }),
        ...(remoteSelectorLength === undefined && context.selectorLength === undefined
          ? {}
          : { selectorLength: remoteSelectorLength ?? context.selectorLength }),
      });
    }
    case "PreviewAutomationResultTooLargeError": {
      const detail =
        typeof error.detail === "object" && error.detail !== null ? error.detail : undefined;
      const maximumBytes =
        detail &&
        "maximumBytes" in detail &&
        typeof detail.maximumBytes === "number" &&
        Number.isInteger(detail.maximumBytes) &&
        detail.maximumBytes > 0
          ? detail.maximumBytes
          : undefined;
      return new PreviewAutomationResultTooLargeError({
        ...context,
        ...remoteDiagnostics,
        ...(maximumBytes === undefined ? {} : { maximumBytes }),
      });
    }
    case "PreviewAutomationUserInControlError": {
      // The host refused an implicitly targeted page action on a tab the
      // person holds; nothing was dispatched.
      const detail =
        typeof error.detail === "object" && error.detail !== null ? error.detail : undefined;
      const userControlUntil =
        detail && "userControlUntil" in detail && typeof detail.userControlUntil === "string"
          ? detail.userControlUntil.slice(0, 64)
          : undefined;
      const tabId =
        detail && "tabId" in detail && isPreviewTabId(detail.tabId) ? detail.tabId : context.tabId;
      return new PreviewAutomationUserInControlError({
        operation: context.operation,
        environmentId: context.environmentId,
        threadId: context.threadId,
        providerSessionId: context.providerSessionId,
        providerInstanceId: context.providerInstanceId,
        ...(tabId === undefined ? {} : { tabId }),
        ...(userControlUntil === undefined ? {} : { userControlUntil }),
      });
    }
    case "PreviewAutomationUnavailableError":
      return new PreviewAutomationRemoteUnavailableError({
        ...context,
        ...remoteDiagnostics,
      });
    default:
      return new PreviewAutomationExecutionError({
        ...context,
        ...remoteDiagnostics,
        ...executionReason,
      });
  }
};
