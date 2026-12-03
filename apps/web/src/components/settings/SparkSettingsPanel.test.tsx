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
}));

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironment: () => ({
    environmentId: EnvironmentId.make("env-1"),
    connection: { phase: "connected" },
  }),
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: undefined }),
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
});
