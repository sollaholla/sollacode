import type { ServerProvider, ServerProviderUpdateState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeProviderStatus,
  describeProviderUpdateOutcome,
  getProviderInstallPresentation,
  getProviderUninstallPresentation,
  PROVIDER_STATUS_STYLES,
} from "./providerStatus";

const updateState = (
  status: ServerProviderUpdateState["status"],
  message: string | null = null,
): ServerProviderUpdateState => ({
  status,
  startedAt: null,
  finishedAt: null,
  message,
  output: null,
});

describe("describeProviderStatus", () => {
  it("names every status the card can show, including Off for a disabled instance", () => {
    expect(describeProviderStatus("ready")).toBe("Ready");
    expect(describeProviderStatus("warning")).toBe("Needs attention");
    expect(describeProviderStatus("error")).toBe("Unavailable");
    expect(describeProviderStatus("disabled")).toBe("Off");
    expect(PROVIDER_STATUS_STYLES.disabled.dot).not.toBe(PROVIDER_STATUS_STYLES.warning.dot);
  });
});

describe("describeProviderUpdateOutcome", () => {
  it("is silent when the provider has never been updated in-app", () => {
    expect(describeProviderUpdateOutcome(undefined)).toBeNull();
    expect(describeProviderUpdateOutcome(updateState("idle"))).toBeNull();
    expect(describeProviderUpdateOutcome(updateState("running"))).toBeNull();
  });

  it("surfaces a failed update on the card that offered it", () => {
    expect(describeProviderUpdateOutcome(updateState("failed", "npm ERR! EACCES"))).toEqual({
      tone: "error",
      text: "npm ERR! EACCES",
    });
    expect(describeProviderUpdateOutcome(updateState("failed"))).toEqual({
      tone: "error",
      text: "The last update attempt failed.",
    });
  });

  it("confirms a finished update so the button is not the only signal", () => {
    expect(describeProviderUpdateOutcome(updateState("succeeded"))).toEqual({
      tone: "neutral",
      text: "Updated. Refresh provider status to confirm the new version.",
    });
    expect(
      describeProviderUpdateOutcome(updateState("unchanged", "claude is already 2.1.0")),
    ).toEqual({ tone: "neutral", text: "claude is already 2.1.0" });
  });
});

describe("getProviderUninstallPresentation", () => {
  const provider = (
    uninstall: NonNullable<ServerProvider["versionAdvisory"]>["uninstall"] | undefined,
    overrides: Partial<ServerProvider> = {},
  ) =>
    ({
      installed: true,
      ...(uninstall === undefined
        ? {}
        : { versionAdvisory: { uninstall } as ServerProvider["versionAdvisory"] }),
      ...overrides,
    }) as ServerProvider;
  const npm = {
    kind: "command" as const,
    command: "npm uninstall -g --prefix /opt/tools @example/tool",
    paths: [],
  };

  it("shows what the server planned: a command, files, or where a CLI it will not remove is", () => {
    expect(getProviderUninstallPresentation(provider(npm))).toEqual(npm);
    const files = { kind: "files" as const, command: null, paths: ["/Users/me/.tool/bin/tool"] };
    expect(getProviderUninstallPresentation(provider(files))).toEqual(files);
    const manual = { kind: "manual" as const, command: null, paths: ["/Users/me/bin/tool"] };
    expect(getProviderUninstallPresentation(provider(manual))).toEqual(manual);
  });

  it("offers nothing without a usable plan for an installed CLI", () => {
    expect(getProviderUninstallPresentation(undefined)).toBeNull();
    // An older server, which does not say.
    expect(getProviderUninstallPresentation(provider(undefined))).toBeNull();
    expect(getProviderUninstallPresentation(provider(null))).toBeNull();
    expect(getProviderUninstallPresentation(provider(npm, { installed: false }))).toBeNull();
    expect(
      getProviderUninstallPresentation(provider(npm, { availability: "unavailable" })),
    ).toBeNull();
    // A plan with nothing in it is not something to confirm.
    expect(getProviderUninstallPresentation(provider({ ...npm, command: null }))).toBeNull();
    expect(
      getProviderUninstallPresentation(provider({ kind: "files", command: null, paths: [] })),
    ).toBeNull();
  });
});

describe("getProviderInstallPresentation", () => {
  const provider = (
    advisory: Partial<NonNullable<ServerProvider["versionAdvisory"]>>,
    overrides: Partial<ServerProvider> = {},
  ) =>
    ({
      installed: false,
      enabled: false,
      versionAdvisory: {
        canInstall: true,
        installCommand: "npm install -g @example/cli",
        uninstall: null,
        ...advisory,
      },
      ...overrides,
    }) as ServerProvider;

  it("offers Install when the CLI is missing and no sibling instance has it installed", () => {
    expect(getProviderInstallPresentation(provider({}))).toEqual({
      installCommand: "npm install -g @example/cli",
    });
  });

  it("hides Install on a disabled instance when another account of the same driver already has the CLI installed", () => {
    expect(getProviderInstallPresentation(provider({}), { driverInstalled: true })).toBeNull();
  });

  it("hides Install when the server already detected the CLI binary on disk via an uninstall plan", () => {
    expect(
      getProviderInstallPresentation(
        provider({
          uninstall: { kind: "manual", command: null, paths: ["/Users/me/.local/bin/claude"] },
        }),
      ),
    ).toBeNull();
  });
});
