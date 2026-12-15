// @vitest-environment happy-dom

import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ThreadId,
  type VibeItem,
  type VibeItemId,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    readonly data: ReadonlyArray<unknown>;
    readonly renderItem: (info: { readonly item: unknown; readonly index: number }) => ReactNode;
    readonly keyExtractor?: (item: unknown, index: number) => string;
  }) => (
    <div>
      {props.data.map((item, index) => (
        <div key={props.keyExtractor ? props.keyExtractor(item, index) : String(index)}>
          {props.renderItem({ item, index })}
        </div>
      ))}
    </div>
  ),
}));

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  VibeItemRoleModelChip,
  type VibeItemRoleModelConfig,
  type VibeItemRoleModelUpdateOutcome,
} from "./VibeItemRoleModelChip";

const codexInstanceId = ProviderInstanceId.make("codex");
const claudeWorkInstanceId = ProviderInstanceId.make("claude_work");

const codexProvider: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-15T00:00:00.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      shortName: "GPT-5.4",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};

const claudeWorkProvider: ServerProvider = {
  instanceId: claudeWorkInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude Work",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-15T00:00:00.000Z",
  models: [
    {
      slug: "claude-opus-4-6",
      name: "Claude Opus 4.6",
      shortName: "Opus 4.6",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "max", label: "Max" },
            ],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};

const envProviders: ReadonlyArray<ServerProvider> = [codexProvider, claudeWorkProvider];
const instanceEntries = deriveProviderInstanceEntries(envProviders);

const boardBuilderSelection: ModelSelection = {
  instanceId: codexInstanceId,
  model: "gpt-5.4",
  options: [{ id: "reasoningEffort", value: "medium" }],
};

