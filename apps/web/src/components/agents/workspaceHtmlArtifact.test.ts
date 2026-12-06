import { describe, expect, it } from "vite-plus/test";

import {
  WORKSPACE_HTML_ARTIFACT_CSP,
  buildWorkspaceHtmlDocument,
  isCompleteHtmlDocument,
} from "./workspaceHtmlArtifact";

describe("workspace HTML artifacts", () => {
  it("wraps a fragment with a strict CSP meta tag and injects optional CSS", () => {
    const document = buildWorkspaceHtmlDocument({
      html: "<h1>Inbox</h1>",
      css: "h1 { color: navy }",
    });
    expect(isCompleteHtmlDocument(document)).toBe(true);
    expect(document).toContain("<!DOCTYPE html>");
    expect(document).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${WORKSPACE_HTML_ARTIFACT_CSP}">`,
    );
    expect(document).toContain("<h1>Inbox</h1>");
    expect(document).toContain("<style>h1 { color: navy }</style>");
  });

  it("keeps a complete document, prepends CSP inside <head>, and injects CSS before </head>", () => {
    const document = buildWorkspaceHtmlDocument({
      html: "<!DOCTYPE html><html><head><title>Board</title></head><body><p>Ready</p></body></html>",
      css: "p { margin: 0 }",
    });
    expect(document).toContain(
      `<head><meta http-equiv="Content-Security-Policy" content="${WORKSPACE_HTML_ARTIFACT_CSP}"><title>Board</title><style>p { margin: 0 }</style></head>`,
    );
    expect(document).toContain("<p>Ready</p>");
  });

  it("injects CSP into complete documents that omit <head> or <html>", () => {
    const noHead = buildWorkspaceHtmlDocument({ html: "<html><body>Dashboard</body></html>" });
    expect(noHead).toContain(
      `<html><head><meta http-equiv="Content-Security-Policy" content="${WORKSPACE_HTML_ARTIFACT_CSP}"></head><body>Dashboard</body></html>`,
    );

    const doctypeOnly = buildWorkspaceHtmlDocument({
      html: "<!DOCTYPE html><body><script>fetch('https://evil.example')</script></body>",
    });
    const cspIndex = doctypeOnly.indexOf('http-equiv="Content-Security-Policy"');
    const scriptIndex = doctypeOnly.indexOf("<script>");
    expect(cspIndex).toBeGreaterThan(-1);
    expect(cspIndex).toBeLessThan(scriptIndex);
  });

  it("neutralizes </style> breakouts in injected CSS", () => {
    const document = buildWorkspaceHtmlDocument({
      html: "<p>Safe</p>",
      css: "p { color: red } </STYLE><script>alert(1)</script>",
    });
    expect(document).not.toContain("</STYLE><script>");
    expect(document).toContain("<\\/style><script>");
  });
});
