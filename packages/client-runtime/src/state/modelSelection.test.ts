import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelCapabilities,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  areModelSelectionsEqual,
  coerceSelectionForChatMode,
  resolveDraftModelSelection,
  selectModelWithHighEffort,
} from "./modelSelection.ts";

function capabilities(id = "reasoningEffort"): ModelCapabilities {
  return {
    optionDescriptors: [
      {
        id,
        label: "Reasoning",
        type: "select",
        currentValue: "low",
        options: [
          { id: "low", label: "Low", isDefault: true },
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
      },
      {
        id: "serviceTier",
        label: "Service Tier",
        type: "select",
        currentValue: "default",
        options: [
          { id: "default", label: "Standard" },
          { id: "priority", label: "Fast" },
        ],
      },
    ],
  };
}

const previous: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "first-model",
  options: [{ id: "reasoningEffort", value: "low" }],
};

describe("model selection effort", () => {
  it.each(["reasoningEffort", "effort", "reasoning", "variant"])(
    "selects high through the provider's %s option, preserving other choices",
    (id) => {
      const result = selectModelWithHighEffort(
        previous,
        {
          instanceId: ProviderInstanceId.make("second-instance"),
          model: "second-model",
          options: [
            { id, value: "low" },
            { id: "serviceTier", value: "priority" },
          ],
        },
        capabilities(id),
      );
      expect(result.options).toEqual([
        { id, value: "high" },
        { id: "serviceTier", value: "priority" },
      ]);
    },
  );

  it("resets effort when changing the model on the same instance", () => {
    expect(
      selectModelWithHighEffort(previous, { ...previous, model: "second-model" }, capabilities())
        .options,
    ).toContainEqual({ id: "reasoningEffort", value: "high" });
  });

  it("preserves explicit Low or Max when the selected model has not changed", () => {
    for (const value of ["low", "max"]) {
      const selected = { ...previous, options: [{ id: "reasoningEffort", value }] };
      expect(
        selectModelWithHighEffort(
          selected,
          { instanceId: previous.instanceId, model: previous.model },
          capabilities(),
        ),
      ).toBe(selected);
    }
  });

  it("does not invent High for a provider that has no effort option or does not support it", () => {
    const next = { ...previous, model: "second-model" };
    expect(
      selectModelWithHighEffort(previous, next, { optionDescriptors: [] }).options,
    ).toBeUndefined();
    expect(
      selectModelWithHighEffort(previous, next, {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [{ id: "medium", label: "Medium", isDefault: true }],
          },
        ],
      }).options,
    ).toEqual([{ id: "effort", value: "medium" }]);
  });

  it("routes supporting providers to their shared backend model while preserving Standard mode and dedicated providers", () => {
    const agyId = ProviderInstanceId.make("antigravity");
    const codexId = ProviderInstanceId.make("codex");
    const agyProvider: ServerProvider = {
      instanceId: agyId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: "1.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-01T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      runtimeCapabilities: {
        taskStop: true,
        textGeneration: true,
        threadRollback: true,
        threadFork: true,
        modelSwitchRequiresNewThread: false,
        sharedBackend: true,
      },
      models: [
        {
          slug: "gemini-default",
          name: "Gemini Default",
          isCustom: false,
          isDefault: true,
          capabilities: capabilities("effort"),
        },
        {
          slug: "gemini-shared",
          name: "Gemini Shared",
          isCustom: false,
          capabilities: capabilities("effort"),
        },
      ],
    };
    const codexProvider: ServerProvider = {
      ...agyProvider,
      instanceId: codexId,
      driver: ProviderDriverKind.make("codex"),
      runtimeCapabilities: {
        taskStop: true,
        textGeneration: true,
        threadRollback: true,
        threadFork: true,
        modelSwitchRequiresNewThread: false,
        sharedBackend: false,
      },
      models: [
        {
          slug: "gpt-default",
          name: "GPT Default",
          isCustom: false,
          isDefault: true,
          capabilities: capabilities(),
        },
        { slug: "gpt-custom", name: "GPT Custom", isCustom: false, capabilities: capabilities() },
      ],
    };

    const sharedSettings = {
      chatMode: "shared-backend" as const,
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        defaultInstanceId: agyId,
        instances: {
          [agyId]: {
            modelSelection: {
              instanceId: agyId,
              model: "gemini-shared",
              options: [{ id: "effort", value: "low" }],
            },
          },
        },
      },
    };
    const standardSettings = {
      ...sharedSettings,
      chatMode: "standard" as const,
    };

    const providers = [codexProvider, agyProvider];
    const divergentAgy: ModelSelection = {
      instanceId: agyId,
      model: "gemini-default",
      options: [{ id: "effort", value: "max" }],
    };

    // Standard mode preserves exact divergent draft and picker selections.
    expect(
      coerceSelectionForChatMode(divergentAgy, { settings: standardSettings, providers }),
    ).toBe(divergentAgy);
    expect(
      resolveDraftModelSelection({
        draftSelection: divergentAgy,
        fallbackSelection: null,
        settings: standardSettings,
        providers,
      }),
    ).toBe(divergentAgy);

    // Shared Backend mode routes supporting provider draft/picker selections to the shared model.
    expect(
      resolveDraftModelSelection({
        draftSelection: divergentAgy,
        fallbackSelection: null,
        settings: sharedSettings,
        providers,
      }),
    ).toEqual({
      instanceId: agyId,
      model: "gemini-shared",
      options: [
        { id: "effort", value: "low" },
        { id: "serviceTier", value: "default" },
      ],
    });
    expect(
      resolveDraftModelSelection({
        draftSelection: null,
        fallbackSelection: null,
        settings: sharedSettings,
        providers,
      }),
    ).toEqual({
      instanceId: agyId,
      model: "gemini-shared",
      options: [
        { id: "effort", value: "low" },
        { id: "serviceTier", value: "default" },
      ],
    });
    expect(
      selectModelWithHighEffort(previous, divergentAgy, capabilities("effort"), {
        settings: sharedSettings,
        providers,
      }),
    ).toEqual({
      instanceId: agyId,
      model: "gemini-shared",
      options: [
        { id: "effort", value: "low" },
        { id: "serviceTier", value: "default" },
      ],
    });

    // Non-supporting provider keeps normal per-chat model/effort selection even in Shared Backend mode.
    const codexSelection: ModelSelection = {
      instanceId: codexId,
      model: "gpt-custom",
      options: [{ id: "reasoningEffort", value: "max" }],
    };
    expect(
      resolveDraftModelSelection({
        draftSelection: codexSelection,
        fallbackSelection: null,
        settings: sharedSettings,
        providers,
      }),
    ).toBe(codexSelection);
    expect(
      selectModelWithHighEffort(
        previous,
        { instanceId: codexId, model: "gpt-custom" },
        capabilities(),
        {
          settings: sharedSettings,
          providers,
        },
      ).options,
    ).toContainEqual({ id: "reasoningEffort", value: "high" });

    // Option-order-independent structural equality.
    expect(
      areModelSelectionsEqual(
        {
          instanceId: agyId,
          model: "gemini-shared",
          options: [
            { id: "effort", value: "low" },
            { id: "serviceTier", value: "default" },
          ],
        },
        {
          instanceId: agyId,
          model: "gemini-shared",
          options: [
            { id: "serviceTier", value: "default" },
            { id: "effort", value: "low" },
          ],
        },
      ),
    ).toBe(true);
  });
});