function makeItem(overrides: Partial<VibeItem> = {}): VibeItem {
  return {
    itemId: "item-role-1" as VibeItemId,
    projectId: "proj-1" as ProjectId,
    title: "Implement role overrides",
    description: "Allow per-ticket role overrides.",
    status: "queued",
    position: 1,
    workerThreadId: null,
    advisorThreadId: null,
    workspaceKind: "worktree",
    branch: "vibe/role-overrides",
    baseBranch: "main",
    worktreePath: "/Users/me/acme-wt",
    reviewRound: 0,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention: null,
    mergedCommit: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: null,
    releaseVersion: null,
    mergePriority: false,
    builderModelSelection: null,
    reviewerModelSelection: null,
    advisorModelSelection: null,
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:00:00.000Z",
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<VibeItemRoleModelConfig> = {}): VibeItemRoleModelConfig {
  return {
    environmentId: EnvironmentId.make("env-local"),
    boardDefaults: {
      builderModelSelection: boardBuilderSelection,
      reviewerModelSelection: null,
      advisorModelSelection: null,
    },
    projectDefaultSelection: boardBuilderSelection,
    instanceEntries,
    envProviders,
    environmentSettings: DEFAULT_UNIFIED_SETTINGS,
    onUpdateRoleModels: vi.fn(async (): Promise<VibeItemRoleModelUpdateOutcome> => ({ ok: true })),
    ...overrides,
  };
}

async function renderChip(props: {
  readonly item: VibeItem;
  readonly config: VibeItemRoleModelConfig;
  readonly variant?: "card" | "detail";
  readonly onParentClick?: () => void;
}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  async function rerender(nextProps: typeof props) {
    await act(async () => {
      root.render(
        <div onClick={nextProps.onParentClick}>
          <VibeItemRoleModelChip
            item={nextProps.item}
            config={nextProps.config}
            variant={nextProps.variant ?? "card"}
          />
        </div>,
      );
    });
  }

  await rerender(props);

  return {
    container,
    rerender,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("VibeItemRoleModelChip", () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    if (typeof Element !== "undefined" && typeof Element.prototype.getAnimations !== "function") {
      Object.defineProperty(Element.prototype, "getAnimations", {
        writable: true,
        configurable: true,
        value: () => [],
      });
    }
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("displays inherited board default compactly and highlights per-ticket overrides with account label", async () => {
    const config = makeConfig();
    const view = await renderChip({
      item: makeItem(),
      config,
    });

    const chip = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-model-chip"]',
    );
    expect(chip).not.toBeNull();
    expect(chip?.dataset.overridden).toBe("false");
    expect(chip?.textContent).toContain("GPT-5.4 (Med)");
    expect(chip?.getAttribute("title")).toContain("Using board default models");

    // Re-render with Builder & Reviewer overrides on a separate account
    await view.rerender({
      item: makeItem({
        builderModelSelection: {
          instanceId: claudeWorkInstanceId,
          model: "claude-opus-4-6",
          options: [{ id: "effort", value: "high" }],
        },
        reviewerModelSelection: {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      }),
      config,
    });

    const overriddenChip = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-model-chip"]',
    );
    expect(overriddenChip?.dataset.overridden).toBe("true");
    expect(overriddenChip?.textContent).toContain("Claude Work · Opus 4.6 (High) +1");
    expect(overriddenChip?.getAttribute("aria-label")).toContain("2 overrides");

    await view.unmount();
  });

  it("opens the popover without bubbling clicks to the card and edits effort + resets overrides", async () => {
    const onParentClick = vi.fn();
    const onUpdateRoleModels = vi.fn(
      async (): Promise<VibeItemRoleModelUpdateOutcome> => ({ ok: true }),
    );
    const config = makeConfig({ onUpdateRoleModels });
    const item = makeItem({
      status: "working",
      workerThreadId: "vibe-item:item-role-1" as ThreadId,
      builderModelSelection: {
        instanceId: claudeWorkInstanceId,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
      advisorModelSelection: {
        instanceId: codexInstanceId,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    });

    const view = await renderChip({ item, config, onParentClick });
    const chip = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-model-chip"]',
    );
    expect(chip).not.toBeNull();

    await act(async () => {
      chip?.click();
    });

    expect(onParentClick).not.toHaveBeenCalled();

    const editor = document.body.querySelector<HTMLElement>(
      '[data-slot="vibe-ticket-role-models-editor"]',
    );
    expect(editor).not.toBeNull();
    expect(editor?.textContent).toContain("2 overrides");
    // Active working ticket shows clear apply-timing guidance
    expect(
      editor?.querySelector('[data-slot="vibe-ticket-role-models-timing"]')?.textContent,
    ).toContain("Active role syncs immediately or on the next turn");

    // Verify all 3 roles render with proper source tags
    const builderRow = editor?.querySelector('[data-role="builder"]');
    const reviewerRow = editor?.querySelector('[data-role="reviewer"]');
    const advisorRow = editor?.querySelector('[data-role="advisor"]');
    expect(builderRow?.querySelector('[data-slot="vibe-ticket-role-source"]')?.textContent).toBe(
      "Override",
    );
    expect(reviewerRow?.querySelector('[data-slot="vibe-ticket-role-source"]')?.textContent).toBe(
      "Matches Builder",
    );
    expect(advisorRow?.querySelector('[data-slot="vibe-ticket-role-source"]')?.textContent).toBe(
      "Override",
    );

    // One-click per-role reset clears only Builder
    const resetBuilderButton = editor?.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset Builder to board default"]',
    );
    expect(resetBuilderButton).not.toBeNull();
    await act(async () => {
      resetBuilderButton?.click();
    });
    expect(onUpdateRoleModels).toHaveBeenCalledWith(item.itemId, {
      builderModelSelection: null,
    });

    // One-click Reset all clears Builder, Reviewer, and Advisor
    const resetAllButton = editor?.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset all role models to board default"]',
    );
    expect(resetAllButton).not.toBeNull();
    await act(async () => {
      resetAllButton?.click();
    });
    expect(onUpdateRoleModels).toHaveBeenCalledWith(item.itemId, {
      builderModelSelection: null,
      reviewerModelSelection: null,
      advisorModelSelection: null,
    });

    await view.unmount();
  });

  it("changes reasoning effort via TraitsPicker and surfaces save errors inline", async () => {
    const onUpdateRoleModels = vi
      .fn<VibeItemRoleModelConfig["onUpdateRoleModels"]>()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: "Server rejected update." });
    const config = makeConfig({ onUpdateRoleModels });
    const item = makeItem();

    const view = await renderChip({ item, config, variant: "detail" });
    const chip = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-model-chip"]',
    );
    expect(chip?.className).toContain("text-xs");
    expect(chip?.className).toContain("sm:text-xs");
    expect(chip?.className).not.toMatch(/\bsm:text-sm\b/);
    await act(async () => {
      chip?.click();
    });

    const builderRow = document.body.querySelector<HTMLElement>('[data-role="builder"]');
    expect(builderRow).not.toBeNull();
    const effortTrigger = Array.from(builderRow?.querySelectorAll("button") ?? []).find((button) =>
      button.textContent?.includes("Medium"),
    );
    expect(effortTrigger).toBeDefined();

    await act(async () => {
      effortTrigger?.click();
    });

    const highOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes("High"));
    expect(highOption).toBeDefined();

    await act(async () => {
      highOption?.click();
    });

    expect(onUpdateRoleModels).toHaveBeenCalledWith(item.itemId, {
      builderModelSelection: {
        instanceId: codexInstanceId,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    });

    // Trigger a second effort change that fails -> inline alert renders
    await act(async () => {
      effortTrigger?.click();
    });
    const lowOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes("Low"));
    expect(lowOption).toBeDefined();
    await act(async () => {
      lowOption?.click();
    });

    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Server rejected update.");

    await view.unmount();
  });

  it("opens as a bottom sheet on mobile viewports and keeps the compact chip proportional", async () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("max-width: 767px") || query.includes("max-md"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const config = makeConfig();
    const view = await renderChip({ item: makeItem(), config, variant: "card" });
    const chip = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-model-chip"]',
    );
    expect(chip).not.toBeNull();
    // Ensure compact card chip shares the unified 11px/24px scale and never leaks sm:text-sm or 44px chrome
    expect(chip?.className).toContain("h-6");
    expect(chip?.className).toContain("text-[11px]");
    expect(chip?.className).toContain("sm:text-[11px]");
    expect(chip?.className).toContain("leading-none");
    expect(chip?.className).not.toMatch(/\bsm:text-sm\b/);
    expect(chip?.className).not.toContain("min-h-11");
    expect(chip?.className).not.toContain("h-11");

    await act(async () => {
      chip?.click();
    });

    const sheetPopup = document.body.querySelector('[data-slot="sheet-popup"]');
    expect(sheetPopup).not.toBeNull();
    expect(
      sheetPopup?.querySelector('[data-slot="vibe-ticket-role-models-editor"]'),
    ).not.toBeNull();

    await view.unmount();
  });

  it("allows overriding provider/account and model for a role via ProviderModelPicker", async () => {
    const onUpdateRoleModels = vi.fn(
      async (): Promise<VibeItemRoleModelUpdateOutcome> => ({ ok: true }),
    );
    const config = makeConfig({ onUpdateRoleModels });
    const item = makeItem();

    const view = await renderChip({ item, config, variant: "card" });
    const chip = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-model-chip"]',
    );
    await act(async () => {
      chip?.click();
    });

    // Open Reviewer's ProviderModelPicker and pick Claude Work -> Claude Opus 4.6
    const reviewerModelTrigger = document.body.querySelector<HTMLButtonElement>(
      `button[aria-label="Reviewer model for ${item.title}"]`,
    );
    expect(reviewerModelTrigger).not.toBeNull();
    await act(async () => {
      reviewerModelTrigger?.click();
    });

    const claudeTab = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.getAttribute("aria-label") === "Claude Work",
    );
    expect(claudeTab).toBeDefined();
    await act(async () => {
      claudeTab?.click();
    });

    const opusOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find(
      (option) =>
        option.textContent?.includes("Opus 4.6") || option.textContent?.includes("Claude Opus 4.6"),
    );
    expect(opusOption).toBeDefined();
    await act(async () => {
      opusOption?.click();
    });

    expect(onUpdateRoleModels).toHaveBeenCalledWith(item.itemId, {
      reviewerModelSelection: expect.objectContaining({
        instanceId: claudeWorkInstanceId,
        model: "claude-opus-4-6",
      }),
    });

    await view.unmount();
  });
});
