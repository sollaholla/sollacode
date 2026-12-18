import type { UserInputQuestion } from "@t3tools/contracts";

/**
 * An agent's request that the person sign in for it.
 *
 * Carried on a durable `user-input.requested` activity. The secret itself goes
 * from the card straight to the desktop's encrypted vault, and the answer the
 * agent gets back holds only the opaque id of that entry, so a password never
 * enters a thread, a log, or a model's context.
 */
export const CREDENTIAL_REQUEST_QUESTION_ID = "t3_credential_request";
export const CREDENTIAL_REQUEST_ID_PREFIX = "credential-request:";
/** Answer key beside the question's own: the vault entry the person just added. */
export const CREDENTIAL_REQUEST_CREDENTIAL_ID_KEY = "t3_credential_id";
/** Answer key for a username the person chose to leave unprotected, in plain text. */
export const CREDENTIAL_REQUEST_USERNAME_KEY = "t3_credential_username";

export const CREDENTIAL_DECLINE_CHOICE = "Not now";
export const CREDENTIAL_SIGNED_IN_CHOICE = "I've signed in";
export const CREDENTIAL_PASSKEYS_ON_ANSWER = "Turned on passkeys";
export const CREDENTIAL_SAVED_ANSWER = "Entered and saved";
export const CREDENTIAL_USED_ONCE_ANSWER = "Entered for this sign-in";
export const CREDENTIAL_USERNAME_ANSWER = "Entered the username";

/**
 * `password` and `code` collect a secret on the card. `username` collects only
 * the account name, for sites that ask for it on a page of its own; the person
 * can protect it, which files it in the vault like a code. `person` asks the
 * person to finish on the page themselves: for sites that refuse automation,
 * for single sign-on, and for two-step approvals that have nothing to type.
 * `passkey` asks to turn on passkeys Solla holds for the site.
 */
export type CredentialRequestMode = "password" | "code" | "username" | "person" | "passkey";

export type CredentialRequest = {
  /** The agent's own words for why it is asking. */
  readonly reason: string;
  readonly usernameHint?: string;
} & (
  | {
      /** Read from the tab by the server, never supplied by the agent. */
      readonly origin: string;
      readonly mode: CredentialRequestMode;
      readonly tabId?: string;
    }
  | {
      /** A request inferred from prose has no verified destination. */
      readonly origin: null;
      readonly mode: "manual";
    }
);

export type CredentialRequestAnswer =
  | { readonly status: "provided"; readonly credentialId: string; readonly saved: boolean }
  | { readonly status: "username"; readonly username: string }
  | { readonly status: "signed_in" }
  | { readonly status: "passkeys_on" }
  | { readonly status: "declined" }
  | { readonly status: "feedback"; readonly feedback: string };

export function isCredentialRequestId(requestId: string): boolean {
  return requestId.startsWith(CREDENTIAL_REQUEST_ID_PREFIX);
}

export function isCredentialRequestQuestion(
  question: Pick<UserInputQuestion, "id"> | null | undefined,
): boolean {
  return question?.id === CREDENTIAL_REQUEST_QUESTION_ID;
}

/**
 * Google refuses a sign-in it sees under automation, and a saved Google password
 * is the key to everything behind that account, so signing in stays with a person.
 */
export function isPersonOnlySignInOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === "accounts.google.com" || hostname.endsWith(".accounts.google.com");
  } catch {
    return false;
  }
}

const GOOGLE_OAUTH_PATH_PATTERN =
  /(?:^|\/)(?:auth|oauth2?|signin|sign-in|login|sso|federated)[^/]*\/google(?:\/|$)|\/google[-_]?(?:oauth2?|auth|signin|login|sso)(?:\/|$)/i;
