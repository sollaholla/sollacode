import type { ModelSelection, ServerProvider, UnifiedSettings } from "@t3tools/contracts";
import { assignableProvider } from "@t3tools/shared/providerDriver";
import { sharedProviderSelection } from "@t3tools/shared/serverSettings";

// Retry keeps a working assignment. Only a provider explicitly remembered for
// this project can replace a broken one. Never pick the first available account.
export function autoIntakeRoute(
  settings: UnifiedSettings,
  providers: readonly ServerProvider[],
  requested: ModelSelection | null,
  replacement?: ModelSelection | null,
): ModelSelection | undefined {
  for (const candidate of [requested, replacement]) {
    if (!candidate) continue;
    const selected =
      settings.chatMode === "shared-backend"
        ? sharedProviderSelection(settings, candidate.instanceId, providers)
        : candidate;
    if (
      selected &&
      providers.some((p) => p.instanceId === selected.instanceId && assignableProvider(p))
    ) {
      return selected;
    }
  }
  return undefined;
}

export const unavailableIntakeMessage =
  "Choose an available Auto-route provider before continuing. Your request and attachments are preserved.";
