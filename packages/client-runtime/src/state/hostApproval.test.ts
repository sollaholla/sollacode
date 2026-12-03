import { describe, expect, it } from "vite-plus/test";

import {
  canSubmitHostApproval,
  formatHostApprovalCountdown,
  hostApprovalInputPlaceholder,
  hostApprovalKindLabel,
  hostApprovalRemainingMs,
} from "./hostApproval.ts";

describe("hostApproval helpers", () => {
  it("formats labels and placeholders for each kind and input mode", () => {
    expect(hostApprovalKindLabel("windows-uac")).toBe("Windows UAC");
    expect(hostApprovalKindLabel("macos-sudo")).toBe("Administrator");
    expect(hostApprovalKindLabel("macos-keychain")).toBe("macOS Keychain");
    expect(hostApprovalKindLabel("macos-os-auth")).toBe("macOS Security");
    expect(hostApprovalKindLabel("macos-os-auth", true)).toBe("macOS Privacy");
    expect(hostApprovalKindLabel("passkey-verification")).toBe("Passkey");

    expect(hostApprovalInputPlaceholder("pin")).toContain("PIN");
    expect(hostApprovalInputPlaceholder("password")).toContain("password");
    expect(hostApprovalInputPlaceholder("confirm")).toBe("");
  });

  it("computes remaining countdowns cleanly", () => {
    const base = Date.parse("2026-11-21T20:00:00.000Z");
    const prompt = { expiresAt: "2026-11-21T20:01:30.000Z" };
    expect(hostApprovalRemainingMs(prompt, base)).toBe(90_000);
    expect(formatHostApprovalCountdown(90_000)).toBe("1:30");
    expect(formatHostApprovalCountdown(9_100)).toBe("0:10");
    expect(hostApprovalRemainingMs(prompt, base + 120_000)).toBe(0);
    expect(formatHostApprovalCountdown(0)).toBe("0:00");
  });

  it("gates submission on mode, secret, expiry, and keychain fallback", () => {
    expect(
      canSubmitHostApproval({
        inputMode: "confirm",
        secret: "",
        isExpired: false,
        isSubmitting: false,
      }),
    ).toBe(true);
    expect(
      canSubmitHostApproval({
        inputMode: "password",
        secret: "",
        isExpired: false,
        isSubmitting: false,
      }),
    ).toBe(false);
    expect(
      canSubmitHostApproval({
        inputMode: "pin",
        secret: "1234",
        isExpired: false,
        isSubmitting: false,
      }),
    ).toBe(true);
    expect(
      canSubmitHostApproval({
        inputMode: "pin",
        secret: "1234",
        isExpired: true,
        isSubmitting: false,
      }),
    ).toBe(false);
    expect(
      canSubmitHostApproval({
        inputMode: "local-only",
        secret: "",
        unlockKeychainMode: false,
        isExpired: false,
        isSubmitting: false,
      }),
    ).toBe(false);
    expect(
      canSubmitHostApproval({
        inputMode: "local-only",
        secret: "mac-pass",
        unlockKeychainMode: true,
        isExpired: false,
        isSubmitting: false,
      }),
    ).toBe(true);
  });
});
