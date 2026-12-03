import { describe, expect, it } from "vite-plus/test";

import { extractReferencedLinks, normalizeWebUrl } from "./referencedLinks.ts";

describe("referencedLinks", () => {
  it("extracts markdown links and bare URLs in order, deduplicated", () => {
    const text = [
      "Check [Apple Docs](https://developer.apple.com/documentation/pdfkit) and",
      "also https://example.com/guide?tab=1.",
      "Repeat: https://developer.apple.com/documentation/pdfkit",
    ].join(" ");
    expect(extractReferencedLinks(text)).toEqual([
      {
        url: "https://developer.apple.com/documentation/pdfkit",
        host: "developer.apple.com",
        label: "Apple Docs",
      },
      {
        url: "https://example.com/guide?tab=1",
        host: "example.com",
      },
    ]);
  });

  it("handles balanced parentheses in Wikipedia-style URLs and strips trailing punctuation", () => {
    const text = "See (https://en.wikipedia.org/wiki/Swift_(programming_language)), great read!";
    expect(extractReferencedLinks(text)).toEqual([
      {
        url: "https://en.wikipedia.org/wiki/Swift_(programming_language)",
        host: "en.wikipedia.org",
      },
    ]);
  });

  it("ignores fenced code blocks, file URLs, and solla mentions", () => {
    const text = [
      "```bash",
      "curl https://ignored.example.com/script.sh",
      "```",
      "Local [doc](file:///tmp/report.pdf) and [chat](solla://chat/abc).",
      "Live site: https://www.example.org/status",
    ].join("\n");
    expect(extractReferencedLinks(text)).toEqual([
      {
        url: "https://www.example.org/status",
        host: "example.org",
      },
    ]);
  });

  it("rejects unsafe schemes and credentialed URLs", () => {
    expect(normalizeWebUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeWebUrl("https://user:pass@example.com/secret")).toBeNull();
  });
});
