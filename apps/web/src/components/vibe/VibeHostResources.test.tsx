// @vitest-environment happy-dom

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  VibeHostResourceName,
  VibeItemId,
  VibeResourceLeaseId,
  type VibeHostResourceState,
} from "@t3tools/contracts";
import { formatVibeResourceWaitLabel } from "@t3tools/shared/vibe";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  revokeResourceLease: vi.fn<(_args?: unknown) => Promise<unknown>>(async () => ({
    _tag: "Success" as const,
  })),
  updateBoard: vi.fn<(_args?: unknown) => Promise<unknown>>(async () => ({
    _tag: "Success" as const,
  })),
}));

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    revokeResourceLease: { _tag: "revokeResourceLease" },
    updateBoard: { _tag: "updateBoard" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (atom: { readonly _tag?: string }) => {
    if (atom._tag === "revokeResourceLease") return fixture.revokeResourceLease;
    if (atom._tag === "updateBoard") return fixture.updateBoard;
    return vi.fn(async () => ({ _tag: "Success" as const }));
  },
}));

vi.mock("../ui/toast", () => ({
  toastManager: {
    add: vi.fn(),
  },
}));

import {
  VibeHostResourcesSettingsSection,
  VibeHostResourcesStrip,
  VibeRequiredResourcesSelector,
} from "./VibeHostResources";

const environmentId = EnvironmentId.make("env-local");
const projectId = ProjectId.make("project-acme");
const otherProjectId = ProjectId.make("project-beta");

