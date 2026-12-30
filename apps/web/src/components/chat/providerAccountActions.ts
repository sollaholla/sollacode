import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

export type ProviderAccountActionIntent = "choose" | "sign-in" | "reauthenticate";
export type RequestProviderAccountAction = (
  instanceId: ProviderInstanceId,
  intent?: ProviderAccountActionIntent,
) => void;

export type ProviderAccountActionSurface = "claude" | "api-keys" | "confirmation" | "sign-in";

export function providerNeedsAccountRepair(
  provider: Pick<ServerProvider, "driver" | "auth" | "modelAccess"> | undefined,
): boolean {
  // Older Muse hosts reported an unreadable credential as unknown and signed out.
  return (
    provider?.auth.recovery === "repair-required" ||
    (provider?.driver === "muse" &&
      provider.auth.status === "unknown" &&
      provider.modelAccess?.state === "signed-out")
  );
}

/** The plan the signed-in account reports ("Claude Max"), never its email. */
export function providerAccountPlan(provider: Pick<ServerProvider, "auth">): string | null {
  if (provider.auth.status !== "authenticated") return null;
  const label = provider.auth.label?.trim();
  const email = provider.auth.email?.trim();
  if (!label || (email && label.toLowerCase() === email.toLowerCase())) return null;
  return label;
}

export function providerCanSwitchAccount(
  provider: Pick<ServerProvider, "driver" | "supportsAccountSwitch"> | undefined,
): boolean {
  return (
    provider !== undefined &&
    (provider.driver === "deepcode" || provider.supportsAccountSwitch === true)
  );
}

export function providerAccountActionSurface(
  provider: Pick<ServerProvider, "driver" | "auth" | "modelAccess"> | undefined,
  intent: ProviderAccountActionIntent,
): ProviderAccountActionSurface {
  if (provider?.driver === "deepcode") return "api-keys";
  if (intent === "choose" && provider?.driver === "claudeAgent") return "claude";
  if (providerNeedsAccountRepair(provider)) return "confirmation";
  if (intent === "sign-in") return "sign-in";
  if (intent === "choose" && provider?.auth.status === "unauthenticated") return "sign-in";
  return "confirmation";
}
