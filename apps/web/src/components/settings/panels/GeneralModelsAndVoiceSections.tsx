import { useAtomValue } from "@effect/atom-react";
import { type ClaudeIdleCompactionMode, ProviderDriverKind } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";

import { usePrimaryEnvironmentId } from "../../../state/environments";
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
import { primaryServerProvidersAtom } from "../../../state/server";
import { ProviderModelPicker } from "../../chat/ProviderModelPicker";
import { TraitsPicker } from "../../chat/TraitsPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settingsLayout";
import { SharedBackendModelsSettings } from "./SharedBackendSettingsSection";

const CLAUDE_IDLE_COMPACTION_LABELS: Record<ClaudeIdleCompactionMode, string> = {
  onReturn: "Compact when I return",
  beforeCacheExpires: "Compact before the cache expires",
  off: "Never",
};

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

function useTextGenerationModelContext() {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const textGenerationCapableProviders = serverProviders.filter(
    (provider) => provider.runtimeCapabilities?.textGeneration !== false,
  );
  const textGenerationModelSelection = resolveAppModelSelectionState(
    settings,
    textGenerationCapableProviders,
  );
  const textGenerationModelInstanceEntries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(
      deriveProviderInstanceEntries(textGenerationCapableProviders),
      settings,
    ),
  );

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return {
    primaryEnvironmentId,
    settings,
    updateSettings,
    textGenerationCapableProviders,
    textGenerationModelSelection,
    textGenerationModelInstanceEntries,
  };
}

export function GeneralModelsSection() {
  const {
    primaryEnvironmentId,
    settings,
    updateSettings,
    textGenerationCapableProviders,
    textGenerationModelSelection,
    textGenerationModelInstanceEntries,
  } = useTextGenerationModelContext();

  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const textGenModel = textGenerationModelSelection.model;
  const textGenModelOptions = textGenerationModelSelection.options;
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

  return (
    <SettingsSection title="Models">
      <SharedBackendModelsSettings environmentId={primaryEnvironmentId} />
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
              environmentId={primaryEnvironmentId ?? undefined}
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
                    textGenerationCapableProviders,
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

export function GeneralVoiceSection() {
  const {
    primaryEnvironmentId,
    settings,
    updateSettings,
    textGenerationCapableProviders,
    textGenerationModelSelection,
    textGenerationModelInstanceEntries,
  } = useTextGenerationModelContext();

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
                environmentId={primaryEnvironmentId ?? undefined}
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