const GOOGLE_OAUTH_PROVIDER_PARAMS = new Set([
  "provider",
  "connection",
  "idp",
  "strategy",
  "auth_provider",
]);
const GOOGLE_AUTHENTICATOR_PATTERN = /\bgoogle\s+authenticator\b/i;
const GOOGLE_SIGN_IN_TITLE_PATTERN = /\b(?:sign\s*in|log\s*in|account|oauth|continue)\b/i;
const GOOGLE_HARD_GATE_PATH_PATTERN =
  /\/(?:challenge|recaptcha|rejected|disabled|recovery|accountrecovery)(?:\/|$)/i;
const GOOGLE_PASSWORD_GATE_PATTERN =
  /\b(?:enter|type|input|ask(?:s|ing)?\s+for|requires?|need(?:s)?|prompt(?:s|ing)?\s+for)\b[^.?!]{0,40}\bpassword\b|\bpassword\s+(?:prompt|field|box|screen|page|required|challenge)\b/i;
const GOOGLE_NO_PASSWORD_PATTERN = /\b(?:no|without)\s+password\b/i;
const GOOGLE_AUTH_GATE_REASON_PATTERN =
  /\b(?:2fa|mfa|two[- ]?factor|two[- ]?step|2[- ]?step|authenticator|totp|otp|verification\s+code|security\s+code|sms\s+code|phone\s+(?:approval|prompt|verification|number)|tap\s+yes|device\s+prompt|passkey|security\s+key|webauthn|yubikey|fido2?|captcha|recaptcha|turnstile|human\s+verification|verify\s+(?:you\s+are|you're)\s+human|bot\s+(?:check|detection|verification)|wrong\s+account|different\s+account|switch\s+account|access\s+denied|admin\s+approval|not\s+authorized|unauthori[sz]ed|account\s+(?:locked|disabled|suspended|blocked|not\s+allowed)|session\s+expired|signed\s+out|re-?authenticate|re-?auth|verify\s+it'?s\s+you|confirm\s+it'?s\s+you)\b/i;

/**
 * Whether a credential request is for a Google sign-in / "Continue with Google"
 * SSO flow that an already-signed-in Google browser session may be able to click
 * through without interrupting the user.
 */
export function isGoogleSignInFlow(input: {
  readonly url: string | null;
  readonly title?: string | null;
  readonly reason: string;
  readonly mode: CredentialRequestMode;
}): boolean {
  if (input.mode === "code" || input.mode === "passkey") return false;
  if (input.url !== null) {
    if (isPersonOnlySignInOrigin(input.url)) return true;
    try {
      const parsed = new URL(input.url);
      const hostname = parsed.hostname.toLowerCase();
      if (
        input.mode === "person" &&
        (hostname === "google.com" || hostname.endsWith(".google.com"))
      ) {
        return true;
      }
      if (GOOGLE_OAUTH_PATH_PATTERN.test(parsed.pathname)) {
        return true;
      }
      for (const [key, value] of parsed.searchParams) {
        if (
          GOOGLE_OAUTH_PROVIDER_PARAMS.has(key.toLowerCase()) &&
          value.trim().toLowerCase().startsWith("google")
        ) {
          return true;
        }
      }
    } catch {
      // Unparseable URLs fall through to title/reason checks.
    }
  }
  if (input.mode === "username") return false;
  if (
    input.mode === "person" &&
    typeof input.title === "string" &&
    /\bgoogle\b/i.test(input.title) &&
    GOOGLE_SIGN_IN_TITLE_PATTERN.test(input.title)
  ) {
    return true;
  }
  if (GOOGLE_AUTHENTICATOR_PATTERN.test(input.reason)) return false;
  return /\bgoogle\b/i.test(input.reason);
}

/**
 * Whether the current page or agent-reported reason already indicates a real
 * auth gate (password, 2FA/phone approval, passkey, consent/account error, or
 * human verification) that clicking through an existing Google session cannot
 * satisfy.
 */
export function isGoogleSignInHardGate(input: {
  readonly url: string | null;
  readonly reason: string;
  readonly humanVerification?: unknown;
}): boolean {
  if (input.humanVerification != null) return true;
  if (input.url !== null && isPersonOnlySignInOrigin(input.url)) {
    try {
      const parsed = new URL(input.url);
      if (GOOGLE_HARD_GATE_PATH_PATTERN.test(parsed.pathname)) return true;
    } catch {
      // Ignore unparseable URLs.
    }
  }
  if (GOOGLE_AUTH_GATE_REASON_PATTERN.test(input.reason)) return true;
  if (
    GOOGLE_PASSWORD_GATE_PATTERN.test(input.reason) &&
    !GOOGLE_NO_PASSWORD_PATTERN.test(input.reason)
  ) {
    return true;
  }
  return false;
}

/** The site's name as the person knows it: the host without its scheme. */
export function credentialRequestSiteName(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function credentialRequestFingerprint(input: {
  readonly origin: string;
  readonly mode: CredentialRequestMode;
  readonly tabId?: string;
}): string {
  return `credential\n${input.origin}\n${input.mode}\n${input.tabId ?? ""}`;
}

/** The request on a `user-input.requested` payload, or null if it is not one. */
export function parseCredentialRequest(payload: unknown): CredentialRequest | null {
  if (typeof payload !== "object" || payload === null) return null;
  const request = (payload as Record<string, unknown>).credentialRequest;
  if (typeof request !== "object" || request === null) return null;
  const { origin, mode, reason, usernameHint, tabId } = request as Record<string, unknown>;
  if (typeof reason !== "string") return null;
  if (mode === "manual") return origin === null ? { origin, mode, reason } : null;
  if (typeof origin !== "string") return null;
  if (
    mode !== "password" &&
    mode !== "code" &&
    mode !== "username" &&
    mode !== "person" &&
    mode !== "passkey"
  ) {
    return null;
  }
  return {
    origin,
    mode,
    reason,
    ...(typeof tabId === "string" && tabId.length > 0 ? { tabId } : {}),
    ...(typeof usernameHint === "string" && usernameHint.length > 0 ? { usernameHint } : {}),
  };
}

/** A username the person left unprotected: it reaches the agent as plain text. */
export function credentialUsernameAnswers(username: string): Record<string, string> {
  return {
    [CREDENTIAL_REQUEST_QUESTION_ID]: CREDENTIAL_USERNAME_ANSWER,
    [CREDENTIAL_REQUEST_USERNAME_KEY]: username,
  };
}

/** The non-secret answer a card sends once the vault holds what was entered. */
export function credentialProvidedAnswers(input: {
  readonly credentialId: string;
  readonly saved: boolean;
}): Record<string, string> {
  return {
    [CREDENTIAL_REQUEST_QUESTION_ID]: input.saved
      ? CREDENTIAL_SAVED_ANSWER
      : CREDENTIAL_USED_ONCE_ANSWER,
    [CREDENTIAL_REQUEST_CREDENTIAL_ID_KEY]: input.credentialId,
  };
}

export function credentialRequestAnswerFromUnknown(
  answers: Readonly<Record<string, unknown>>,
): CredentialRequestAnswer {
  const raw = answers[CREDENTIAL_REQUEST_QUESTION_ID];
  const answer = typeof raw === "string" ? raw.trim() : "";
  const credentialId = answers[CREDENTIAL_REQUEST_CREDENTIAL_ID_KEY];
  if (typeof credentialId === "string" && credentialId.length > 0) {
    return { status: "provided", credentialId, saved: answer === CREDENTIAL_SAVED_ANSWER };
  }
  const username = answers[CREDENTIAL_REQUEST_USERNAME_KEY];
  if (typeof username === "string" && username.trim().length > 0) {
    return { status: "username", username: username.trim() };
  }
  if (answer.length === 0 || answer === CREDENTIAL_DECLINE_CHOICE) return { status: "declined" };
  if (answer === CREDENTIAL_SIGNED_IN_CHOICE) return { status: "signed_in" };
  if (answer === CREDENTIAL_PASSKEYS_ON_ANSWER) return { status: "passkeys_on" };
  return { status: "feedback", feedback: answer };
}
