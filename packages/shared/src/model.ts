import {
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  PROVIDER_DISPLAY_NAMES,
  type ModelCapabilities,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";

const DEFAULT_PROVIDER_DRIVER_KIND = ProviderDriverKind.make("codex");

/**
 * A provider as people name it in notices: the instance's configured name,
 * else the driver's product name ("Claude", not the `claudeAgent` id).
 */
export function providerDisplayLabel(
  displayName: string | null | undefined,
  driverKind: ProviderDriverKind,
): string {
  return displayName?.trim() || PROVIDER_DISPLAY_NAMES[driverKind] || String(driverKind);
}

export interface SelectableModelOption {
  slug: string;
  name: string;
}

/**
 * AGY meters Gemini separately from Claude and GPT. The native `/usage` rows
 * and the selected model slug both map onto these two family keys.
 */
export function antigravityUsageModelFamily(model: string | null | undefined): string | null {
  if (!model) return null;
  const normalized = model.toLowerCase();
  if (normalized.includes("gemini")) return "gemini";
  if (
    normalized.includes("claude") ||
    normalized.includes("gpt") ||
    normalized.includes("openai")
  ) {
    return "claude-gpt";
  }
  return null;
}

/** AGY exposes effort variants as native slugs; clients present the family once. */
export function splitAntigravityModel(model: string): { model: string; effort?: string } {
  const match = /^(.*)-(low|medium|high)$/.exec(model);
  return match ? { model: match[1]!, effort: match[2]! } : { model };
}

export function groupAntigravityModels(
  models: ReadonlyArray<{ slug: string; label: string }>,
): ServerProviderModel[] {
  const groups = new Map<string, Array<{ slug: string; label: string }>>();
  for (const entry of models) {
    const family = splitAntigravityModel(entry.slug).model;
    const group = groups.get(family) ?? [];
    group.push(entry);
    groups.set(family, group);
  }
  return [...groups].map(([slug, variants], index) => {
    const efforts = ["low", "medium", "high"].filter((effort) =>
      variants.some((variant) => splitAntigravityModel(variant.slug).effort === effort),
    );
    const defaultEffort = efforts.includes("high") ? "high" : efforts.at(-1);
    return {
      slug,
      name: efforts.length
        ? variants[0]!.label.replace(/\s*\((?:Low|Medium|High)\)$/, "")
        : variants[0]!.label,
      isCustom: false,
      isDefault: index === 0,
      capabilities: defaultEffort
        ? {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select" as const,
                currentValue: defaultEffort,
                options: efforts.map((id) => ({
                  id,
                  label: id[0]!.toUpperCase() + id.slice(1),
                  isDefault: id === defaultEffort,
                })),
              },
            ],
          }
        : null,
    };
  });
}

/** Preserve the effort of old saved variant slugs without rewriting durable history. */
export function antigravityCapabilitiesForSelection(
  capabilities: ModelCapabilities | null | undefined,
  model: string | null | undefined,
): ModelCapabilities | null | undefined {
  const effort = model ? splitAntigravityModel(model).effort : undefined;
  if (!effort || !capabilities) return capabilities;
  return {
    ...capabilities,
    optionDescriptors: capabilities.optionDescriptors?.map((descriptor) =>
      descriptor.id === "effort" &&
      descriptor.type === "select" &&
      descriptor.options.some((option) => option.id === effort)
        ? { ...descriptor, currentValue: effort }
        : descriptor,
    ),
  };
}

/**
 * Option descriptor ids that carry a model's reasoning effort. Drivers name it
 * differently (Codex `reasoningEffort`, Claude `effort`, OpenCode `variant`).
 */
export const EFFORT_OPTION_DESCRIPTOR_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
];

/** The model's reasoning-effort select descriptor, when it has one. */
export function findEffortOptionDescriptor(
  capabilities: ModelCapabilities | null | undefined,
): Extract<ProviderOptionDescriptor, { type: "select" }> | undefined {
  return capabilities?.optionDescriptors?.find(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select" && EFFORT_OPTION_DESCRIPTOR_IDS.includes(descriptor.id),
  );
}

