import type {
  ProviderDriverKind,
  ProviderNewModelEntry,
  ProviderNewModelsAlert,
} from "@t3tools/contracts";

export function providerNewModelDismissalKey(
  providerDriver: ProviderDriverKind,
  modelSlug: string,
): string {
  return `${providerDriver}:${modelSlug.trim()}`;
}

export function filterUndismissedNewModels(
  alert: ProviderNewModelsAlert,
  dismissedKeys: ReadonlySet<string>,
): ReadonlyArray<ProviderNewModelEntry> {
  return alert.models.filter(
    (model) => !dismissedKeys.has(providerNewModelDismissalKey(alert.providerDriver, model.slug)),
  );
}

export function mergeUndismissedNewModels(
  existing: ReadonlyArray<ProviderNewModelEntry>,
  incoming: ReadonlyArray<ProviderNewModelEntry>,
  providerDriver: ProviderDriverKind,
  dismissedKeys: ReadonlySet<string>,
): ReadonlyArray<ProviderNewModelEntry> {
  const bySlug = new Map<string, ProviderNewModelEntry>();
  for (const model of existing) {
    if (!dismissedKeys.has(providerNewModelDismissalKey(providerDriver, model.slug))) {
      bySlug.set(model.slug, model);
    }
  }
  for (const model of incoming) {
    if (!dismissedKeys.has(providerNewModelDismissalKey(providerDriver, model.slug))) {
      bySlug.set(model.slug, model);
    }
  }
  return Array.from(bySlug.values());
}

export function formatProviderNewModelsToastTitle(
  providerName: string,
  models: ReadonlyArray<ProviderNewModelEntry>,
): string {
  return models.length === 1
    ? `New ${providerName} model available`
    : `${models.length} new ${providerName} models available`;
}

export function formatProviderNewModelsToastDescription(
  models: ReadonlyArray<ProviderNewModelEntry>,
): string {
  const labels = models.map((model) => model.name.trim() || model.slug.trim());
  if (labels.length === 0) {
    return "New models are now available in your model list.";
  }
  if (labels.length === 1) {
    return `${labels[0]} is now available in your model list.`;
  }
  if (labels.length === 2) {
    return `${labels[0]} and ${labels[1]} are now available in your model list.`;
  }
  if (labels.length === 3) {
    return `${labels[0]}, ${labels[1]}, and ${labels[2]} are now available in your model list.`;
  }
  const remaining = labels.length - 3;
  return `${labels[0]}, ${labels[1]}, ${labels[2]}, and ${remaining} more are now available in your model list.`;
}
