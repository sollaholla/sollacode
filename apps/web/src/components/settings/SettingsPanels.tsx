import { useCallback, useMemo, useState } from "react";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { AgentNameSettings } from "../agents/AgentNameSettings";
import { useTheme } from "../../hooks/useTheme";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import { Switch } from "../ui/switch";
import { hasChangedBackgroundActivitySettings } from "./SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { WebPushSettings } from "./WebPushSettings";

export { AppearanceSettingsPanel } from "./panels/AppearanceSettingsPanel";
export {
  GeneralSettingsPanel,
  SoundAndVoiceSettingsPanel,
  StorageSettingsPanel,
} from "./panels/GeneralSettingsPanel";
export { ProviderSettingsPanel } from "./panels/ProviderSettingsPanel";
export { ArchivedThreadsPanel } from "./panels/ArchivedThreadsPanel";

export function useSettingsRestore(onRestored?: () => void) {
  const { choice: themeChoice, setChoice: setThemeChoice } = useTheme();
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();

  const isTextGenerationModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );
  const isSharedBackendDirty = !Equal.equals(
    settings.sharedBackend,
    DEFAULT_UNIFIED_SETTINGS.sharedBackend,
  );
  const isBackgroundActivityDirty = hasChangedBackgroundActivitySettings(settings);

  const changedSettingLabels = useMemo(
    () => [
      ...(themeChoice !== "system" ? ["Theme"] : []),
      ...(settings.glassOpacity !== DEFAULT_UNIFIED_SETTINGS.glassOpacity ? ["Glass opacity"] : []),
      ...(settings.environmentIdentificationMode !==
      DEFAULT_UNIFIED_SETTINGS.environmentIdentificationMode
        ? ["Environment identification"]
        : []),
      ...(settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat
        ? ["Time format"]
        : []),
      ...(settings.sidebarThreadPreviewCount !== DEFAULT_UNIFIED_SETTINGS.sidebarThreadPreviewCount
        ? ["Visible threads"]
        : []),
      ...(settings.sidebarProjectGroupingMode !==
      DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode
        ? ["Project Grouping"]
        : []),
      ...(settings.wordWrap !== DEFAULT_UNIFIED_SETTINGS.wordWrap ? ["Word wrap"] : []),
      ...(settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace
        ? ["Diff whitespace changes"]
        : []),
      ...(settings.autoOpenPlanSidebar !== DEFAULT_UNIFIED_SETTINGS.autoOpenPlanSidebar
        ? ["Auto-open task panel"]
        : []),
      ...(settings.followUpSuggestionsEnabled !==
      DEFAULT_UNIFIED_SETTINGS.followUpSuggestionsEnabled
        ? ["Suggest follow-ups"]
        : []),
      ...(settings.enableAssistantStreaming !== DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming
        ? ["Assistant output"]
        : []),
      ...(settings.voiceTranscriptionCorrectionEnabled !==
      DEFAULT_UNIFIED_SETTINGS.voiceTranscriptionCorrectionEnabled
        ? ["Contextual transcription correction"]
        : []),
      ...(!Equal.equals(
        settings.voiceTranscriptionCorrectionModelSelection,
        DEFAULT_UNIFIED_SETTINGS.voiceTranscriptionCorrectionModelSelection,
      )
        ? ["Voice correction model"]
        : []),
      ...(settings.enableProviderUpdateChecks !==
      DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks
        ? ["Provider update checks"]
        : []),
      ...(settings.archivedThreadAutoDelete ? ["Auto-delete archived chats"] : []),
      ...(isBackgroundActivityDirty ? ["Background activity"] : []),
      ...(settings.defaultThreadEnvMode !== DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode
        ? ["New thread mode"]
        : []),
      ...(settings.chatMode !== DEFAULT_UNIFIED_SETTINGS.chatMode || isSharedBackendDirty
        ? ["Shared Backend"]
        : []),
      ...(!Equal.equals(
        settings.backgroundTurnLimits,
        DEFAULT_UNIFIED_SETTINGS.backgroundTurnLimits,
      )
        ? ["Automatic turns per provider in Shared Backend"]
        : []),
      ...(settings.newWorktreesStartFromOrigin !==
      DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin
        ? ["New worktrees start from origin"]
        : []),
      ...(settings.addProjectBaseDirectory !== DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory
        ? ["Add project base directory"]
        : []),
      ...(settings.backupWorktreesDir !== DEFAULT_UNIFIED_SETTINGS.backupWorktreesDir ||
      settings.backupWorktreesEnabled !== DEFAULT_UNIFIED_SETTINGS.backupWorktreesEnabled ||
      settings.backupWorktreesBelowGb !== DEFAULT_UNIFIED_SETTINGS.backupWorktreesBelowGb
        ? ["Backup worktrees folder"]
        : []),
      ...(settings.agentModeAnswers !== DEFAULT_UNIFIED_SETTINGS.agentModeAnswers
        ? ["Agent mode answers for you"]
        : []),
      ...(settings.agentModeAutoShip !== DEFAULT_UNIFIED_SETTINGS.agentModeAutoShip
        ? ["Agent mode auto-ships"]
        : []),
      ...(settings.startChatsInAgentMode !== DEFAULT_UNIFIED_SETTINGS.startChatsInAgentMode
        ? ["Start chats in Agent mode"]
        : []),
      ...(settings.confirmThreadArchive !== DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive
        ? ["Archive confirmation"]
        : []),
      ...(settings.confirmThreadDelete !== DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete
        ? ["Delete confirmation"]
        : []),
      ...(isTextGenerationModelDirty ? ["Utility AI model"] : []),
    ],
    [
      isTextGenerationModelDirty,
      isSharedBackendDirty,
      isBackgroundActivityDirty,
      settings.chatMode,
      settings.autoOpenPlanSidebar,
      settings.followUpSuggestionsEnabled,
      settings.agentModeAnswers,
      settings.agentModeAutoShip,
      settings.startChatsInAgentMode,
      settings.confirmThreadArchive,
      settings.confirmThreadDelete,
      settings.addProjectBaseDirectory,
      settings.backupWorktreesDir,
      settings.backupWorktreesEnabled,
      settings.backupWorktreesBelowGb,
      settings.defaultThreadEnvMode,
      settings.backgroundTurnLimits,
      settings.newWorktreesStartFromOrigin,
      settings.diffIgnoreWhitespace,
      settings.environmentIdentificationMode,
      settings.glassOpacity,
      settings.enableAssistantStreaming,
      settings.enableProviderUpdateChecks,
      settings.archivedThreadAutoDelete,
      settings.voiceTranscriptionCorrectionEnabled,
      settings.voiceTranscriptionCorrectionModelSelection,
      settings.sidebarProjectGroupingMode,
      settings.sidebarThreadPreviewCount,
      settings.timestampFormat,
      settings.wordWrap,
      themeChoice,
    ],
  );

  const restoreDefaults = useCallback(async () => {
    if (changedSettingLabels.length === 0) return;
    const api = readLocalApi();
    const confirmed = await (api ?? ensureLocalApi()).dialogs.confirm(
      ["Restore default settings?", `This will reset: ${changedSettingLabels.join(", ")}.`].join(
        "\n",
      ),
    );
    if (!confirmed) return;

    setThemeChoice("system");
    updateSettings({
      timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
      wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap,
      diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
      environmentIdentificationMode: DEFAULT_UNIFIED_SETTINGS.environmentIdentificationMode,
      glassOpacity: DEFAULT_UNIFIED_SETTINGS.glassOpacity,
      sidebarThreadPreviewCount: DEFAULT_UNIFIED_SETTINGS.sidebarThreadPreviewCount,
      sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
      autoOpenPlanSidebar: DEFAULT_UNIFIED_SETTINGS.autoOpenPlanSidebar,
      followUpSuggestionsEnabled: DEFAULT_UNIFIED_SETTINGS.followUpSuggestionsEnabled,
      enableAssistantStreaming: DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming,
      autoSendVoiceTranscription: DEFAULT_UNIFIED_SETTINGS.autoSendVoiceTranscription,
      voiceTranscriptionCorrectionEnabled:
        DEFAULT_UNIFIED_SETTINGS.voiceTranscriptionCorrectionEnabled,
      voiceTranscriptionCorrectionModelSelection:
        DEFAULT_UNIFIED_SETTINGS.voiceTranscriptionCorrectionModelSelection,
      archivedThreadAutoDelete: DEFAULT_UNIFIED_SETTINGS.archivedThreadAutoDelete,
      enableProviderUpdateChecks: DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks,
      backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
      backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
      automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
      providerHealthRefreshInterval: DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
      defaultThreadEnvMode: DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode,
      chatMode: DEFAULT_UNIFIED_SETTINGS.chatMode,
      sharedBackend: {
        maxActiveThreads: DEFAULT_UNIFIED_SETTINGS.sharedBackend.maxActiveThreads,
        providerSelections: Object.fromEntries(
          Object.keys(settings.sharedBackend.providerSelections ?? {}).map((id) => [id, null]),
        ),
        instances: Object.fromEntries(
          Object.keys(settings.sharedBackend.instances).map((id) => [id, null]),
        ),
      },
      backgroundTurnLimits: DEFAULT_UNIFIED_SETTINGS.backgroundTurnLimits,
      newWorktreesStartFromOrigin: DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
      addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
      backupWorktreesDir: DEFAULT_UNIFIED_SETTINGS.backupWorktreesDir,
      backupWorktreesEnabled: DEFAULT_UNIFIED_SETTINGS.backupWorktreesEnabled,
      backupWorktreesBelowGb: DEFAULT_UNIFIED_SETTINGS.backupWorktreesBelowGb,
      agentModeAnswers: DEFAULT_UNIFIED_SETTINGS.agentModeAnswers,
      agentModeAutoShip: DEFAULT_UNIFIED_SETTINGS.agentModeAutoShip,
      startChatsInAgentMode: DEFAULT_UNIFIED_SETTINGS.startChatsInAgentMode,
      confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
      confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
      textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
    });
    onRestored?.();
  }, [
    changedSettingLabels,
    onRestored,
    setThemeChoice,
    settings.sharedBackend.instances,
    settings.sharedBackend.providerSelections,
    updateSettings,
  ]);

  return {
    changedSettingLabels,
    restoreDefaults,
  };
}

