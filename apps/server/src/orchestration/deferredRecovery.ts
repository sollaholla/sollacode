import type { ProviderDriverKind } from "@t3tools/contracts";

import {
  classifyProviderDeferredRecovery,
  type ProviderDeferredRecoveryKind,
} from "../provider/providerCapabilities.ts";

export type DeferredRecoveryKind = ProviderDeferredRecoveryKind;

/**
 * Failures a fresh attempt repairs on its own, so surfacing them would only
 * flash a pause the system immediately contradicts. Policy lives at the
 * provider boundary (`providerCapabilities.ts`).
 */
export function classifyDeferredRecoveryFailure(input: {
  readonly driver: ProviderDriverKind;
  readonly message: string;
}): DeferredRecoveryKind | null {
  return classifyProviderDeferredRecovery(input);
}
