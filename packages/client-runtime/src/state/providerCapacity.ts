import {
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettingsPatch,
  type SharedBackendSettings,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "./models.ts";

export const providerLimits = Array.from(
  { length: MAX_SHARED_BACKEND_CONCURRENCY - MIN_SHARED_BACKEND_CONCURRENCY + 1 },
  (_, index) => index + MIN_SHARED_BACKEND_CONCURRENCY,
);

/** Count only sessions visible to this client on the selected environment. */
export function providerCapacityRows(
  environmentId: EnvironmentId | null,
  settings: SharedBackendSettings,
  providers: readonly Pick<ServerProvider, "enabled" | "instanceId" | "displayName">[],
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "session">[],
) {
  const counts = new Map<ProviderInstanceId, number>();
  for (const { environmentId: owner, session } of threads) {
    if (
      owner !== environmentId ||
      session?.status !== "running" ||
      !session.activeTurnId ||
      !session.providerInstanceId
    )
      continue;
    const id = session.providerInstanceId;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return providers
    .filter((provider) => provider.enabled)
    .map(({ instanceId, displayName }) => ({
      instanceId,
      label: displayName?.trim() || String(instanceId),
      active: counts.get(instanceId) ?? 0,
      override: settings.instances[instanceId]?.maxActiveThreads ?? null,
    }));
}

export function providerLimitPatch(
  value: string,
  instanceId?: ProviderInstanceId,
): ServerSettingsPatch | undefined {
  if (value === "default" && instanceId) {
    return { sharedBackend: { instances: { [instanceId]: null } } };
  }
  const maxActiveThreads = Number(value);
  if (String(maxActiveThreads) !== value || !providerLimits.includes(maxActiveThreads))
    return undefined;
  return {
    sharedBackend: instanceId
      ? { instances: { [instanceId]: { maxActiveThreads } } }
      : { maxActiveThreads },
  };
}
