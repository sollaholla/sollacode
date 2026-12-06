import { SettingsIcon } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  type ClaudeIdleCompactionMode,
  type DesktopLaunchAtStartupState,
  ProviderDriverKind,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_ATTACHMENT_RETENTION_HOURS,
  MIN_ATTACHMENT_RETENTION_HOURS,
} from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { createModelSelection } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";
import { openWelcomeTourReplay } from "../../onboarding/welcomeTourStore";
import { APP_VERSION, HOSTED_APP_CHANNEL, HOSTED_APP_CHANNEL_LABEL } from "../../../branding";
import { ProviderModelPicker } from "../../chat/ProviderModelPicker";
import { TraitsPicker } from "../../chat/TraitsPicker";
import { isElectron } from "../../../env";
import {
  desktopLaunchAtStartupStateAtom,
  hasDesktopLaunchAtStartupBridge,
  refreshDesktopLaunchAtStartupState,
} from "../../../state/desktopLaunchAtStartup";
import { AppUpdateSettingsRow } from "../../appUpdate/AppUpdateControls";
import {
  buildHostedChannelSelectionUrl,
  configuredHostedAppUrl,
  type HostedAppChannel,
} from "../../../hostedPairing";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectAppModelWithHighEffort,
} from "../../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../../providerInstances";
import { primaryServerObservabilityAtom, primaryServerProvidersAtom } from "../../../state/server";
import { Button } from "../../ui/button";
import { DraftInput } from "../../ui/draft-input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { DatabaseStorageSettingsSection } from "../DatabaseStorageSettings";
import { toastManager } from "../../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import {
  formatDiagnosticsDescription,
  isProjectGroupingEnabled,
  projectGroupingModeFromToggle,
  readLastEnabledProjectGroupingMode,
  rememberEnabledProjectGroupingMode,
  resolveBackgroundActivityProfileOption,
} from "../SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";
import { AppearanceSettingsSections } from "./AppearanceSettingsPanel";
import {
  ADVANCED_BACKGROUND_ACTIVITY_DESCRIPTION,
  BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS,
  BACKGROUND_ACTIVITY_PROFILE_LABELS,
  BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS,
  BackgroundActivityAdvancedDialog,
  backgroundActivityProfileSettings,
  PolicyTooltip,
  resetBackgroundActivitySettings,
} from "./backgroundActivitySettings";

const CLAUDE_IDLE_COMPACTION_LABELS: Record<ClaudeIdleCompactionMode, string> = {
  onReturn: "Compact when I return",
  beforeCacheExpires: "Compact before the cache expires",
  off: "Never",
};

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

function AboutVersionTitle() {
  return (
    <span className="inline-flex items-baseline gap-2">
      <span>Version</span>
      <code className="text-[11px] font-medium text-muted-foreground">{APP_VERSION}</code>
    </span>
  );
}

