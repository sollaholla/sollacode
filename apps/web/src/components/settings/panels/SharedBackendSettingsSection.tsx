import { useAtomValue } from "@effect/atom-react";
import {
  providerCapacityRows,
  providerLimitPatch,
  providerLimits,
} from "@t3tools/client-runtime/state/provider-capacity";
import { DEFAULT_SHARED_BACKEND_CONCURRENCY, type ProviderInstanceId } from "@t3tools/contracts";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import { useThreadShellsWhen } from "../../../state/entities";
import { usePrimaryEnvironmentId } from "../../../state/environments";
import { primaryServerProvidersAtom } from "../../../state/server";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { RedactedInlineText } from "../RedactedSensitiveText";
import { SettingResetButton, SettingsRow } from "../settingsLayout";

export function GeneralChatModeRow() {
  const { chatMode, sharedBackend } = usePrimarySettings();
  const update = useUpdatePrimarySettings();
  const enabled = chatMode === "shared-backend";
  const environment = usePrimaryEnvironmentId();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const threads = useThreadShellsWhen(enabled);
  const limit = sharedBackend.maxActiveThreads;

  const picker = (value: number | null, instanceId?: ProviderInstanceId) => (
    <Select
      value={String(value ?? "default")}
      onValueChange={(next) => {
        const patch = next && providerLimitPatch(next, instanceId);
        if (patch) void update(patch);
      }}
    >
      <SelectTrigger
        aria-label={instanceId ? "Provider limit" : "Default provider limit"}
        className="w-32"
      >
        <SelectValue>{value ?? `Default (${limit})`}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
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
    <>
      <SettingsRow
        id="setting-general-chat-mode"
        title="Shared Backend"
        description="Limit simultaneous turns per provider. Each chat keeps its own model, tools and history."
        control={
          <Switch
            aria-label="Shared Backend"
            checked={enabled}
            onCheckedChange={(checked) =>
              void update({ chatMode: checked ? "shared-backend" : "standard" })
            }
          />
        }
      />
      {enabled ? (
        <>
          <SettingsRow
            title="Default provider limit"
            description="New turns wait for a free slot. Lowering a limit lets current turns finish."
            resetAction={
              limit !== DEFAULT_SHARED_BACKEND_CONCURRENCY ? (
                <SettingResetButton
                  label="default provider limit"
                  onClick={() =>
                    void update({
                      sharedBackend: { maxActiveThreads: DEFAULT_SHARED_BACKEND_CONCURRENCY },
                    })
                  }
                />
              ) : null
            }
            control={picker(limit)}
          />
          {providerCapacityRows(environment, sharedBackend, providers, threads).map((row) => (
            <SettingsRow
              key={row.instanceId}
              className="sm:pl-9"
              title={<RedactedInlineText text={row.label} />}
              description={`${row.active} active in visible chats`}
              control={picker(row.override, row.instanceId)}
            />
          ))}
        </>
      ) : null}
    </>
  );
}
