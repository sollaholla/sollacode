import { useMemo, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { BoxesIcon, GaugeIcon, UserRoundIcon, UsersIcon, ZapIcon } from "lucide-react";
import {
  sharedProviderRows,
  type SharedProviderRow,
} from "@t3tools/client-runtime/state/provider-capacity";
import { DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS, type ServerSettingsPatch } from "@t3tools/contracts";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import { primaryServerProvidersAtom } from "../../../state/server";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { RedactedInlineText } from "../RedactedSensitiveText";
import { SettingResetButton, SettingsRow } from "../settingsLayout";

const fieldIcons = { Account: UserRoundIcon, Model: BoxesIcon, Effort: GaugeIcon };
const SHARED_SUBAGENT_LIMIT_PRESETS = [0, 2, 3, 4, 6, 8, 12, 16, 32] as const;

function formatSubagentLimitLabel(limit: number): string {
  if (limit <= 0) return "Off (no subagents)";
  if (limit === 1) return "1 total agent (0 subagents)";
  const subagents = limit - 1;
  return `${limit} total (${subagents} ${subagents === 1 ? "subagent" : "subagents"} + self)`;
}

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
      {row.fastMode && (
        <div className="flex min-h-10 min-w-0 items-center justify-between gap-2 sm:min-h-9">
          <span className="inline-flex shrink-0 items-center gap-2 text-[13px] text-muted-foreground">
            <ZapIcon className="size-3.5" aria-hidden />
            {row.fastMode.label}
          </span>
          <Switch
            aria-label={`${row.title} shared fast mode`}
            checked={row.fastMode.enabled}
            disabled={saving}
            onCheckedChange={(checked) => void save(row.fastMode?.patch(checked))}
          />
        </div>
      )}
    </section>
  );
}

export function GeneralChatModeRow() {
  const { chatMode, sharedBackend } = usePrimarySettings();
  const update = useUpdatePrimarySettings();
  const enabled = chatMode === "shared-backend";
  const providers = useAtomValue(primaryServerProvidersAtom);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const rows = useMemo(
    () => (enabled ? sharedProviderRows(sharedBackend, providers) : []),
    [enabled, sharedBackend, providers],
  );

  const maxSubagents = sharedBackend.maxSubagents ?? DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS;
  const subagentLimitOptions = useMemo(() => {
    const values = new Set<number>(SHARED_SUBAGENT_LIMIT_PRESETS);
    values.add(maxSubagents);
    return Array.from(values).sort((a, b) => a - b);
  }, [maxSubagents]);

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

  return (
    <SettingsRow
      id="setting-general-chat-mode"
      title="Shared Backend"
      description="All chats on a provider share one conversation and its context. The agent has full access to files your user account can reach."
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
          <div className="rounded-xl border border-border/80 bg-background/40 px-3 py-2">
            <div className="flex min-h-9 min-w-0 items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="inline-flex items-center gap-2 text-[13px] font-medium text-foreground">
                  <UsersIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  Subagent limit
                </span>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Max total active agents in shared mode, including the main agent. Set to Off to
                  forbid subagents.
                </p>
              </div>
              <Select
                value={String(maxSubagents)}
                disabled={saving}
                onValueChange={(next) => {
                  if (next === null) return;
                  const parsed = Number.parseInt(next, 10);
                  if (!Number.isFinite(parsed) || parsed === maxSubagents) return;
                  void save({ sharedBackend: { maxSubagents: parsed } });
                }}
              >
                <SelectTrigger
                  size="sm"
                  variant="ghost"
                  aria-label="Shared Backend subagent limit"
                  className="-mr-1 shrink-0 justify-end gap-1.5 px-1.5 text-[13px] font-medium text-foreground sm:text-[13px]"
                >
                  <SelectValue className="flex-initial text-right">
                    {formatSubagentLimitLabel(maxSubagents)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup
                  align="end"
                  alignItemWithTrigger={false}
                  popupClassName="min-w-48 max-w-[min(22rem,85vw)]"
                >
                  {subagentLimitOptions.map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      {formatSubagentLimitLabel(value)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>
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
        </div>
      )}
    </SettingsRow>
  );
}