export function createModelCapabilities(input: {
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}): ModelCapabilities {
  return {
    optionDescriptors: input.optionDescriptors.map(cloneDescriptor),
  };
}

function getRawSelectionValueById(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  const selection = selections?.find((candidate) => candidate.id === id);
  return selection?.value;
}

export function getProviderOptionSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  return getRawSelectionValueById(selections, id);
}

export function getProviderOptionStringSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "string" ? value : undefined;
}

export function getProviderOptionBooleanSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): boolean | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "boolean" ? value : undefined;
}

export function getModelSelectionStringOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): string | undefined {
  return getProviderOptionStringSelectionValue(modelSelection?.options, id);
}

export function getModelSelectionBooleanOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): boolean | undefined {
  return getProviderOptionBooleanSelectionValue(modelSelection?.options, id);
}

function resolveDescriptorChoiceValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  raw: string | null | undefined,
): string | undefined {
  const trimmed = trimOrNull(raw);
  if (!trimmed) {
    return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.length === 0) {
    return trimmed;
  }
  if (
    descriptor.promptInjectedValues?.includes(trimmed) &&
    descriptor.options.some((option) => option.id === trimmed)
  ) {
    return descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.some((option) => option.id === trimmed)) {
    return trimmed;
  }
  return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
}

function cloneDescriptor(descriptor: ProviderOptionDescriptor): ProviderOptionDescriptor {
  return descriptor.type === "select"
    ? {
        ...descriptor,
        options: [...descriptor.options],
        ...(descriptor.promptInjectedValues
          ? { promptInjectedValues: [...descriptor.promptInjectedValues] }
          : {}),
      }
    : { ...descriptor };
}

function cloneSelection(selection: ProviderOptionSelection): ProviderOptionSelection {
  return { ...selection };
}

function withDescriptorCurrentValue(
  descriptor: ProviderOptionDescriptor,
  rawCurrentValue: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (descriptor.type === "boolean") {
    if (typeof rawCurrentValue === "boolean") {
      return {
        ...descriptor,
        currentValue: rawCurrentValue,
      };
    }
    return descriptor;
  }
  const currentValue =
    typeof rawCurrentValue === "string"
      ? resolveDescriptorChoiceValue(descriptor, rawCurrentValue)
      : resolveDescriptorChoiceValue(descriptor, descriptor.currentValue);
  if (!currentValue) {
    const { currentValue: _unusedCurrentValue, ...rest } = descriptor;
    return rest;
  }
  return {
    ...descriptor,
    currentValue,
  };
}

export function getProviderOptionDescriptors(input: {
  caps: ModelCapabilities;
  selections?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const { caps, selections } = input;
  const baseDescriptors = (caps.optionDescriptors ?? []).map(cloneDescriptor);

  return baseDescriptors.map((descriptor) =>
    withDescriptorCurrentValue(
      descriptor,
      getRawSelectionValueById(selections, descriptor.id) ?? descriptor.currentValue,
    ),
  );
}

export function getProviderOptionCurrentValue(
  descriptor: ProviderOptionDescriptor | null | undefined,
): string | boolean | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return descriptor.currentValue;
  }
  if (descriptor.currentValue) {
    return descriptor.currentValue;
  }
  return descriptor.options.find((option) => option.isDefault)?.id;
}

export function getProviderOptionCurrentLabel(
  descriptor: ProviderOptionDescriptor | null | undefined,
): string | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return typeof descriptor.currentValue === "boolean"
      ? descriptor.currentValue
        ? "On"
        : "Off"
      : undefined;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor);
  if (typeof currentValue !== "string") {
    return undefined;
  }
  return descriptor.options.find((option) => option.id === currentValue)?.label;
}

