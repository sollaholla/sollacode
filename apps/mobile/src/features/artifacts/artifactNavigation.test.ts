import { describe, expect, it } from "vite-plus/test";

import { isAllowedArtifactNavigation, resolveArtifactOrigin } from "./artifactNavigation";

describe("resolveArtifactOrigin", () => {
  it("returns the origin for valid HTTP(S) artifact URLs", () => {
    expect(
      resolveArtifactOrigin(
        "https://studio.example.ts.net/api/assets/signed-123/index.html?token=abc",
      ),
    ).toBe("https://studio.example.ts.net");
    expect(resolveArtifactOrigin("http://127.0.0.1:3773/api/assets/a/index.html")).toBe(
      "http://127.0.0.1:3773",
    );
  });

  it("returns null for malformed or non-HTTP(S) URLs without throwing", () => {
    expect(resolveArtifactOrigin("not a url")).toBeNull();
    expect(resolveArtifactOrigin("javascript:alert(1)")).toBeNull();
    expect(resolveArtifactOrigin("file:///etc/passwd")).toBeNull();
  });
});

describe("isAllowedArtifactNavigation", () => {
  const entry = "https://studio.example.ts.net/api/assets/signed-123/index.html?token=abc";

  it("allows the entry document and its signed asset subtree", () => {
    expect(isAllowedArtifactNavigation(entry, entry)).toBe(true);
    expect(
      isAllowedArtifactNavigation(
        "https://studio.example.ts.net/api/assets/signed-123/detail.html",
        entry,
      ),
    ).toBe(true);
    expect(isAllowedArtifactNavigation("about:blank", entry)).toBe(true);
  });

  it("rejects other host pages, external origins, and non-HTTP(S) schemes", () => {
    expect(isAllowedArtifactNavigation("https://studio.example.ts.net/settings", entry)).toBe(
      false,
    );
    expect(isAllowedArtifactNavigation("https://example.com/", entry)).toBe(false);
    expect(isAllowedArtifactNavigation("not a url", entry)).toBe(false);
    expect(isAllowedArtifactNavigation("file:///a/other.html", "file:///a/index.html")).toBe(false);
  });
});
