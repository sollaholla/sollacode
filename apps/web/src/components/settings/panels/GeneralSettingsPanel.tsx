import { useAtomValue } from "@effect/atom-react";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { Link } from "@tanstack/react-router";
import { useRef } from "react";

import { HOSTED_APP_CHANNEL } from "../../../branding";
import { isElectron } from "../../../env";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import { hasDesktopLaunchAtStartupBridge } from "../../../state/desktopLaunchAtStartup";
import { primaryServerObservabilityAtom } from "../../../state/server";
import { openWelcomeTourReplay } from "../../onboarding/welcomeTourStore";
import { Button } from "../../ui/button";
import { DraftInput } from "../../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import {
  formatDiagnosticsDescription,
  isProjectGroupingEnabled,
  projectGroupingModeFromToggle,
  readLastEnabledProjectGroupingMode,
  rememberEnabledProjectGroupingMode,
} from "../SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";
import { AppearanceSettingsSections } from "./AppearanceSettingsPanel";
import { BackgroundTurnLimitRows } from "./BackgroundTurnLimitRows";
import {
  AboutVersionSection,
  AboutVersionTitle,
  DesktopLaunchAtStartupSection,
} from "./GeneralDesktopAndAboutSections";
import { GeneralModelsSection, GeneralVoiceSection } from "./GeneralModelsAndVoiceSections";
import { GeneralChatModeRow } from "./SharedBackendSettingsSection";
import { SharedUsageRow } from "../SharedUsageSection";
import { GeneralStorageSection } from "./GeneralStorageSection";

export function SoundAndVoiceSettingsPanel() {
  return (
    <SettingsPageContainer>
      <AppearanceSettingsSections view="sound" />
      <GeneralSettingsSections view="voice" />
    </SettingsPageContainer>
  );
}

export function StorageSettingsPanel() {
  return (
    <SettingsPageContainer>
      <GeneralSettingsSections view="storage" />
    </SettingsPageContainer>
  );
}

export function GeneralSettingsPanel() {
  return (
    <SettingsPageContainer>
      <GeneralSettingsSections view="general" />
    </SettingsPageContainer>
  );
}

