// @vitest-environment happy-dom

import { EnvironmentId, type SparkStatus } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SparkSettingsPanel } from "./SparkSettingsPanel";

const mocks = vi.hoisted(() => ({
  sparkStatus: vi.fn(),
  sparkDeviceRemove: vi.fn(),
  confirmSensitiveReveal: vi.fn<() => Promise<boolean>>(),
  createServerPairingCredential: vi.fn(),
  revokeServerPairingLink: vi.fn(),
  advertisedEndpoints: [] as ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly compatibility: { readonly hostedHttpsApp: string };
    readonly httpBaseUrl: string;
  }>,
}));

vi.mock("./RedactedSensitiveText", () => ({
  confirmSensitiveReveal: mocks.confirmSensitiveReveal,
}));

vi.mock("../../environments/primary", () => ({
  createServerPairingCredential: mocks.createServerPairingCredential,
  revokeServerPairingLink: mocks.revokeServerPairingLink,
}));

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironment: () => ({
    environmentId: EnvironmentId.make("env-1"),
    connection: { phase: "connected" },
  }),
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data:
      mocks.advertisedEndpoints.length > 0
        ? { advertisedEndpoints: mocks.advertisedEndpoints }
        : undefined,
  }),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    sparkStatus: "sparkStatus",
    sparkDeviceRemove: "sparkDeviceRemove",
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "sparkStatus" ? mocks.sparkStatus : mocks.sparkDeviceRemove,
}));

vi.mock("./SparkSummarySettings", () => ({
  SparkSummarySettingsSection: () => <div data-testid="spark-summaries">Summaries</div>,
}));

describe("SparkSettingsPanel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.sparkStatus.mockReset();
    mocks.sparkDeviceRemove.mockReset();
    mocks.confirmSensitiveReveal.mockReset().mockResolvedValue(true);
    mocks.createServerPairingCredential.mockReset();
    mocks.revokeServerPairingLink.mockReset().mockResolvedValue(undefined);
    mocks.advertisedEndpoints = [];
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  const renderPanel = async () => {
    await act(async () => {
      root.render(<SparkSettingsPanel />);
    });
  };

  it("omits any APNs push key upload UI and labels unconfigured phones without referencing a push key", async () => {
    const status: SparkStatus = {
      apns: null,
      takesOverNoteToSelf: false,
      devices: [
        {
          id: "device-1",
          label: "Studio iPhone",
          bundleId: "com.example.spark",
          apnsEnvironment: "sandbox",
          createdAt: "2026-11-23T09:00:00.000Z",
          lastSeenAt: "2026-11-23T09:00:00.000Z",
          pushState: "unconfigured",
          preferences: { replies: true, requests: true, calls: true, mutedAgents: [] },
        },
      ],
    };
    mocks.sparkStatus.mockResolvedValue({ _tag: "Success", value: status });

    await renderPanel();

    const text = container.textContent ?? "";
    expect(text).toContain("Spark for iPhone");
    expect(text).toContain("Studio iPhone");
    expect(text).toContain("Notifications unavailable");
    expect(text).not.toContain("Add a push key");
    expect(text).not.toContain("Save key");
    expect(text).not.toContain(".p8");
    expect(text).not.toContain("Team ID");
    expect(text).not.toContain("Key ID");
    expect(text).not.toContain("push key is added below");
  });

  it("still renders errors from reading Spark settings inside the Phones section", async () => {
    mocks.sparkStatus.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("Couldn't reach Spark status.")),
    });

    await renderPanel();

    expect(container.textContent).toContain("Couldn't reach Spark status.");
  });

  it("gates Spark QR minting behind confirmSensitiveReveal and revokes on Done", async () => {
    const previousBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {},
    });
    mocks.advertisedEndpoints = [
      {
        id: "tailscale-magicdns:studio",
        status: "available",
        compatibility: { hostedHttpsApp: "compatible" },
        httpBaseUrl: "https://studio.example.ts.net",
      },
    ];
    mocks.sparkStatus.mockResolvedValue({
      _tag: "Success",
      value: { apns: null, takesOverNoteToSelf: false, devices: [] },
    });
    mocks.createServerPairingCredential.mockResolvedValue({
      id: "spark-cred-1",
      credential: "secret-tok-1",
    });

    try {
      await renderPanel();

      const findButton = (label: string) =>
        [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(label));

      // Cancel confirmation -> does not mint a credential.
      mocks.confirmSensitiveReveal.mockResolvedValueOnce(false);
      await act(async () => {
        findButton("Show pairing code")?.click();
      });
      expect(mocks.confirmSensitiveReveal).toHaveBeenCalledTimes(1);
      expect(mocks.createServerPairingCredential).not.toHaveBeenCalled();

      // Confirm -> mints QR; clicking Done revokes the unused credential.
      mocks.confirmSensitiveReveal.mockResolvedValueOnce(true);
      await act(async () => {
        findButton("Show pairing code")?.click();
      });
      expect(mocks.createServerPairingCredential).toHaveBeenCalledTimes(1);
      const doneBtn = findButton("Done");
      expect(doneBtn).toBeDefined();
      await act(async () => {
        doneBtn!.click();
      });
      expect(mocks.revokeServerPairingLink).toHaveBeenCalledWith("spark-cred-1");
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: previousBridge,
      });
    }
  });

  it("revokes an in-flight Spark pairing credential if unmounted before minting resolves", async () => {
    const previousBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {},
    });
    mocks.advertisedEndpoints = [
      {
        id: "tailscale-magicdns:studio",
        status: "available",
        compatibility: { hostedHttpsApp: "compatible" },
        httpBaseUrl: "https://studio.example.ts.net",
      },
    ];
    mocks.sparkStatus.mockResolvedValue({
      _tag: "Success",
      value: { apns: null, takesOverNoteToSelf: false, devices: [] },
    });

    let resolveMint!: (value: { id: string; credential: string }) => void;
    mocks.createServerPairingCredential.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMint = resolve;
        }),
    );

    try {
      await renderPanel();
      const showBtn = [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Show pairing code"),
      );
      await act(async () => {
        showBtn?.click();
      });
      await act(async () => {
        root.unmount();
      });
      await act(async () => {
        resolveMint({ id: "spark-cred-unmount", credential: "secret-tok-2" });
      });
      expect(mocks.revokeServerPairingLink).toHaveBeenCalledWith("spark-cred-unmount");
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: previousBridge,
      });
    }
  });
});
