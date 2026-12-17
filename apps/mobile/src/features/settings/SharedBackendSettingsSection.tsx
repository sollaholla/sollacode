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
import { Pressable, Switch, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/AppSymbol";
import { ControlPillMenu } from "../../components/ControlPill";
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
  const [expanded, setExpanded] = useState(false);
  const threads = useThreadShellsWhen(enabled && expanded);
  const providerRows = useMemo(
    () => (enabled ? sharedProviderRows(settings.sharedBackend, config.providers) : []),
    [enabled, settings.sharedBackend, config.providers],
  );
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const save = async (patch: ServerSettingsPatch | undefined) => {
    if (!patch || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      const result = await update({ environmentId, input: { patch } });
      setFailed(result._tag !== "Success");
    } catch {
      setFailed(true);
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
        Use one account, model and effort for all chats on each provider.
      </Text>
      {failed ? (
        <Text accessibilityRole="alert" className="text-sm text-danger">
          Couldn’t save. Check your connection and try again.
        </Text>
      ) : null}
      {enabled ? (
        <>
          {providerRows.map((row) => {
            const account = config.providers.find(
              (provider) => provider.instanceId === row.selection?.instanceId,
            );
            const identity = account?.auth.email ?? account?.auth.label;
            return (
              <View
                key={row.driver}
                className="rounded-xl border border-border bg-subtle px-3 py-1"
              >
                <View className="flex-row items-center gap-2 border-b border-border py-2">
                  <ProviderIcon provider={row.driver} size={18} />
                  <Text className="flex-1 text-sm font-t3-bold text-foreground">{row.title}</Text>
                  {row.reset ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Reset ${row.title} shared settings`}
                      hitSlop={8}
                      disabled={saving}
                      onPress={() => void save(row.reset)}
                    >
                      <Text className="text-xs font-t3-medium text-foreground-muted">Reset</Text>
                    </Pressable>
                  ) : null}
                </View>
                {row.fields.map((field) => (
                  <View
                    key={field.label}
                    className="min-h-10 flex-row items-center justify-between gap-3"
                  >
                    <Text className="text-sm text-foreground-muted">{field.label}</Text>
                    {field.items.length === 0 ||
                    (field.items.length === 1 && field.items[0]?.id === field.value) ? (
                      label(
                        field.label === "Account" && field.items.length === 1 && identity
                          ? identity
                          : field.selected,
                      )
                    ) : (
                      <ControlPillMenu
                        className="shrink"
                        title={field.label}
                        actions={field.items.map((item) => ({
                          id: item.id,
                          title: item.label,
                          state: item.id === field.value ? "on" : "off",
                        }))}
                        onPressAction={({ nativeEvent }) =>
                          void save(field.patch(nativeEvent.event))
                        }
                      >
                        <View
                          accessible
                          accessibilityRole="button"
                          accessibilityLabel={`${row.title} shared ${field.label}, ${field.selected}`}
                          className="flex-row items-center gap-1.5 py-2"
                        >
                          <Text
                            numberOfLines={1}
                            className="shrink text-sm font-t3-medium text-foreground"
                          >
                            {field.selected}
                          </Text>
                          <SymbolView name="chevron.down" size={11} />
                        </View>
                      </ControlPillMenu>
                    )}
                  </View>
                ))}
              </View>
            );
          })}
          {providerRows.length === 0 && (
            <Text className="text-sm text-foreground-muted">
              Connect a provider to choose its shared model.
            </Text>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
            className="flex-row items-center gap-2 py-1"
          >
            <Text className="flex-1 text-sm font-t3-medium text-foreground">Turn limits</Text>
            <Text className="text-xs text-foreground-muted">
              {limit} per account
              {Object.keys(settings.sharedBackend.instances).length ? " · Custom" : ""}
            </Text>
            <SymbolView name={expanded ? "chevron.up" : "chevron.down"} size={12} />
          </Pressable>
          {expanded && (
            <>
              <Text className="text-xs text-foreground-muted">
                When all slots are busy, chats wait their turn in order.
              </Text>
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
          )}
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
