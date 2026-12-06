import { describe, expect, it } from "vite-plus/test";

import {
  parseSignInAttemptPayload,
  parseSignInPagePayload,
  parseSignInUsernamePayload,
  resolveTrustedSignInOrigin,
} from "./signInSignalValidation.ts";

describe("signInSignalValidation", () => {
  it("accepts only main-frame HTTP(S) events whose origin matches the guest URL", () => {
    const mainFrame = { url: "https://app.example.com/login" };
    const subFrame = { url: "https://app.example.com/iframe" };

    expect(
      resolveTrustedSignInOrigin({
        senderFrame: mainFrame,
        mainFrame,
        webContentsUrl: "https://app.example.com/login?next=%2F",
      }),
    ).toBe("https://app.example.com");

    // Subframe rejected even when on same origin.
    expect(
      resolveTrustedSignInOrigin({
        senderFrame: subFrame,
        mainFrame,
        webContentsUrl: "https://app.example.com/login",
      }),
    ).toBeNull();

    // Missing senderFrame rejected.
    expect(
      resolveTrustedSignInOrigin({
        senderFrame: null,
        mainFrame,
        webContentsUrl: "https://app.example.com/login",
      }),
    ).toBeNull();

    // Mismatched origin rejected.
    expect(
      resolveTrustedSignInOrigin({
        senderFrame: mainFrame,
        mainFrame,
        webContentsUrl: "https://other.example.com/login",
      }),
    ).toBeNull();

    // Non-HTTP(S) schemes rejected.
    const fileFrame = { url: "file:///etc/passwd" };
    expect(
      resolveTrustedSignInOrigin({
        senderFrame: fileFrame,
        mainFrame: fileFrame,
        webContentsUrl: "file:///etc/passwd",
      }),
    ).toBeNull();
  });

  it("validates guest sign-in payloads and enforces string bounds", () => {
    expect(parseSignInUsernamePayload({ username: "  alice@example.com  " })).toEqual({
      username: "alice@example.com",
    });
    expect(parseSignInUsernamePayload({ username: "" })).toBeNull();
    expect(parseSignInUsernamePayload({ username: "a".repeat(600) })).toBeNull();
    expect(parseSignInUsernamePayload(null)).toBeNull();

    expect(parseSignInAttemptPayload({ username: "alice", password: "secret" })).toEqual({
      username: "alice",
      password: "secret",
    });
    expect(parseSignInAttemptPayload({ username: "alice", password: "" })).toBeNull();
    expect(parseSignInAttemptPayload({ username: 123, password: "secret" })).toBeNull();
    expect(parseSignInAttemptPayload({ username: "alice", password: "x".repeat(5000) })).toBeNull();

    expect(parseSignInPagePayload({ hasPasswordField: true })).toEqual({ hasPasswordField: true });
    expect(parseSignInPagePayload({ hasPasswordField: "yes" })).toBeNull();
  });
});
