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

import { autoIntakeRoute } from "./autoIntakeRoute";
import { VibeSharedProvider } from "./VibeSharedProvider";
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
  readonly variant?: "card" | "detail" | "action";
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

describe("Auto intake dispatch", () => {
  const other = {
    instanceId: claudeWorkProvider.instanceId,
    model: claudeWorkProvider.models[0]!.slug,
  };
  const shared = { ...DEFAULT_UNIFIED_SETTINGS, chatMode: "shared-backend" as const };
  const disabled = [codexProvider, { ...claudeWorkProvider, enabled: false }];
  it("keeps an eligible original and only replaces a disabled route with an explicit choice", () => {
    expect(
      autoIntakeRoute(DEFAULT_UNIFIED_SETTINGS, envProviders, other, boardBuilderSelection),
    ).toEqual(other);
    expect(autoIntakeRoute(shared, disabled, other)).toBeUndefined();
    expect(autoIntakeRoute(shared, disabled, other, boardBuilderSelection)?.instanceId).toBe(
      codexInstanceId,
    );
    expect(autoIntakeRoute(shared, [], other, boardBuilderSelection)).toBeUndefined();
  });
  it("refuses unavailable or signed-out shared targets even when explicitly configured", () => {
    const settings = {
      ...shared,
      sharedBackend: {
        ...shared.sharedBackend,
        providerSelections: { codex: boardBuilderSelection },
      },
    };
    for (const provider of [
      { ...codexProvider, availability: "unavailable" as const },
      { ...codexProvider, auth: { status: "unauthenticated" as const } },
    ]) {
      expect(autoIntakeRoute(settings, [provider], boardBuilderSelection)).toBeUndefined();
    }
  });
});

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

  it("lets Auto-route recover a missing assignment when a shared provider becomes available", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    const onSelect = vi.fn();
    const render = (providers: readonly ServerProvider[], disabled = false) =>
      act(async () =>
        root.render(
          <VibeSharedProvider
            settings={{ ...DEFAULT_UNIFIED_SETTINGS, chatMode: "shared-backend" }}
            providers={providers}
            assigned={{ instanceId: ProviderInstanceId.make("removed-account"), model: "missing" }}
            label="Auto-route"
            disabled={disabled}
            onSelect={onSelect}
          />,
        ),
      );
    try {
      await render([]);
      const selector = document.querySelector<HTMLSelectElement>(
        'select[aria-label="Auto-route provider"]',
      )!;
      const triggerLabel = selector.closest("label")!;
      expect(selector.disabled).toBe(true);
      expect(triggerLabel.hasAttribute("data-disabled")).toBe(true);
      expect(triggerLabel.textContent).toContain("No providers available");
      await render(envProviders, true);
      expect(selector.disabled).toBe(true);
      expect(triggerLabel.hasAttribute("data-disabled")).toBe(true);
      await render([codexProvider, { ...claudeWorkProvider, enabled: false }]);
      expect(selector.disabled).toBe(false);
      expect(triggerLabel.hasAttribute("data-disabled")).toBe(false);
      expect(triggerLabel.textContent).toContain("Choose provider");
      expect(selector.value).toBe("");
      expect(Array.from(selector.options, (option) => option.value)).toEqual(["", "codex"]);
      expect(onSelect).not.toHaveBeenCalled();
      await act(async () => {
        selector.value = "codex";
        selector.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ instanceId: codexInstanceId }),
      );

      // Known driver whose saved shared account is unavailable with zero eligible alternatives stays disabled without silent switch.
      onSelect.mockClear();
      await act(async () =>
        root.render(
          <VibeSharedProvider
            settings={{
              ...DEFAULT_UNIFIED_SETTINGS,
              chatMode: "shared-backend",
              sharedBackend: {
                ...DEFAULT_UNIFIED_SETTINGS.sharedBackend,
                providerSelections: {
                  [ProviderDriverKind.make("claudeAgent")]: {
                    instanceId: claudeWorkInstanceId,
                    model: "claude-sonnet-4-6",
                  },
                },
              },
              providerInstances: {
                [claudeWorkInstanceId]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                },
              },
            }}
            providers={[{ ...claudeWorkProvider, enabled: false }]}
            assigned={{ instanceId: claudeWorkInstanceId, model: "claude-sonnet-4-6" }}
            label="Auto-route"
            onSelect={onSelect}
          />,
        ),
      );
      expect(selector.disabled).toBe(true);
      expect(triggerLabel.hasAttribute("data-disabled")).toBe(true);
      expect(document.body.textContent).toContain("Unavailable");
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the shared route while preserving the saved model and advisor off state", async () => {
    const config = makeConfig();
    const shared = makeConfig({
      environmentSettings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        chatMode: "shared-backend",
        sharedBackend: {
          ...DEFAULT_UNIFIED_SETTINGS.sharedBackend,
          providerSelections: {
            [ProviderDriverKind.make("codex")]: {
              instanceId: codexInstanceId,
              model: "shared-choice",
            },
          },
        },
      },
    });
    const item = makeItem();
    const view = await renderChip({ item, config: shared });
    const chip = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-model-chip"]',
    );
    expect(chip?.textContent).toContain("shared-choice");
    expect(chip?.textContent).not.toContain("Med");
    await act(async () => chip?.click());
    const editor = document.querySelector('[data-slot="vibe-ticket-role-models-editor"]');
    expect(editor?.querySelectorAll('[data-slot="vibe-shared-provider"]')).toHaveLength(3);
    expect(editor?.textContent).not.toContain("Override provider, account");
    const advisor = editor?.querySelector<HTMLSelectElement>(
      'select[aria-label="Advisor provider"]',
    );
    expect(advisor?.value).toBe("");
    const selector = editor?.querySelector<HTMLSelectElement>(
      'select[aria-label="Builder provider"]',
    );
    expect(selector?.options).toHaveLength(2);
    if (!selector) throw new Error("Builder provider missing");
    await act(async () => {
      selector.value = "claudeAgent";
      selector.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(editor?.textContent).toContain("Claude Opus 4.6");
    expect(shared.onUpdateRoleModels).not.toHaveBeenCalled();
    await view.rerender({ item, config });
    expect(chip?.textContent).toContain("GPT-5.4 (Med)");
    await view.unmount();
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

  it("opens the popover without bubbling clicks to the card, stages resets until Apply, and shows immediate timing", async () => {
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
    // Active working ticket clearly explains immediate active-builder switching (not next turn)
    const timingText =
      editor?.querySelector('[data-slot="vibe-ticket-role-models-timing"]')?.textContent ?? "";
    expect(timingText).toContain("switches the active builder immediately");
    expect(timingText).not.toContain("next turn");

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

    // Per-role Reset stages locally without dispatching until Apply is clicked
    const resetBuilderButton = editor?.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset Builder to board default"]',
    );
    expect(resetBuilderButton).not.toBeNull();
    await act(async () => {
      resetBuilderButton?.click();
    });
    expect(onUpdateRoleModels).not.toHaveBeenCalled();
    expect(builderRow?.getAttribute("data-dirty")).toBe("true");
    expect(builderRow?.querySelector('[data-slot="vibe-ticket-role-source"]')?.textContent).toBe(
      "Board default",
    );

    // Clicking Builder row Apply commits only Builder reset
    const applyBuilderButton = editor?.querySelector<HTMLButtonElement>(
      'button[aria-label="Apply Builder changes"]',
    );
    expect(applyBuilderButton).not.toBeNull();
    await act(async () => {
      applyBuilderButton?.click();
    });
    expect(onUpdateRoleModels).toHaveBeenCalledTimes(1);
    expect(onUpdateRoleModels).toHaveBeenCalledWith(item.itemId, {
      builderModelSelection: null,
    });

    // Reset all stages clearing all saved overrides until Apply all is clicked
    const resetAllButton = editor?.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset all role models to board default"]',
    );
    expect(resetAllButton).not.toBeNull();
    await act(async () => {
      resetAllButton?.click();
    });
    expect(onUpdateRoleModels).toHaveBeenCalledTimes(1);
    const applyAllButton = editor?.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-role-models-apply"]',
    );
    expect(applyAllButton).not.toBeNull();
    expect(applyAllButton?.textContent).toContain("Apply all");

    await act(async () => {
      applyAllButton?.click();
    });
    expect(onUpdateRoleModels).toHaveBeenCalledTimes(2);
    expect(onUpdateRoleModels).toHaveBeenLastCalledWith(item.itemId, {
      builderModelSelection: null,
      advisorModelSelection: null,
    });

    await view.unmount();
  });

  it("stages model and effort changes locally and commits a single atomic update on Apply", async () => {
    const onUpdateRoleModels = vi.fn(
      async (): Promise<VibeItemRoleModelUpdateOutcome> => ({ ok: true }),
    );
    const config = makeConfig({ onUpdateRoleModels });
    const item = makeItem({ status: "working" });

    const view = await renderChip({ item, config, variant: "card" });
    const chip = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-model-chip"]',
    );
    await act(async () => {
      chip?.click();
    });

    // 1. Change Builder model to Claude Work -> Claude Opus 4.6
    const builderModelTrigger = document.body.querySelector<HTMLButtonElement>(
      `button[aria-label="Builder model for ${item.title}"]`,
    );
    expect(builderModelTrigger).not.toBeNull();
    await act(async () => {
      builderModelTrigger?.click();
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

    // No update dispatched yet; outer chip still displays committed board default
    expect(onUpdateRoleModels).not.toHaveBeenCalled();
    expect(chip?.dataset.overridden).toBe("false");
    expect(chip?.textContent).toContain("GPT-5.4 (Med)");

    // 2. Also change Builder reasoning effort to Max before clicking Apply
    const builderRow = document.body.querySelector<HTMLElement>('[data-role="builder"]');
    expect(builderRow?.getAttribute("data-dirty")).toBe("true");
    const effortTrigger = Array.from(builderRow?.querySelectorAll("button") ?? []).find((button) =>
      button.textContent?.includes("High"),
    );
    expect(effortTrigger).toBeDefined();
    await act(async () => {
      effortTrigger?.click();
    });

    const maxOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes("Max"));
    expect(maxOption).toBeDefined();
    await act(async () => {
      maxOption?.click();
    });

    // Still zero intermediate updates!
    expect(onUpdateRoleModels).not.toHaveBeenCalled();
    const actionsBar = document.body.querySelector<HTMLElement>(
      '[data-slot="vibe-ticket-role-models-actions"]',
    );
    expect(actionsBar?.textContent).toContain("1 role modified");

    // 3. Click Apply -> single atomic update carrying BOTH new model and Max effort
    const applyButton = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-role-models-apply"]',
    );
    expect(applyButton).not.toBeNull();
    await act(async () => {
      applyButton?.click();
    });

    expect(onUpdateRoleModels).toHaveBeenCalledTimes(1);
    expect(onUpdateRoleModels).toHaveBeenCalledWith(item.itemId, {
      builderModelSelection: {
        instanceId: claudeWorkInstanceId,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "max" }],
      },
    });
    // Dirty state clears after successful commit
    expect(document.body.querySelector('[data-slot="vibe-ticket-role-models-actions"]')).toBeNull();

    await view.unmount();
  });

  it("reverts unsaved draft edits without dispatching and preserves drafts on save error for retry", async () => {
    const onUpdateRoleModels = vi
      .fn<VibeItemRoleModelConfig["onUpdateRoleModels"]>()
      .mockResolvedValueOnce({ ok: false, error: "Server rejected update." })
      .mockResolvedValueOnce({ ok: true });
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

    // Stage High effort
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
    expect(onUpdateRoleModels).not.toHaveBeenCalled();

    // Revert discards staged change without dispatching
    const revertButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Revert unsaved role model changes"]',
    );
    expect(revertButton).not.toBeNull();
    await act(async () => {
      revertButton?.click();
    });
    expect(onUpdateRoleModels).not.toHaveBeenCalled();
    expect(builderRow?.getAttribute("data-dirty")).toBe("false");
    expect(document.body.querySelector('[data-slot="vibe-ticket-role-models-actions"]')).toBeNull();

    // Stage Low effort and click Apply -> first attempt fails and preserves draft + shows alert
    const resetEffortTrigger = Array.from(builderRow?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("Medium"),
    );
    expect(resetEffortTrigger).toBeDefined();
    await act(async () => {
      resetEffortTrigger?.click();
    });
    const lowOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes("Low"));
    expect(lowOption).toBeDefined();
    await act(async () => {
      lowOption?.click();
    });

    const applyButton = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-role-models-apply"]',
    );
    expect(applyButton).not.toBeNull();
    await act(async () => {
      applyButton?.click();
    });

    expect(onUpdateRoleModels).toHaveBeenCalledTimes(1);
    expect(onUpdateRoleModels).toHaveBeenCalledWith(item.itemId, {
      builderModelSelection: {
        instanceId: codexInstanceId,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
    });
    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Server rejected update.");
    // Draft is preserved so user can immediately retry Apply
    expect(builderRow?.getAttribute("data-dirty")).toBe("true");
    const retryApplyButton = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-role-models-apply"]',
    );
    expect(retryApplyButton).not.toBeNull();
    await act(async () => {
      retryApplyButton?.click();
    });
    expect(onUpdateRoleModels).toHaveBeenCalledTimes(2);
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(builderRow?.getAttribute("data-dirty")).toBe("false");

    await view.unmount();
  });

  it("opens as a bottom sheet on mobile viewports and keeps compact chip and Apply/Revert controls proportional", async () => {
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
    expect(chip?.className).toContain("text-caption");
    expect(chip?.className).toContain("sm:text-caption");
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

    // Stage an effort edit inside the mobile sheet and check Apply/Revert stay compact
    const builderRow = sheetPopup?.querySelector<HTMLElement>('[data-role="builder"]');
    const effortTrigger = Array.from(builderRow?.querySelectorAll("button") ?? []).find((button) =>
      button.textContent?.includes("Medium"),
    );
    await act(async () => {
      effortTrigger?.click();
    });
    const highOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes("High"));
    await act(async () => {
      highOption?.click();
    });

    const rowRevert = builderRow?.querySelector<HTMLButtonElement>(
      'button[aria-label="Revert Builder changes"]',
    );
    const rowApply = builderRow?.querySelector<HTMLButtonElement>(
      'button[aria-label="Apply Builder changes"]',
    );
    expect(rowRevert?.className).toContain("h-5.5");
    expect(rowRevert?.className).toContain("sm:h-5.5");
    expect(rowRevert?.className).toContain("text-micro");
    expect(rowRevert?.className).toContain("sm:text-micro");
    expect(rowRevert?.className).toContain("leading-none");
    expect(rowRevert?.className).not.toMatch(/\bsm:text-sm\b/);
    expect(rowApply?.className).toContain("h-5.5");
    expect(rowApply?.className).toContain("sm:h-5.5");
    expect(rowApply?.className).toContain("text-micro");
    expect(rowApply?.className).toContain("sm:text-micro");
    expect(rowApply?.className).toContain("leading-none");
    expect(rowApply?.className).not.toMatch(/\bsm:text-sm\b/);

    const mobileApply = sheetPopup?.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-role-models-apply"]',
    );
    const mobileRevert = sheetPopup?.querySelector<HTMLButtonElement>(
      'button[aria-label="Revert unsaved role model changes"]',
    );
    expect(mobileApply?.className).toContain("h-6");
    expect(mobileApply?.className).toContain("sm:h-6");
    expect(mobileApply?.className).toContain("text-caption");
    expect(mobileApply?.className).toContain("sm:text-caption");
    expect(mobileApply?.className).toContain("leading-none");
    expect(mobileApply?.className).not.toMatch(/\bsm:text-sm\b/);
    expect(mobileApply?.className).not.toContain("h-11");
    expect(mobileApply?.className).not.toContain("min-h-11");
    expect(mobileRevert?.className).toContain("h-6");
    expect(mobileRevert?.className).toContain("sm:h-6");
    expect(mobileRevert?.className).toContain("text-caption");
    expect(mobileRevert?.className).toContain("sm:text-caption");
    expect(mobileRevert?.className).toContain("leading-none");
    expect(mobileRevert?.className).not.toMatch(/\bsm:text-sm\b/);
    expect(mobileRevert?.className).not.toContain("h-11");
    expect(mobileRevert?.className).not.toContain("min-h-11");

    await view.unmount();
  });

  it("allows staging overrides across multiple roles and committing atomically with Apply all", async () => {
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

    // Stage Builder effort change -> High
    const builderRow = document.body.querySelector<HTMLElement>('[data-role="builder"]');
    const builderEffort = Array.from(builderRow?.querySelectorAll("button") ?? []).find((button) =>
      button.textContent?.includes("Medium"),
    );
    await act(async () => {
      builderEffort?.click();
    });
    const highOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes("High"));
    await act(async () => {
      highOption?.click();
    });

    // Also stage Reviewer's ProviderModelPicker -> Claude Work -> Claude Opus 4.6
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

    // Zero calls before clicking Apply all
    expect(onUpdateRoleModels).not.toHaveBeenCalled();
    const applyAll = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="vibe-ticket-role-models-apply"]',
    );
    expect(applyAll?.textContent).toContain("Apply all");
    await act(async () => {
      applyAll?.click();
    });

    expect(onUpdateRoleModels).toHaveBeenCalledTimes(1);
    expect(onUpdateRoleModels).toHaveBeenCalledWith(item.itemId, {
      builderModelSelection: {
        instanceId: codexInstanceId,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      reviewerModelSelection: expect.objectContaining({
        instanceId: claudeWorkInstanceId,
        model: "claude-opus-4-6",
      }),
    });

    await view.unmount();
  });

  it("has a Merge Agent row that can be reset, but not on a server without it", async () => {
    const onUpdateRoleModels = vi.fn(
      async (): Promise<VibeItemRoleModelUpdateOutcome> => ({ ok: true }),
    );
    const config = makeConfig({ onUpdateRoleModels });
    const opus = { instanceId: claudeWorkInstanceId, model: "claude-opus-4-6" };
    const roles = () =>
      [...document.querySelectorAll<HTMLElement>('[data-slot="vibe-ticket-role-row"]')].map(
        (row) => row.dataset.role,
      );
    const open = async (item: VibeItem) => {
      const view = await renderChip({ item, config });
      await act(async () => view.container.querySelector("button")!.click());
      return view;
    };

    const older = await open(makeItem());
    expect(roles()).not.toContain("release");
    await older.unmount();

    const view = await open(makeItem({ releaseModelSelection: opus }));
    try {
      expect(roles()).toContain("release");
      const row = document.querySelector<HTMLElement>('[data-role="release"]')!;
      expect(row.textContent).toContain("Merge Agent");
      expect(row.dataset.overridden).toBe("true");
      const press = async (name: string) =>
        act(async () =>
          document.querySelector<HTMLButtonElement>(`button[aria-label^="${name}"]`)!.click(),
        );
      await press("Reset Merge Agent");
      await press("Apply Merge Agent");
      expect(onUpdateRoleModels).toHaveBeenCalledExactlyOnceWith(makeItem().itemId, {
        releaseModelSelection: null,
      });
    } finally {
      await view.unmount();
    }
  });

  it("discards unsaved draft edits when the popover is closed without applying", async () => {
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

    // Stage an effort edit
    const builderRow = document.body.querySelector<HTMLElement>('[data-role="builder"]');
    const effortTrigger = Array.from(builderRow?.querySelectorAll("button") ?? []).find((button) =>
      button.textContent?.includes("Medium"),
    );
    await act(async () => {
      effortTrigger?.click();
    });
    const highOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes("High"));
    await act(async () => {
      highOption?.click();
    });
    expect(builderRow?.getAttribute("data-dirty")).toBe("true");

    // Close popover by toggling trigger, then reopen -> draft was discarded cleanly
    await act(async () => {
      chip?.click();
    });
    await act(async () => {
      chip?.click();
    });

    const reopenedBuilderRow = document.body.querySelector<HTMLElement>('[data-role="builder"]');
    expect(reopenedBuilderRow?.getAttribute("data-dirty")).toBe("false");
    expect(document.body.querySelector('[data-slot="vibe-ticket-role-models-actions"]')).toBeNull();
    expect(onUpdateRoleModels).not.toHaveBeenCalled();

    await view.unmount();
  });

  it("opens the same editor from a pause's Choose model button", async () => {
    const { container, unmount } = await renderChip({
      item: makeItem(),
      config: makeConfig(),
      variant: "action",
    });
    try {
      const button = container.querySelector("button")!;
      expect(button.textContent).toBe("Choose model");
      await act(async () => button.click());
      expect(document.querySelector('[data-slot="vibe-ticket-role-models-editor"]')).not.toBeNull();
    } finally {
      await unmount();
    }
  });
});
