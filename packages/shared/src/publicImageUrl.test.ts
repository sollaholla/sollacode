import { describe, expect, it } from "vite-plus/test";

import {
  isPublicExternalHostname,
  isSafeMarkdownImageSrc,
  isSafePublicHttpsImageUrl,
} from "./publicImageUrl.ts";

describe("publicImageUrl", () => {
  it.each([
    "localhost",
    "app.localhost",
    "127.0.0.1",
    "10.0.0.5",
    "192.168.1.42",
    "100.64.0.1",
    "0x7f000001",
    "2130706433",
    "[::1]",
    "::1",
    "studio-mac.tailnet.ts.net",
    "studio-mac.tailnet.ts.net:8443",
    "printer.local",
    "router.lan",
    "service.internal",
    "nas.home.arpa",
    "intranet",
    "github.com:443",
    "",
  ])("blocks private, local, Tailscale, IP, or port-bearing host %s", (host) => {
    expect(isPublicExternalHostname(host)).toBe(false);
  });

  it("allows only credential-free public https image URLs and optional same-origin asset paths", () => {
    expect(isPublicExternalHostname("GitHub.com.")).toBe(true);
    expect(isSafePublicHttpsImageUrl("https://images.example.com/diagram.png")).toBe(true);
    expect(isSafePublicHttpsImageUrl("https://docs.python.org:443/3/_static/py.svg")).toBe(true);

    // Block non-HTTPS, local files, embedded credentials, IPs, localhost, and Tailscale/LAN hosts.
    expect(isSafePublicHttpsImageUrl("http://images.example.com/diagram.png")).toBe(false);
    expect(isSafePublicHttpsImageUrl("https://user:pass@images.example.com/diagram.png")).toBe(
      false,
    );
    expect(isSafePublicHttpsImageUrl("file:///etc/passwd")).toBe(false);
    expect(isSafePublicHttpsImageUrl("content://media/external/images/1")).toBe(false);
    expect(isSafePublicHttpsImageUrl("data:image/svg+xml,<svg/>")).toBe(false);
    expect(isSafePublicHttpsImageUrl("javascript:alert(1)")).toBe(false);
    expect(isSafePublicHttpsImageUrl("https://localhost:5733/x.png")).toBe(false);
    expect(isSafePublicHttpsImageUrl("https://127.0.0.1/x.png")).toBe(false);
    expect(isSafePublicHttpsImageUrl("https://192.168.1.10/x.png")).toBe(false);
    expect(isSafePublicHttpsImageUrl("https://100.64.0.1/x.png")).toBe(false);
    expect(isSafePublicHttpsImageUrl("https://studio.tailnet.ts.net/x.png")).toBe(false);
    expect(isSafePublicHttpsImageUrl("https://printer.local/x.png")).toBe(false);

    // Same-origin asset paths are allowed only when explicitly opted in.
    expect(isSafeMarkdownImageSrc("/api/assets/tok/photo.png")).toBe(false);
    expect(
      isSafeMarkdownImageSrc("/api/assets/tok/photo.png", { allowSameOriginAssetPath: true }),
    ).toBe(true);
    expect(
      isSafeMarkdownImageSrc("/api/assets/tok/photo.png?w=640&v=1", {
        allowSameOriginAssetPath: true,
      }),
    ).toBe(true);
    expect(
      isSafeMarkdownImageSrc("/api/view/repo/photo.png", { allowSameOriginAssetPath: true }),
    ).toBe(true);
    // Block protocol-relative URLs and raw/encoded dot-segment or separator traversal.
    for (const traversal of [
      "//evil.example.com/api/assets/tok/photo.png",
      "/api/assets/../../api/link-preview/image?url=http://1.2.3.4/beacon",
      "/api/assets/%2e%2e/%2e%2e/api/link-preview/image?url=http://1.2.3.4/beacon",
      "/api/assets/%252e%252e/%252e%252e/api/orchestration/snapshot",
      "/api/view/../../api/orchestration/snapshot",
      "/api/view/a/../../api/orchestration/snapshot",
      "/api/assets/tok%2f..%2f../api/orchestration/snapshot",
      "/api/assets/tok%5c../secret",
      "/api/assets/./tok/photo.png",
      "/api/assets//tok/photo.png",
      "/api/assets/%E0%A4%A/photo.png",
      "/api/assets/",
      "/api/view/",
    ]) {
      expect(isSafeMarkdownImageSrc(traversal, { allowSameOriginAssetPath: true }), traversal).toBe(
        false,
      );
    }
  });
});
