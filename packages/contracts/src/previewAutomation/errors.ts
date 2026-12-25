import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { PreviewTabId } from "../preview.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { PreviewAutomationConnectionId } from "./host.ts";
import { PreviewAutomationOperation, PreviewHumanVerification } from "./status.ts";

/**
 * A settings screen could not reach or change the desktop's saved passwords.
 * `message` is written for the person looking at that screen.
 */
export class PreviewCredentialVaultError extends Schema.TaggedErrorClass<PreviewCredentialVaultError>()(
  "PreviewCredentialVaultError",
  {
    reason: Schema.Literals(["desktopUnavailable", "desktopDisconnected", "timeout", "rejected"]),
    message: Schema.String,
  },
) {}

export class PreviewAutomationUnavailableError extends Schema.TaggedErrorClass<PreviewAutomationUnavailableError>()(
  "PreviewAutomationUnavailableError",
  {
    capability: Schema.Literal("preview"),
    environmentId: EnvironmentId,
    threadId: ThreadId,
    providerSessionId: TrimmedNonEmptyString,
    providerInstanceId: ProviderInstanceId,
  },
) {
  override get message(): string {
    return `MCP credential does not grant the ${this.capability} capability.`;
  }
}

const PreviewAutomationScopeErrorFields = {
  operation: PreviewAutomationOperation,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  providerSessionId: TrimmedNonEmptyString,
  providerInstanceId: ProviderInstanceId,
};

const PreviewAutomationRequestErrorFields = {
  ...PreviewAutomationScopeErrorFields,
  clientId: TrimmedNonEmptyString,
  connectionId: PreviewAutomationConnectionId,
  requestId: TrimmedNonEmptyString,
  tabId: Schema.optional(PreviewTabId),
  timeoutMs: Schema.Int.check(Schema.isGreaterThan(0)),
};

export const PREVIEW_AUTOMATION_REASON_MAX_LENGTH = 500;

const PreviewAutomationRemoteDiagnosticFields = {
  remoteTag: TrimmedNonEmptyString,
  remoteMessageLength: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  remoteDetailKind: Schema.optional(
    Schema.Literals(["null", "array", "object", "string", "number", "boolean"]),
  ),
  cause: Schema.Defect(),
};

const PreviewAutomationOptionalRemoteDiagnosticFields = {
  remoteTag: Schema.optional(TrimmedNonEmptyString),
  remoteMessageLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  remoteDetailKind: Schema.optional(
    Schema.Literals(["null", "array", "object", "string", "number", "boolean"]),
  ),
  cause: Schema.optional(Schema.Defect()),
};

export class PreviewAutomationNoAvailableHostError extends Schema.TaggedErrorClass<PreviewAutomationNoAvailableHostError>()(
  "PreviewAutomationNoAvailableHostError",
  {
    ...PreviewAutomationScopeErrorFields,
    clientId: Schema.optional(TrimmedNonEmptyString),
    connectionId: Schema.optional(PreviewAutomationConnectionId),
    requestId: Schema.optional(TrimmedNonEmptyString),
    tabId: Schema.optional(PreviewTabId),
    timeoutMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    ...PreviewAutomationOptionalRemoteDiagnosticFields,
    /** What is known and what to do next, written by the server from its own state. */
    reason: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PREVIEW_AUTOMATION_REASON_MAX_LENGTH)),
    ),
  },
) {
  override get message(): string {
    const reason =
      this.reason ??
      "It isn't known why. Check that the Solla Code desktop app is open on that computer, then try again.";
    return `The in-app browser isn't available for ${this.operation}. ${reason}`;
  }
}

export class PreviewAutomationUnsupportedClientError extends Schema.TaggedErrorClass<PreviewAutomationUnsupportedClientError>()(
  "PreviewAutomationUnsupportedClientError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    return `Preview automation client ${this.clientId} does not support ${this.operation}.`;
  }
}

export class PreviewAutomationTabNotFoundError extends Schema.TaggedErrorClass<PreviewAutomationTabNotFoundError>()(
  "PreviewAutomationTabNotFoundError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    const summary = this.tabId
      ? `Preview tab ${this.tabId} was not found for ${this.operation}.`
      : `No active preview tab was found for ${this.operation}.`;
    return summary;
  }
}

