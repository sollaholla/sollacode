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
                  selected={["Unity Editor"]}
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
            '[data-testid^="vibe-device-preset-"] button[aria-pressed]',
          ),
        );
        expect(presets).toHaveLength(3);
        presets[0]?.scrollIntoView({ block: "center" });
        expectSeparateTargets(presets);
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
        '[data-testid="vibe-device-preset-cpu"] button[aria-pressed]',
      )!;
      cpuBtn.focus();
      expect(document.activeElement).toBe(cpuBtn);

      const visited = new Set<string>();
      for (let i = 0; i < 12; i++) {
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
});
