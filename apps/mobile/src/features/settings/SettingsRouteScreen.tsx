import { ThreadProviderAssignments } from "./ThreadProviderAssignments";
import type { EnvironmentId } from "@t3tools/contracts";
import { storageCleanupThreads } from "@t3tools/client-runtime/state/project-statistics";
import { useProjects, useServerConfigs, useThreadShells } from "../../state/entities";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import Constants from "expo-constants";
import { useNavigation } from "@react-navigation/native";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { SymbolView } from "../../components/AppSymbol";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useState, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { AppText as Text } from "../../components/AppText";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";
import { WorkspaceSidebarToolbar } from "../layout/workspace-sidebar-toolbar";
import { useThemeColor } from "../../lib/useThemeColor";
import { getUpdateSettingsRowPresentation } from "../updates/appUpdateModel";
import { useAppUpdate } from "../updates/AppUpdateProvider";
import { CHAT_MODE_SETTINGS_SEARCH_TERMS, settingsBlockMatches } from "./settingsBlockMatches";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useThreadListV2Enabled } from "../threads/use-thread-list-v2-enabled";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { grantMobileAccountsAccess, promptMobileAccountsConfirmation } from "./accountsAccessGate";
import { AgentModeAutoShipRow } from "./AgentModeAutoShipRow";
import { PasskeyApprovalRow, RemoteElevationApprovalRow } from "./HostApprovalSettingsRows";
import { IdleCompactionRow } from "./IdleCompactionRow";
import { SharedBackendSettingsSection } from "./SharedBackendSettingsSection";
import { SollaSkillsRow } from "./SollaSkillsRow";
import {
  AskProjectChatsToCleanUp,
  BackupWorktreesDirRow,
  StorageCleanupRow,
} from "./StorageCleanupRow";
import { DatabaseStorageRow } from "./DatabaseStorageRow";
import { ChatHistoryCleanupRow } from "./ChatHistoryCleanupRow";

export function SettingsRouteScreen() {
  const navigation = useNavigation();

  return (
    <>
      <WorkspaceSidebarToolbar />
      {Platform.OS === "android" ? (
        <>
          {/* Android renders its own in-screen header instead of the native bar. */}
          <NativeStackScreenOptions options={{ headerShown: false }} />
          <AndroidScreenHeader title="Settings" onBack={() => navigation.goBack()} />
        </>
      ) : (
        <NativeStackScreenOptions
          options={{
            unstable_headerRightItems:
              Platform.OS === "ios"
                ? () => [
                    withNativeGlassHeaderItem({
                      accessibilityLabel: "Close settings",
                      icon: { name: "xmark", type: "sfSymbol" } as const,
                      identifier: "settings-close",
                      label: "",
                      onPress: () => navigation.goBack(),
                      type: "button",
                    }),
                  ]
                : undefined,
          }}
        />
      )}
      <LocalSettingsRouteScreen />
    </>
  );
}

const SETTINGS_CATEGORIES = ["App", "AI", "Workspace", "Access", "System"] as const;

interface SettingsBlock {
  readonly id: string;
  readonly category: (typeof SETTINGS_CATEGORIES)[number];
  /** The words someone would look for this by. Every word typed has to hit one. */
  readonly terms: ReadonlyArray<string>;
  readonly content: ReactNode;
}

