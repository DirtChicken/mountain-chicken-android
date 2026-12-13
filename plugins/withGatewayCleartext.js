const fs = require("fs");
const path = require("path");
const { AndroidConfig, withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

const XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- This preview build talks to a home PC at an http:// private address
       (192.168.x, 10.x, 172.16-31.x, or a Teleport 100.64/10 address).
       Android domain rules cannot express those ranges, so cleartext is
       allowed for this test install. Chrome is not covered by this file. -->
  <base-config cleartextTrafficPermitted="true">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
</network-security-config>
`;

/** Release builds block plain HTTP unless the manifest and network security config allow it. */
function withGatewayCleartext(config) {
  config = withAndroidManifest(config, (value) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(value.modResults);
    app.$["android:usesCleartextTraffic"] = "true";
    app.$["android:networkSecurityConfig"] = "@xml/network_security_config";
    const manifest = value.modResults.manifest;
    const permissions = manifest["uses-permission"] ?? [];
    const name = "android.permission.ACCESS_NETWORK_STATE";
    if (!permissions.some((item) => item.$?.["android:name"] === name)) {
      permissions.push({ $: { "android:name": name } });
      manifest["uses-permission"] = permissions;
    }
    return value;
  });
  return withDangerousMod(config, [
    "android",
    (value) => {
      const dir = path.join(value.modRequest.platformProjectRoot, "app/src/main/res/xml");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "network_security_config.xml"), XML);
      return value;
    },
  ]);
}

module.exports = withGatewayCleartext;