export class PreviewAutomationForeignAgentTabError extends Schema.TaggedErrorClass<PreviewAutomationForeignAgentTabError>()(
  "PreviewAutomationForeignAgentTabError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    return this.tabId
      ? `Tab ${this.tabId} belongs to another thread and cannot be used for ${this.operation}. Use only tabs listed by preview_status for the current thread. Omit tabId to use this thread's current tab, or call preview_open without that tabId to create or reuse a tab inside this thread.`
      : `That tab belongs to another thread and cannot be used for ${this.operation}. Use only tabs listed by preview_status for the current thread.`;
  }
}

export class PreviewAutomationTimeoutError extends Schema.TaggedErrorClass<PreviewAutomationTimeoutError>()(
  "PreviewAutomationTimeoutError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationOptionalRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    const summary = `Preview automation ${this.operation} timed out after ${this.timeoutMs}ms.`;
    return summary;
  }
}

export class PreviewAutomationControlInterruptedError extends Schema.TaggedErrorClass<PreviewAutomationControlInterruptedError>()(
  "PreviewAutomationControlInterruptedError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    return `Preview automation ${this.operation} was interrupted on client ${this.clientId}.`;
  }
}

/**
 * How long an agent's refused page action waits for the person to hand the tab
 * back before it answers. Under the 50-second preview_wait_for bound, so no
 * provider's tool-call timeout cuts it short.
 */
export const PREVIEW_USER_CONTROL_WAIT_MS = 40_000;

/**
 * `controlReturned` is what the broker's wait found: true once the person
 * handed the tab back, false when they still held it after the wait, and
 * undefined where no wait ran (the desktop's own refusal, before the broker).
 */
function formatPreviewUserInControlMessage(
  tabId: string | undefined,
  operation: string,
  userControlUntil: string | undefined,
  interrupted = false,
  controlReturned?: boolean,
): string {
  const tab = tabId ? `tab ${tabId}` : "this tab";
  const what = interrupted
    ? `The person took control of ${tab} while ${operation} was queued or running, so it was stopped; part of it may already have reached the page.`
    : `The person has taken control of ${tab}, so ${operation} was not run and nothing on the page changed.`;
  if (controlReturned === true) {
    return `${what} They have handed it back now, so carry on in this tab: take a preview_snapshot first, since they may have changed the page, then retry.`;
  }
  const seconds = PREVIEW_USER_CONTROL_WAIT_MS / 1000;
  const stillUsing =
    controlReturned === false ? ` They were still using it after a ${seconds}-second wait.` : "";
  const until = userControlUntil
    ? ` Control returns to agents at ${userControlUntil} if they stop using the page, or sooner if they give it back.`
    : " Control returns when they give it back.";
  const retry = interrupted
    ? "Keep waiting for this tab: once control returns, take a preview_snapshot before retrying, since part of it may have run. Calling a page action again waits up to"
    : "Keep waiting for this tab: call the same action again, and it waits up to";
  return `${what}${stillUsing}${until} ${retry} ${seconds} seconds for the tab to come back. Do not open a new tab (preview_open) or reach this page another way to redo this work, and do not give up, end your turn or reply AGENT_STOP while the person has the tab: they expect you to carry on in it once they hand it back. The one exception is a page waiting on them because you asked (a sign-in, verification or download answer): then end your turn as that request said. A new tab for unrelated work, or one you were going to open anyway, is fine. preview_status and preview_snapshot keep working meanwhile.`;
}

/**
 * The person took the tab over. Raised before anything reaches the page, so
 * it is safe to retry the identical call once control returns.
 */
