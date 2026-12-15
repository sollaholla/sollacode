import {
  type PreviewAutomationCredentialListResult,
  type PreviewAutomationCredentialRequestInput,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import {
  credentialRequestFingerprint,
  isGoogleSignInFlow,
  isGoogleSignInHardGate,
  isPersonOnlySignInOrigin,
  type CredentialRequestMode,
} from "@t3tools/shared/credentialRequest";
import { isPasskeySiteRefused, passkeySiteForUrl } from "@t3tools/shared/passkeySites";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ActionApprovalBroker from "../actionApproval/ActionApprovalBroker.ts";
import { invokeTargeted } from "../preview/handlers.ts";
import * as CredentialRequestPrompt from "./prompt.ts";
import { CredentialRequestToolkit, type CredentialRequestResult } from "./tools.ts";

const PENDING_MESSAGE =
  "The person has this request. Do not retry it, drive that tab, or ask for the secret in chat. End the turn now; in Agent mode emit AGENT_STOP. A fresh turn will tell you the outcome.";

const GOOGLE_SESSION_NUDGE_MESSAGE =
  "This browser profile already has a signed-in Google session. Try clicking through the Google sign-in, account chooser, or Continue flow on this tab first (inspect with preview_snapshot and click through with preview_click) instead of interrupting the person yet. If clicking through still hits a password prompt, 2FA/phone approval, passkey, consent/account issue, or human verification, stop automating any challenge and call preview_request_credentials again with retryAfterFailure true.";

/** The site a request files under, or null where a secret must not be offered. */
export function credentialRequestOrigin(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    const loopback =
      parsed.hostname === "localhost" ||
      parsed.hostname.endsWith(".localhost") ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]";
    return parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback)
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

export const handleCredentialRequest = Effect.fn("CredentialRequest.handle")(function* (
  input: PreviewAutomationCredentialRequestInput,
) {
  const unavailable = (message: string): CredentialRequestResult => ({
    status: "unavailable",
    message,
  });
  const { tabId } = input;
  const status = yield* invokeTargeted<PreviewAutomationStatus>("status", tabId ? { tabId } : {});
  const target = status.tabId ? { tabId: status.tabId } : {};
  const origin = credentialRequestOrigin(status.url);
  if (origin === null) {
    return unavailable(
      "That tab is not on a secure website. Open the sign-in page over HTTPS first, then ask again.",
    );
  }

  const refused =
    isPersonOnlySignInOrigin(origin) ||
    (input.kind === "passkey" && isPasskeySiteRefused(passkeySiteForUrl(origin) ?? ""));
  const mode: CredentialRequestMode = refused ? "person" : (input.kind ?? "password");

  if (
    (mode === "password" || mode === "code" || mode === "username") &&
    input.retryAfterFailure !== true
  ) {
    const { credentials } = yield* invokeTargeted<PreviewAutomationCredentialListResult>(
      "credentialList",
      target,
    );
    const matching = credentials.filter((entry) => (entry.kind ?? "password") === mode);
    if (matching.length > 0) {
      return {
        status: "already_saved",
        origin,
        mode,
        credentials: matching,
        message:
          mode === "username"
            ? "A protected username for this site is already saved. Fill the username box with preview_fill_credential; you never see it. If the site rejects it, ask again with retryAfterFailure true."
            : "A login for this site is already saved. Type its username with preview_type and fill it with preview_fill_credential. If the site rejects it, ask again with retryAfterFailure true.",
      } satisfies CredentialRequestResult;
    }
  }

  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const projection = yield* ProjectionSnapshotQuery;
  const thread = yield* projection
    .getThreadShellById(invocation.threadId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(thread)) {
    return unavailable("This chat could not be found, so the person cannot be asked here.");
  }

  const broker = yield* ActionApprovalBroker.ActionApprovalBroker;
  const fingerprint = credentialRequestFingerprint({ origin, mode, ...target });
  const open = yield* broker.findOpen({ threadId: invocation.threadId, fingerprint });
  if (open !== null) {
    return {
      status: "pending",
      origin,
      mode,
      requestId: open,
      message: PENDING_MESSAGE,
    } satisfies CredentialRequestResult;
  }

  const turnId = thread.value.session?.activeTurnId ?? thread.value.latestTurn?.turnId ?? null;
  const googleNudgeKey = `google-session\n${status.tabId ?? ""}\n${turnId ?? ""}`;
  if (
    status.googleSessionPresent === true &&
    input.retryAfterFailure !== true &&
    isGoogleSignInFlow({
      url: status.url,
      title: status.title,
      reason: input.reason,
      mode,
    }) &&
    !isGoogleSignInHardGate({
      url: status.url,
      reason: input.reason,
      humanVerification: status.humanVerification,
    })
  ) {
    const shouldNudge = yield* broker.claimNudge({
      threadId: invocation.threadId,
      key: googleNudgeKey,
    });
    if (shouldNudge) {
      return {
        status: "try_existing_session",
        origin,
        mode,
        message: GOOGLE_SESSION_NUDGE_MESSAGE,
      } satisfies CredentialRequestResult;
    }
  }

  const prompt = yield* CredentialRequestPrompt.CredentialRequestPrompt;
  const requestId = yield* prompt.request(
    {
      origin,
      mode,
      reason: input.reason,
      ...target,
      ...(input.usernameHint ? { usernameHint: input.usernameHint } : {}),
    },
    {
      threadId: invocation.threadId,
      turnId,
    },
  );
  if (turnId === null) {
    yield* broker.clearNudge({ threadId: invocation.threadId, key: googleNudgeKey });
  }
  yield* broker.rememberOpen({ threadId: invocation.threadId, requestId, fingerprint });
  return {
    status: "pending",
    origin,
    mode,
    requestId,
    message: PENDING_MESSAGE,
  } satisfies CredentialRequestResult;
});

export const CredentialRequestToolkitHandlersLive = CredentialRequestToolkit.toLayer({
  preview_request_credentials: handleCredentialRequest,
});
