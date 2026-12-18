import { describe, expect, it } from "vite-plus/test";

import {
  createRevealGenerationGuard,
  formatRedactedSensitivePlaceholder,
  isSensitiveRemoteUrl,
} from "./redactedSensitiveText.logic";

describe("formatRedactedSensitivePlaceholder", () => {
  it("masks IP addresses and hostnames deterministically without leaking raw values", () => {
    const ipUrl = "http://192.168.1.42:3773/";
    const redacted = formatRedactedSensitivePlaceholder(ipUrl);
    expect(redacted).not.toContain("192");
    expect(redacted).not.toContain("168");
    expect(redacted).not.toContain("3773");
    expect(redacted).toBe(formatRedactedSensitivePlaceholder(ipUrl));
    expect(redacted.length).toBe(ipUrl.length);
  });

  it("masks email addresses while preserving @ and domain separators", () => {
    const email = "work@example.com";
    const redacted = formatRedactedSensitivePlaceholder(email);
    expect(redacted).toContain("@");
    expect(redacted).toContain(".");
    expect(redacted).not.toContain("work");
    expect(redacted).not.toContain("example");
  });

  it("returns empty string for blank inputs", () => {
    expect(formatRedactedSensitivePlaceholder("   ")).toBe("");
  });
});

describe("isSensitiveRemoteUrl", () => {
  it("flags SSH, IP, Tailnet, local, and userinfo repository URLs", () => {
    expect(isSensitiveRemoteUrl("git@github.com:acme/repo.git")).toBe(true);
    expect(isSensitiveRemoteUrl("ssh://me@studio-mac.ts.net/acme/repo.git")).toBe(true);
    expect(isSensitiveRemoteUrl("https://192.168.1.42/acme/repo.git")).toBe(true);
    expect(isSensitiveRemoteUrl("https://studio-mac.ts.net/acme/repo.git")).toBe(true);
    expect(isSensitiveRemoteUrl("https://work@example.com/acme/repo.git")).toBe(true);
  });

  it("leaves plain public HTTPS repository URLs unredacted", () => {
    expect(isSensitiveRemoteUrl("https://github.com/acme/repo.git")).toBe(false);
    expect(isSensitiveRemoteUrl("https://gitlab.com/acme/repo.git")).toBe(false);
  });
});

describe("createRevealGenerationGuard", () => {
  it("invalidates stale reveal confirmations when value changes or unmounts", () => {
    const guard = createRevealGenerationGuard();
    const first = guard.begin();
    expect(guard.isCurrent(first)).toBe(true);

    // Value swapped before user taps Reveal on the native alert.
    guard.invalidate();
    expect(guard.isCurrent(first)).toBe(false);

    const second = guard.begin();
    expect(guard.isCurrent(second)).toBe(true);
    expect(guard.isCurrent(first)).toBe(false);
  });
});
