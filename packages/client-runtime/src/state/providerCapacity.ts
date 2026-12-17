import {
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type EnvironmentId,
  type ModelSelection,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderSharedTurnState,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  type SharedBackendSettings,
} from "@t3tools/contracts";
import {
  defaultSharedProviderSelection,
  sharedProviderSelection,
} from "@t3tools/shared/serverSettings";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { providerDriverPreferenceRank, selectModelWithHighEffort } from "./modelSelection.ts";
import {
  assignEffort,
  assignableProvider,
  assignProvider,
  effortForSelection,
  formatAssignmentAccountName,
  formatAssignmentProviderName,
} from "./threadProviderAssignments.ts";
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

function selectedEffort(selection: ModelSelection, provider: ServerProvider | undefined) {
  const descriptor = effortForSelection(selection, provider);
  if (!descriptor?.options.length) return undefined;
  const value =
    selection.options?.find((item) => item.id === descriptor.id)?.value ?? descriptor.currentValue;
  const option =
    descriptor.options.find((item) => item.id === value) ??
    descriptor.options.find((item) => item.isDefault) ??
    descriptor.options[0];
  return option ? { option, options: descriptor.options } : undefined;
}

interface Choice {
  readonly id: string;
  readonly label: string;
}

function providerRow(
  driver: ProviderDriverKind,
  providers: readonly ServerProvider[],
  saved: ModelSelection | undefined,
) {
  const accounts = providers.filter(
    (provider) => provider.driver === driver && assignableProvider(provider),
  );
  const selection = saved ?? defaultSharedProviderSelection(driver, accounts);
  const account = accounts.find((entry) => entry.instanceId === selection?.instanceId);
  const model = account?.models.find((entry) => entry.slug === selection?.model);
  const effort = selection && selectedEffort(selection, account);
  const title = formatAssignmentProviderName(driver);
  const patch = (choice: ModelSelection | null): ServerSettingsPatch => ({
    sharedBackend: { providerSelections: { [driver]: choice } },
  });

  function field(
    label: "Account" | "Model" | "Effort",
    value: string | undefined,
    items: readonly Choice[],
    select: (id: string) => ModelSelection | undefined,
    fallback = "Unavailable",
  ) {
    const selected = items.find((item) => item.id === value)?.label ?? fallback;
    return {
      label,
      value,
      items,
      selected,
      patch: (id: string) => {
        if (id === value || !items.some((item) => item.id === id)) return undefined;
        const next = select(id);
        return next && next !== selection ? patch(next) : undefined;
      },
    };
  }

  const accountField = field(
    "Account",
    selection?.instanceId,
    accounts.map((entry) => ({
      id: entry.instanceId,
      label: redactSensitiveTextInline(formatAssignmentAccountName(entry, accounts)),
    })),
    (id) => {
      const target = accounts.find((entry) => entry.instanceId === id);
      if (!target) return undefined;
      return selection
        ? assignProvider(selection, target)
        : defaultSharedProviderSelection(driver, [target]);
    },
  );
  const modelField = field(
    "Model",
    selection?.model,
    (account?.models ?? []).map((entry) => ({
      id: entry.slug,
      label: redactSensitiveTextInline(entry.name),
    })),
    (id) => {
      const next = account?.models.find((entry) => entry.slug === id);
      if (!next || !account) return undefined;
      return selectModelWithHighEffort(
        selection,
        { instanceId: account.instanceId, model: next.slug },
        next.capabilities,
      );
    },
  );
  const effortField = field(
    "Effort",
    effort?.option.id,
    (effort?.options ?? []).map(({ id, label }) => ({
      id,
      label: redactSensitiveTextInline(label),
    })),
    (id) => selection && assignEffort(selection, account, id),
    model ? "Not supported" : "Unavailable",
  );

  return {
    driver,
    title,
    selection,
    fields: [accountField, modelField, effortField],

    reset: saved ? patch(null) : undefined,
  };
}

export type SharedProviderRow = ReturnType<typeof providerRow>;

/** The settings editor and the composer use identical choices, including before the first edit. */
export function sharedProviderRows(
  settings: SharedBackendSettings,
  providers: readonly ServerProvider[],
) {
  const drivers = new Set(providers.filter(assignableProvider).map((entry) => entry.driver));
  for (const driver of Object.keys(settings.providerSelections ?? {})) {
    drivers.add(ProviderDriverKind.make(driver));
  }
  return [...drivers]
    .sort((a, b) => providerDriverPreferenceRank(a) - providerDriverPreferenceRank(b))
    .map((driver) => providerRow(driver, providers, settings.providerSelections?.[driver]));
}

export function sharedProviderDisplay(
  settings: Pick<ServerSettings, "chatMode" | "sharedBackend" | "providerInstances">,
  providers: readonly ServerProvider[],
  instanceId: ProviderInstanceId,
  turnState?: ProviderSharedTurnState | "unconfirmed",
) {
  if (settings.chatMode !== "shared-backend") return undefined;
  const selection = sharedProviderSelection(settings, instanceId, providers);
  if (!selection) return undefined;
  const target = providers.find((entry) => entry.instanceId === selection.instanceId);
  const driver =
    target?.driver ??
    settings.providerInstances[selection.instanceId]?.driver ??
    ProviderDriverKind.make(selection.instanceId);
  const accounts = providers.filter(
    (entry) => entry.driver === driver && assignableProvider(entry),
  );
  const alternatives = [];
  const seen = new Set([driver]);
  for (const provider of providers) {
    if (seen.has(provider.driver) || !assignableProvider(provider)) continue;
    seen.add(provider.driver);
    const choice = sharedProviderSelection(settings, provider.instanceId, providers);
    if (
      !choice ||
      !providers.some(
        (entry) => entry.instanceId === choice.instanceId && assignableProvider(entry),
      )
    )
      continue;
    alternatives.push({
      driver: provider.driver,
      title: formatAssignmentProviderName(provider.driver),
      selection: choice,
    });
  }
  return {
    driver,
    title: formatAssignmentProviderName(driver),
    ...(turnState ? { turnState } : {}),
    selection,
    account:
      target && accounts.includes(target)
        ? redactSensitiveTextInline(formatAssignmentAccountName(target, accounts))
        : "Unavailable",
    model: redactSensitiveTextInline(
      target?.models.find((m) => m.slug === selection.model)?.name ?? selection.model,
    ),
    alternatives,
  };
}

export type SharedProviderDisplay = ReturnType<typeof sharedProviderDisplay>;
