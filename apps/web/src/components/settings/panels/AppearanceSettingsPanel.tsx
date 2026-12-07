import { Volume2Icon } from "lucide-react";
import type { CSSProperties } from "react";
import {
  DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
  DEFAULT_TASK_COMPLETION_SOUND_VOLUME,
  DEFAULT_TASK_COMPLETION_SOUND_WHEN,
  DEFAULT_UNIFIED_SETTINGS,
  type EnvironmentIdentificationMode,
  MAX_GLASS_OPACITY,
  MAX_SOUND_CUE_VOLUME,
  MIN_GLASS_OPACITY,
  MIN_SOUND_CUE_VOLUME,
  type TaskCompletionSoundWhen,
} from "@t3tools/contracts/settings";
import {
  resolveEnvironmentIdentificationPillLabel,
  useEnvironmentStageLabel,
} from "../../SidebarStageBackdrop";
import { isElectron } from "../../../env";
import { useTheme } from "../../../hooks/useTheme";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import { playTaskCompletionChime } from "../../../lib/taskCompletionSound";
import { Button } from "../../ui/button";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../../ui/select";
import { isThemeChoice, THEME_CHOICE_GROUPS, themeChoiceLabel } from "../../../theme/colorThemes";
import { Switch } from "../../ui/switch";
import { ThreadListSettingsSection } from "../ThreadListSettings";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";

const ENVIRONMENT_IDENTIFICATION_LABELS: Record<EnvironmentIdentificationMode, string> = {
  artwork: "Artwork",
  pill: "Version pill",
  none: "None",
};

const TIMESTAMP_FORMAT_LABELS = {
  locale: "System default",
  "12-hour": "12-hour",
  "24-hour": "24-hour",
} as const;