describe("VibeHostResources", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    fixture.revokeResourceLease.mockReset();
    fixture.revokeResourceLease.mockResolvedValue({ _tag: "Success" as const });
    fixture.updateBoard.mockReset();
    fixture.updateBoard.mockResolvedValue({ _tag: "Success" as const });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("formats waiting-on-resource labels consistently", () => {
    expect(
      formatVibeResourceWaitLabel({
        resource: VibeHostResourceName.make("Unity Editor"),
        position: NonNegativeInt.make(2),
        state: "waiting",
      }),
    ).toBe("Waiting on Unity Editor (position 2)");

    expect(
      formatVibeResourceWaitLabel({
        resource: VibeHostResourceName.make("Unity Editor"),
        position: NonNegativeInt.make(0),
        state: "granted",
      }),
    ).toBe("Unity Editor granted · next slot");
  });

  it("renders nothing when no device resources are configured", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VibeHostResourcesStrip
          environmentId={environmentId}
          projectId={projectId}
          resources={[]}
        />,
      );
    });
    expect(container.textContent).toBe("");
    await act(async () => root.unmount());
  });

  it("renders device pool holders across projects, FIFO queue, device badge, and revokes leases on click", async () => {
    const resources: ReadonlyArray<VibeHostResourceState> = [
      {
        name: VibeHostResourceName.make("Unity Editor"),
        capacity: NonNegativeInt.make(1),
        kind: "custom",
        presetId: null,
        holders: [
          {
            leaseId: VibeResourceLeaseId.make("lease-1"),
            resource: VibeHostResourceName.make("Unity Editor"),
            state: "held",
            projectId,
            projectName: "Acme Game",
            itemId: VibeItemId.make("item-1"),
            itemTitle: "Bake lighting",
            threadId: ThreadId.make("vibe-item:item-1"),
            position: null,
            requestedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
            grantedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
          },
        ],
        queue: [
          {
            leaseId: VibeResourceLeaseId.make("lease-2"),
            resource: VibeHostResourceName.make("Unity Editor"),
            state: "waiting",
            projectId: otherProjectId,
            projectName: "Beta Shaders",
            itemId: VibeItemId.make("item-2"),
            itemTitle: "Rebuild navmesh",
            threadId: ThreadId.make("vibe-item:item-2"),
            position: NonNegativeInt.make(1),
            requestedAt: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
            grantedAt: null,
          },
        ],
      },
    ];
    const onSelectItem = vi.fn();
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VibeHostResourcesStrip
          environmentId={environmentId}
          projectId={projectId}
          resources={resources}
          deviceLabel="Mac Studio"
          onSelectItem={onSelectItem}
        />,
      );
    });

    expect(container.textContent).toContain("Device pool");
    expect(container.textContent).toContain("Mac Studio");
    expect(container.textContent).toContain("Unity Editor");
    expect(container.textContent).toContain("1/1");
    expect(container.textContent).toContain("Bake lighting");
    expect(container.textContent).toContain("#1");
    expect(container.textContent).toContain("Rebuild navmesh");
    expect(container.textContent).toContain("Beta Shaders");

    const revokeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke Unity Editor reservation for Bake lighting"]',
    );
    expect(revokeBtn).not.toBeNull();
    expect(revokeBtn!.className).toContain("focus-visible:outline-2");
    expect(revokeBtn!.className).toContain("focus-visible:outline-ring");

    const waiterRevokeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Cancel Unity Editor wait for Rebuild navmesh"]',
    );
    // Cross-project waiter belongs to Beta Shaders so this board does not expose cross-board cancel.
    expect(waiterRevokeBtn).toBeNull();

    await act(async () => {
      revokeBtn!.click();
    });
    expect(fixture.revokeResourceLease).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, leaseId: VibeResourceLeaseId.make("lease-1") },
    });

    await act(async () => root.unmount());
  });

  it("toggles CPU/GPU/Memory presets and adds reusable custom device resources like Unity Editor", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VibeHostResourcesSettingsSection
          environmentId={environmentId}
          projectId={projectId}
          hostResources={[]}
          deviceLabel="Mac Studio"
        />,
      );
    });

    expect(container.textContent).toContain("Device resources");
    expect(container.textContent).toContain("Mac Studio");
    expect(container.textContent).toContain("Shared across all projects on this device");
    expect(container.textContent).toContain("CPU");
    expect(container.textContent).toContain("GPU");
    expect(container.textContent).toContain("Memory");

    // Toggle CPU preset on.
    const cpuPresetBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="vibe-device-preset-cpu"] button[aria-pressed]',
    )!;
    expect(cpuPresetBtn).not.toBeNull();
    await act(async () => {
      cpuPresetBtn.click();
    });
    expect(fixture.updateBoard).toHaveBeenCalledWith({
      environmentId,
      input: {
        projectId,
        hostResources: [
          {
            name: VibeHostResourceName.make("CPU"),
            capacity: NonNegativeInt.make(1),
            kind: "preset",
            presetId: "cpu",
          },
        ],
      },
    });

    // Add a custom resource ("Unity Editor") with 2 slots.
    fixture.updateBoard.mockClear();
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="New device resource name"]',
    )!;
    const capInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="New device resource capacity"]',
    )!;
    const form = container.querySelector("form")!;

    expect(nameInput.placeholder).toBe("e.g. Unity Editor");

    await act(async () => {
      const setNativeValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setNativeValue.call(nameInput, "Unity Editor");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      setNativeValue.call(capInput, "2");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(fixture.updateBoard).toHaveBeenCalledWith({
      environmentId,
      input: {
        projectId,
        hostResources: [
          {
            name: VibeHostResourceName.make("Unity Editor"),
            capacity: NonNegativeInt.make(2),
            kind: "custom",
            presetId: null,
          },
        ],
      },
    });

    await act(async () => root.unmount());
  });

  it("edits existing resource capacity via local draft committed on Enter/blur, validates bounds, reverts on Escape, and surfaces server errors", async () => {
    const setNativeValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VibeHostResourcesSettingsSection
          environmentId={environmentId}
          projectId={projectId}
          hostResources={[
            {
              name: VibeHostResourceName.make("Unity Editor"),
              capacity: NonNegativeInt.make(1),
              kind: "custom",
              presetId: null,
            },
          ]}
        />,
      );
    });

    const capInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Capacity for Unity Editor"]',
    )!;
    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove device resource Unity Editor"]',
    )!;
    expect(removeBtn.className).toContain("focus-visible:outline-2");
    expect(removeBtn.className).toContain("focus-visible:outline-ring");

    await act(async () => {
      setNativeValue.call(capInput, "");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(capInput.value).toBe("");
    expect(fixture.updateBoard).not.toHaveBeenCalled();

    await act(async () => {
      setNativeValue.call(capInput, "12");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      capInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(fixture.updateBoard).toHaveBeenCalledWith({
      environmentId,
      input: {
        projectId,
        hostResources: [
          {
            name: VibeHostResourceName.make("Unity Editor"),
            capacity: NonNegativeInt.make(12),
            kind: "custom",
            presetId: null,
          },
        ],
      },
    });

    // Values above 32 show an inline validation error without calling updateBoard.
    fixture.updateBoard.mockClear();
    await act(async () => {
      setNativeValue.call(capInput, "99");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      capInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(fixture.updateBoard).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("between 1 and 32");

    // Escape reverts draft and clears error.
    await act(async () => {
      capInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(capInput.value).toBe("1");
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Server failures surface actual detail.
    fixture.updateBoard.mockResolvedValueOnce({
      _tag: "Failure" as const,
      cause: Cause.fail({ detail: "Device resource limit reached." }),
    });
    await act(async () => {
      setNativeValue.call(capInput, "4");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      capInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Device resource limit reached.",
    );

    await act(async () => root.unmount());
  });

  it("lets tickets opt into heavy device resources while keeping routine tasks unreserved", async () => {
    const onChange = vi.fn();
    const root = createRoot(container);
    const available = [
      {
        name: VibeHostResourceName.make("CPU"),
        capacity: NonNegativeInt.make(2),
        kind: "preset" as const,
        presetId: "cpu" as const,
      },
      {
        name: VibeHostResourceName.make("Unity Editor"),
        capacity: NonNegativeInt.make(1),
        kind: "custom" as const,
        presetId: null,
      },
    ];

    await act(async () => {
      root.render(
        <VibeRequiredResourcesSelector
          availableResources={available}
          selected={[]}
          deviceLabel="Mac Studio"
          onChange={onChange}
        />,
      );
    });

    expect(container.textContent).toContain("Routine task — runs without reserving");
    const unityChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="vibe-required-resources-chip-unity-editor"]',
    )!;
    expect(unityChip).not.toBeNull();
    expect(unityChip.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      unityChip.click();
    });
    expect(onChange).toHaveBeenCalledWith(["Unity Editor"]);

    await act(async () => root.unmount());
  });
});
