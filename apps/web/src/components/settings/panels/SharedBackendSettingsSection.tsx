import { useMemo, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { BoxesIcon, ChevronDownIcon, GaugeIcon, LayersIcon, UserRoundIcon } from "lucide-react";
import {
  providerCapacityRows,
  providerLimitPatch,
  providerLimits,
  sharedProviderRows,
  type SharedProviderRow,
} from "@t3tools/client-runtime/state/provider-capacity";
import { type ProviderInstanceId, type ServerSettingsPatch } from "@t3tools/contracts";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import { useThreadShellsWhen } from "../../../state/entities";
import { usePrimaryEnvironmentId } from "../../../state/environments";
import { primaryServerProvidersAtom } from "../../../state/server";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { RedactedInlineText } from "../RedactedSensitiveText";
import { SettingResetButton, SettingsRow } from "../settingsLayout";

const fieldIcons = { Account: UserRoundIcon, Model: BoxesIcon, Effort: GaugeIcon };

function ProviderSettings({
  row,
  saving,
  save,
  identity,
}: {
  row: SharedProviderRow;
  saving: boolean;
  save: (patch: ServerSettingsPatch | undefined) => void;
  identity: string | undefined;
}) {
  return (
    <section
      aria-label={row.title}
      id={`shared-provider-${row.driver}`}
      className="min-w-0 rounded-xl border border-border/80 bg-background/40 px-3 py-1.5"
    >
      <div className="flex min-h-9 items-center gap-2 border-b border-border/65 pb-1.5">
        <ProviderInstanceIcon
          driverKind={row.driver}
          displayName={row.title}
          iconClassName="size-4.5"
        />
        <h4 className="min-w-0 flex-1 truncate text-sm font-semibold tracking-tight">
          {row.title}
        </h4>
        {row.reset && (
          <SettingResetButton
            label={`${row.title} shared settings`}
            onClick={() => save(row.reset)}
          />
        )}
      </div>
      {row.fields.map((field) => {
        const Icon = fieldIcons[field.label];
        const name = `${row.title} shared ${field.label.toLowerCase()}`;
        const fixed =
          !field.items.length || (field.items.length === 1 && field.items[0]?.id === field.value);
        return (
          <div
            key={field.label}
            className="flex min-h-10 min-w-0 items-center justify-between gap-2 sm:min-h-9"
          >
            <span className="inline-flex shrink-0 items-center gap-2 text-[13px] text-muted-foreground">
              <Icon className="size-3.5" aria-hidden />
              {field.label}
            </span>
            {fixed ? (
              <span
                className="min-w-0 truncate pr-1 text-right text-[13px] font-medium"
                aria-label={name}
              >
                {field.label === "Account" && field.items.length === 1 && identity ? (
                  <RedactedInlineText text={identity} />
                ) : (
                  field.selected
                )}
              </span>
            ) : (
              <Select
                value={field.value ?? null}
                disabled={saving}
                onValueChange={(next) => {
                  if (next) save(field.patch(next));
                }}
              >
                <SelectTrigger
                  size="sm"
                  variant="ghost"
                  aria-label={name}
                  className="-mr-1 min-w-0 justify-end gap-1.5 px-1.5 text-[13px] font-medium text-foreground sm:text-[13px]"
                >
                  <SelectValue className="min-w-0 flex-initial text-right">
                    {field.selected}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup
                  align="end"
                  alignItemWithTrigger={false}
                  popupClassName="min-w-40 max-w-[min(22rem,85vw)]"
                >
                  {field.items.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            )}
          </div>
        );
      })}
    </section>
  );
}

export function GeneralChatModeRow() {
  const { chatMode, sharedBackend } = usePrimarySettings();
  const update = useUpdatePrimarySettings();
  const enabled = chatMode === "shared-backend";
  const environment = usePrimaryEnvironmentId();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const threads = useThreadShellsWhen(enabled && expanded);
  const limit = sharedBackend.maxActiveThreads;
  const rows = useMemo(
    () => (enabled ? sharedProviderRows(sharedBackend, providers) : []),
    [enabled, sharedBackend, providers],
  );

  const save = async (patch: ServerSettingsPatch | undefined) => {
    if (!patch || saving) return;
    setFailed(false);
    setSaving(true);
    try {
      setFailed((await update(patch)) === false);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const picker = (value: number | null, instanceId?: ProviderInstanceId) => (
    <Select
      disabled={saving}
      value={String(value ?? "default")}
      onValueChange={(next) => {
        if (next) void save(providerLimitPatch(next, instanceId));
      }}
    >
      <SelectTrigger
        size="sm"
        variant="ghost"
        aria-label={instanceId ? "Provider limit" : "Default provider limit"}
        className="shrink-0 gap-1.5 px-1.5 text-[13px] font-medium text-foreground sm:text-[13px]"
      >
        <SelectValue>{value ?? `Default (${limit})`}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false} popupClassName="min-w-28">
        {instanceId ? <SelectItem value="default">Default ({limit})</SelectItem> : null}
        {providerLimits.map((count) => (
          <SelectItem key={count} value={String(count)}>
            {count}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );

  return (
    <SettingsRow
      id="setting-general-chat-mode"
      title="Shared Backend"
      description="Use one account, model and effort for all chats on each provider."
      control={
        <Switch
          aria-label="Shared Backend"
          checked={enabled}
          disabled={saving}
          onCheckedChange={(checked) =>
            void save({ chatMode: checked ? "shared-backend" : "standard" })
          }
        />
      }
    >
      {failed && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          Couldn’t save. Check your connection and try again.
        </p>
      )}
      {enabled && (
        <div className="mt-3 space-y-2.5">
          <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-2.5">
            {rows.map((row) => {
              const provider = providers.find((p) => p.instanceId === row.selection?.instanceId);
              return (
                <ProviderSettings
                  key={row.driver}
                  row={row}
                  saving={saving}
                  save={save}
                  identity={provider?.auth.email ?? provider?.auth.label}
                />
              );
            })}
          </div>
          {!rows.length && (
            <p className="text-[13px] text-muted-foreground">
              Connect a provider in Settings to choose its shared model.
            </p>
          )}
          <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
            <summary className="group flex min-h-9 cursor-pointer list-none items-center gap-2 text-[13px] font-medium [&::-webkit-details-marker]:hidden">
              <LayersIcon aria-hidden className="size-4 text-muted-foreground" />
              <span className="flex-1">Turn limits</span>
              <span className="text-xs font-normal text-muted-foreground">
                {limit} per account{Object.keys(sharedBackend.instances).length ? " · Custom" : ""}
              </span>
              <ChevronDownIcon
                aria-hidden
                className="size-3.5 text-muted-foreground group-open:rotate-180"
              />
            </summary>
            {expanded && (
              <div className="space-y-1 pb-1 text-[13px]">
                <p className="mb-2 text-xs text-muted-foreground">
                  When all slots are busy, chats wait their turn in order.
                </p>
                <div className="flex items-center justify-between">
                  Default limit{picker(limit)}
                </div>
                {providerCapacityRows(environment, sharedBackend, providers, threads).map((row) => (
                  <div
                    key={row.instanceId}
                    className="flex min-w-0 items-center justify-between gap-2"
                  >
                    <span className="min-w-0 truncate">
                      <RedactedInlineText text={row.label} />
                      <span className="ml-2 text-xs text-muted-foreground">
                        {row.active} active
                      </span>
                    </span>
                    {picker(row.override, row.instanceId)}
                  </div>
                ))}
              </div>
            )}
          </details>
        </div>
      )}
    </SettingsRow>
  );
}