function AboutVersionSection() {
  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const selectedHostedAppChannel =
    hasDesktopBridge || !configuredHostedAppUrl() ? null : HOSTED_APP_CHANNEL;

  return (
    <>
      <SettingsRow
        title={<AboutVersionTitle />}
        description="Current version of the application."
      />
      {hasDesktopBridge ? <AppUpdateSettingsRow /> : null}
      {selectedHostedAppChannel ? (
        <SettingsRow
          title="Update track"
          description="Switches the hosted app release channel."
          control={
            <Select
              value={selectedHostedAppChannel}
              onValueChange={(value) => {
                if (value === selectedHostedAppChannel) return;
                const url = buildHostedChannelSelectionUrl({ channel: value as HostedAppChannel });
                if (url) window.location.assign(url);
              }}
            >
              <SelectTrigger className="w-full sm:w-40" aria-label="Update track">
                <SelectValue>{HOSTED_APP_CHANNEL_LABEL}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="latest">
                  Latest
                </SelectItem>
                <SelectItem hideIndicator value="nightly">
                  Nightly
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
    </>
  );
}

function DesktopLaunchAtStartupSection() {
  const launchStateResult = useAtomValue(desktopLaunchAtStartupStateAtom);
  const [updating, setUpdating] = useState(false);
  const [latestState, setLatestState] = useState<DesktopLaunchAtStartupState | null>(null);

  useEffect(() => {
    const handleFocus = () => {
      refreshDesktopLaunchAtStartupState();
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, []);

  const loadedState = launchStateResult._tag === "Success" ? launchStateResult.value : null;
  const state = latestState ?? loadedState;

  useEffect(() => {
    if (loadedState) {
      setLatestState(loadedState);
    }
  }, [loadedState]);

  if (state?.unavailableReason === "unsupported-platform") {
    return null;
  }

  const isLoading = state === null && launchStateResult.waiting;
  const isDisabled = updating || isLoading || (state !== null && !state.supported);
  const checked = state?.enabled === true;

  let description = "Automatically start Solla Code when you sign in to this computer.";
  if (state && !state.supported && state.unavailableReason === "packaged-only") {
    description =
      "Available in the installed Solla Code desktop app (disabled in development builds).";
  } else if (state?.disabledBySystem) {
    description =
      "Blocked by system startup settings (Windows Startup Apps or macOS Login Items). Turn this on to re-enable it, or approve Solla Code in your system settings.";
  }

  const handleToggle = async (nextEnabled: boolean) => {
    const setLaunchAtStartupEnabled = window.desktopBridge?.setLaunchAtStartupEnabled;
    if (!setLaunchAtStartupEnabled || updating) return;
    setUpdating(true);
    try {
      const updated = await setLaunchAtStartupEnabled(nextEnabled);
      setLatestState(updated);
      refreshDesktopLaunchAtStartupState();
      if (nextEnabled && updated.disabledBySystem) {
        toastManager.add({
          type: "info",
          title: "Approve in system settings",
          description:
            "Solla Code registered for login, but your OS requires approval in Startup Apps / Login Items.",
        });
      }
    } catch (error) {
      refreshDesktopLaunchAtStartupState();
      toastManager.add({
        type: "error",
        title: "Couldn't update launch at startup",
        description:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "The operating system rejected the startup change.",
      });
    } finally {
      setUpdating(false);
    }
  };

  return (
    <SettingsSection title="Desktop">
      <SettingsRow
        id="setting-launch-at-startup"
        title="Launch at startup"
        description={description}
        control={
          <Switch
            checked={checked}
            disabled={isDisabled}
            onCheckedChange={(value) => {
              void handleToggle(Boolean(value));
            }}
            aria-label="Launch Solla Code at startup"
          />
        }
      />
    </SettingsSection>
  );
}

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

export function GeneralSettingsSections({
  view,
}: {
  readonly view: "general" | "models" | "storage" | "voice";
}) {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const [backgroundActivityDialogOpen, setBackgroundActivityDialogOpen] = useState(false);
  const lastEnabledProjectGroupingMode = useRef<SidebarProjectGroupingMode>(
    readLastEnabledProjectGroupingMode(),
  );
  const observability = useAtomValue(primaryServerObservabilityAtom);
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const textGenerationCapableProviders = serverProviders.filter(
    (provider) => provider.runtimeCapabilities?.textGeneration !== false,
  );
  const diagnosticsDescription = formatDiagnosticsDescription({
    localTracingEnabled: observability?.localTracingEnabled ?? false,
    otlpTracesEnabled: observability?.otlpTracesEnabled ?? false,
    otlpTracesUrl: observability?.otlpTracesUrl,
    otlpMetricsEnabled: observability?.otlpMetricsEnabled ?? false,
    otlpMetricsUrl: observability?.otlpMetricsUrl,
  });

  const textGenerationModelSelection = resolveAppModelSelectionState(
    settings,
    textGenerationCapableProviders,
  );
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const textGenModel = textGenerationModelSelection.model;
  const textGenModelOptions = textGenerationModelSelection.options;
  const textGenerationModelInstanceEntries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(
      deriveProviderInstanceEntries(textGenerationCapableProviders),
      settings,
    ),
  );
  const textGenInstanceEntry = textGenerationModelInstanceEntries.find(
    (entry) => entry.instanceId === textGenInstanceId,
  );
  const textGenProvider: ProviderDriverKind =
    textGenInstanceEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const textGenerationModelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    textGenerationCapableProviders,
    textGenInstanceId,
    textGenModel,
  );
  const isTextGenerationModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );
  const usesDedicatedVoiceCorrectionModel =
    settings.voiceTranscriptionCorrectionModelSelection !== null;
  const voiceCorrectionModelSelection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection:
        settings.voiceTranscriptionCorrectionModelSelection ??
        settings.textGenerationModelSelection,
    },
    textGenerationCapableProviders,
  );
  const voiceCorrectionModelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    textGenerationCapableProviders,
    voiceCorrectionModelSelection.instanceId,
    voiceCorrectionModelSelection.model,
  );
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const activeBackgroundActivityProfile = resolvedBackgroundActivity.profile;
  const backgroundActivityProfileOption = resolveBackgroundActivityProfileOption(settings);
  const backgroundActivityDescription =
    backgroundActivityProfileOption === "advanced"
      ? `${ADVANCED_BACKGROUND_ACTIVITY_DESCRIPTION} Current shared policy: ${
          BACKGROUND_ACTIVITY_PROFILE_LABELS[activeBackgroundActivityProfile]
        }.`
      : BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS[resolvedBackgroundActivity.profile];
  const canResetBackgroundActivity = !Equal.equals(
    settings.backgroundActivity,
    DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
  );

  if (view === "models") {
    return (
      <SettingsSection title="Models">
        <SettingsRow
          title="Utility AI model"
          description="Default model for app-assisted work such as thread titles, task drafting, plan refresh, and source control content. Dedicated voice correction and source control settings can override it."
          resetAction={
            isTextGenerationModelDirty ? (
              <SettingResetButton
                label="utility AI model"
                onClick={() =>
                  updateSettings({
                    textGenerationModelSelection:
                      DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                activeInstanceId={textGenInstanceId}
                model={textGenModel}
                lockedProvider={null}
                instanceEntries={textGenerationModelInstanceEntries}
                modelOptionsByInstance={textGenerationModelOptionsByInstance}
                triggerVariant="outline"
                triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
                onInstanceModelChange={(instanceId, model) => {
                  updateSettings({
                    textGenerationModelSelection: resolveAppModelSelectionState(
                      {
                        ...settings,
                        textGenerationModelSelection: selectAppModelWithHighEffort(
                          textGenerationModelSelection,
                          createModelSelection(instanceId, model),
                          textGenerationCapableProviders,
                        ),
                      },
                      textGenerationCapableProviders,
                    ),
                  });
                }}
              />
              <TraitsPicker
                provider={textGenProvider}
                models={
                  // Use the exact instance's models (rather than the
                  // first-kind-match) so a custom text-gen instance like
                  // `codex_personal` gets its own model list, not the
                  // default Codex one.
                  textGenInstanceEntry?.models ?? []
                }
                model={textGenModel}
                prompt=""
                onPromptChange={() => {}}
                modelOptions={textGenModelOptions}
                allowPromptInjectedEffort={false}
                triggerVariant="outline"
                triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
                onModelOptionsChange={(nextOptions) => {
                  updateSettings({
                    textGenerationModelSelection: resolveAppModelSelectionState(
                      {
                        ...settings,
                        textGenerationModelSelection: createModelSelection(
                          textGenInstanceId,
                          textGenModel,
                          nextOptions,
                        ),
                      },
                      serverProviders,
                    ),
                  });
                }}
              />
            </div>
          }
        />

        <SettingsRow
          title="Solla skills"
          description="Gives new Claude sessions three skills: verify before done (runs the project's own tests, typecheck, and lint), fresh-eyes review of a larger diff, and plan first for multi-file changes. Only their names and descriptions sit in context until Claude uses one. On by default."
          control={
            <Switch
              checked={settings.sollaSkills}
              onCheckedChange={(checked) => updateSettings({ sollaSkills: Boolean(checked) })}
              aria-label="Give Claude the Solla skills"
            />
          }
        />

        <SettingsRow
          title="Token Optimizer"
          description="Fable 5 only. For new Claude sessions, when the measured ROI is positive, converts repeated bulk context such as tool documentation, large tool results, and older history into dense image pages. Your prompt, recent turns, and exact-value factsheet remain text. Off by default."
          control={
            <Switch
              checked={settings.claudeTokenOptimizerEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ claudeTokenOptimizerEnabled: Boolean(checked) })
              }
              aria-label="Enable the Token Optimizer"
            />
          }
        />

        <SettingsRow
          title="Idle Claude chats"
          description="Claude keeps a chat cheap to re-read for about an hour after its last reply on a subscription, and five minutes on an API key. After that, the next message re-sends the whole history at full price. For chats over 200,000 tokens, Solla can compact the history when you come back, or a few minutes before the hour is up, while reading it back is still cheap. The transcript you see is never shortened."
          control={
            <Select
              value={settings.claudeIdleCompaction}
              onValueChange={(value) => {
                if (value === "onReturn" || value === "beforeCacheExpires" || value === "off") {
                  updateSettings({ claudeIdleCompaction: value });
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-64" aria-label="Idle Claude chats">
                <SelectValue>
                  {CLAUDE_IDLE_COMPACTION_LABELS[settings.claudeIdleCompaction]}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="onReturn">
                  {CLAUDE_IDLE_COMPACTION_LABELS.onReturn}
                </SelectItem>
                <SelectItem hideIndicator value="beforeCacheExpires">
                  {CLAUDE_IDLE_COMPACTION_LABELS.beforeCacheExpires}
                </SelectItem>
                <SelectItem hideIndicator value="off">
                  {CLAUDE_IDLE_COMPACTION_LABELS.off}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>
    );
  }
  if (view === "storage") {
    return (
      <>
        <SettingsSection title="Background work">
          <SettingsRow
            id="setting-background-activity"
            title={
              <span className="inline-flex items-center gap-1.5">
                Background activity
                <PolicyTooltip>
                  This shared policy gates background work such as Git refreshes and provider health
                  probes after their individual intervals elapse.
                </PolicyTooltip>
              </span>
            }
            description={backgroundActivityDescription}
            resetAction={
              canResetBackgroundActivity ? (
                <SettingResetButton
                  label="background activity"
                  onClick={() => updateSettings(resetBackgroundActivitySettings())}
                />
              ) : null
            }
            control={
              <>
                <Select
                  value={backgroundActivityProfileOption}
                  onValueChange={(value) => {
                    if (value === "advanced") {
                      setBackgroundActivityDialogOpen(true);
                      return;
                    }
                    if (
                      value === "balanced" ||
                      value === "performance" ||
                      value === "battery-saver"
                    ) {
                      updateSettings(backgroundActivityProfileSettings(value));
                    }
                  }}
                >
                  <SelectTrigger
                    className="w-full sm:w-40"
                    aria-label="Background activity profile"
                  >
                    <SelectValue>
                      {BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[backgroundActivityProfileOption]}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem hideIndicator value="balanced">
                      {BACKGROUND_ACTIVITY_PROFILE_LABELS.balanced}
                    </SelectItem>
                    <SelectItem hideIndicator value="performance">
                      {BACKGROUND_ACTIVITY_PROFILE_LABELS.performance}
                    </SelectItem>
                    <SelectItem hideIndicator value="battery-saver">
                      {BACKGROUND_ACTIVITY_PROFILE_LABELS["battery-saver"]}
                    </SelectItem>
                    <SelectItem hideIndicator value="advanced">
                      {BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS.advanced}
                    </SelectItem>
                  </SelectPopup>
                </Select>
                {backgroundActivityProfileOption === "advanced" ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="outline"
                          aria-label="Configure advanced background activity"
                          onClick={() => setBackgroundActivityDialogOpen(true)}
                        >
                          <SettingsIcon className="size-4" />
                        </Button>
                      }
                    />
                    <TooltipPopup side="top">Configure background activity</TooltipPopup>
                  </Tooltip>
                ) : null}
                <BackgroundActivityAdvancedDialog
                  open={backgroundActivityDialogOpen}
                  onOpenChange={setBackgroundActivityDialogOpen}
                />
              </>
            }
          />

          <SettingsRow
            title="Automatic storage cleanup"
            description="Clear inactive desktop browser caches and obsolete update files on this computer. Keeps cookies, logins, site data, chats, and projects."
            control={
              <Switch
                checked={settings.automaticStorageCleanupEnabled}
                onCheckedChange={(checked) =>
                  updateSettings({ automaticStorageCleanupEnabled: Boolean(checked) })
                }
                aria-label="Automatic storage cleanup"
              />
            }
          />

          <SettingsRow
            title="Auto-delete archived chats"
            description="Permanently delete chats 48 hours after archiving in this environment. Restore a chat before then to keep it."
            control={
              <Switch
                checked={settings.archivedThreadAutoDelete}
                onCheckedChange={(checked) =>
                  updateSettings({ archivedThreadAutoDelete: Boolean(checked) })
                }
                aria-label="Auto-delete archived chats after 48 hours"
              />
            }
          />

          <SettingsRow
            title="Attachment retention"
            description="Automatically remove browser snapshots, voice notes and other stored attachments after this many hours. Images you send stay until their chat is deleted. Deleted files cannot be recovered."
            resetAction={
              settings.attachmentRetentionHours !==
              DEFAULT_UNIFIED_SETTINGS.attachmentRetentionHours ? (
                <SettingResetButton
                  label="attachment retention"
                  onClick={() =>
                    updateSettings({
                      attachmentRetentionHours: DEFAULT_UNIFIED_SETTINGS.attachmentRetentionHours,
                    })
                  }
                />
              ) : null
            }
            control={
              <div className="flex shrink-0 items-center gap-2">
                <NumberField
                  value={settings.attachmentRetentionHours}
                  min={MIN_ATTACHMENT_RETENTION_HOURS}
                  max={MAX_ATTACHMENT_RETENTION_HOURS}
                  step={1}
                  size="sm"
                  className="w-32"
                  onValueChange={(value) => {
                    if (
                      value !== null &&
                      Number.isInteger(value) &&
                      value >= MIN_ATTACHMENT_RETENTION_HOURS &&
                      value <= MAX_ATTACHMENT_RETENTION_HOURS
                    ) {
                      updateSettings({ attachmentRetentionHours: value });
                    }
                  }}
                >
                  <NumberFieldGroup>
                    <NumberFieldDecrement aria-label="Decrease attachment retention" />
                    <NumberFieldInput aria-label="Attachment retention in hours" />
                    <NumberFieldIncrement aria-label="Increase attachment retention" />
                  </NumberFieldGroup>
                </NumberField>
                <span className="text-xs text-muted-foreground">hours</span>
              </div>
            }
          />
        </SettingsSection>

        <DatabaseStorageSettingsSection />
      </>
    );
  }
  if (view === "voice") {
    return (
      <SettingsSection title="Voice input">
        <p className="text-sm text-muted-foreground">
          Chat recordings stay as voice-note attachments until you press Send. Transcription happens
          on the connected host.
        </p>

        <SettingsRow
          title="Contextual transcription correction"
          description="Correct likely names, punctuation, and recognition errors in terminal dictation. Chat voice notes retain the host transcript. If correction fails, the original terminal transcript is used."
          resetAction={
            settings.voiceTranscriptionCorrectionEnabled !==
            DEFAULT_UNIFIED_SETTINGS.voiceTranscriptionCorrectionEnabled ? (
              <SettingResetButton
                label="contextual transcription correction"
                onClick={() =>
                  updateSettings({
                    voiceTranscriptionCorrectionEnabled:
                      DEFAULT_UNIFIED_SETTINGS.voiceTranscriptionCorrectionEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.voiceTranscriptionCorrectionEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ voiceTranscriptionCorrectionEnabled: Boolean(checked) })
              }
              aria-label="Correct voice transcriptions using conversation context"
            />
          }
        />

        <SettingsRow
          title="Voice correction model"
          description="Optional fast-model override for contextual voice correction. Off uses the global Utility AI model."
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {usesDedicatedVoiceCorrectionModel ? (
                <ProviderModelPicker
                  activeInstanceId={voiceCorrectionModelSelection.instanceId}
                  model={voiceCorrectionModelSelection.model}
                  lockedProvider={null}
                  instanceEntries={textGenerationModelInstanceEntries}
                  modelOptionsByInstance={voiceCorrectionModelOptionsByInstance}
                  triggerVariant="outline"
                  triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
                  triggerAriaLabel="Voice correction model"
                  onInstanceModelChange={(instanceId, model) => {
                    const selection = resolveAppModelSelectionState(
                      {
                        ...settings,
                        textGenerationModelSelection: selectAppModelWithHighEffort(
                          voiceCorrectionModelSelection,
                          createModelSelection(instanceId, model),
                          textGenerationCapableProviders,
                        ),
                      },
                      textGenerationCapableProviders,
                    );
                    updateSettings({ voiceTranscriptionCorrectionModelSelection: selection });
                  }}
                />
              ) : null}
              <Switch
                checked={usesDedicatedVoiceCorrectionModel}
                onCheckedChange={(checked) =>
                  updateSettings({
                    voiceTranscriptionCorrectionModelSelection: checked
                      ? createModelSelection(
                          textGenerationModelSelection.instanceId,
                          textGenerationModelSelection.model,
                        )
                      : null,
                  })
                }
                aria-label="Use a separate voice correction model"
              />
            </div>
          }
        />
      </SettingsSection>
    );
  }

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
            <Button size="xs" variant="outline" onClick={openWelcomeTourReplay}>
              Replay
            </Button>
          }
        />
        <SettingsRow
          title="Diagnostics"
          description={diagnosticsDescription}
          control={
            <Button render={<Link to="/settings/diagnostics" />} size="xs" variant="outline">
              View diagnostics
            </Button>
          }
        />
      </SettingsSection>
    </>
  );
}
