const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- Enforce HTTPS for all public internet traffic while allowing local dev,
       loopback, Android emulator, and local mDNS/LAN hosts over HTTP. -->
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="true">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">10.0.2.2</domain>
    <domain includeSubdomains="true">local</domain>
    <domain includeSubdomains="true">lan</domain>
    <domain includeSubdomains="true">home.arpa</domain>
    <domain includeSubdomains="true">internal</domain>
  </domain-config>
</network-security-config>
`;

function withAndroidCleartextTraffic(config) {
  let next = withDangerousMod(config, [
    "android",
    async (modConfig) => {
      const xmlDir = path.join(modConfig.modRequest.platformProjectRoot, "app/src/main/res/xml");
      await fs.promises.mkdir(xmlDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(xmlDir, "network_security_config.xml"),
        NETWORK_SECURITY_CONFIG_XML,
        "utf8",
      );
      return modConfig;
    },
  ]);

  next = withAndroidManifest(next, (modConfig) => {
    const application = modConfig.modResults.manifest.application?.[0];

    if (application == null) {
      throw new Error(
        "AndroidManifest.xml is missing the application element required for network security configuration.",
      );
    }

    application.$ ??= {};
    application.$["android:usesCleartextTraffic"] = "false";
    application.$["android:networkSecurityConfig"] = "@xml/network_security_config";

    return modConfig;
  });

  return next;
}

withAndroidCleartextTraffic.NETWORK_SECURITY_CONFIG_XML = NETWORK_SECURITY_CONFIG_XML;
module.exports = withAndroidCleartextTraffic;
