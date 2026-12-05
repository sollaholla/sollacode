import { describe, expect, it } from "vite-plus/test";

import { formatRedactedSensitivePlaceholder } from "./redactedSensitiveText.logic";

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