function GeneralCoreSections() {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const lastEnabledProjectGroupingMode = useRef<SidebarProjectGroupingMode>(
    readLastEnabledProjectGroupingMode(),
  );
  const observability = useAtomValue(primaryServerObservabilityAtom);
  const diagnosticsDescription = formatDiagnosticsDescription({
    localTracingEnabled: observability?.localTracingEnabled ?? false,
    otlpTracesEnabled: observability?.otlpTracesEnabled ?? false,
    otlpTracesUrl: observability?.otlpTracesUrl,
    otlpMetricsEnabled: observability?.otlpMetricsEnabled ?? false,
    otlpMetricsUrl: observability?.otlpMetricsUrl,
  });

  return (
    <>
      {hasDesktopLaunchAtStartupBridge() ? <DesktopLaunchAtStartupSection /> : null}
      <SettingsSection title="Threads">
        <SettingsRow
          title="New threads"
          description="Pick the default workspace mode for newly created draft threads."
          resetAction={
            settings.defaultThreadEnvMode !== DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode ||
            settings.newWorktreesStartFromOrigin !==
              DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin ? (
              <SettingResetButton
                label="new threads"
                onClick={() =>
                  updateSettings({
                    defaultThreadEnvMode: DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode,
                    newWorktreesStartFromOrigin:
                      DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.defaultThreadEnvMode}
              onValueChange={(value) => {
                if (value === "local" || value === "worktree") {
                  updateSettings({ defaultThreadEnvMode: value });
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-44" aria-label="Default thread mode">
                <SelectValue>
                  {settings.defaultThreadEnvMode === "worktree" ? "New worktree" : "Local"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="local">
                  Local
                </SelectItem>
                <SelectItem hideIndicator value="worktree">
                  New worktree
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        {settings.defaultThreadEnvMode === "worktree" ? (
          <SettingsRow
            className="bg-muted/20 sm:pl-9"
            title="Start from origin"
            description="Creates the worktree from the latest matching branch on origin instead of your local branch."
            resetAction={
              settings.newWorktreesStartFromOrigin !==
              DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin ? (
                <SettingResetButton
                  label="new worktrees start from origin"
                  onClick={() =>
                    updateSettings({
                      newWorktreesStartFromOrigin:
                        DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.newWorktreesStartFromOrigin}
                onCheckedChange={(checked) =>
                  updateSettings({ newWorktreesStartFromOrigin: Boolean(checked) })
                }
                aria-label="Start new worktrees from origin by default"
              />
            }
          />
        ) : null}

        <GeneralChatModeRow />
        <SharedUsageRow />
        <BackgroundTurnLimitRows />

        <SettingsRow
          title="Resume unfinished threads on startup"
          description="Automatically send a Resume message to threads that were still working when Solla Code last shut down."
          resetAction={
            settings.showResumeThreadsOnStartup !==
            DEFAULT_UNIFIED_SETTINGS.showResumeThreadsOnStartup ? (
              <SettingResetButton
                label="startup resume prompt"
                onClick={() =>
                  updateSettings({
                    showResumeThreadsOnStartup: DEFAULT_UNIFIED_SETTINGS.showResumeThreadsOnStartup,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.showResumeThreadsOnStartup}
              onCheckedChange={(checked) =>
                updateSettings({ showResumeThreadsOnStartup: Boolean(checked) })
              }
              aria-label="Resume unfinished threads on startup"
            />
          }
        />

        <SettingsRow
          title="Agent mode answers for you"
          description="In a chat in Agent mode, pick the recommended answer to the agent's questions after 30 seconds, and approve its actions. Hovering over or working on a question pauses its countdown. Off: they wait for you, as in other modes."
          resetAction={
            settings.agentModeAnswers !== DEFAULT_UNIFIED_SETTINGS.agentModeAnswers ? (
              <SettingResetButton
                label="Agent mode answers"
                onClick={() =>
                  updateSettings({ agentModeAnswers: DEFAULT_UNIFIED_SETTINGS.agentModeAnswers })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.agentModeAnswers}
              onCheckedChange={(checked) => updateSettings({ agentModeAnswers: Boolean(checked) })}
              aria-label="Agent mode answers for you"
            />
          }
        />

        <SettingsRow
          title="Agent mode auto-ships"
          description="In a chat in Agent mode, automatically approve Ship it deploy actions instead of pausing for confirmation. Off: Agent mode shows the Ship it button and waits for you to confirm."
          resetAction={
            settings.agentModeAutoShip !== DEFAULT_UNIFIED_SETTINGS.agentModeAutoShip ? (
              <SettingResetButton
                label="Agent mode auto-ships"
                onClick={() =>
                  updateSettings({ agentModeAutoShip: DEFAULT_UNIFIED_SETTINGS.agentModeAutoShip })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.agentModeAutoShip}
              onCheckedChange={(checked) => updateSettings({ agentModeAutoShip: Boolean(checked) })}
              aria-label="Agent mode auto-ships"
            />
          }
        />

        <SettingsRow
          title="Start chats in Agent mode"
          description="Side chats, delegated work, and call work chats that Solla starts on its own begin in Agent mode. Off: they begin in Default mode."
          resetAction={
            settings.startChatsInAgentMode !== DEFAULT_UNIFIED_SETTINGS.startChatsInAgentMode ? (
              <SettingResetButton
                label="Start chats in Agent mode"
                onClick={() =>
                  updateSettings({
                    startChatsInAgentMode: DEFAULT_UNIFIED_SETTINGS.startChatsInAgentMode,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.startChatsInAgentMode}
              onCheckedChange={(checked) =>
                updateSettings({ startChatsInAgentMode: Boolean(checked) })
              }
              aria-label="Start chats in Agent mode"
            />
          }
        />

        <SettingsRow
          title="Auto-open task panel"
          description="Open the right-side plan and task panel automatically when steps appear."
          resetAction={
            settings.autoOpenPlanSidebar !== DEFAULT_UNIFIED_SETTINGS.autoOpenPlanSidebar ? (
              <SettingResetButton
                label="auto-open task panel"
                onClick={() =>
                  updateSettings({
                    autoOpenPlanSidebar: DEFAULT_UNIFIED_SETTINGS.autoOpenPlanSidebar,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.autoOpenPlanSidebar}
              onCheckedChange={(checked) =>
                updateSettings({ autoOpenPlanSidebar: Boolean(checked) })
              }
              aria-label="Open the task panel automatically"
            />
          }
        />

        <SettingsRow
          title="Suggest follow-ups"
          description="After an agent replies, draft your likely next message in your own style. It appears as faded text in the composer; press Tab to use it. Uses a fast model from the chat's provider when available (falling back to the Utility AI model), at most once per reply."
          resetAction={
            settings.followUpSuggestionsEnabled !==
            DEFAULT_UNIFIED_SETTINGS.followUpSuggestionsEnabled ? (
              <SettingResetButton
                label="suggest follow-ups"
                onClick={() =>
                  updateSettings({
                    followUpSuggestionsEnabled: DEFAULT_UNIFIED_SETTINGS.followUpSuggestionsEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.followUpSuggestionsEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ followUpSuggestionsEnabled: Boolean(checked) })
              }
              aria-label="Suggest follow-up messages"
            />
          }
        />

        <SettingsRow
          title="Archive confirmation"
          description="Require a second click on the inline archive action before a thread is archived."
          resetAction={
            settings.confirmThreadArchive !== DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive ? (
              <SettingResetButton
                label="archive confirmation"
                onClick={() =>
                  updateSettings({
                    confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmThreadArchive}
              onCheckedChange={(checked) =>
                updateSettings({ confirmThreadArchive: Boolean(checked) })
              }
              aria-label="Confirm thread archiving"
            />
          }
        />

        <SettingsRow
          title="Delete confirmation"
          description="Ask before deleting a thread and its chat history."
          resetAction={
            settings.confirmThreadDelete !== DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete ? (
              <SettingResetButton
                label="delete confirmation"
                onClick={() =>
                  updateSettings({
                    confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmThreadDelete}
              onCheckedChange={(checked) =>
                updateSettings({ confirmThreadDelete: Boolean(checked) })
              }
              aria-label="Confirm thread deletion"
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Projects">
        <SettingsRow
          title="Project Grouping"
          description="Combine matching repositories across environments."
          resetAction={
            settings.sidebarProjectGroupingMode !==
            DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode ? (
              <SettingResetButton
                label="project grouping"
                onClick={() =>
                  updateSettings({
                    sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={isProjectGroupingEnabled(settings.sidebarProjectGroupingMode)}
              onCheckedChange={(checked) => {
                if (!checked && settings.sidebarProjectGroupingMode !== "separate") {
                  lastEnabledProjectGroupingMode.current = settings.sidebarProjectGroupingMode;
                  rememberEnabledProjectGroupingMode(settings.sidebarProjectGroupingMode);
                }
                updateSettings({
                  sidebarProjectGroupingMode: projectGroupingModeFromToggle(
                    checked,
                    lastEnabledProjectGroupingMode.current,
                  ),
                });
              }}
              aria-label="Project Grouping"
            />
          }
        />

        <SettingsRow
          title="Add project starts in"
          description='Leave empty to use "~/" when the Add Project browser opens.'
          resetAction={
            settings.addProjectBaseDirectory !==
            DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory ? (
              <SettingResetButton
                label="add project base directory"
                onClick={() =>
                  updateSettings({
                    addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
                  })
                }
              />
            ) : null
          }
          control={
            <DraftInput
              className="w-full sm:w-72"
              value={settings.addProjectBaseDirectory}
              onCommit={(next) => updateSettings({ addProjectBaseDirectory: next })}
              placeholder="~/"
              spellCheck={false}
              aria-label="Add project base directory"
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="About">
        {isElectron || HOSTED_APP_CHANNEL ? (
          <AboutVersionSection />
        ) : (
          <SettingsRow
            id="setting-version"
            title={<AboutVersionTitle />}
            description="Current version of the application."
          />
        )}
        <SettingsRow
          title="Welcome tour"
          description="A short walk through the basics."
          control={
            <Button
              size="xs"
              variant="outline"
              className="max-md:min-h-11 max-md:px-3 pointer-coarse:min-h-11"
              onClick={openWelcomeTourReplay}
            >
              Replay
            </Button>
          }
        />
        <SettingsRow
          title="Diagnostics"
          description={diagnosticsDescription}
          control={
            <Button
              render={<Link to="/settings/diagnostics" />}
              size="xs"
              variant="outline"
              className="max-md:min-h-11 max-md:px-3 pointer-coarse:min-h-11"
            >
              View diagnostics
            </Button>
          }
        />
      </SettingsSection>
    </>
  );
}

export function GeneralSettingsSections({
  view,
}: {
  readonly view: "general" | "models" | "storage" | "voice";
}) {
  if (view === "models") {
    return <GeneralModelsSection />;
  }
  if (view === "storage") {
    return <GeneralStorageSection />;
  }
  if (view === "voice") {
    return <GeneralVoiceSection />;
  }

  return <GeneralCoreSections />;
}
