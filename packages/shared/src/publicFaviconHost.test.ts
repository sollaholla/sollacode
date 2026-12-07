import { describe, expect, it } from "vite-plus/test";

import {
  isPublicFaviconHostname,
  publicFaviconUrlForHost,
  publicFaviconUrlForOrigin,
} from "./publicFaviconHost.ts";

describe("publicFaviconHost", () => {
  it.each([
    "localhost",
    "app.localhost",
    "127.0.0.1",
    "10.0.0.5",
    "192.168.1.42",
    "100.64.0.1",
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
    expect(isPublicFaviconHostname(host)).toBe(false);
    expect(publicFaviconUrlForHost(host)).toBeNull();
  });

  it("allows public domains and strips ports from origin URLs", () => {
    expect(isPublicFaviconHostname("GitHub.com.")).toBe(true);
    expect(publicFaviconUrlForHost("GitHub.com.", 32)).toBe(
      "https://www.google.com/s2/favicons?domain=github.com&sz=32",
    );
    expect(publicFaviconUrlForOrigin("https://docs.python.org:443/3/library/", 32)).toBe(
      "https://www.google.com/s2/favicons?domain=docs.python.org&sz=32",
    );
    expect(publicFaviconUrlForOrigin("http://localhost:5733/chat")).toBeNull();
    expect(publicFaviconUrlForOrigin("https://studio.tailnet.ts.net:8443/app")).toBeNull();
    expect(publicFaviconUrlForOrigin("http://192.168.1.10:3000/")).toBeNull();
    expect(publicFaviconUrlForOrigin("file:///tmp/index.html")).toBeNull();
  });
});
