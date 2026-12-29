// @vitest-environment happy-dom

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  VibeHostResourceName,
  VibeItemId,
  VibeReleaseId,
  VibeResourceLeaseId,
  type VibeBoardBlockerKind,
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

  it("shows held and waiting deployments without ticket actions", async () => {
    const root = createRoot(container);
    const name = VibeHostResourceName.make("CPU");
    const base = {
      projectId,
      projectName: "Acme",
      resource: name,
      itemId: null,
      threadId: null,
      requestedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
      grantedAt: null,
      unit: "percent" as const,
      amount: NonNegativeInt.make(65),
    };
    try {
      await act(async () =>
        root.render(
          <VibeHostResourcesStrip
            environmentId={environmentId}
            projectId={projectId}
            onSelectItem={vi.fn()}
            resources={[
              {
                name,
                capacity: NonNegativeInt.make(90),
                mode: "percentage",
                kind: "preset",
                presetId: "cpu",
                holders: [
                  {
                    ...base,
                    leaseId: VibeResourceLeaseId.make("held"),
                    releaseId: VibeReleaseId.make("first"),
                    itemTitle: "Deploy v1",
                    state: "held",
                    position: null,
                  },
                ],
                queue: [
                  {
                    ...base,
                    leaseId: VibeResourceLeaseId.make("next"),
                    releaseId: VibeReleaseId.make("second"),
                    itemTitle: "Deploy v2",
                    state: "waiting",
                    position: NonNegativeInt.make(1),
                  },
                ],
              },
            ]}
          />,
        ),
      );
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-host-resource-CPU"]')!
          .focus(),
      );
      const panel = document.querySelector('[data-testid="vibe-host-resource-popover-CPU"]')!;
      for (const text of ["Deploy v1", "Acme", "65%", "#1", "Deploy v2"])
        expect(panel.textContent).toContain(text);
      expect(panel.querySelector("li button")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("marks the holders and waiters that are blockers or go first", async () => {
    const root = createRoot(container);
    const lease = (
      id: string,
      state: "held" | "waiting",
      rank: { priorityAllocated?: boolean; blocker?: VibeBoardBlockerKind } = {},
    ) => ({
      leaseId: VibeResourceLeaseId.make(`lease-${id}`),
      resource: VibeHostResourceName.make("CPU"),
      state,
      origin: "on-demand" as const,
      projectId,
      projectName: "Acme Studio",
      itemId: VibeItemId.make(id),
      itemTitle: id,
      threadId: ThreadId.make(`vibe-item:${id}`),
      position: state === "held" ? null : NonNegativeInt.make(1),
      requestedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
      grantedAt: null,
      ...rank,
    });
    try {
      await act(async () =>
        root.render(
          <VibeHostResourcesStrip
            environmentId={environmentId}
            projectId={projectId}
            resources={[
              {
                name: VibeHostResourceName.make("CPU"),
                capacity: NonNegativeInt.make(2),
                kind: "preset",
                presetId: "cpu",
                holders: [
                  lease("deploy-blocker", "held", { blocker: "deploy" }),
                  lease("first-holder", "held", { priorityAllocated: true }),
                  lease("plain-holder", "held"),
                ],
                queue: [
                  // A blocker that also goes first is only marked as what puts it at the front.
                  lease("merge-blocker", "waiting", { blocker: "merge", priorityAllocated: true }),
                  lease("first-waiter", "waiting", { priorityAllocated: true }),
                  lease("plain-waiter", "waiting"),
                ],
              },
            ]}
          />,
        ),
      );
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-host-resource-CPU"]')!
          .click(),
      );
      const rows = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="vibe-host-resource-popover-CPU"] li'),
      );
      expect(
        rows.map((row) => [
          row.querySelector('[data-testid="vibe-resource-blocker"]')?.textContent ?? null,
          Boolean(row.querySelector('[data-slot="vibe-priority-allocation-badge"]')),
        ]),
      ).toEqual([
        ["Deploy blocker: goes ahead of all other work for this device", false],
        [null, true],
        [null, false],
        ["Merge blocker: goes ahead of all other work for this device", false],
        [null, true],
        [null, false],
      ]);
    } finally {
      await act(async () => root.unmount());
    }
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

  it("hides thread names inline, shows compact counts on one row, reveals full per-resource In use and Waiting lists in a Usage-style popover, and revokes leases on click", async () => {
    const resources: ReadonlyArray<VibeHostResourceState> = [
      {
        name: VibeHostResourceName.make("CPU"),
        capacity: NonNegativeInt.make(1),
        kind: "preset",
        presetId: "cpu",
        holders: [
          {
            leaseId: VibeResourceLeaseId.make("lease-cpu-1"),
            resource: VibeHostResourceName.make("CPU"),
            state: "held",
            origin: "on-demand",
            projectId,
            projectName: "Acme Studio",
            itemId: VibeItemId.make("item-1"),
            itemTitle:
              "City Flight · Diagnose intermittent pan reversals and walk spikes in island_roads",
            threadId: ThreadId.make("vibe-item:item-1"),
            position: null,
            requestedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
            grantedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
          },
        ],
        queue: [
          {
            leaseId: VibeResourceLeaseId.make("lease-cpu-2"),
            resource: VibeHostResourceName.make("CPU"),
            state: "waiting",
            origin: "reserved",
            projectId,
            projectName: "Acme Studio",
            itemId: VibeItemId.make("item-2"),
            itemTitle: "City Flight · Restore the dark character preview and modernize outfit UI",
            threadId: ThreadId.make("vibe-item:item-2"),
            position: NonNegativeInt.make(1),
            requestedAt: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
            grantedAt: null,
          },
          {
            leaseId: VibeResourceLeaseId.make("lease-cpu-3"),
            resource: VibeHostResourceName.make("CPU"),
            state: "waiting",
            origin: "reserved",
            projectId: otherProjectId,
            projectName: "Beta Shaders",
            itemId: VibeItemId.make("item-3"),
            itemTitle: "Rebuild navmesh",
            threadId: ThreadId.make("vibe-item:item-3"),
            position: NonNegativeInt.make(2),
            requestedAt: IsoDateTime.make("2026-12-14T12:02:00.000Z"),
            grantedAt: null,
          },
        ],
      },
      {
        name: VibeHostResourceName.make("GPU"),
        capacity: NonNegativeInt.make(1),
        kind: "preset",
        presetId: "gpu",
        holders: [],
        queue: [],
      },
      {
        name: VibeHostResourceName.make("Memory"),
        capacity: NonNegativeInt.make(1),
        kind: "preset",
        presetId: "memory",
        holders: [
          {
            leaseId: VibeResourceLeaseId.make("lease-mem-1"),
            resource: VibeHostResourceName.make("Memory"),
            state: "held",
            origin: "on-demand",
            projectId,
            projectName: "Acme Studio",
            itemId: VibeItemId.make("item-1"),
            itemTitle:
              "City Flight · Diagnose intermittent pan reversals and walk spikes in island_roads",
            threadId: ThreadId.make("vibe-item:item-1"),
            position: null,
            requestedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
            grantedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
          },
        ],
        queue: [],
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
          deviceLabel="Studio Mac"
          onSelectItem={onSelectItem}
        />,
      );
    });

    // Inline strip stays single-row (flex-nowrap), pinned to horizontal-only scrolling, and shows ONLY compact summaries/counts — zero inline thread names.
    const strip = container.querySelector<HTMLElement>(
      '[data-testid="vibe-host-resources-strip"]',
    )!;
    expect(strip.className).toContain("flex-nowrap");
    expect(strip.className).toContain("overflow-x-auto");
    expect(strip.className).toContain("overflow-y-hidden");
    expect(strip.className).toContain("overscroll-x-contain");
    expect(strip.className).toContain("overscroll-y-none");
    expect(strip.className).toContain("touch-pan-x");
    expect(strip.textContent).toContain("Device pool");
    expect(strip.textContent).toContain("Studio Mac");
    expect(strip.textContent).toContain("CPU");
    expect(strip.textContent).toContain("1/1");
    expect(strip.textContent).toContain("2 waiting");
    expect(strip.textContent).toContain("GPU");
    expect(strip.textContent).toContain("0/1");
    expect(strip.textContent).toContain("Memory");
    expect(strip.textContent).not.toContain("City Flight");
    expect(strip.textContent).not.toContain("Rebuild navmesh");

    // Click CPU trigger -> opens ONLY CPU popover with full thread names grouped by In use and Waiting.
    const cpuTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="vibe-host-resource-CPU"]',
    )!;
    await act(async () => {
      cpuTrigger.click();
    });

    const cpuPopover = document.body.querySelector<HTMLElement>(
      '[data-testid="vibe-host-resource-popover-CPU"]',
    );
    expect(cpuPopover).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="vibe-host-resource-popover-Memory"]'),
    ).toBeNull();
    expect(cpuPopover!.textContent).toContain("In use (1)");
    expect(cpuPopover!.textContent).toContain(
      "City Flight · Diagnose intermittent pan reversals and walk spikes in island_roads",
    );
    expect(cpuPopover!.textContent).toContain("On-demand");
    expect(cpuPopover!.textContent).toContain("Waiting (2)");
    expect(cpuPopover!.textContent).toContain("#1");
    expect(cpuPopover!.textContent).toContain(
      "City Flight · Restore the dark character preview and modernize outfit UI",
    );
    expect(cpuPopover!.textContent).toContain("#2");
    expect(cpuPopover!.textContent).toContain("Rebuild navmesh");
    expect(cpuPopover!.textContent).toContain("Beta Shaders");

    // Same-board holder has Revoke; cross-project waiter does not expose cross-board Cancel.
    const revokeBtn = cpuPopover!.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke CPU reservation for City Flight · Diagnose intermittent pan reversals and walk spikes in island_roads"]',
    );
    expect(revokeBtn).not.toBeNull();
    expect(revokeBtn!.className).toContain("focus-visible:outline-2");
    expect(revokeBtn!.className).toContain("focus-visible:outline-ring");
    expect(
      cpuPopover!.querySelector('button[aria-label="Cancel CPU wait for Rebuild navmesh"]'),
    ).toBeNull();
    expect(
      cpuPopover!.querySelector(
        'button[aria-label="Cancel CPU wait for City Flight · Restore the dark character preview and modernize outfit UI"]',
      ),
    ).not.toBeNull();

    await act(async () => {
      revokeBtn!.click();
    });
    expect(fixture.revokeResourceLease).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, leaseId: VibeResourceLeaseId.make("lease-cpu-1") },
    });

    // Live updates while popover stays open reflect new holders and empty queue immediately.
    const updatedResources: ReadonlyArray<VibeHostResourceState> = [
      {
        ...resources[0]!,
        holders: [
          {
            ...resources[0]!.queue[0]!,
            state: "held",
            position: null,
            grantedAt: IsoDateTime.make("2026-12-14T12:03:00.000Z"),
          },
        ],
        queue: [],
      },
      resources[1]!,
      resources[2]!,
    ];
    await act(async () => {
      root.render(
        <VibeHostResourcesStrip
          environmentId={environmentId}
          projectId={projectId}
          resources={updatedResources}
          deviceLabel="Studio Mac"
          onSelectItem={onSelectItem}
        />,
      );
    });
    const refreshedPopover = document.body.querySelector<HTMLElement>(
      '[data-testid="vibe-host-resource-popover-CPU"]',
    );
    expect(refreshedPopover).not.toBeNull();
    expect(refreshedPopover!.textContent).toContain("Waiting (0)");
    expect(refreshedPopover!.textContent).toContain("No tasks waiting in queue.");
    expect(refreshedPopover!.textContent).toContain(
      "City Flight · Restore the dark character preview and modernize outfit UI",
    );

    // Keyboard focus on GPU opens ONLY GPU's empty-state popover, and Escape dismisses it cleanly.
    const gpuTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="vibe-host-resource-GPU"]',
    )!;
    await act(async () => {
      gpuTrigger.focus();
    });
    const gpuPopover = document.body.querySelector<HTMLElement>(
      '[data-testid="vibe-host-resource-popover-GPU"]',
    );
    expect(gpuPopover).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="vibe-host-resource-popover-CPU"]'),
    ).toBeNull();
    expect(gpuPopover!.textContent).toContain("No tasks currently using GPU.");
    expect(gpuPopover!.textContent).toContain("No tasks waiting in queue.");

    await act(async () => {
      gpuTrigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(
      document.body.querySelector('[data-testid="vibe-host-resource-popover-GPU"]'),
    ).toBeNull();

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
            mode: "percentage",
            capacity: NonNegativeInt.make(90),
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
            mode: "count",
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
    expect(onChange).toHaveBeenCalledWith([
      {
        resource: VibeHostResourceName.make("Unity Editor"),
        amount: NonNegativeInt.make(1),
        unit: "count",
      },
    ]);

    await act(async () => root.unmount());
  });

  it("displays percentage caps, over-budget excess warnings, priority badges, hardware summaries, and validates inline estimates", async () => {
    const onChange = vi.fn();
    const root = createRoot(container);
    const states: ReadonlyArray<VibeHostResourceState> = [
      {
        name: VibeHostResourceName.make("GPU"),
        mode: "percentage",
        capacity: NonNegativeInt.make(90),
        used: NonNegativeInt.make(110),
        excess: NonNegativeInt.make(20),
        overBudget: true,
        kind: "preset",
        presetId: "gpu",
        holders: [
          {
            leaseId: VibeResourceLeaseId.make("lease-over-1"),
            resource: VibeHostResourceName.make("GPU"),
            projectId,
            projectName: "Acme Game",
            itemId: VibeItemId.make("item-1"),
            itemTitle: "Heavy render pass",
            priority: "blocker",
            threadId: ThreadId.make("thread-1"),
            state: "held",
            origin: "reserved",
            amount: NonNegativeInt.make(60),
            unit: "percent",
            position: null,
            requestedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
            grantedAt: IsoDateTime.make("2026-12-19T12:00:01.000Z"),
          },
          {
            leaseId: VibeResourceLeaseId.make("lease-over-2"),
            resource: VibeHostResourceName.make("GPU"),
            projectId,
            projectName: "Acme Game",
            itemId: VibeItemId.make("item-2"),
            itemTitle: "Night window capture",
            priority: "high",
            threadId: ThreadId.make("thread-2"),
            state: "held",
            origin: "reserved",
            amount: NonNegativeInt.make(50),
            unit: "percent",
            position: null,
            requestedAt: IsoDateTime.make("2026-12-19T12:00:02.000Z"),
            grantedAt: IsoDateTime.make("2026-12-19T12:00:03.000Z"),
          },
        ],
        queue: [
          {
            leaseId: VibeResourceLeaseId.make("lease-wait-1"),
            resource: VibeHostResourceName.make("GPU"),
            projectId,
            projectName: "Acme Game",
            itemId: VibeItemId.make("item-3"),
            itemTitle: "Blocker follow-up",
            priority: "blocker",
            threadId: ThreadId.make("thread-3"),
            state: "waiting",
            origin: "reserved",
            amount: NonNegativeInt.make(30),
            unit: "percent",
            position: NonNegativeInt.make(1),
            requestedAt: IsoDateTime.make("2026-12-19T12:00:04.000Z"),
            grantedAt: null,
          },
        ],
      },
    ];

    await act(async () => {
      root.render(
        <div>
          <VibeHostResourcesStrip
            environmentId={environmentId}
            projectId={projectId}
            resources={states}
          />
          <VibeRequiredResourcesSelector
            availableResources={[
              {
                name: VibeHostResourceName.make("GPU"),
                mode: "percentage",
                capacity: NonNegativeInt.make(90),
                kind: "preset",
                presetId: "gpu",
              },
            ]}
            selected={[
              {
                resource: VibeHostResourceName.make("GPU"),
                amount: NonNegativeInt.make(50),
                unit: "percent",
                legacyFallback: true,
              },
            ]}
            deviceHardware={{
              cpuModel: null,
              cpuCores: null,
              memoryGiB: null,
              gpuSummary: null,
              platform: "darwin",
              arch: "arm64",
              unavailableReason: "Hardware probe unavailable on this host.",
            }}
            onChange={onChange}
          />
        </div>,
      );
    });

    expect(container.textContent).toContain("110%/90%");
    expect(container.textContent).toContain("Over +20%");
    expect(container.textContent).toContain("Device hardware unavailable");
    expect(container.textContent).toContain("Legacy");

    // Open popover to inspect excess warning and priority badges.
    const stripTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="vibe-host-resource-GPU"]',
    )!;
    await act(async () => {
      stripTrigger.click();
    });
    expect(document.body.textContent).toContain("Over budget by +20%");
    expect(document.body.textContent).toContain("Blocker");
    expect(document.body.textContent).toContain("60%");
    expect(document.body.textContent).toContain("30%");

    // Invalid percentage (> 90%) shows inline alert and does not call onChange.
    const setNativeValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    const gpuInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="GPU peak estimate (percent)"]',
    )!;
    await act(async () => {
      setNativeValue.call(gpuInput, "95");
      gpuInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      gpuInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("1 to 90%");

    // Valid percentage (30%) commits clean non-legacy estimate.
    await act(async () => {
      setNativeValue.call(gpuInput, "30");
      gpuInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      gpuInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onChange).toHaveBeenCalledWith([
      {
        resource: VibeHostResourceName.make("GPU"),
        amount: NonNegativeInt.make(30),
        unit: "percent",
      },
    ]);

    await act(async () => root.unmount());
  });

  it("clearly distinguishes saved reservations (off) from active on-demand runtime leases in the detail selector", async () => {
    const onRevokeLease = vi.fn();
    const root = createRoot(container);
    const available = [
      {
        name: VibeHostResourceName.make("CPU"),
        capacity: NonNegativeInt.make(1),
        kind: "preset" as const,
        presetId: "cpu" as const,
      },
      {
        name: VibeHostResourceName.make("Memory"),
        capacity: NonNegativeInt.make(1),
        kind: "preset" as const,
        presetId: "memory" as const,
      },
    ];

    await act(async () => {
      root.render(
        <VibeRequiredResourcesSelector
          availableResources={available}
          selected={[]}
          deviceLabel="Studio Mac"
          onChange={() => {}}
          activeLeases={[
            {
              leaseId: VibeResourceLeaseId.make("lease-ondemand-cpu"),
              resource: VibeHostResourceName.make("CPU"),
              state: "held",
              origin: "on-demand",
              projectId,
              itemId: VibeItemId.make("item-routine"),
              itemTitle: "Diagnose island_roads",
              threadId: ThreadId.make("vibe-item:item-routine"),
              position: null,
              requestedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
              grantedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
            },
            {
              leaseId: VibeResourceLeaseId.make("lease-ondemand-mem"),
              resource: VibeHostResourceName.make("Memory"),
              state: "held",
              origin: "on-demand",
              projectId,
              itemId: VibeItemId.make("item-routine"),
              itemTitle: "Diagnose island_roads",
              threadId: ThreadId.make("vibe-item:item-routine"),
              position: null,
              requestedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
              grantedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
            },
          ]}
          onRevokeLease={onRevokeLease}
        />,
      );
    });

    // Saved toggles remain off while active on-demand leases are explicitly distinguished.
    expect(container.textContent).toContain("Routine task — runs without reserving");
    expect(
      container
        .querySelector('[data-testid="vibe-required-resources-chip-cpu"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("false");
    const liveSection = container.querySelector(
      '[data-testid="vibe-required-resources-live-leases"]',
    )!;
    expect(liveSection).not.toBeNull();
    expect(liveSection.textContent).toContain("Active on-demand leases");
    expect(liveSection.textContent).toContain("Requested during this run (saved reservations off)");
    expect(liveSection.textContent).toContain("CPU");
    expect(liveSection.textContent).toContain("Memory");
    expect(liveSection.textContent).toContain("On-demand");

    const revokeCpu = liveSection.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke CPU reservation for Diagnose island_roads"]',
    )!;
    expect(revokeCpu).not.toBeNull();
    await act(async () => {
      revokeCpu.click();
    });
    expect(onRevokeLease).toHaveBeenCalledWith(
      VibeResourceLeaseId.make("lease-ondemand-cpu"),
      VibeHostResourceName.make("CPU"),
    );

    await act(async () => root.unmount());
  });

  it("filters disabled resources out of VibeHostResourcesStrip and unmounts when all resources are disabled", async () => {
    const root = createRoot(container);
    const states: ReadonlyArray<VibeHostResourceState> = [
      {
        name: VibeHostResourceName.make("CPU"),
        capacity: NonNegativeInt.make(90),
        mode: "percentage",
        kind: "preset",
        presetId: "cpu",
        holders: [],
        queue: [],
      },
      {
        name: VibeHostResourceName.make("GPU"),
        capacity: NonNegativeInt.make(90),
        mode: "percentage",
        kind: "preset",
        presetId: "gpu",
        holders: [],
        queue: [],
      },
      {
        name: VibeHostResourceName.make("Memory"),
        capacity: NonNegativeInt.make(90),
        mode: "percentage",
        kind: "preset",
        presetId: "memory",
        holders: [],
        queue: [],
      },
    ];
    try {
      await act(async () => {
        root.render(
          <VibeHostResourcesStrip
            environmentId={environmentId}
            projectId={projectId}
            resources={states}
            enabledResources={[
              {
                name: VibeHostResourceName.make("CPU"),
                capacity: NonNegativeInt.make(90),
                mode: "percentage",
                kind: "preset",
                presetId: "cpu",
              },
            ]}
          />,
        );
      });
      expect(container.querySelector('[data-testid="vibe-host-resource-CPU"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="vibe-host-resource-GPU"]')).toBeNull();
      expect(container.querySelector('[data-testid="vibe-host-resource-Memory"]')).toBeNull();

      // When all device pool resources are disabled, the strip unmounts completely even if stale state lingers.
      await act(async () => {
        root.render(
          <VibeHostResourcesStrip
            environmentId={environmentId}
            projectId={projectId}
            resources={states}
            enabledResources={[]}
          />,
        );
      });
      expect(container.querySelector('[data-testid="vibe-host-resources-strip"]')).toBeNull();
      expect(container.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("displays Reviewer role badges alongside Builder leases in the device pool strip and detail panel and supports revoking Reviewer leases", async () => {
    const root = createRoot(container);
    const gpuName = VibeHostResourceName.make("GPU");
    const reviewerHolderLeaseId = VibeResourceLeaseId.make("lease-reviewer-held");
    const reviewerWaiterLeaseId = VibeResourceLeaseId.make("lease-reviewer-wait");
    const builderHolderLeaseId = VibeResourceLeaseId.make("lease-builder-held");
    const states: ReadonlyArray<VibeHostResourceState> = [
      {
        name: gpuName,
        mode: "percentage",
        kind: "preset",
        presetId: "gpu",
        capacity: NonNegativeInt.make(90),
        budgetCap: NonNegativeInt.make(90),
        used: NonNegativeInt.make(90),
        excess: NonNegativeInt.make(0),
        overBudget: false,
        holders: [
          {
            leaseId: builderHolderLeaseId,
            resource: gpuName,
            state: "held",
            origin: "reserved",
            amount: NonNegativeInt.make(40),
            unit: "percent",
            projectId,
            itemId: VibeItemId.make("item-builder"),
            itemTitle: "Build shaders",
            threadId: ThreadId.make("vibe-item:item-builder"),
            position: null,
            requestedAt: IsoDateTime.make("2026-12-28T10:00:00.000Z"),
            grantedAt: IsoDateTime.make("2026-12-28T10:00:00.000Z"),
          },
          {
            leaseId: reviewerHolderLeaseId,
            resource: gpuName,
            state: "held",
            origin: "on-demand",
            amount: NonNegativeInt.make(50),
            unit: "percent",
            projectId,
            itemId: VibeItemId.make("item-reviewer"),
            itemTitle: "Verify temporal ghosting",
            threadId: ThreadId.make("vibe-review:item-reviewer"),
            position: null,
            requestedAt: IsoDateTime.make("2026-12-28T10:01:00.000Z"),
            grantedAt: IsoDateTime.make("2026-12-28T10:01:00.000Z"),
          },
        ],
        queue: [
          {
            leaseId: reviewerWaiterLeaseId,
            resource: gpuName,
            state: "waiting",
            origin: "reserved",
            amount: NonNegativeInt.make(50),
            unit: "percent",
            priorityAllocated: true,
            projectId,
            itemId: VibeItemId.make("item-reviewer-wait"),
            itemTitle: "Audit shadow cascade",
            threadId: ThreadId.make("vibe-review:item-reviewer-wait"),
            position: NonNegativeInt.make(1),
            requestedAt: IsoDateTime.make("2026-12-28T10:02:00.000Z"),
            grantedAt: null,
          },
        ],
      },
    ];
    try {
      await act(async () => {
        root.render(
          <VibeHostResourcesStrip
            environmentId={environmentId}
            projectId={projectId}
            resources={states}
          />,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-host-resource-GPU"]',
      )!;
      await act(async () => {
        trigger.click();
      });

      const builderRow = document.body.querySelector<HTMLElement>(
        `[data-testid="vibe-host-resource-holder-${builderHolderLeaseId}"]`,
      )!;
      const reviewerHolderRow = document.body.querySelector<HTMLElement>(
        `[data-testid="vibe-host-resource-holder-${reviewerHolderLeaseId}"]`,
      )!;
      const reviewerWaiterRow = document.body.querySelector<HTMLElement>(
        `[data-testid="vibe-host-resource-waiter-${reviewerWaiterLeaseId}"]`,
      )!;
      expect(builderRow.querySelector('[data-lease-role="reviewer"]')).toBeNull();
      expect(reviewerHolderRow.querySelector('[data-lease-role="reviewer"]')?.textContent).toBe(
        "Reviewer",
      );
      expect(reviewerWaiterRow.querySelector('[data-lease-role="reviewer"]')?.textContent).toBe(
        "Reviewer",
      );

      const revokeButton = reviewerHolderRow.querySelector<HTMLButtonElement>(
        'button[aria-label="Revoke GPU reservation for Verify temporal ghosting"]',
      )!;
      await act(async () => {
        revokeButton.click();
      });
      expect(fixture.revokeResourceLease).toHaveBeenCalledWith({
        environmentId,
        input: { projectId, leaseId: reviewerHolderLeaseId },
      });

      // Detail-panel live leases also label Reviewer leases cleanly.
      const onRevokeLease = vi.fn();
      await act(async () => {
        root.render(
          <VibeRequiredResourcesSelector
            availableResources={[]}
            selected={[]}
            onChange={vi.fn()}
            activeLeases={[states[0]!.holders[1]!]}
            onRevokeLease={onRevokeLease}
          />,
        );
      });
      expect(container.querySelector('[data-lease-role="reviewer"]')?.textContent).toBe("Reviewer");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
