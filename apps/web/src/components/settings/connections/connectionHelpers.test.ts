import { describe, expect, it } from "vite-plus/test";

import { formatSshConnectedToastDescription } from "./connectionHelpers";

describe("formatSshConnectedToastDescription", () => {
  it("falls back to generic non-sensitive copy when no label is provided", () => {
    expect(formatSshConnectedToastDescription()).toBe(
      "SSH environment is ready over an SSH-managed tunnel.",
    );
    expect(formatSshConnectedToastDescription("   ")).toBe(
      "SSH environment is ready over an SSH-managed tunnel.",
    );
  });

  it("never echoes raw IP addresses, emails, URLs, or private hostnames", () => {
    for (const sensitive of [
      "192.0.2.15",
      "10.0.0.1:2222",
      "fe80::1",
      "::1",
      "studio.internal.example",
      "studio.ts.net:22",
      "ops@example.com",
      "ssh://studio.example",
    ]) {
      const description = formatSshConnectedToastDescription(sensitive);
      expect(description).toBe("SSH environment is ready over an SSH-managed tunnel.");
      expect(description).not.toContain(sensitive);
    }
  });

  it("preserves plain human-friendly display labels", () => {
    expect(formatSshConnectedToastDescription("Studio Mac")).toBe(
      "Studio Mac is ready over an SSH-managed tunnel.",
    );
  });
});
