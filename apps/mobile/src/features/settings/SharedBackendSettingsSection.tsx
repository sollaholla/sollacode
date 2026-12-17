import { useAtomValue } from "@effect/atom-react";
import {
  providerCapacityRows,
  providerLimitPatch,
  providerLimits,
  sharedProviderRows,
} from "@t3tools/client-runtime/state/provider-capacity";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerConfig,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { containsInlineSensitiveText } from "@t3tools/shared/sensitiveTextRedaction";
import { useMemo, useState } from "react";
import { Switch, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { ControlPill, ControlPillMenu } from "../../components/ControlPill";
import { RedactedSensitiveText } from "../../components/RedactedSensitiveText";
import { useThreadShellsWhen } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

function label(value: string) {
  return containsInlineSensitiveText(value) ? (
    <RedactedSensitiveText value={value} accessibilityLabel="Reveal name" />
  ) : (
    <Text className="shrink text-base font-t3-medium text-foreground" numberOfLines={1}>
      {value}
    </Text>
  );
}

function ProviderLimits({
  environmentId,
  config,
  name,
}: {
  environmentId: EnvironmentId;
  config: ServerConfig;
  name: string;
}) {
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId)) ?? config.settings;
  const enabled = settings.chatMode === "shared-backend";
  const threads = useThreadShellsWhen(enabled);
  const providerRows = useMemo(
    () => (enabled ? sharedProviderRows(settings.sharedBackend, config.providers) : []),
    [enabled, settings.sharedBackend, config.providers],
  );
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  const save = async (patch: ServerSettingsPatch | undefined) => {
    if (!patch || saving) return;
    setSaving(true);
    try {
      await update({ environmentId, input: { patch } });
    } finally {
      setSaving(false);
    }
  };
  const limit = settings.sharedBackend.maxActiveThreads;
  const menu = (value: number | null, instanceId?: ProviderInstanceId) => (
    <ControlPillMenu
      title="Simultaneous turns"
      actions={[
        ...(instanceId ? [{ id: "default", title: `Default (${limit})` }] : []),
        ...providerLimits.map((count) => ({ id: String(count), title: String(count) })),
      ].map((action) => ({
        ...action,
        state: action.id === String(value ?? "default") ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) =>
        void save(providerLimitPatch(nativeEvent.event, instanceId))
      }
    >
      <View accessible accessibilityRole="button" className="rounded-full bg-subtle px-3 py-2">
        <Text className="text-sm font-t3-medium text-foreground">
          {value ?? `Default (${limit})`}
        </Text>
      </View>
    </ControlPillMenu>
  );
  return (
    <View className="gap-3 px-4 py-3">
      <View className="flex-row items-center justify-between gap-2">
        {label(name)}
        <Switch
          accessibilityLabel="Shared Backend"
          disabled={saving}
          value={enabled}
          onValueChange={(on) => void save({ chatMode: on ? "shared-backend" : "standard" })}
        />
      </View>
      <Text className="text-sm text-foreground-muted">
        Choose an account to share its model and effort across chats on that provider. Changes apply
        on the next turn.
      </Text>
      {enabled ? (
        <>
          {providerRows.map((row) => (
            <View key={row.driver} className="gap-2">
              {label(row.title)}
              {row.fields.map((field) => (
                <View
                  key={field.label}
                  className="flex-row flex-wrap items-center justify-between gap-2"
                >
                  <Text className="text-sm text-foreground-muted">{field.label}</Text>
                  <ControlPillMenu
                    title={field.label}
                    actions={field.items.map((item) => ({
                      id: item.id,
                      title: item.label,
                      state: item.id === field.value ? "on" : "off",
                    }))}
                    onPressAction={({ nativeEvent }) => void save(field.patch(nativeEvent.event))}
                  >
                    <ControlPill
                      variant="pill"
                      label={field.selected}
                      accessibilityLabel={`${row.title} shared ${field.label}, ${field.selected}`}
                      icon="chevron.down"
                      disabled={saving}
                    />
                  </ControlPillMenu>
                </View>
              ))}
            </View>
          ))}
          <View className="flex-row items-center justify-between gap-2">
            {label("Default limit")}
            {menu(limit)}
          </View>
          {providerCapacityRows(
            environmentId,
            settings.sharedBackend,
            config.providers,
            threads,
          ).map((row) => (
            <View key={row.instanceId} className="flex-row items-center justify-between gap-2">
              <View className="flex-1">
                {label(row.label)}
                <Text className="text-xs text-foreground-muted">
                  {row.active} active in visible chats
                </Text>
              </View>
              {menu(row.override, row.instanceId)}
            </View>
          ))}
        </>
      ) : null}
    </View>
  );
}

export function SharedBackendSettingsSection(props: {
  readonly configs: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly labelFor: (environmentId: EnvironmentId) => string;
}) {
  if (!props.configs.size) return null;
  return (
    <SettingsSection title="Shared Backend" card>
      {[...props.configs].map(([environmentId, config]) => (
        <ProviderLimits
          key={environmentId}
          name={props.labelFor(environmentId)}
          environmentId={environmentId}
          config={config}
        />
      ))}
    </SettingsSection>
  );
}
