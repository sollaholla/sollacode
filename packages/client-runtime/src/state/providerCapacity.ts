import {
  type ModelSelection,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderSharedTurnState,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  type SharedBackendSettings,
} from "@t3tools/contracts";
import { getProviderOptionBooleanSelectionValue } from "@t3tools/shared/model";
import {
  defaultSharedProviderSelection,
  sharedProviderSelection,
} from "@t3tools/shared/serverSettings";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { providerDriverPreferenceRank, selectModelWithHighEffort } from "./modelSelection.ts";
import {
  assignEffort,
  assignFastMode,
  assignableProvider,
  assignProvider,
  effortForSelection,
  fastModeForSelection,
  fastModeOptionSupported,
  formatAssignmentAccountName,
  formatAssignmentProviderName,
} from "./threadProviderAssignments.ts";

const FAST_MODE_SHARED_DRIVERS = new Set<string>(["codex", "claudeAgent"]);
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
      const preservedFastMode =
        FAST_MODE_SHARED_DRIVERS.has(driver) &&
        fastModeOptionSupported(next.capabilities) &&
        selection?.options
          ? selection.options.find(
              (option) => option.id === "fastMode" && typeof option.value === "boolean",
            )
          : undefined;
      return selectModelWithHighEffort(
        selection,
        {
          instanceId: account.instanceId,
          model: next.slug,
          ...(preservedFastMode ? { options: [preservedFastMode] } : {}),
        },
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
  const fastModeDescriptor =
    FAST_MODE_SHARED_DRIVERS.has(driver) && selection
      ? fastModeForSelection(selection, account)
      : undefined;
  const fastMode =
    fastModeDescriptor && selection
      ? (() => {
          const enabled =
            getProviderOptionBooleanSelectionValue(selection.options, fastModeDescriptor.id) ??
            fastModeDescriptor.currentValue ??
            false;
          return {
            label: "Fast Mode" as const,
            enabled,
            patch: (next: boolean) => {
              if (next === enabled) return undefined;
              const updated = assignFastMode(selection, account, next);
              return updated !== selection ? patch(updated) : undefined;
            },
          };
        })()
      : undefined;

  return {
    driver,
    title,
    selection,
    fields: [accountField, modelField, effortField],
    ...(fastMode ? { fastMode } : {}),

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

/** Eligible shared routes, even when the current assignment no longer resolves. */
export function sharedProviderChoices(
  settings: Pick<ServerSettings, "chatMode" | "sharedBackend" | "providerInstances">,
  providers: readonly ServerProvider[],
  exclude?: ProviderDriverKind,
) {
  const alternatives = [];
  const seen = new Set<ProviderDriverKind>(exclude ? [exclude] : []);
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
  return alternatives;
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
  const available = Boolean(target && accounts.includes(target));
  const alternatives = sharedProviderChoices(settings, providers, driver);
  return {
    driver,
    title: formatAssignmentProviderName(driver),
    ...(turnState ? { turnState } : {}),
    selection,
    available,
    account: available
      ? redactSensitiveTextInline(formatAssignmentAccountName(target!, accounts))
      : "Unavailable",
    model: redactSensitiveTextInline(
      target?.models.find((m) => m.slug === selection.model)?.name ?? selection.model,
    ),
    alternatives,
  };
}

export type SharedProviderDisplay = ReturnType<typeof sharedProviderDisplay>;
