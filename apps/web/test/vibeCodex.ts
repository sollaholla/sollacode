import {
  ProviderInstanceId,
  type ModelSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";

export const astraModel: ServerProviderModel = {
  slug: "gpt-6.3-astra",
  name: "GPT-6.3 Astra",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        currentValue: "xhigh",
        options: ["low", "medium", "high", "xhigh"].map((id) => ({ id, label: id })),
      },
      {
        id: "serviceTier",
        label: "Service tier",
        type: "select",
        currentValue: "priority",
        options: [
          { id: "default", label: "Standard" },
          { id: "priority", label: "Fast", isDefault: true },
        ],
      },
    ],
  },
};

export function expectedAstra(effort: "medium" | "high", instanceId = "codex"): ModelSelection {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    model: "gpt-6.3-astra",
    options: [
      { id: "reasoningEffort", value: effort },
      { id: "serviceTier", value: "default" },
    ],
  };
}
