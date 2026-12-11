import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

export type ProviderAccountActionIntent = "choose" | "sign-in" | "reauthenticate";
export type RequestProviderAccountAction = (
  instanceId: ProviderInstanceId,
  intent?: ProviderAccountActionIntent,
) => void;

export type ProviderAccountActionSurface = "claude" | "api-keys" | "confirmation" | "sign-in";

export function providerAccountActionSurface(
  provider: Pick<ServerProvider, "driver"> | undefined,
  intent: ProviderAccountActionIntent,
): ProviderAccountActionSurface {
  if (provider?.driver === "deepcode") return "api-keys";
  if (intent === "sign-in") return "sign-in";
  if (intent === "choose" && provider?.driver === "claudeAgent") return "claude";
  return "confirmation";
}
