import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  VibeHostResourceName,
  VibeItemId,
  VibeResourceLeaseId,
  type VibeHostResourceConfig,
  type VibeHostResourceState,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "../../index.css";
import { expectSeparateTargets } from "../../../test/browserGeometry";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_LONG_FORM_TEXTAREA_INNER_CLASS,
} from "./vibeFieldStyles";

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    revokeResourceLease: { _tag: "revokeResourceLease" },
    updateBoard: { _tag: "updateBoard" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(async () => ({ _tag: "Success" as const })),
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
const projectA = ProjectId.make("project-acme");
const projectB = ProjectId.make("project-beta");

const sampleConfigs: ReadonlyArray<VibeHostResourceConfig> = [
  {
    name: VibeHostResourceName.make("CPU"),
    capacity: NonNegativeInt.make(2),
    kind: "preset",
    presetId: "cpu",
  },
  {
    name: VibeHostResourceName.make("Unity Editor"),
    capacity: NonNegativeInt.make(1),
    kind: "custom",
    presetId: null,
  },
];

const samplePoolState: ReadonlyArray<VibeHostResourceState> = [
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
        projectId: projectA,
        projectName: "Acme Game",
        itemId: VibeItemId.make("item-1"),
        itemTitle: "Bake lighting",
        threadId: ThreadId.make("vibe-item:item-1"),
        position: null,
        requestedAt: IsoDateTime.make("2026-12-19T08:00:00.000Z"),
        grantedAt: IsoDateTime.make("2026-12-19T08:00:00.000Z"),
      },
    ],
    queue: [
      {
        leaseId: VibeResourceLeaseId.make("lease-2"),
        resource: VibeHostResourceName.make("Unity Editor"),
        state: "waiting",
        projectId: projectB,
        projectName: "Beta Shaders",
        itemId: VibeItemId.make("item-2"),
        itemTitle: "Rebuild navmesh",
        threadId: ThreadId.make("vibe-item:item-2"),
        position: NonNegativeInt.make(1),
        requestedAt: IsoDateTime.make("2026-12-19T08:01:00.000Z"),
        grantedAt: null,
      },
    ],
  },
];

function measureInputPlaceholderWidth(input: HTMLInputElement): number {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return 0;
  const style = window.getComputedStyle(input);
  ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return ctx.measureText(input.placeholder).width;
}

function getInnerContentWidth(input: HTMLInputElement): number {
  const style = window.getComputedStyle(input);
  const padLeft = Number.parseFloat(style.paddingLeft) || 0;
  const padRight = Number.parseFloat(style.paddingRight) || 0;
  return input.clientWidth - padLeft - padRight;
}

