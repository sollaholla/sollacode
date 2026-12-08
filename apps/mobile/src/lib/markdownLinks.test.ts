import { describe, expect, it } from "vite-plus/test";

import {
  isSafeNativeMarkdownFallbackUrl,
  isSafeNativeMarkdownImageUrl,
  resolveMarkdownLinkPresentation,
} from "@t3tools/mobile-markdown-text/links";

describe("resolveMarkdownLinkPresentation", () => {
  it("extracts external link hosts", () => {
    expect(resolveMarkdownLinkPresentation("https://example.com/docs?q=1")).toEqual({
      kind: "external",
      href: "https://example.com/docs?q=1",
      host: "example.com",
    });
  });

  it("renders file URLs as basename pills with positions", () => {
    expect(
      resolveMarkdownLinkPresentation("file:///Users/julius/project/src/main.ts#L42C7"),
    ).toEqual({
      kind: "file",
      href: "file:///Users/julius/project/src/main.ts#L42C7",
      icon: "typescript",
      label: "main.ts:42:7",
      path: "/Users/julius/project/src/main.ts",
      line: 42,
      column: 7,
    });
  });

  it("recognizes relative source paths and bare filenames", () => {
    expect(resolveMarkdownLinkPresentation("apps/mobile/src/index.ts:10")).toEqual({
      kind: "file",
      href: "apps/mobile/src/index.ts:10",
      icon: "typescript",
      label: "index.ts:10",
      path: "apps/mobile/src/index.ts",
      line: 10,
    });
    expect(resolveMarkdownLinkPresentation("AGENTS.md")).toEqual({
      kind: "file",
      href: "AGENTS.md",
      icon: "agents",
      label: "AGENTS.md",
      path: "AGENTS.md",
    });
    expect(resolveMarkdownLinkPresentation("package.json")).toEqual({
      kind: "file",
      href: "package.json",
      icon: "package",
      label: "package.json",
      path: "package.json",
    });
  });

  it("extracts line fragments from relative file links", () => {
    expect(resolveMarkdownLinkPresentation("src/main.ts#L18C2")).toMatchObject({
      kind: "file",
      path: "src/main.ts",
      line: 18,
      column: 2,
      label: "main.ts:18:2",
    });
  });

  it("uses the Pierre complete icon mappings", () => {
    expect(resolveMarkdownLinkPresentation("src/Button.tsx")).toMatchObject({
      kind: "file",
      icon: "react",
    });
    expect(resolveMarkdownLinkPresentation("vite.config.ts")).toMatchObject({
      kind: "file",
      icon: "vite",
    });
    expect(resolveMarkdownLinkPresentation("Dockerfile")).toMatchObject({
      kind: "file",
      icon: "docker",
    });
    expect(resolveMarkdownLinkPresentation("pnpm-lock.yaml")).toMatchObject({
      kind: "file",
      icon: "pnpm",
    });
  });

  it("does not style app routes as file links", () => {
    expect(resolveMarkdownLinkPresentation("/chat/settings")).toEqual({
      kind: "link",
      href: null,
    });
  });

  it("blocks tel: links and restricts standalone fallback URLs to http/https", () => {
    expect(resolveMarkdownLinkPresentation("tel:+15551234567")).toEqual({
      kind: "link",
      href: null,
    });
    expect(resolveMarkdownLinkPresentation("mailto:work@example.com")).toEqual({
      kind: "link",
      href: "mailto:work@example.com",
    });
    expect(isSafeNativeMarkdownFallbackUrl("https://example.com/docs")).toBe(true);
    expect(isSafeNativeMarkdownFallbackUrl("http://example.com")).toBe(true);
    expect(isSafeNativeMarkdownFallbackUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeNativeMarkdownFallbackUrl("tel:+15551234567")).toBe(false);
    expect(isSafeNativeMarkdownFallbackUrl("mailto:work@example.com")).toBe(false);
    expect(isSafeNativeMarkdownFallbackUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeNativeMarkdownFallbackUrl("src/main.ts")).toBe(false);
  });

  it("restricts native iOS markdown images to public https URLs", () => {
    expect(isSafeNativeMarkdownImageUrl("https://images.example.com/chart.png")).toBe(true);
    for (const disallowed of [
      "file:///var/mobile/secret.png",
      "data:image/png;base64,AAAA",
      "javascript:alert(1)",
      "http://images.example.com/chart.png",
      "https://localhost/chart.png",
      "https://192.168.1.10/chart.png",
      "https://[::1]/chart.png",
      "https://studio.local/chart.png",
      "https://studio.ts.net/chart.png",
      "https://a.b/chart.png",
      "https://foo_bar.example.com/chart.png",
      "https://-bad.example.com/chart.png",
      "https://foo..bar.com/chart.png",
      "https://user:pass@images.example.com/chart.png",
      "https://0x7f000001/chart.png",
    ]) {
      expect(isSafeNativeMarkdownImageUrl(disallowed), disallowed).toBe(false);
    }
  });
});
