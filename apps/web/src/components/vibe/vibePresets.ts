import {
  DEFAULT_PROVIDER_DRIVER_PREFERENCE,
  providerDriverPreferenceRank,
} from "@t3tools/client-runtime/state/model-selection";
import {
  PREFERRED_DEFAULT_CODEX_MODELS,
  type ModelCapabilities,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  createModelSelection,
  EFFORT_OPTION_DESCRIPTOR_IDS,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";

import type { ProviderInstanceEntry } from "../../providerInstances";

export interface VibeRolePreset {
  readonly id: string;
  readonly label: string;
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly builder: ModelSelection;
  readonly advisor: ModelSelection;
  readonly reviewer: ModelSelection;
  readonly release: ModelSelection;
  readonly deploy?: ModelSelection;
  readonly description: string;
}

const PRESET_DRIVER_ORDER: ReadonlyArray<string> = [
  "antigravity",
  "claudeAgent",
  "codex",
  ...DEFAULT_PROVIDER_DRIVER_PREFERENCE.filter(
    (driver) => driver !== "antigravity" && driver !== "claudeAgent" && driver !== "codex",
  ),
];

function presetOrderRank(driverKind: ProviderDriverKind): number {
  const index = PRESET_DRIVER_ORDER.indexOf(driverKind);
  if (index !== -1) return index;
  return PRESET_DRIVER_ORDER.length + providerDriverPreferenceRank(driverKind);
}

function presetLabelForEntry(entry: ProviderInstanceEntry): string {
  if (!entry.isDefault) return entry.displayName;
  switch (entry.driverKind) {
    case "antigravity":
      return "Antigravity";
    case "claudeAgent":
      return "Claude";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    case "opencode":
      return "OpenCode";
    case "grok":
      return "Grok";
    case "deepcode":
      return "DeepCode";
    case "muse":
      return "Muse";
    case "kimi":
      return "Kimi";
    default:
      return entry.displayName;
  }
}

function withPreferredEffort(
  instanceId: ProviderInstanceId,
  model: ServerProviderModel,
  preferredEfforts: ReadonlyArray<string>,
): ModelSelection {
  const capabilities: ModelCapabilities | null | undefined = model.capabilities;
  if (!capabilities) return createModelSelection(instanceId, model.slug);

  const descriptors = getProviderOptionDescriptors({
    caps: capabilities,
    selections: undefined,
  }).map((descriptor) => {
    if (descriptor.type !== "select" || !EFFORT_OPTION_DESCRIPTOR_IDS.includes(descriptor.id)) {
      return descriptor;
    }
    for (const candidate of preferredEfforts) {
      if (descriptor.options.some((option) => option.id === candidate)) {
        return { ...descriptor, currentValue: candidate };
      }
    }
    return descriptor;
  });

  const options = buildProviderOptionSelectionsFromDescriptors(descriptors);
  return createModelSelection(instanceId, model.slug, options);
}

function findModelBySlug(
  models: ReadonlyArray<ServerProviderModel>,
  slug: string,
): ServerProviderModel | null {
  const lower = slug.toLowerCase();
  return models.find((entry) => entry.slug.toLowerCase() === lower) ?? null;
}

function findDefaultModel(models: ReadonlyArray<ServerProviderModel>): ServerProviderModel | null {
  return models.find((entry) => entry.isDefault && !entry.isCustom) ?? models[0] ?? null;
}

function pickAntigravityModels(entry: ProviderInstanceEntry): {
  readonly builder: ModelSelection;
  readonly advisor: ModelSelection;
  readonly reviewer: ModelSelection;
} {
  const models = entry.models;
  const neon = findModelBySlug(models, "gemini-4-neon");
  const neonXhigh = findModelBySlug(models, "gemini-4-neon-xhigh");
  const fallback = neon ?? findDefaultModel(models);

  const builderModel = neon ?? fallback;
  const reviewerModel = neon ?? fallback;

  const builder = builderModel
    ? withPreferredEffort(entry.instanceId, builderModel, ["medium", "high"])
    : createModelSelection(entry.instanceId, "gemini-4-neon", [{ id: "effort", value: "medium" }]);

  const advisor = neonXhigh
    ? createModelSelection(entry.instanceId, neonXhigh.slug)
    : builderModel
      ? withPreferredEffort(entry.instanceId, builderModel, ["xhigh", "max", "high"])
      : createModelSelection(entry.instanceId, "gemini-4-neon-xhigh");

  const reviewer = reviewerModel
    ? withPreferredEffort(entry.instanceId, reviewerModel, ["high", "xhigh", "medium"])
    : createModelSelection(entry.instanceId, "gemini-4-neon", [{ id: "effort", value: "high" }]);

  return { builder, advisor, reviewer };
}

function pickClaudeModels(entry: ProviderInstanceEntry): {
  readonly builder: ModelSelection;
  readonly advisor: ModelSelection;
  readonly reviewer: ModelSelection;
} | null {
  const models = entry.models;
  const opus =
    models.find(
      (model) =>
        !model.isCustom &&
        model.slug.toLowerCase().includes("opus") &&
        !model.slug.toLowerCase().includes("[1m]"),
    ) ??
    models.find((model) => !model.isCustom && model.slug.toLowerCase().includes("opus")) ??
    findDefaultModel(models);
  if (!opus) return null;

  return {
    builder: withPreferredEffort(entry.instanceId, opus, ["medium", "high"]),
    advisor: withPreferredEffort(entry.instanceId, opus, ["xhigh", "max", "high"]),
    reviewer: withPreferredEffort(entry.instanceId, opus, ["high", "xhigh", "medium"]),
  };
}

function pickCodexModels(entry: ProviderInstanceEntry): {
  readonly builder: ModelSelection;
  readonly advisor: ModelSelection;
  readonly reviewer: ModelSelection;
} | null {
  const models = entry.models;
  const astra = findModelBySlug(models, "gpt-6.3-astra");
  if (astra) {
    const select = (effort: "medium" | "high") =>
      createModelSelection(entry.instanceId, astra.slug, [
        { id: "reasoningEffort", value: effort },
        { id: "serviceTier", value: "default" },
      ]);
    const medium = select("medium");
    return { builder: medium, advisor: select("high"), reviewer: medium };
  }

  let flagship: ServerProviderModel | null = null;
  for (const preferred of PREFERRED_DEFAULT_CODEX_MODELS) {
    const match = findModelBySlug(models, preferred);
    if (match) {
      flagship = match;
      break;
    }
  }
  flagship = flagship ?? findDefaultModel(models);
  if (!flagship) return null;

  return {
    builder: withPreferredEffort(entry.instanceId, flagship, ["medium", "high"]),
    advisor: withPreferredEffort(entry.instanceId, flagship, ["xhigh", "max", "high"]),
    reviewer: withPreferredEffort(entry.instanceId, flagship, ["high", "xhigh", "medium"]),
  };
}

function pickGenericProviderModels(entry: ProviderInstanceEntry): {
  readonly builder: ModelSelection;
  readonly advisor: ModelSelection;
  readonly reviewer: ModelSelection;
} | null {
  const primary = findDefaultModel(entry.models);
  if (!primary) return null;
  const xhighSibling = findModelBySlug(entry.models, `${primary.slug}-xhigh`);

  return {
    builder: withPreferredEffort(entry.instanceId, primary, ["medium", "high"]),
    advisor: xhighSibling
      ? createModelSelection(entry.instanceId, xhighSibling.slug)
      : withPreferredEffort(entry.instanceId, primary, ["xhigh", "max", "high"]),
    reviewer: withPreferredEffort(entry.instanceId, primary, ["high", "xhigh", "medium"]),
  };
}

function formatRoleChoice(
  selection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel>,
): string {
  const model = findModelBySlug(models, selection.model);
  const name = model?.shortName ?? model?.name ?? selection.model;
  const effort = selection.options?.find((opt) => EFFORT_OPTION_DESCRIPTOR_IDS.includes(opt.id));
  return effort && typeof effort.value === "string" ? `${name} (${effort.value})` : name;
}

/**
 * Derives one-click role presets for each enabled
 * provider instance in the environment. Clicking a preset fills the local draft
 * fields so the user still reviews and hits Apply before switching agents.
 */
export function buildVibeRolePresets(
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<VibeRolePreset> {
  const candidates = instanceEntries
    .filter((entry) => entry.enabled && entry.models.length > 0)
    .toSorted((left, right) => {
      const rankDiff = presetOrderRank(left.driverKind) - presetOrderRank(right.driverKind);
      if (rankDiff !== 0) return rankDiff;
      if (left.isDefault !== right.isDefault) {
        return left.isDefault ? -1 : 1;
      }
      return left.displayName.localeCompare(right.displayName);
    });

  // Deduplicate default instances per driver (keep custom instances alongside them).
  const seenDefaultDrivers = new Set<string>();
  const presets: VibeRolePreset[] = [];

  for (const entry of candidates) {
    if (entry.isDefault) {
      if (seenDefaultDrivers.has(entry.driverKind)) continue;
      seenDefaultDrivers.add(entry.driverKind);
    }

    const picked =
      entry.driverKind === "antigravity"
        ? pickAntigravityModels(entry)
        : entry.driverKind === "claudeAgent"
          ? pickClaudeModels(entry)
          : entry.driverKind === "codex"
            ? pickCodexModels(entry)
            : pickGenericProviderModels(entry);

    if (!picked) continue;

    const codex = entry.driverKind === "codex";
    const reviewRoles = codex ? "Reviewer, Release & Deploy" : "Reviewer & Release";
    presets.push({
      id: entry.instanceId,
      label: presetLabelForEntry(entry),
      driverKind: entry.driverKind,
      instanceId: entry.instanceId,
      builder: picked.builder,
      advisor: picked.advisor,
      reviewer: picked.reviewer,
      release: picked.reviewer,
      ...(codex ? { deploy: picked.reviewer } : {}),
      description: `Builder: ${formatRoleChoice(picked.builder, entry.models)} · Advisor: ${formatRoleChoice(picked.advisor, entry.models)} · ${reviewRoles}: ${formatRoleChoice(picked.reviewer, entry.models)}`,
    });
  }

  return presets;
}