describe("VibeHostResources & Vibe input geometry (narrow vs wide)", () => {
  it.each([
    { label: "narrow", width: 390, height: 844 },
    { label: "medium narrow", width: 640, height: 844 },
    { label: "wide", width: 1280, height: 800 },
  ])(
    "renders proportional unclipped fields, separate targets, and comfortable long-form editing at $label ($width px)",
    async ({ width, height }) => {
      await page.viewport(width, height);
      const container = document.createElement("div");
      container.className = "mx-auto w-full max-w-2xl space-y-4 bg-background p-3 text-foreground";
      document.body.append(container);
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const root = createRoot(container);

      try {
        await act(async () =>
          root.render(
            <div className="flex flex-col gap-4">
              <VibeHostResourcesStrip
                environmentId={environmentId}
                projectId={projectA}
                resources={samplePoolState}
                deviceLabel="Mac Studio"
              />
              <VibeHostResourcesSettingsSection
                environmentId={environmentId}
                projectId={projectA}
                hostResources={sampleConfigs}
                deviceLabel="Mac Studio"
              />
              <section aria-label="Manual ticket creation" className="flex flex-col gap-2.5">
                <Input
                  size="sm"
                  placeholder="Short, concrete title…"
                  aria-label="Ticket title"
                  className={VIBE_COMPACT_INPUT_CLASS}
                  inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
                />
                <Textarea
                  size="sm"
                  rows={6}
                  placeholder="Describe requirements, edge cases, and verification steps…"
                  aria-label="Ticket description"
                  textareaClassName={VIBE_LONG_FORM_TEXTAREA_INNER_CLASS}
                />
                <VibeRequiredResourcesSelector
                  availableResources={sampleConfigs}
                  selected={[{ resource: "Unity Editor", amount: 1, unit: "count" }]}
                  deviceLabel="Mac Studio"
                  onChange={() => {}}
                />
              </section>
            </div>,
          ),
        );

        // No horizontal overflow at narrow or wide viewport.
        expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth + 1);

        // Resource name placeholder ("e.g. Unity Editor") must never clip at narrow or wide width.
        const resourceNameInput = container.querySelector<HTMLInputElement>(
          'input[aria-label="New device resource name"]',
        )!;
        expect(resourceNameInput).not.toBeNull();
        const nameRect = resourceNameInput.getBoundingClientRect();
        expect(nameRect.height).toBeGreaterThanOrEqual(24);
        expect(nameRect.height).toBeLessThanOrEqual(36);
        expect(getInnerContentWidth(resourceNameInput)).toBeGreaterThanOrEqual(
          measureInputPlaceholderWidth(resourceNameInput) + 4,
        );

        // Numeric capacity input stays compact and aligned.
        const slotsInput = container.querySelector<HTMLInputElement>(
          'input[aria-label="New device resource capacity"]',
        )!;
        const slotsRect = slotsInput.getBoundingClientRect();
        expect(slotsRect.height).toBeGreaterThanOrEqual(24);
        expect(slotsRect.height).toBeLessThanOrEqual(36);

        // Ticket title stays compact and unclipped while long-form textarea remains comfortable.
        const titleInput = container.querySelector<HTMLInputElement>(
          'input[aria-label="Ticket title"]',
        )!;
        const titleRect = titleInput.getBoundingClientRect();
        expect(titleRect.height).toBeGreaterThanOrEqual(24);
        expect(titleRect.height).toBeLessThanOrEqual(36);
        expect(getInnerContentWidth(titleInput)).toBeGreaterThanOrEqual(
          measureInputPlaceholderWidth(titleInput) + 4,
        );

        const descriptionTextarea = container.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="Ticket description"]',
        )!;
        expect(descriptionTextarea.getBoundingClientRect().height).toBeGreaterThanOrEqual(96);

        // Interactive chips and preset buttons never overlap (scroll each group into viewport so hit-testing works on tall narrow layouts).
        const chips = Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            '[data-testid="vibe-required-resources-selector"] button',
          ),
        );
        expect(chips).toHaveLength(2);
        chips[0]?.scrollIntoView({ block: "center" });
        expectSeparateTargets(chips);

        const presets = Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            '[data-testid^="vibe-device-preset-toggle-"]',
          ),
        );
        expect(presets).toHaveLength(3);
        presets[0]?.scrollIntoView({ block: "center" });
        expectSeparateTargets(presets);

        const modeButtons = Array.from(
          container.querySelectorAll<HTMLButtonElement>('[data-testid^="vibe-resource-mode-"]'),
        );
        expect(modeButtons).toHaveLength(2);
        modeButtons[0]?.scrollIntoView({ block: "center" });
        expectSeparateTargets(modeButtons);

        // Active preset card must never clip or overflow its own bounds at narrow, 640px, or wide widths.
        const cpuCard = container.querySelector<HTMLElement>(
          '[data-testid="vibe-device-preset-cpu"]',
        )!;
        expect(cpuCard.scrollWidth).toBeLessThanOrEqual(cpuCard.clientWidth + 1);
      } finally {
        await act(async () => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
      }
    },
  );

  it("supports clean keyboard Tab navigation across device presets, custom inputs, and ticket resource chips", async () => {
    await page.viewport(1024, 800);
    const container = document.createElement("div");
    container.className = "mx-auto w-full max-w-2xl space-y-4 bg-background p-4 text-foreground";
    document.body.append(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container);

    try {
      await act(async () =>
        root.render(
          <div className="flex flex-col gap-4">
            <VibeHostResourcesSettingsSection
              environmentId={environmentId}
              projectId={projectA}
              hostResources={sampleConfigs}
              deviceLabel="Mac Studio"
            />
            <VibeRequiredResourcesSelector
              availableResources={sampleConfigs}
              selected={[]}
              deviceLabel="Mac Studio"
              onChange={() => {}}
            />
          </div>,
        ),
      );

      const cpuBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-device-preset-toggle-cpu"]',
      )!;
      cpuBtn.focus();
      expect(document.activeElement).toBe(cpuBtn);

      const visited = new Set<string>();
      for (let i = 0; i < 24; i++) {
        await userEvent.tab();
        const active = document.activeElement as HTMLElement | null;
        if (!active) break;
        const label =
          active.getAttribute("aria-label") ??
          active.getAttribute("data-testid") ??
          active.textContent?.trim() ??
          active.tagName;
        visited.add(label);
      }

      expect(visited.has("vibe-resource-mode-percentage-cpu")).toBe(true);
      expect(visited.has("vibe-resource-mode-count-cpu")).toBe(true);
      expect(visited.has("New device resource name")).toBe(true);
      expect(visited.has("New device resource capacity")).toBe(true);
      expect(
        Array.from(visited).some((entry) => entry.includes("vibe-required-resources-chip-")),
      ).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { label: "narrow mobile", width: 390, height: 844, withDetailsPanel: false },
    { label: "desktop with details panel open", width: 1280, height: 800, withDetailsPanel: true },
    {
      label: "narrow split with details panel open",
      width: 920,
      height: 800,
      withDetailsPanel: true,
    },
  ])(
    "keeps CPU, GPU, and Memory strictly on one row with zero inline thread names and accessible Usage-style popovers at $label ($width px)",
    async ({ width, height, withDetailsPanel }) => {
      await page.viewport(width, height);
      const longTitleA =
        "City Flight · Diagnose intermittent pan reversals and walk spikes in island_roads";
      const longTitleB =
        "City Flight · Restore the dark character preview and modernize the outfit editor";
      const longTitleC =
        "City Flight · Restore missing stylized hairstyles and Business and Military outfits";
      const longTitleD =
        "City Flight · Rebuild first-person hand acting against real motion with repeatable visual review";
      const longTitleE =
        "City Flight · Start loading at splash and keep the main menu interactive until gameplay";

      const initialResources: ReadonlyArray<VibeHostResourceState> = [
        {
          name: VibeHostResourceName.make("CPU"),
          capacity: NonNegativeInt.make(2),
          kind: "preset",
          presetId: "cpu",
          holders: [
            {
              leaseId: VibeResourceLeaseId.make("lease-cpu-1"),
              resource: VibeHostResourceName.make("CPU"),
              state: "held",
              origin: "on-demand",
              projectId: projectA,
              projectName: "Acme Studio",
              itemId: VibeItemId.make("item-a"),
              itemTitle: longTitleA,
              threadId: ThreadId.make("vibe-item:item-a"),
              position: null,
              requestedAt: IsoDateTime.make("2026-12-19T08:00:00.000Z"),
              grantedAt: IsoDateTime.make("2026-12-19T08:00:00.000Z"),
            },
            {
              leaseId: VibeResourceLeaseId.make("lease-cpu-2"),
              resource: VibeHostResourceName.make("CPU"),
              state: "held",
              origin: "reserved",
              projectId: projectA,
              projectName: "Acme Studio",
              itemId: VibeItemId.make("item-c"),
              itemTitle: longTitleC,
              threadId: ThreadId.make("vibe-item:item-c"),
              position: null,
              requestedAt: IsoDateTime.make("2026-12-19T08:00:10.000Z"),
              grantedAt: IsoDateTime.make("2026-12-19T08:00:10.000Z"),
            },
          ],
          queue: [
            {
              leaseId: VibeResourceLeaseId.make("lease-cpu-w1"),
              resource: VibeHostResourceName.make("CPU"),
              state: "waiting",
              origin: "reserved",
              projectId: projectA,
              projectName: "Acme Studio",
              itemId: VibeItemId.make("item-b"),
              itemTitle: longTitleB,
              threadId: ThreadId.make("vibe-item:item-b"),
              position: NonNegativeInt.make(1),
              requestedAt: IsoDateTime.make("2026-12-19T08:01:00.000Z"),
              grantedAt: null,
            },
            {
              leaseId: VibeResourceLeaseId.make("lease-cpu-w2"),
              resource: VibeHostResourceName.make("CPU"),
              state: "waiting",
              origin: "reserved",
              projectId: projectB,
              projectName: "Beta Shaders",
              itemId: VibeItemId.make("item-d"),
              itemTitle: longTitleD,
              threadId: ThreadId.make("vibe-item:item-d"),
              position: NonNegativeInt.make(2),
              requestedAt: IsoDateTime.make("2026-12-19T08:02:00.000Z"),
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
          capacity: NonNegativeInt.make(2),
          kind: "preset",
          presetId: "memory",
          holders: [
            {
              leaseId: VibeResourceLeaseId.make("lease-mem-1"),
              resource: VibeHostResourceName.make("Memory"),
              state: "held",
              origin: "on-demand",
              projectId: projectA,
              projectName: "Acme Studio",
              itemId: VibeItemId.make("item-a"),
              itemTitle: longTitleA,
              threadId: ThreadId.make("vibe-item:item-a"),
              position: null,
              requestedAt: IsoDateTime.make("2026-12-19T08:00:00.000Z"),
              grantedAt: IsoDateTime.make("2026-12-19T08:00:00.000Z"),
            },
          ],
          queue: [
            {
              leaseId: VibeResourceLeaseId.make("lease-mem-w1"),
              resource: VibeHostResourceName.make("Memory"),
              state: "waiting",
              origin: "reserved",
              projectId: projectA,
              projectName: "Acme Studio",
              itemId: VibeItemId.make("item-e"),
              itemTitle: longTitleE,
              threadId: ThreadId.make("vibe-item:item-e"),
              position: NonNegativeInt.make(1),
              requestedAt: IsoDateTime.make("2026-12-19T08:03:00.000Z"),
              grantedAt: null,
            },
          ],
        },
      ];

      const container = document.createElement("div");
      container.className = "flex h-screen w-full bg-background text-foreground";
      document.body.append(container);
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const root = createRoot(container);

      const renderPool = (resources: ReadonlyArray<VibeHostResourceState>) =>
        act(async () => {
          root.render(
            <div className="flex w-full min-w-0 flex-1">
              <div className="flex min-w-0 flex-1 flex-col">
                <VibeHostResourcesStrip
                  environmentId={environmentId}
                  projectId={projectA}
                  resources={resources}
                  deviceLabel="Studio Mac"
                />
                <button
                  type="button"
                  data-testid="outside-area"
                  className="mt-auto mb-6 mr-4 self-end p-2"
                >
                  Board surface
                </button>
              </div>
              {withDetailsPanel ? (
                <aside className="w-[360px] shrink-0 border-l border-border p-3">
                  <VibeRequiredResourcesSelector
                    availableResources={sampleConfigs}
                    selected={[]}
                    deviceLabel="Studio Mac"
                    activeLeases={[initialResources[0]!.holders[0]!]}
                    onChange={() => {}}
                  />
                </aside>
              ) : null}
            </div>,
          );
        });

      try {
        await renderPool(initialResources);

        const strip = container.querySelector<HTMLElement>(
          '[data-testid="vibe-host-resources-strip"]',
        )!;
        const cpuBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-host-resource-CPU"]',
        )!;
        const gpuBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-host-resource-GPU"]',
        )!;
        const memBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-host-resource-Memory"]',
        )!;

        // Every resource button shares one single horizontal row and stays visually compact (never 44px bloated).
        const cpuRect = cpuBtn.getBoundingClientRect();
        const gpuRect = gpuBtn.getBoundingClientRect();
        const memRect = memBtn.getBoundingClientRect();
        expect(Math.abs(cpuRect.top - gpuRect.top)).toBeLessThanOrEqual(2);
        expect(Math.abs(cpuRect.top - memRect.top)).toBeLessThanOrEqual(2);
        expect(cpuRect.height).toBeLessThanOrEqual(36);
        expect(strip.getBoundingClientRect().height).toBeLessThanOrEqual(48);

        // Strip stays pinned to horizontal-only scrolling (no vertical scroll or vertical rubber-banding).
        const stripStyle = window.getComputedStyle(strip);
        expect(stripStyle.overflowY).toBe("hidden");
        expect(stripStyle.overscrollBehaviorY).toBe("none");
        expect(stripStyle.touchAction).toContain("pan-x");
        expect(strip.scrollHeight).toBeLessThanOrEqual(strip.clientHeight + 1);

        // Zero thread/item names appear inline in the strip.
        expect(strip.textContent).not.toContain("City Flight");
        expect(strip.textContent).not.toContain("Diagnose");
        expect(strip.textContent).not.toContain("Restore");

        // Click/tap opens ONLY CPU popover with full names, In use & Waiting in queue order, and fits in viewport.
        await userEvent.click(cpuBtn);
        const cpuPopover = document.body.querySelector<HTMLElement>(
          '[data-testid="vibe-host-resource-popover-CPU"]',
        )!;
        expect(cpuPopover).not.toBeNull();
        expect(
          document.body.querySelector('[data-testid="vibe-host-resource-popover-Memory"]'),
        ).toBeNull();
        expect(cpuPopover.textContent).toContain(longTitleA);
        expect(cpuPopover.textContent).toContain(longTitleB);
        expect(cpuPopover.textContent).toContain(longTitleD);
        expect(cpuPopover.textContent).toContain("On-demand");
        expect(cpuPopover.textContent).toContain("Reserved");
        const popRect = cpuPopover.getBoundingClientRect();
        expect(popRect.left).toBeGreaterThanOrEqual(0);
        expect(popRect.right).toBeLessThanOrEqual(width + 2);

        // Live changes while popover is open update holders & waiters immediately.
        await renderPool([
          {
            ...initialResources[0]!,
            holders: [initialResources[0]!.holders[1]!],
            queue: [],
          },
          initialResources[1]!,
          initialResources[2]!,
        ]);
        const updatedCpuPopover = document.body.querySelector<HTMLElement>(
          '[data-testid="vibe-host-resource-popover-CPU"]',
        )!;
        expect(updatedCpuPopover).not.toBeNull();
        expect(updatedCpuPopover.textContent).toContain("In use (1)");
        expect(updatedCpuPopover.textContent).toContain("Waiting (0)");
        expect(updatedCpuPopover.textContent).toContain("No tasks waiting in queue.");

        // Outside click/tap dismisses popover cleanly.
        const outsideBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="outside-area"]',
        )!;
        await userEvent.click(outsideBtn);
        await vi.waitFor(() => {
          expect(
            document.body.querySelector('[data-testid="vibe-host-resource-popover-CPU"]'),
          ).toBeNull();
        });

        // Keyboard focus opens GPU's empty-queue popover, and Escape dismisses it without reopening.
        await act(async () => {
          gpuBtn.focus();
        });
        await vi.waitFor(() => {
          const gpuPopover = document.body.querySelector<HTMLElement>(
            '[data-testid="vibe-host-resource-popover-GPU"]',
          );
          expect(gpuPopover).not.toBeNull();
          expect(gpuPopover!.textContent).toContain("No tasks currently using GPU.");
        });
        await userEvent.keyboard("{Escape}");
        await vi.waitFor(() => {
          expect(
            document.body.querySelector('[data-testid="vibe-host-resource-popover-GPU"]'),
          ).toBeNull();
        });

        // Hover on Memory reveals ONLY Memory's full thread names (including the long screenshot title).
        await userEvent.hover(memBtn);
        await vi.waitFor(() => {
          const memPopover = document.body.querySelector<HTMLElement>(
            '[data-testid="vibe-host-resource-popover-Memory"]',
          );
          expect(memPopover).not.toBeNull();
          expect(memPopover!.textContent).toContain(longTitleA);
          expect(memPopover!.textContent).toContain(longTitleE);
        });
        expect(
          document.body.querySelector('[data-testid="vibe-host-resource-popover-CPU"]'),
        ).toBeNull();
      } finally {
        await act(async () => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
      }
    },
  );

  it("hides disabled device pool resources completely on narrow mobile (iPhone 390x844) viewport", async () => {
    await page.viewport(390, 844);
    const container = document.createElement("div");
    container.className = "w-full bg-background p-2 text-foreground";
    document.body.append(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container);

    const allResources: ReadonlyArray<VibeHostResourceState> = [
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
      await act(async () =>
        root.render(
          <VibeHostResourcesStrip
            environmentId={environmentId}
            projectId={projectA}
            resources={allResources}
            enabledResources={[
              {
                name: VibeHostResourceName.make("GPU"),
                capacity: NonNegativeInt.make(90),
                mode: "percentage",
                kind: "preset",
                presetId: "gpu",
              },
            ]}
            deviceLabel="Studio Mac"
          />,
        ),
      );
      expect(container.querySelector('[data-testid="vibe-host-resource-GPU"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="vibe-host-resource-CPU"]')).toBeNull();
      expect(container.querySelector('[data-testid="vibe-host-resource-Memory"]')).toBeNull();
      expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth + 1);

      await act(async () =>
        root.render(
          <VibeHostResourcesStrip
            environmentId={environmentId}
            projectId={projectA}
            resources={allResources}
            enabledResources={[]}
            deviceLabel="Studio Mac"
          />,
        ),
      );
      expect(container.querySelector('[data-testid="vibe-host-resources-strip"]')).toBeNull();
      expect(container.getBoundingClientRect().height).toBeLessThanOrEqual(20);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
