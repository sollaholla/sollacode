import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerDisplayLabel } from "./modelOptions";

describe("providerDisplayLabel", () => {
  it("resolves human-readable labels for every built-in provider driver", () => {
    for (const [driver, expectedLabel] of Object.entries(PROVIDER_DISPLAY_NAMES)) {
      expect(
        providerDisplayLabel({
          driver,
          instanceId: `${driver}-default`,
        }),
      ).toBe(expectedLabel);
    }
  });

  it("prefers explicit instance displayName and falls back to instanceId for custom drivers", () => {
    expect(
      providerDisplayLabel({
        displayName: "Work Claude",
        driver: "claudeAgent",
        instanceId: "claude-work",
      }),
    ).toBe("Work Claude");
    expect(
      providerDisplayLabel({
        driver: "custom-bridge",
        instanceId: "my-custom-instance",
      }),
    ).toBe("my-custom-instance");
  });
});