export function AppearanceSettingsSections({ view }: { readonly view: "appearance" | "sound" }) {
  const { choice: themeChoice, setChoice: setThemeChoice } = useTheme();
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const environmentStageLabel = useEnvironmentStageLabel();
  const showEnvironmentIdentification =
    resolveEnvironmentIdentificationPillLabel(environmentStageLabel) !== null;
  const glassOpacityRatio =
    (settings.glassOpacity - MIN_GLASS_OPACITY) / (MAX_GLASS_OPACITY - MIN_GLASS_OPACITY);
  const glassOpacitySliderStyle = {
    "--glass-slider-progress": `${glassOpacityRatio * 100}%`,
    "--glass-slider-fill-offset": `${0.5 - glassOpacityRatio}rem`,
  } as CSSProperties;
  const soundCueVolumeRatio =
    (settings.soundCueVolume - MIN_SOUND_CUE_VOLUME) /
    (MAX_SOUND_CUE_VOLUME - MIN_SOUND_CUE_VOLUME);
  const soundCueVolumeSliderStyle = {
    "--glass-slider-progress": `${soundCueVolumeRatio * 100}%`,
    "--glass-slider-fill-offset": `${0.5 - soundCueVolumeRatio}rem`,
  } as CSSProperties;
  const taskCompletionSoundVolumeRatio =
    (settings.taskCompletionSoundVolume - MIN_SOUND_CUE_VOLUME) /
    (MAX_SOUND_CUE_VOLUME - MIN_SOUND_CUE_VOLUME);
  const taskCompletionSoundVolumeSliderStyle = {
    "--glass-slider-progress": `${taskCompletionSoundVolumeRatio * 100}%`,
    "--glass-slider-fill-offset": `${0.5 - taskCompletionSoundVolumeRatio}rem`,
  } as CSSProperties;

  if (view === "sound") {
    return (
      <SettingsSection title="Sound">
        <SettingsRow
          title="Task completion sound"
          description="Play a soft chime when an agent finishes a turn. Kept gentle and low-pitched so repeated completions stay calm rather than jarring."
          control={
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="max-md:min-h-11 max-md:px-3 pointer-coarse:min-h-11 pointer-coarse:px-3"
                onClick={() =>
                  playTaskCompletionChime(
                    settings.taskCompletionSoundVolume > 0
                      ? settings.taskCompletionSoundVolume
                      : DEFAULT_TASK_COMPLETION_SOUND_VOLUME,
                  )
                }
              >
                <Volume2Icon aria-hidden className="size-3.5" />
                Preview
              </Button>
              <Switch
                checked={settings.taskCompletionSound}
                onCheckedChange={(checked) =>
                  updateSettings({ taskCompletionSound: Boolean(checked) })
                }
                aria-label="Task completion sound"
              />
            </div>
          }
        />

        {settings.taskCompletionSound ? (
          <>
            <SettingsRow
              title="Play completion sound"
              description="Play after the completion checkmark stays visible for 5 seconds. Choose whether to include the open chat."
              resetAction={
                settings.taskCompletionSoundWhen !== DEFAULT_TASK_COMPLETION_SOUND_WHEN ? (
                  <SettingResetButton
                    label="play completion sound"
                    onClick={() =>
                      updateSettings({
                        taskCompletionSoundWhen: DEFAULT_TASK_COMPLETION_SOUND_WHEN,
                      })
                    }
                  />
                ) : null
              }
              control={
                <Select
                  value={settings.taskCompletionSoundWhen}
                  onValueChange={(value) => {
                    if (value === "always" || value === "background") {
                      updateSettings({ taskCompletionSoundWhen: value as TaskCompletionSoundWhen });
                    }
                  }}
                >
                  <SelectTrigger
                    className="w-44"
                    aria-label="Play completion sound"
                    data-testid="settings-task-completion-sound-when"
                  >
                    <SelectValue>
                      {settings.taskCompletionSoundWhen === "background"
                        ? "Only in background"
                        : "Always"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value="always">Always</SelectItem>
                    <SelectItem value="background">Only in background</SelectItem>
                  </SelectPopup>
                </Select>
              }
            />

            <SettingsRow
              title="Completion sound volume"
              description="How loud the task completion chime plays on this device."
              resetAction={
                settings.taskCompletionSoundVolume !== DEFAULT_TASK_COMPLETION_SOUND_VOLUME ? (
                  <SettingResetButton
                    label="completion sound volume"
                    onClick={() =>
                      updateSettings({
                        taskCompletionSoundVolume: DEFAULT_TASK_COMPLETION_SOUND_VOLUME,
                      })
                    }
                  />
                ) : null
              }
              control={
                <div className="flex w-full items-center gap-3 sm:w-52">
                  <output
                    className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                    htmlFor="task-completion-sound-volume"
                  >
                    {settings.taskCompletionSoundVolume}%
                  </output>
                  <input
                    aria-label="Completion sound volume"
                    className="glass-opacity-slider min-w-0 flex-1"
                    id="task-completion-sound-volume"
                    max={MAX_SOUND_CUE_VOLUME}
                    min={MIN_SOUND_CUE_VOLUME}
                    onChange={(event) => {
                      const taskCompletionSoundVolume = Number(event.currentTarget.value);
                      if (
                        Number.isInteger(taskCompletionSoundVolume) &&
                        taskCompletionSoundVolume >= MIN_SOUND_CUE_VOLUME &&
                        taskCompletionSoundVolume <= MAX_SOUND_CUE_VOLUME
                      ) {
                        updateSettings({ taskCompletionSoundVolume });
                      }
                    }}
                    onPointerUp={() => {
                      if (settings.taskCompletionSoundVolume > 0) {
                        playTaskCompletionChime(settings.taskCompletionSoundVolume);
                      }
                    }}
                    step={5}
                    style={taskCompletionSoundVolumeSliderStyle}
                    type="range"
                    value={settings.taskCompletionSoundVolume}
                  />
                </div>
              }
            />
          </>
        ) : null}

        <SettingsRow
          title="Sound cues"
          description="Short tones marking what voice features are doing: the microphone opening, your turn being accepted, waiting on an answer, and the session losing its hearing. One switch covers the voice orchestrator and push-to-talk dictation — they speak the same vocabulary."
          control={
            <Switch
              checked={settings.soundCues}
              onCheckedChange={(checked) => updateSettings({ soundCues: Boolean(checked) })}
              aria-label="Sound cues"
            />
          }
        />

        {settings.soundCues ? (
          <SettingsRow
            title="Cue volume"
            description="How loud the cues play, relative to their designed level. They are deliberately quiet — audible under speech, never over it."
            resetAction={
              settings.soundCueVolume !== DEFAULT_UNIFIED_SETTINGS.soundCueVolume ? (
                <SettingResetButton
                  label="cue volume"
                  onClick={() =>
                    updateSettings({ soundCueVolume: DEFAULT_UNIFIED_SETTINGS.soundCueVolume })
                  }
                />
              ) : null
            }
            control={
              <div className="flex w-full items-center gap-3 sm:w-52">
                <output
                  className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                  htmlFor="sound-cue-volume"
                >
                  {settings.soundCueVolume}%
                </output>
                <input
                  aria-label="Cue volume"
                  className="glass-opacity-slider min-w-0 flex-1"
                  id="sound-cue-volume"
                  max={MAX_SOUND_CUE_VOLUME}
                  min={MIN_SOUND_CUE_VOLUME}
                  onChange={(event) => {
                    const soundCueVolume = Number(event.currentTarget.value);
                    if (
                      Number.isInteger(soundCueVolume) &&
                      soundCueVolume >= MIN_SOUND_CUE_VOLUME &&
                      soundCueVolume <= MAX_SOUND_CUE_VOLUME
                    ) {
                      updateSettings({ soundCueVolume });
                    }
                  }}
                  step={5}
                  style={soundCueVolumeSliderStyle}
                  type="range"
                  value={settings.soundCueVolume}
                />
              </div>
            }
          />
        ) : null}

        <SettingsRow
          title="Phone-line calls"
          description="Agent calls sound like a phone call: the agent's voice comes down a phone line, and while it works in its chat you hear it typing and clicking. The typing follows the cue switch and volume above. Changes apply from the next call."
          control={
            <Switch
              checked={settings.callPhoneLine}
              onCheckedChange={(checked) => updateSettings({ callPhoneLine: Boolean(checked) })}
              aria-label="Phone-line calls"
            />
          }
        />

        {isElectron ? (
          <SettingsRow
            title="Mute system audio while listening"
            description="Silence the machine's output while push-to-talk or Orchestrator voice listens, so other audio does not bleed into the microphone. Orchestrator audio is restored while it speaks. macOS only."
            control={
              <Switch
                checked={settings.pushToTalkMutesSystemAudio}
                onCheckedChange={(checked) =>
                  updateSettings({ pushToTalkMutesSystemAudio: Boolean(checked) })
                }
                aria-label="Mute system audio while listening"
              />
            }
          />
        ) : null}
      </SettingsSection>
    );
  }

  return (
    <>
      <SettingsSection title="Appearance">
        <SettingsRow
          title="Theme"
          description="Solla's own light and dark look, or a color theme such as Dracula, Nord or a high-contrast theme. Applies on this device."
          resetAction={
            themeChoice !== "system" ? (
              <SettingResetButton label="theme" onClick={() => setThemeChoice("system")} />
            ) : null
          }
          control={
            <Select
              value={themeChoice}
              onValueChange={(value) => {
                if (isThemeChoice(value)) setThemeChoice(value);
              }}
            >
              <SelectTrigger className="w-full sm:w-52" aria-label="Theme">
                <SelectValue>{themeChoiceLabel(themeChoice)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {THEME_CHOICE_GROUPS.map((group, index) => (
                  <SelectGroup key={group.label}>
                    {index > 0 ? <SelectSeparator /> : null}
                    <SelectGroupLabel>{group.label}</SelectGroupLabel>
                    {group.choices.map((option) => (
                      <SelectItem hideIndicator key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ))}
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          title="Glass opacity"
          description="Control how transparent glass surfaces are. Higher values make menus, dialogs, and the composer more solid."
          resetAction={
            settings.glassOpacity !== DEFAULT_UNIFIED_SETTINGS.glassOpacity ? (
              <SettingResetButton
                label="glass opacity"
                onClick={() =>
                  updateSettings({ glassOpacity: DEFAULT_UNIFIED_SETTINGS.glassOpacity })
                }
              />
            ) : null
          }
          control={
            <div className="flex w-full items-center gap-3 sm:w-52">
              <output
                className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                htmlFor="glass-opacity"
              >
                {settings.glassOpacity}%
              </output>
              <input
                aria-label="Glass opacity"
                className="glass-opacity-slider min-w-0 flex-1"
                id="glass-opacity"
                max={MAX_GLASS_OPACITY}
                min={MIN_GLASS_OPACITY}
                onChange={(event) => {
                  const glassOpacity = Number(event.currentTarget.value);
                  if (
                    Number.isInteger(glassOpacity) &&
                    glassOpacity >= MIN_GLASS_OPACITY &&
                    glassOpacity <= MAX_GLASS_OPACITY
                  ) {
                    updateSettings({ glassOpacity });
                  }
                }}
                step={5}
                style={glassOpacitySliderStyle}
                type="range"
                value={settings.glassOpacity}
              />
            </div>
          }
        />

        {showEnvironmentIdentification ? (
          <SettingsRow
            title="Environment identification"
            description="Choose how Dev and Nightly environments are identified."
            resetAction={
              settings.environmentIdentificationMode !== DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE ? (
                <SettingResetButton
                  label="environment identification"
                  onClick={() =>
                    updateSettings({
                      environmentIdentificationMode: DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
                    })
                  }
                />
              ) : null
            }
            control={
              <Select
                value={settings.environmentIdentificationMode}
                onValueChange={(value) => {
                  if (value === "artwork" || value === "pill" || value === "none") {
                    updateSettings({ environmentIdentificationMode: value });
                  }
                }}
              >
                <SelectTrigger className="w-full sm:w-40" aria-label="Environment identification">
                  <SelectValue>
                    {ENVIRONMENT_IDENTIFICATION_LABELS[settings.environmentIdentificationMode]}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {Object.entries(ENVIRONMENT_IDENTIFICATION_LABELS).map(([value, label]) => (
                    <SelectItem hideIndicator key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title="Content">
        <SettingsRow
          title="Word wrap"
          description="Wrap long lines in code blocks, tables, diffs, and file previews by default."
          resetAction={
            settings.wordWrap !== DEFAULT_UNIFIED_SETTINGS.wordWrap ? (
              <SettingResetButton
                label="word wrapping"
                onClick={() =>
                  updateSettings({
                    wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.wordWrap}
              onCheckedChange={(checked) => updateSettings({ wordWrap: Boolean(checked) })}
              aria-label="Wrap code, tables, diffs, and file previews by default"
            />
          }
        />

        <SettingsRow
          title="Time format"
          description="System default follows your browser or OS clock preference."
          resetAction={
            settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat ? (
              <SettingResetButton
                label="time format"
                onClick={() =>
                  updateSettings({
                    timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.timestampFormat}
              onValueChange={(value) => {
                if (value === "locale" || value === "12-hour" || value === "24-hour") {
                  updateSettings({ timestampFormat: value });
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-40" aria-label="Timestamp format">
                <SelectValue>{TIMESTAMP_FORMAT_LABELS[settings.timestampFormat]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="locale">
                  {TIMESTAMP_FORMAT_LABELS.locale}
                </SelectItem>
                <SelectItem hideIndicator value="12-hour">
                  {TIMESTAMP_FORMAT_LABELS["12-hour"]}
                </SelectItem>
                <SelectItem hideIndicator value="24-hour">
                  {TIMESTAMP_FORMAT_LABELS["24-hour"]}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          title="Assistant output"
          description="Show token-by-token output while a response is in progress."
          resetAction={
            settings.enableAssistantStreaming !==
            DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming ? (
              <SettingResetButton
                label="assistant output"
                onClick={() =>
                  updateSettings({
                    enableAssistantStreaming: DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.enableAssistantStreaming}
              onCheckedChange={(checked) =>
                updateSettings({ enableAssistantStreaming: Boolean(checked) })
              }
              aria-label="Stream assistant messages"
            />
          }
        />

        <SettingsRow
          title="Hide whitespace changes"
          description="Set whether the diff panel ignores whitespace-only edits by default."
          resetAction={
            settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace ? (
              <SettingResetButton
                label="diff whitespace changes"
                onClick={() =>
                  updateSettings({
                    diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.diffIgnoreWhitespace}
              onCheckedChange={(checked) =>
                updateSettings({ diffIgnoreWhitespace: Boolean(checked) })
              }
              aria-label="Hide whitespace changes by default"
            />
          }
        />
      </SettingsSection>

      <ThreadListSettingsSection />
    </>
  );
}

export function AppearanceSettingsPanel() {
  return (
    <SettingsPageContainer>
      <AppearanceSettingsSections view="appearance" />
    </SettingsPageContainer>
  );
}
