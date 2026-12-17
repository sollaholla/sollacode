import {
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type EnvironmentId,
  type ModelSelection,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  type SharedBackendSettings,
} from "@t3tools/contracts";
import { sharedProviderSelection } from "@t3tools/shared/serverSettings";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { selectModelWithHighEffort } from "./modelSelection.ts";
import {
  assignEffort,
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

interface SelectionField {
  label: string;
  value: string;
  items: ReadonlyArray<{ id: string; label: string }>;
  select: (value: string) => ModelSelection | null | undefined;
}

/** Web and mobile use the same account groups and the selected model's actual options. */
export function sharedProviderRows(
  settings: SharedBackendSettings,
  providers: readonly ServerProvider[],
) {
  const groups = new Map<ProviderDriverKind, ServerProvider[]>();
  for (const provider of providers) {
    if (!provider.enabled || !provider.models.length) continue;
    const group = groups.get(provider.driver) ?? [];
    group.push(provider);
    groups.set(provider.driver, group);
  }
  // A removed or disabled account must still be resettable.
  for (const driver of Object.keys(settings.providerSelections ?? {})) {
    const key = ProviderDriverKind.make(driver);
    if (!groups.has(key)) groups.set(key, []);
  }
  return [...groups].map(([driver, accounts]) => {
    const saved = settings.providerSelections?.[driver];
    const account = accounts.find((entry) => entry.instanceId === saved?.instanceId);
    const fields: SelectionField[] = [
      {
        label: "Account",
        value: saved?.instanceId ?? ":chat",
        items: [
          { id: ":chat", label: "Use chat settings" },
          ...accounts.map((entry) => ({
            id: entry.instanceId,
            label: redactSensitiveTextInline(formatAssignmentAccountName(entry, accounts)),
          })),
        ],
        select: (value) => {
          if (value === ":chat") return null;
          const target = accounts.find((entry) => entry.instanceId === value);
          if (!target) return undefined;
          if (saved) return assignProvider(saved, target);
          const model = target.models.find((entry) => entry.isDefault) ?? target.models[0];
          return (
            model &&
            selectModelWithHighEffort(
              null,
              { instanceId: target.instanceId, model: model.slug },
              model.capabilities,
            )
          );
        },
      },
    ];
    if (saved && account) {
      fields.push({
        label: "Model",
        value: saved.model,
        items: account.models.map((model) => ({
          id: model.slug,
          label: redactSensitiveTextInline(model.name),
        })),
        select: (value) => {
          const model = account.models.find((entry) => entry.slug === value);
          return (
            model &&
            selectModelWithHighEffort(
              saved,
              { instanceId: account.instanceId, model: model.slug },
              model.capabilities,
            )
          );
        },
      });
      const effort = selectedEffort(saved, account);
      if (effort)
        fields.push({
          label: "Effort",
          value: effort.option.id,
          items: effort.options.map(({ id, label }) => ({
            id,
            label: redactSensitiveTextInline(label),
          })),
          select: (value) => assignEffort(saved, account, value),
        });
    }
    return {
      driver,
      title: formatAssignmentProviderName(driver),
      fields: fields.map(({ label, value, items, select }) => ({
        label,
        value,
        items,
        selected: items.find((item) => item.id === value)?.label ?? "Unavailable",
        patch: (id: string): ServerSettingsPatch | undefined => {
          const selection = select(id);
          if (selection === undefined || selection === saved) return undefined;
          return { sharedBackend: { providerSelections: { [driver]: selection } } };
        },
      })),
    };
  });
}

/** Display the next turn's route without writing it into a chat draft. */
export function sharedProviderDisplay(
  settings: Pick<ServerSettings, "chatMode" | "sharedBackend" | "providerInstances">,
  providers: readonly ServerProvider[],
  instanceId: ProviderInstanceId,
) {
  if (settings.chatMode !== "shared-backend") return undefined;
  const selection = sharedProviderSelection(settings, instanceId);
  if (!selection) return { label: "Shared", selection };
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const model = provider?.models.find((entry) => entry.slug === selection.model);
  const effort = selectedEffort(selection, provider);
  const accounts = providers.filter(
    (entry) => entry.enabled && entry.driver === provider?.driver && entry.models.length,
  );
  const label = [
    "Shared",
    model?.name ?? selection.model,
    effort?.option.label,
    provider && accounts.includes(provider)
      ? accounts.length > 1
        ? formatAssignmentAccountName(provider, accounts)
        : undefined
      : "Unavailable",
  ]
    .filter(Boolean)
    .join(" · ");
  return { selection, label: redactSensitiveTextInline(label) };
}

export type SharedProviderDisplay = ReturnType<typeof sharedProviderDisplay>;

export function sharedModelLabel(display: SharedProviderDisplay, chatModel: string) {
  if (!display) return chatModel;
  return display.selection ? display.label : `${display.label} · ${chatModel}`;
}