export function AgentsSettingsPanel() {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const [desktopNotificationPermission, setDesktopNotificationPermission] = useState<
    NotificationPermission | "unsupported"
  >(() => (typeof Notification === "undefined" ? "unsupported" : Notification.permission));

  const setDesktopAgentAlerts = async (enabled: boolean) => {
    if (!enabled) {
      updateSettings({ agentDesktopNotificationsEnabled: false });
      return;
    }
    if (typeof Notification === "undefined") return;
    const permission =
      Notification.permission === "default"
        ? await Notification.requestPermission()
        : Notification.permission;
    setDesktopNotificationPermission(permission);
    if (permission !== "granted") return;
    updateSettings({ agentDesktopNotificationsEnabled: true });
  };

  return (
    <SettingsPageContainer>
      {!window.desktopBridge && <WebPushSettings />}
      <SettingsSection title="Agent names">
        <AgentNameSettings />
      </SettingsSection>
      <SettingsSection title="Agent Stack">
        <SettingsRow
          title="Enable Agent Stack"
          description="Named autonomous agents, each with its own persistent local VM you can watch and take control of. Shown as an Agents section in the sidebar. Turning this off hides the feature without deleting any agents."
          resetAction={
            settings.agentStackEnabled !== DEFAULT_UNIFIED_SETTINGS.agentStackEnabled ? (
              <SettingResetButton
                label="Agent Stack"
                onClick={() =>
                  updateSettings({
                    agentStackEnabled: DEFAULT_UNIFIED_SETTINGS.agentStackEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.agentStackEnabled}
              onCheckedChange={(checked) => updateSettings({ agentStackEnabled: Boolean(checked) })}
              aria-label="Enable the Agent Stack"
            />
          }
        />
        <SettingsRow
          title="Desktop agent alerts"
          description={
            desktopNotificationPermission === "granted"
              ? "Show a native notification when an unfocused agent receives a new alert. The focused agent stays quiet."
              : desktopNotificationPermission === "denied"
                ? "Blocked by macOS, Windows, or browser notification settings. T3 will not attempt to send desktop alerts."
                : desktopNotificationPermission === "unsupported"
                  ? "Native notifications are unavailable in this client. In-app agent alerts still work."
                  : "Off until you explicitly allow native notifications. In-app agent alerts still work."
          }
          resetAction={
            settings.agentDesktopNotificationsEnabled !==
            DEFAULT_UNIFIED_SETTINGS.agentDesktopNotificationsEnabled ? (
              <SettingResetButton
                label="Desktop agent alerts"
                onClick={() =>
                  updateSettings({
                    agentDesktopNotificationsEnabled:
                      DEFAULT_UNIFIED_SETTINGS.agentDesktopNotificationsEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={
                settings.agentDesktopNotificationsEnabled &&
                desktopNotificationPermission === "granted"
              }
              disabled={
                desktopNotificationPermission === "denied" ||
                desktopNotificationPermission === "unsupported"
              }
              onCheckedChange={(checked) => void setDesktopAgentAlerts(Boolean(checked))}
              aria-label="Enable desktop agent alerts"
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