export class PreviewAutomationUserInControlError extends Schema.TaggedErrorClass<PreviewAutomationUserInControlError>()(
  "PreviewAutomationUserInControlError",
  {
    ...PreviewAutomationScopeErrorFields,
    tabId: Schema.optional(PreviewTabId),
    userControlUntil: Schema.optional(Schema.String),
    /** Stopped mid-way by the takeover, rather than refused before it started. */
    interrupted: Schema.optional(Schema.Boolean),
    /** What the broker's wait for the tab found; see previewUserInControlErrorMessage. */
    controlReturned: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return formatPreviewUserInControlMessage(
      this.tabId,
      this.operation,
      this.userControlUntil,
      this.interrupted ?? false,
      this.controlReturned,
    );
  }
}

export class PreviewAutomationHumanVerificationRequiredError extends Schema.TaggedErrorClass<PreviewAutomationHumanVerificationRequiredError>()(
  "PreviewAutomationHumanVerificationRequiredError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    verification: PreviewHumanVerification,
  },
) {
  override get message(): string {
    return `Preview automation ${this.operation} is paused because tab ${this.tabId ?? "unassigned"} requires human verification.`;
  }
}

export class PreviewAutomationExecutionError extends Schema.TaggedErrorClass<PreviewAutomationExecutionError>()(
  "PreviewAutomationExecutionError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    /**
     * The precise, page-content-free reason the client reported (composed by
     * the client from its error's structured fields). This is what the model
     * reads, so it says what failed and what to do next.
     */
    reason: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PREVIEW_AUTOMATION_REASON_MAX_LENGTH)),
    ),
  },
) {
  override get message(): string {
    const where = this.tabId === undefined ? "" : ` on tab ${this.tabId}`;
    if (this.reason !== undefined) {
      return `Preview automation ${this.operation} failed${where}: ${this.reason}`;
    }
    const remote =
      this.remoteTag === "PreviewAutomationExecutionError" ? "" : ` (${this.remoteTag})`;
    return `Preview automation ${this.operation} failed${where} and the client reported no reason${remote}. Call preview_status, then preview_snapshot, before retrying.`;
  }
}

export class PreviewAutomationInvalidSelectorError extends Schema.TaggedErrorClass<PreviewAutomationInvalidSelectorError>()(
  "PreviewAutomationInvalidSelectorError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    selectorKind: Schema.optional(Schema.Literals(["locator", "selector"])),
    selectorLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  },
) {
  override get message(): string {
    if (this.selectorKind !== undefined && this.selectorLength !== undefined) {
      return `Preview automation ${this.operation} received an invalid ${this.selectorKind} (${this.selectorLength} characters).`;
    }
    return `Preview automation ${this.operation} received an invalid selector.`;
  }
}

export class PreviewAutomationTargetNotEditableError extends Schema.TaggedErrorClass<PreviewAutomationTargetNotEditableError>()(
  "PreviewAutomationTargetNotEditableError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    selectorKind: Schema.optional(Schema.Literals(["focused-element", "locator", "selector"])),
    selectorLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** The target is a dropdown, which selectOption handles. */
    nativeMenu: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    if (this.nativeMenu === true) {
      // Say what to call instead: told only "not editable", an agent retries.
      return `Preview automation ${this.operation} cannot drive a <select>. Use selectOption instead.`;
    }
    if (this.selectorKind === "focused-element") {
      return `Preview automation ${this.operation} requires an editable focused element.`;
    }
    if (this.selectorKind !== undefined && this.selectorLength !== undefined) {
      return `Preview automation ${this.operation} requires an editable ${this.selectorKind} (${this.selectorLength} characters).`;
    }
    return `Preview automation ${this.operation} requires an editable target.`;
  }
}

export class PreviewAutomationResultTooLargeError extends Schema.TaggedErrorClass<PreviewAutomationResultTooLargeError>()(
  "PreviewAutomationResultTooLargeError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    maximumBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  },
) {
  override get message(): string {
    const summary =
      this.maximumBytes === undefined
        ? `Preview automation ${this.operation} produced a result that is too large.`
        : `Preview automation ${this.operation} produced a result larger than ${this.maximumBytes} bytes.`;
    return summary;
  }
}

export class PreviewAutomationClientDisconnectedError extends Schema.TaggedErrorClass<PreviewAutomationClientDisconnectedError>()(
  "PreviewAutomationClientDisconnectedError",
  PreviewAutomationRequestErrorFields,
) {
  override get message(): string {
    return `Preview automation client ${this.clientId} disconnected during ${this.operation}.`;
  }
}

