import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const personalTeamEnvironmentKeys = [
  "T3CODE_IOS_PERSONAL_TEAM",
  "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID",
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of personalTeamEnvironmentKeys) {
    delete process.env[key];
  }
  vi.resetModules();
});

describe.sequential("mobile iOS build configuration", () => {
  it("keeps official production builds on the release team", async () => {
    vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "0");
    const { default: config } = await import("./app.config.ts");

    expect(config.name).toBe("Solla Code");
    expect(config.ios?.bundleIdentifier).toBe("com.t3tools.t3code");
    expect(config.ios?.appleTeamId).toBe("ARK85ZXQ4Z");
    expect(config.ios?.infoPlist).toMatchObject({
      NSAppTransportSecurity: {
        NSAllowsLocalNetworking: true,
      },
      NSLocalNetworkUsageDescription: expect.stringContaining("tailnet"),
    });
    expect(
      (config.ios?.infoPlist as { NSAppTransportSecurity?: Record<string, unknown> })
        ?.NSAppTransportSecurity?.NSAllowsArbitraryLoads,
    ).toBeUndefined();
  });

  it("scopes Android cleartext networking to local hosts via network_security_config.xml", async () => {
    const plugin = (await import("./plugins/withAndroidCleartextTraffic.cjs")).default as {
      NETWORK_SECURITY_CONFIG_XML: string;
    };
    expect(plugin.NETWORK_SECURITY_CONFIG_XML).toContain(
      '<base-config cleartextTrafficPermitted="false">',
    );
    expect(plugin.NETWORK_SECURITY_CONFIG_XML).toContain(
      '<domain-config cleartextTrafficPermitted="true">',
    );
    expect(plugin.NETWORK_SECURITY_CONFIG_XML).toContain("localhost");
    expect(plugin.NETWORK_SECURITY_CONFIG_XML).toContain("10.0.2.2");
  });

  it("leaves Personal Team builds for user-owned Xcode signing", async () => {
    vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "1");
    vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", "com.example.sollacode");
    const { default: config } = await import("./app.config.ts");

    expect(config.ios?.bundleIdentifier).toBe("com.example.sollacode");
    expect(config.ios?.appleTeamId).toBeUndefined();
    expect(config.extra).toMatchObject({ iosPersonalTeamBuild: true });
    expect(config.extra).not.toHaveProperty("relay");
    expect(config.plugins).not.toContain("./plugins/withShareExtensionDisplayName.cjs");
  });
});
