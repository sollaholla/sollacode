import { describe, expect, it } from "vite-plus/test";

import {
  isAllowedWorkspaceFileNavigation,
  resolveWorkspaceFileOrigin,
} from "./workspaceFileWebPreview.logic";

describe("workspaceFileWebPreview navigation policy", () => {
  const entryUri = "https://studio.example.ts.net/api/assets/token.sig/docs/report.html";

  it("extracts http/https origin and rejects unsafe entry schemes", () => {
    expect(resolveWorkspaceFileOrigin(entryUri)).toBe("https://studio.example.ts.net");
    expect(resolveWorkspaceFileOrigin("http://127.0.0.1:3773/api/assets/a/b.pdf")).toBe(
      "http://127.0.0.1:3773",
    );
    expect(resolveWorkspaceFileOrigin("javascript:alert(1)")).toBeNull();
    expect(resolveWorkspaceFileOrigin("file:///etc/passwd")).toBeNull();
  });

  it("allows only same-origin http(s) asset navigation and about:blank", () => {
    expect(
      isAllowedWorkspaceFileNavigation(
        "https://studio.example.ts.net/api/assets/token.sig/docs/page2.html",
        entryUri,
      ),
    ).toBe(true);
    expect(isAllowedWorkspaceFileNavigation("about:blank", entryUri)).toBe(true);

    expect(isAllowedWorkspaceFileNavigation("https://evil.example/phish", entryUri)).toBe(false);
    expect(
      isAllowedWorkspaceFileNavigation("https://studio.example.ts.net/api/auth/session", entryUri),
    ).toBe(false);
    expect(
      isAllowedWorkspaceFileNavigation(
        "https://studio.example.ts.net/api/assets/other.sig/secret.html",
        entryUri,
      ),
    ).toBe(false);
    expect(isAllowedWorkspaceFileNavigation("tel:+15551234567", entryUri)).toBe(false);
    expect(isAllowedWorkspaceFileNavigation("shortcuts://run-shortcut?name=x", entryUri)).toBe(
      false,
    );
    expect(isAllowedWorkspaceFileNavigation("javascript:alert(1)", entryUri)).toBe(false);
    expect(isAllowedWorkspaceFileNavigation("file:///etc/passwd", entryUri)).toBe(false);
  });
});
