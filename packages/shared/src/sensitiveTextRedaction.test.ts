import { describe, expect, it } from "vite-plus/test";

import {
  formatRedactedSensitivePlaceholder,
  isSensitiveRemoteUrl,
  resolveRemoteProjectDisplayPresentation,
} from "./sensitiveTextRedaction.ts";

describe("sensitiveTextRedaction", () => {
  it("flags private hosts, IPs, Tailscale hosts, SSH authorities, and credentialed URLs", () => {
    for (const sensitive of [
      "http://10.0.0.42/acme/repo.git",
      "https://192.168.1.10:8443/acme/repo.git",
      "https://[::1]/acme/repo.git",
      "https://studio-mac.tailnet.ts.net/acme/repo.git",
      "https://git.corp.internal/acme/repo.git",
      "https://studio.local/acme/repo.git",
      "http://localhost:3000/acme/repo.git",
      "ssh://git@github.com/acme/repo.git",
      "git@studio-mac.internal:acme/repo.git",
      "https://work@example.com/acme/repo.git",
    ]) {
      expect(isSensitiveRemoteUrl(sensitive), sensitive).toBe(true);
    }
  });

  it("allows standard public HTTPS repository URLs and owner/repo titles without redaction", () => {
    for (const safe of [
      "https://github.com/acme/studio-app.git",
      "https://gitlab.com/acme/studio-app",
      "acme/studio-app",
      "Git repository",
      "",
      null,
      undefined,
    ]) {
      expect(isSensitiveRemoteUrl(safe), String(safe)).toBe(false);
    }
  });

  it("replaces duplicate sensitive clone URL titles with a safe label and redacts independent sensitive titles", () => {
    expect(
      resolveRemoteProjectDisplayPresentation({
        title: "http://10.0.0.42/acme/repo.git",
        remoteUrl: "http://10.0.0.42/acme/repo.git",
      }),
    ).toEqual({
      title: "Git repository",
      redactTitle: false,
      remoteUrl: "http://10.0.0.42/acme/repo.git",
      redactRemoteUrl: true,
    });

    expect(
      resolveRemoteProjectDisplayPresentation({
        title: "git@internal.corp:acme/repo.git",
        remoteUrl: "ssh://git@internal.corp/acme/repo.git",
      }),
    ).toEqual({
      title: "git@internal.corp:acme/repo.git",
      redactTitle: true,
      remoteUrl: "ssh://git@internal.corp/acme/repo.git",
      redactRemoteUrl: true,
    });

    expect(
      resolveRemoteProjectDisplayPresentation({
        title: "acme/studio-app",
        remoteUrl: "https://github.com/acme/studio-app.git",
      }),
    ).toEqual({
      title: "acme/studio-app",
      redactTitle: false,
      remoteUrl: "https://github.com/acme/studio-app.git",
      redactRemoteUrl: false,
    });
  });

  it("deterministically masks sensitive text while preserving structural punctuation", () => {
    const masked = formatRedactedSensitivePlaceholder("work@example.com");
    expect(masked).not.toBe("work@example.com");
    expect(masked).toContain("@");
    expect(masked).toContain(".");
    expect(formatRedactedSensitivePlaceholder("work@example.com")).toBe(masked);
  });
});
