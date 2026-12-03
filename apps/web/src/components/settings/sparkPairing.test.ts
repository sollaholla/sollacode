import { describe, expect, it } from "vite-plus/test";

import { sparkPairingLink, sparkTailscaleBase } from "./sparkPairing";

describe("Spark pairing", () => {
  it("opens Spark with the host and one-time code", () => {
    const link = sparkPairingLink("https://studio.example.ts.net/settings", "abc+/=");
    expect(link.startsWith("spark://pair?")).toBe(true);
    const query = new URLSearchParams(link.slice("spark://pair?".length));
    expect(query.get("host")).toBe("https://studio.example.ts.net");
    expect(query.get("token")).toBe("abc+/=");
  });

  it("uses only a verified Tailscale HTTPS address", () => {
    const endpoint = (overrides: Record<string, unknown>) =>
      ({
        id: "tailscale-magicdns:studio",
        status: "available",
        httpBaseUrl: "https://studio.example.ts.net/",
        compatibility: { hostedHttpsApp: "compatible" },
        ...overrides,
      }) as never;
    expect(sparkTailscaleBase([endpoint({})])).toBe("https://studio.example.ts.net");
    expect(sparkTailscaleBase([endpoint({ status: "unavailable" })])).toBeNull();
    expect(
      sparkTailscaleBase([endpoint({ id: "desktop-lan:x", httpBaseUrl: "http://10.0.0.2:3773" })]),
    ).toBeNull();
  });
});
