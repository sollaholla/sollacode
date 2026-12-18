import { describe, expect, it } from "vite-plus/test";

import {
  CREDENTIAL_DECLINE_CHOICE,
  CREDENTIAL_PASSKEYS_ON_ANSWER,
  CREDENTIAL_REQUEST_QUESTION_ID,
  CREDENTIAL_SIGNED_IN_CHOICE,
  credentialProvidedAnswers,
  credentialRequestAnswerFromUnknown,
  credentialUsernameAnswers,
  isGoogleSignInFlow,
  isGoogleSignInHardGate,
  isPersonOnlySignInOrigin,
  parseCredentialRequest,
} from "./credentialRequest.ts";

describe("parseCredentialRequest", () => {
  it("reads a request off an activity payload", () => {
    expect(
      parseCredentialRequest({
        requestId: "credential-request:1",
        credentialRequest: {
          origin: "https://app.example.com",
          mode: "code",
          reason: "Acme wants a code",
        },
      }),
    ).toEqual({ origin: "https://app.example.com", mode: "code", reason: "Acme wants a code" });
  });

  it("ignores payloads that are not one", () => {
    expect(parseCredentialRequest(null)).toBeNull();
    expect(parseCredentialRequest({ questions: [] })).toBeNull();
    expect(
      parseCredentialRequest({
        credentialRequest: { origin: "https://example.com", mode: "other", reason: "x" },
      }),
    ).toBeNull();
  });
});

describe("credentialRequestAnswerFromUnknown", () => {
  const answer = (value: string) => ({ [CREDENTIAL_REQUEST_QUESTION_ID]: value });

  it("reads a provided login as its id alone", () => {
    expect(
      credentialRequestAnswerFromUnknown(
        credentialProvidedAnswers({ credentialId: "id-1", saved: true }),
      ),
    ).toEqual({ status: "provided", credentialId: "id-1", saved: true });
    expect(
      credentialRequestAnswerFromUnknown(
        credentialProvidedAnswers({ credentialId: "id-2", saved: false }),
      ),
    ).toEqual({ status: "provided", credentialId: "id-2", saved: false });
  });

  it("reads an unprotected username as the username itself", () => {
    expect(
      credentialRequestAnswerFromUnknown(credentialUsernameAnswers(" ada@example.com ")),
    ).toEqual({ status: "username", username: "ada@example.com" });
  });

  it("accepts a username-only request", () => {
    expect(
      parseCredentialRequest({
        credentialRequest: { origin: "https://example.com", mode: "username", reason: "x" },
      })?.mode,
    ).toBe("username");
  });

  it("tells the choices and a typed reply apart", () => {
    expect(credentialRequestAnswerFromUnknown(answer(CREDENTIAL_DECLINE_CHOICE))).toEqual({
      status: "declined",
    });
    expect(credentialRequestAnswerFromUnknown(answer(CREDENTIAL_SIGNED_IN_CHOICE))).toEqual({
      status: "signed_in",
    });
    expect(credentialRequestAnswerFromUnknown(answer(CREDENTIAL_PASSKEYS_ON_ANSWER))).toEqual({
      status: "passkeys_on",
    });
    expect(credentialRequestAnswerFromUnknown(answer("use the other account"))).toEqual({
      status: "feedback",
      feedback: "use the other account",
    });
    expect(credentialRequestAnswerFromUnknown({})).toEqual({ status: "declined" });
  });
});

describe("isPersonOnlySignInOrigin", () => {
  it("covers only Google's sign-in host", () => {
    expect(isPersonOnlySignInOrigin("https://accounts.google.com/signin")).toBe(true);
    expect(isPersonOnlySignInOrigin("https://mail.google.com")).toBe(false);
    expect(isPersonOnlySignInOrigin("https://accounts.google.com.example.com")).toBe(false);
    expect(isPersonOnlySignInOrigin("not a url")).toBe(false);
  });
});

describe("isGoogleSignInFlow", () => {
  it("detects Google sign-in pages and Continue with Google SSO flows", () => {
    expect(
      isGoogleSignInFlow({
        url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=acme",
        reason: "Finish signing in",
        mode: "person",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInFlow({
        url: "https://app.example.com/auth/google",
        reason: "Sign in to Acme",
        mode: "person",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInFlow({
        url: "https://app.example.com/login?connection=google-oauth2",
        reason: "Sign in to Acme",
        mode: "person",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInFlow({
        url: "https://app.example.com/login",
        reason: "Click Continue with Google to sign in to Acme",
        mode: "person",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInFlow({
        url: "https://app.example.com/login",
        title: "Sign in - Google Accounts",
        reason: "Sign in to Acme",
        mode: "person",
      }),
    ).toBe(true);
  });

  it("excludes non-Google logins, 2FA code prompts, and passkey requests", () => {
    expect(
      isGoogleSignInFlow({
        url: "https://app.example.com/login",
        reason: "Sign in to Acme with username and password",
        mode: "password",
      }),
    ).toBe(false);
    expect(
      isGoogleSignInFlow({
        url: "https://app.example.com/2fa",
        reason: "Enter the 6-digit Google Authenticator code",
        mode: "code",
      }),
    ).toBe(false);
    expect(
      isGoogleSignInFlow({
        url: "https://app.example.com/2fa",
        reason: "Enter the Google Authenticator code",
        mode: "person",
      }),
    ).toBe(false);
    expect(
      isGoogleSignInFlow({
        url: "https://accounts.google.com/v3/signin",
        reason: "Approve passkey",
        mode: "passkey",
      }),
    ).toBe(false);
  });
});

describe("isGoogleSignInHardGate", () => {
  it("flags challenge URLs, human verification, and real auth gates in reasons", () => {
    expect(
      isGoogleSignInHardGate({
        url: "https://accounts.google.com/v3/signin/challenge/pwd",
        reason: "Sign in with Google",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInHardGate({
        url: "https://accounts.google.com/v3/signin/challenge/dp",
        reason: "Sign in with Google",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInHardGate({
        url: "https://accounts.google.com/v3/signin/accountchooser",
        reason: "Sign in with Google",
        humanVerification: { state: "human_verification_required" },
      }),
    ).toBe(true);
    expect(
      isGoogleSignInHardGate({
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        reason: "Google is asking for your password to continue.",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInHardGate({
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        reason: "Google requires 2FA phone approval.",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInHardGate({
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        reason: "Google asks to verify it's you with a passkey.",
      }),
    ).toBe(true);
    expect(
      isGoogleSignInHardGate({
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        reason: "Signed-in Google account is the wrong account for this workspace.",
      }),
    ).toBe(true);
  });

  it("allows click-through nudges for ordinary account chooser / Continue flows", () => {
    expect(
      isGoogleSignInHardGate({
        url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=acme",
        reason: "Sign in to Acme with Google",
      }),
    ).toBe(false);
    expect(
      isGoogleSignInHardGate({
        url: "https://app.example.com/login",
        reason: "Continue with Google (no password needed)",
      }),
    ).toBe(false);
  });
});
