import { describe, expect, it } from "vite-plus/test";

import {
  buildWorkspaceHtmlDocument,
  isCompleteHtmlDocument,
  WORKSPACE_HTML_ARTIFACT_CSP,
} from "./workspaceHtmlArtifact.ts";

describe("workspaceHtmlArtifact", () => {
  it("detects complete documents and prepends strict CSP before any untrusted markup", () => {
    expect(isCompleteHtmlDocument("<!DOCTYPE html><html><body>hi</body></html>")).toBe(true);
    expect(isCompleteHtmlDocument("<html lang='en'><body>hi</body></html>")).toBe(true);
    expect(isCompleteHtmlDocument("<div>fragment</div>")).toBe(false);

    const tricky = "<!-- <head> --><script>alert(1)</script><html><body>ok</body></html>";
    const built = buildWorkspaceHtmlDocument({ html: tricky });
    const cspIndex = built.indexOf(WORKSPACE_HTML_ARTIFACT_CSP);
    const scriptIndex = built.indexOf("<script>alert(1)</script>");
    expect(cspIndex).toBeGreaterThan(0);
    expect(cspIndex).toBeLessThan(scriptIndex);
    expect(WORKSPACE_HTML_ARTIFACT_CSP).toContain("connect-src 'none'");
    expect(WORKSPACE_HTML_ARTIFACT_CSP).toContain("frame-src 'none'");
  });

  it("neutralizes closing style tags injected in optional CSS", () => {
    const built = buildWorkspaceHtmlDocument({
      html: "<p>hello</p>",
      css: "body { color: red; }</style><script>evil()</script>",
    });
    expect(built).toContain("<\\/style><script>evil()</script></style>");
    expect(built).not.toContain("}</style><script>");
  });
});