function LocalSettingsRouteScreen() {
  const insets = useSafeAreaInsets();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const environmentCount = Object.keys(savedConnectionsById).length;
  const configs = useServerConfigs();
  const navigation = useNavigation();
  // Storage cleanup is not a project in the thread lists, so its chats are reached here.
  const projects = useProjects();
  const threads = useThreadShells();
  const [query, setQuery] = useState("");
  const mutedColor = useThemeColor("--color-foreground-muted");

  const blocks: ReadonlyArray<SettingsBlock> = [
    {
      id: "general",
      category: "App",
      terms: ["general", "project grouping", "folders"],
      content: <GeneralSettingsSection />,
    },
    {
      id: "appearance",
      category: "App",
      terms: ["appearance", "theme", "dark", "light", "text size"],
      content: (
        <SettingsSection title="Appearance">
          <SettingsRow icon="paintbrush" label="Appearance" target="SettingsAppearance" />
        </SettingsSection>
      ),
    },
    {
      id: "beta",
      category: "App",
      terms: ["beta", "experimental", "preview features"],
      content: <BetaSettingsSection />,
    },
    {
      id: "agents",
      category: "AI",
      terms: ["agents", "assistant", "tasks"],
      content: (
        <SettingsSection title="Agents">
          <SettingsRow icon="person.2" label="Agents" fullScreenTarget="Agents" />
        </SettingsSection>
      ),
    },
    {
      id: "chat-mode",
      category: "AI",
      terms: CHAT_MODE_SETTINGS_SEARCH_TERMS,
      content: (
        <SharedBackendSettingsSection
          configs={configs}
          labelFor={(environmentId) =>
            savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"
          }
        />
      ),
    },
    {
      id: "provider-assignments",
      category: "AI",
      terms: ["providers", "chat assignments", "provider", "model", "effort", "account", "bulk"],
      content: <ThreadProviderAssignments />,
    },
    {
      id: "orchestrator",
      category: "AI",
      terms: ["orchestrator", "voice", "microphone", "talk"],
      content: <OrchestratorSettingsSection />,
    },
    {
      id: "agent-mode-auto-ship",
      category: "AI",
      terms: ["agent mode", "auto ship", "auto-ships", "ship it", "deploy", "release"],
      content: (
        <SettingsSection title="Agent mode auto-ships">
          {[...configs.keys()].map((environmentId) => (
            <AgentModeAutoShipRow
              key={environmentId}
              environmentId={environmentId}
              label={savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"}
            />
          ))}
          <Text className="p-4 text-sm text-foreground-muted">
            In a chat in Agent mode, automatically approve Ship it deploy actions instead of pausing
            for confirmation. Off: Agent mode shows the Ship it button and waits. Tap to change.
          </Text>
        </SettingsSection>
      ),
    },
    {
      id: "projects",
      category: "Workspace",
      terms: ["projects", "folders", "repositories", "statistics"],
      content: (
        <SettingsSection title="Projects">
          <SettingsRow icon="folder" label="Projects" target="SettingsProjects" />
        </SettingsSection>
      ),
    },
    {
      id: "archive",
      category: "Workspace",
      terms: ["archive", "archived", "old chats", "threads", "delete"],
      content: <ArchivedThreadsSettingsSection />,
    },
    {
      id: "access",
      category: "Access",
      terms: ["environments", "computers", "connections", "credentials", "passwords", "logins"],
      content: (
        <SettingsSection title="Computers and logins">
          <SettingsRow
            icon="desktopcomputer"
            label="Environments"
            value={`${environmentCount}`}
            target="SettingsEnvironments"
          />
          <SettingsRow
            icon="key"
            label="Accounts"
            onPress={() =>
              promptMobileAccountsConfirmation({
                onConfirm: () => {
                  grantMobileAccountsAccess();
                  navigation.navigate("SettingsSheet", { screen: "SettingsCredentials" });
                },
              })
            }
          />
        </SettingsSection>
      ),
    },
    {
      id: "host-elevation-approvals",
      category: "Access",
      terms: [
        "uac",
        "elevation",
        "administrator",
        "sudo",
        "xcode",
        "keychain",
        "codesign",
        "pin",
        "password",
        "passkey",
        "verification",
      ],
      content: (
        <SettingsSection title="Remote elevation & verification">
          {[...configs.keys()].map((environmentId) => (
            <RemoteElevationApprovalRow
              key={`elevation:${environmentId}`}
              environmentId={environmentId}
              label={`${savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"} · Elevation`}
            />
          ))}
          {[...configs.keys()].map((environmentId) => (
            <PasskeyApprovalRow
              key={`passkey:${environmentId}`}
              environmentId={environmentId}
              label={`${savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"} · Passkey prompt`}
            />
          ))}
          <Text className="p-4 text-sm text-foreground-muted">
            When enabled on a computer, Windows UAC dialogs (with the Windows UAC service
            installed), macOS sudo and Xcode login keychain unlocks, and Solla passkey sign-ins
            appear as interactive Approve / Password / PIN cards on your devices. Tap to change.
          </Text>
        </SettingsSection>
      ),
    },
    {
      id: "idle-claude-chats",
      category: "System",
      terms: ["idle claude chats", "compact", "compaction", "cache", "tokens", "history"],
      content: (
        <SettingsSection title="Idle Claude chats">
          {[...configs.keys()].map((environmentId) => (
            <IdleCompactionRow
              key={environmentId}
              environmentId={environmentId}
              label={savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"}
            />
          ))}
          <Text className="p-4 text-sm text-foreground-muted">
            After about an hour without a reply, the next message to a Claude chat re-sends its
            whole history at full price. For chats over 200,000 tokens, each computer can compact
            the history when you come back, or a few minutes before the hour is up. Tap to change.
            The transcript you see is never shortened.
          </Text>
        </SettingsSection>
      ),
    },
    {
      id: "solla-skills",
      category: "System",
      terms: ["solla skills", "skills", "verify", "review", "plan", "claude"],
      content: (
        <SettingsSection title="Solla skills">
          {[...configs.keys()].map((environmentId) => (
            <SollaSkillsRow
              key={environmentId}
              environmentId={environmentId}
              label={savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"}
            />
          ))}
          <Text className="p-4 text-sm text-foreground-muted">
            New Claude sessions get three skills: verify before done, fresh-eyes review of a larger
            diff, and plan first for multi-file changes. Only their names sit in context until
            Claude uses one. Tap to change.
          </Text>
        </SettingsSection>
      ),
    },
    {
      id: "storage-cleanup",
      category: "System",
      terms: [
        "automatic storage cleanup",
        "disk",
        "space",
        "cache",
        "backup",
        "worktrees",
        "external",
        "overflow",
      ],
      content: (
        <SettingsSection title="Automatic storage cleanup">
          {[...configs.keys()].map((environmentId) => (
            <StorageCleanupRow
              key={environmentId}
              environmentId={environmentId}
              label={savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"}
            />
          ))}
          <Text className="p-4 text-sm text-foreground-muted">
            Clears inactive desktop browser caches and obsolete update files on each computer.
            Cookies, logins, site data, chats, and projects are kept.
          </Text>
          {[...configs.keys()].map((environmentId) => (
            <BackupWorktreesDirRow
              key={`backup-${environmentId}`}
              environmentId={environmentId}
              label={savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"}
            />
          ))}
          {[...configs].map(([environmentId, config]) =>
            config.storageCleanupAskChats ? (
              <AskProjectChatsToCleanUp
                key={environmentId}
                environmentId={environmentId}
                label={
                  savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"
                }
              />
            ) : null,
          )}
          {[...configs.keys()].map((environmentId) => {
            const lastCleanup = storageCleanupThreads(threads, projects, environmentId)[0];
            return lastCleanup ? (
              <SettingsRow
                key={environmentId}
                icon="internaldrive"
                label="Open last cleanup thread"
                value={savedConnectionsById[environmentId]?.environmentLabel}
                onPress={() =>
                  navigation.navigate("Thread", {
                    environmentId: String(environmentId),
                    threadId: String(lastCleanup.id),
                  })
                }
              />
            ) : null;
          })}
        </SettingsSection>
      ),
    },
    {
      id: "database",
      category: "System",
      terms: [
        "database",
        "storage",
        "compact",
        "size",
        "chat history",
        "delete old chats",
        "retention",
      ],
      content: (
        <DatabaseStorageSection
          configs={configs}
          labelFor={(environmentId) =>
            savedConnectionsById[environmentId]?.environmentLabel ?? "Connected computer"
          }
        />
      ),
    },
    {
      id: "about",
      category: "System",
      terms: ["about", "version", "update", "legal", "client storage"],
      content: <AppSettingsSection />,
    },
  ];
  const visibleBlocks = blocks.filter((block) => settingsBlockMatches(block, query));

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <View className="flex-row items-center gap-2 rounded-[14px] border-continuous bg-card px-3 py-2">
          <SymbolView name="magnifyingglass" size={15} tintColor={mutedColor} type="monochrome" />
          <TextInput
            accessibilityLabel="Search settings"
            autoCapitalize="none"
            autoCorrect={false}
            className="flex-1 text-[16px] text-foreground"
            onChangeText={setQuery}
            placeholder="Search settings"
            placeholderTextColorClassName="accent-placeholder"
            returnKeyType="search"
            value={query}
          />
        </View>

        {visibleBlocks.length === 0 ? (
          <Text className="px-2 text-sm text-foreground-muted">
            No settings match “{query.trim()}”.
          </Text>
        ) : null}

        {SETTINGS_CATEGORIES.map((category) => {
          const blocks = visibleBlocks.filter((block) => block.category === category);
          if (blocks.length === 0) return null;
          return (
            <View key={category} className="gap-4">
              <Text className="px-2 text-[13px] font-t3-bold uppercase tracking-wide text-foreground-muted">
                {category}
              </Text>
              {blocks.map((block) => (
                <View key={block.id}>{block.content}</View>
              ))}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

function GeneralSettingsSection() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const projectGroupingEnabled = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.projectGroupingEnabled !== false
    : true;

  return (
    <SettingsSection title="General">
      <SettingsSwitchRow
        icon="folder"
        label="Project Grouping"
        value={projectGroupingEnabled}
        onValueChange={(value) => savePreferences({ projectGroupingEnabled: value })}
      />
    </SettingsSection>
  );
}

/** Each connected computer's database, for environments whose server can compact it. */
function DatabaseStorageSection(props: {
  readonly configs: ReturnType<typeof useServerConfigs>;
  readonly labelFor: (environmentId: EnvironmentId) => string;
}) {
  const environmentIds = [...props.configs.entries()]
    .filter(([, config]) => config.environment.capabilities.databaseCompaction === true)
    .map(([environmentId]) => environmentId);
  if (environmentIds.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title="Storage" card>
        {environmentIds.map((environmentId, index) => {
          const label = props.labelFor(environmentId);
          return (
            <View key={environmentId}>
              <DatabaseStorageRow environmentId={environmentId} label={label} first={index === 0} />
              {props.configs.get(environmentId)?.environment.capabilities.chatHistoryCleanup ===
              true ? (
                <ChatHistoryCleanupRow environmentId={environmentId} label={label} />
              ) : null}
            </View>
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        Compaction rewrites a computer's database without its free space the next time Solla Code
        starts there. Nothing is deleted.
      </Text>
    </View>
  );
}

function OrchestratorSettingsSection() {
  return (
    <SettingsSection title="Orchestrator">
      <SettingsRow icon="waveform" label="Open Orchestrator" fullScreenTarget="Orchestrator" />
    </SettingsSection>
  );
}

/**
 * Device-local beta toggles. Mobile has no client-settings sync, so this is
 * the counterpart of web's Settings → Beta backed by mobile preferences.
 */
function BetaSettingsSection() {
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const threadListV2Enabled = useThreadListV2Enabled();

  return (
    <View className="gap-3">
      <SettingsSection title="Beta">
        <SettingsSwitchRow
          icon="sidebar.left"
          label="Thread List v2"
          value={threadListV2Enabled}
          onValueChange={(value) => savePreferences({ threadListV2Enabled: value })}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        One flat thread list in creation order. Active work renders as cards; settled threads
        collapse to compact rows. Switch back any time.
      </Text>
    </View>
  );
}

function AppSettingsSection() {
  const icon = useThemeColor("--color-icon");
  const primaryColor = useThemeColor("--color-primary");
  const { snapshot, checkAndApplyManualUpdate, applyPendingUpdate } = useAppUpdate();
  const presentation = getUpdateSettingsRowPresentation(snapshot);

  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Fall back to "production" to match resolveAppVariant in app.config.ts, so a
  // missing variant never mislabels a production build as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  const versionLabel = variantLabel ? `${version} · ${variantLabel}` : version;

  const handleVersionPress = useCallback(() => {
    if (presentation.action === "apply") {
      void applyPendingUpdate();
      return;
    }
    void checkAndApplyManualUpdate();
  }, [applyPendingUpdate, checkAndApplyManualUpdate, presentation.action]);

  const versionRow = (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="info.circle"
        size={22}
        tintColor={icon}
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">Version</Text>
      <View className="items-end">
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
        {presentation.statusLabel ? (
          <Text
            className={
              presentation.emphasizeStatus
                ? "text-xs font-t3-medium text-primary"
                : "text-xs text-foreground-muted/70"
            }
          >
            {presentation.statusLabel}
          </Text>
        ) : null}
      </View>
      {snapshot.isEnabled ? (
        <View className="w-[22px] items-center">
          {presentation.icon === "spinner" ? (
            <ActivityIndicator color={icon} size="small" />
          ) : presentation.icon === "ready" ? (
            <SymbolView
              name="arrow.down.circle"
              size={20}
              tintColor={primaryColor}
              type="monochrome"
              weight="semibold"
            />
          ) : (
            <SymbolView
              name="arrow.clockwise"
              size={18}
              tintColor={icon}
              type="monochrome"
              weight="semibold"
            />
          )}
        </View>
      ) : null}
    </View>
  );

  return (
    <SettingsSection title="App">
      <SettingsRow icon="internaldrive" label="Client Storage" target="SettingsClientStorage" />
      <SettingsRow icon="doc.text" label="Legal" fullScreenTarget="SettingsLegal" />
      {snapshot.isEnabled ? (
        <Pressable
          accessibilityLabel={presentation.accessibilityLabel}
          accessibilityRole="button"
          disabled={presentation.disabled}
          onPress={handleVersionPress}
        >
          {versionRow}
        </Pressable>
      ) : (
        versionRow
      )}
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function ArchivedThreadsSettingsSection() {
  return (
    <SettingsSection title="Threads">
      <SettingsRow icon="archivebox" label="Archived Threads" target="SettingsArchive" />
    </SettingsSection>
  );
}