export class PreviewAutomationRequestQueueClosedError extends Schema.TaggedErrorClass<PreviewAutomationRequestQueueClosedError>()(
  "PreviewAutomationRequestQueueClosedError",
  PreviewAutomationRequestErrorFields,
) {
  override get message(): string {
    return `Preview automation client ${this.clientId} stopped accepting ${this.operation} requests.`;
  }
}

export class PreviewAutomationRemoteUnavailableError extends Schema.TaggedErrorClass<PreviewAutomationRemoteUnavailableError>()(
  "PreviewAutomationRemoteUnavailableError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    return `Preview automation ${this.operation} is unavailable on client ${this.clientId}.`;
  }
}

export class PreviewAutomationMalformedResponseError extends Schema.TaggedErrorClass<PreviewAutomationMalformedResponseError>()(
  "PreviewAutomationMalformedResponseError",
  PreviewAutomationRequestErrorFields,
) {
  override get message(): string {
    return `Preview automation client ${this.clientId} returned a malformed response for ${this.operation}.`;
  }
}

/**
 * A snapshot was produced but carries no picture.
 *
 * Only the remote frame feed treats this as a failure — it exists to show the
 * tab, so a frame with no image is nothing to show, and the viewer keeps its
 * last good frame rather than going blank. Agents get the snapshot itself,
 * with `screenshotError` explaining the gap.
 */
export class PreviewAutomationScreenshotUnavailableError extends Schema.TaggedErrorClass<PreviewAutomationScreenshotUnavailableError>()(
  "PreviewAutomationScreenshotUnavailableError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    tabId: PreviewTabId,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `The desktop browser could not render a frame for this tab. ${this.reason}`;
  }
}

/**
 * Remote input arrives as frame fractions and must be converted against the
 * host's measured guest viewport. A host that has not measured one yet (page
 * still attaching, or a build predating viewport sizing) cannot place the
 * gesture, and silently guessing coordinates would click the wrong element.
 */
export class PreviewAutomationViewportUnavailableError extends Schema.TaggedErrorClass<PreviewAutomationViewportUnavailableError>()(
  "PreviewAutomationViewportUnavailableError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    tabId: PreviewTabId,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `The desktop browser did not report a measured viewport for this tab. ${this.reason}`;
  }
}

/** `preview_evaluate` with `saveTo` could not write its result to that path. */
export class PreviewAutomationSaveRefusedError extends Schema.TaggedErrorClass<PreviewAutomationSaveRefusedError>()(
  "PreviewAutomationSaveRefusedError",
  {
    path: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Couldn't save the result to ${this.path}: ${this.reason}`;
  }
}

/** `preview_upload` refused a path outside authorized roots or pointing at sensitive host files. */
export class PreviewAutomationUploadRefusedError extends Schema.TaggedErrorClass<PreviewAutomationUploadRefusedError>()(
  "PreviewAutomationUploadRefusedError",
  {
    path: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Couldn't upload ${this.path}: ${this.reason}`;
  }
}

export const PreviewAutomationError = Schema.Union([
  PreviewAutomationUnavailableError,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationUnsupportedClientError,
  PreviewAutomationTabNotFoundError,
  PreviewAutomationForeignAgentTabError,
  PreviewAutomationTimeoutError,
  PreviewAutomationControlInterruptedError,
  PreviewAutomationHumanVerificationRequiredError,
  PreviewAutomationUserInControlError,
  PreviewAutomationExecutionError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationClientDisconnectedError,
  PreviewAutomationRequestQueueClosedError,
  PreviewAutomationRemoteUnavailableError,
  PreviewAutomationMalformedResponseError,
  PreviewAutomationScreenshotUnavailableError,
  PreviewAutomationViewportUnavailableError,
  PreviewAutomationSaveRefusedError,
  PreviewAutomationUploadRefusedError,
]);
export type PreviewAutomationError = typeof PreviewAutomationError.Type;