export function buildProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!descriptors || descriptors.length === 0) {
    return undefined;
  }

  const nextSelections: Array<ProviderOptionSelection> = [];

  for (const descriptor of descriptors) {
    const value = getProviderOptionCurrentValue(descriptor);
    if (typeof value === "string" || typeof value === "boolean") {
      nextSelections.push({ id: descriptor.id, value });
    }
  }

  return nextSelections.length > 0 ? nextSelections : undefined;
}

export function isClaudeUltrathinkPrompt(text: string | null | undefined): boolean {
  return typeof text === "string" && /\bultrathink\b/i.test(text);
}

export function normalizeModelSlug(
  model: string | null | undefined,
  provider: ProviderDriverKind = DEFAULT_PROVIDER_DRIVER_KIND,
): string | null {
  const trimmed = normalizeCustomModelSlug(model);
  if (!trimmed) {
    return null;
  }

  if (provider === "antigravity") return splitAntigravityModel(trimmed).model;

  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[provider] ?? {};
  const aliased = Object.prototype.hasOwnProperty.call(aliases, trimmed)
    ? aliases[trimmed]
    : undefined;
  return typeof aliased === "string" ? aliased : trimmed;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== "string") {
    return null;
  }

  return model.trim() || null;
}

export function resolveSelectableModel(
  provider: ProviderDriverKind,
  value: string | null | undefined,
  options: ReadonlyArray<SelectableModelOption>,
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const direct = options.find((option) => option.slug === trimmed);
  if (direct) {
    return direct.slug;
  }

  const byName = options.find((option) => option.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.slug;
  }

  const normalized = normalizeModelSlug(trimmed, provider);
  if (!normalized) {
    return null;
  }

  const resolved = options.find((option) => option.slug === normalized);
  return resolved ? resolved.slug : null;
}

/** Trim a string, returning null for empty/missing values. */
export function trimOrNull<T extends string>(value: T | null | undefined): T | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim() as T;
  return trimmed || null;
}

function cloneSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Array<ProviderOptionSelection> {
  return selections.map(cloneSelection);
}

export function createModelSelection(
  instanceId: ProviderInstanceId,
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection> | null,
): ModelSelection {
  const selections = options ? cloneSelections(options) : [];
  const base: ModelSelection = {
    instanceId,
    model,
  };
  return selections.length > 0 ? { ...base, options: selections } : base;
}

/**
 * Returns the effort value if it is a prompt-injected value according to
 * any select descriptor in the given capabilities, or null otherwise.
 *
 * Unlike a single `find`, this checks every descriptor so that the
 * correct descriptor's `promptInjectedValues` list is consulted even when
 * multiple select descriptors exist.
 */
export function resolvePromptInjectedEffort(
  caps: ModelCapabilities,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = trimOrNull(rawEffort);
  if (!trimmed) return null;
  const descriptors = getProviderOptionDescriptors({ caps });
  for (const descriptor of descriptors) {
    if (descriptor.type === "select" && descriptor.promptInjectedValues?.includes(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return trimmed;
  }
  if (effort !== "ultrathink") {
    return trimmed;
  }
  if (trimmed.startsWith("Ultrathink:")) {
    return trimmed;
  }
  return `Ultrathink:\n${trimmed}`;
}

/** Apply the selection default only when the user chooses a different model or instance. */
export function selectModelWithHighEffort(
  previous: ModelSelection | null | undefined,
  next: ModelSelection,
  capabilities: ModelCapabilities | null | undefined,
): ModelSelection {
  if (previous?.instanceId === next.instanceId && previous.model === next.model) {
    return previous;
  }
  if (!capabilities) return next;

  const descriptors = getProviderOptionDescriptors({
    caps: capabilities,
    selections: next.options,
  }).map((descriptor) =>
    descriptor.type === "select" &&
    EFFORT_OPTION_DESCRIPTOR_IDS.includes(descriptor.id) &&
    descriptor.options.some((option) => option.id === "high")
      ? { ...descriptor, currentValue: "high" }
      : descriptor,
  );
  const options = buildProviderOptionSelectionsFromDescriptors(descriptors);
  return {
    instanceId: next.instanceId,
    model: next.model,
    ...(options ? { options } : {}),
  };
}
