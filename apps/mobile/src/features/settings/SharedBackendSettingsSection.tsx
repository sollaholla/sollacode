import { useAtomValue } from "@effect/atom-react";
import { sharedProviderRows } from "@t3tools/client-runtime/state/provider-capacity";
import {
  DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS,
  type EnvironmentId,
  type ServerConfig,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { containsInlineSensitiveText } from "@t3tools/shared/sensitiveTextRedaction";
import { useMemo, useState } from "react";
import { Pressable, Switch, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/AppSymbol";
import { ControlPillMenu } from "../../components/ControlPill";
import { RedactedSensitiveText } from "../../components/RedactedSensitiveText";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

const SHARED_SUBAGENT_LIMIT_PRESETS = [0, 2, 3, 4, 6, 8, 12, 16, 32] as const;

function formatSubagentLimitLabel(limit: number): string {
  if (limit <= 0) return "Off (no subagents)";
  if (limit === 1) return "1 total agent (0 subagents)";
  const subagents = limit - 1;
  return `${limit} total (${subagents} ${subagents === 1 ? "subagent" : "subagents"} + self)`;
}

function label(value: string) {
  return containsInlineSensitiveText(value) ? (
    <RedactedSensitiveText value={value} accessibilityLabel="Reveal name" />
  ) : (
    <Text className="shrink text-base font-t3-medium text-foreground" numberOfLines={1}>
      {value}
    </Text>
  );
}

function SharedProviderSettings({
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
  const providerRows = useMemo(
    () => (enabled ? sharedProviderRows(settings.sharedBackend, config.providers) : []),
    [enabled, settings.sharedBackend, config.providers],
  );
  const maxSubagents = settings.sharedBackend.maxSubagents ?? DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS;
  const subagentLimitOptions = useMemo(() => {
    const values = new Set<number>(SHARED_SUBAGENT_LIMIT_PRESETS);
    values.add(maxSubagents);
    return Array.from(values).sort((a, b) => a - b);
  }, [maxSubagents]);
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
        All chats on a provider share one conversation and its context. The agent has full access to
        files your user account can reach.
      </Text>
      {failed ? (
        <Text accessibilityRole="alert" className="text-sm text-danger">
          Couldn’t save. Check your connection and try again.
        </Text>
      ) : null}
      {enabled ? (
        <>
          <View className="rounded-xl border border-border bg-subtle px-3 py-2">
            <View className="min-h-10 flex-row items-center justify-between gap-3">
              <Text className="text-sm font-t3-medium text-foreground">Subagent limit</Text>
              <ControlPillMenu
                className="shrink"
                title="Shared Backend subagent limit"
                actions={subagentLimitOptions.map((value) => ({
                  id: String(value),
                  title: formatSubagentLimitLabel(value),
                  state: value === maxSubagents ? "on" : "off",
                }))}
                onPressAction={({ nativeEvent }) => {
                  const parsed = Number.parseInt(nativeEvent.event, 10);
                  if (!Number.isFinite(parsed) || parsed === maxSubagents) return;
                  void save({ sharedBackend: { maxSubagents: parsed } });
                }}
              >
                <View
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={`Shared Backend subagent limit, ${formatSubagentLimitLabel(maxSubagents)}`}
                  className="flex-row items-center gap-1.5 py-2"
                >
                  <Text numberOfLines={1} className="shrink text-sm font-t3-medium text-foreground">
                    {formatSubagentLimitLabel(maxSubagents)}
                  </Text>
                  <SymbolView name="chevron.down" size={11} />
                </View>
              </ControlPillMenu>
            </View>
            <Text className="text-xs text-foreground-muted">
              Max total active agents in shared mode, including the main agent. Set to Off to forbid
              subagents.
            </Text>
          </View>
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
                {row.fastMode ? (
                  <View className="min-h-10 flex-row items-center justify-between gap-3">
                    <Text className="text-sm text-foreground-muted">{row.fastMode.label}</Text>
                    <Switch
                      accessibilityLabel={`${row.title} shared fast mode`}
                      disabled={saving}
                      value={row.fastMode.enabled}
                      onValueChange={(checked) => void save(row.fastMode?.patch(checked))}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
          {providerRows.length === 0 && (
            <Text className="text-sm text-foreground-muted">
              Connect a provider to choose its shared model.
            </Text>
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
        <SharedProviderSettings
          key={environmentId}
          name={props.labelFor(environmentId)}
          environmentId={environmentId}
          config={config}
        />
      ))}
    </SettingsSection>
  );
}
