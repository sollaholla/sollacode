import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  SPARK_SUMMARY_MAX_CHARS,
  SPARK_SUMMARY_MIN_CHARS,
  type ModelSelection,
} from "@t3tools/contracts";
import type { CSSProperties } from "react";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  createModelSelection,
  findEffortOptionDescriptor,
  getModelSelectionStringOptionValue,
  normalizeModelSlug,
  splitAntigravityModel,
} from "@t3tools/shared/model";
import { MessageSquareTextIcon } from "lucide-react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerProvidersAtom } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

/** How a length reads, matching the slider labels in Spark on the phone. */
function summaryLengthLabel(chars: number): string {
  if (chars < 100) return "One line";
  if (chars < 160) return "A sentence";
  if (chars < 220) return "Two sentences";
  return "A few sentences";
}

function sliderStyle(value: number): CSSProperties {
  const ratio =
    (value - SPARK_SUMMARY_MIN_CHARS) / (SPARK_SUMMARY_MAX_CHARS - SPARK_SUMMARY_MIN_CHARS);
  return {
    "--glass-slider-progress": `${ratio * 100}%`,
    "--glass-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
}

/** Spark summaries are written by Claude, OpenAI, or Antigravity (Gemini) models. */
const SUMMARY_DRIVERS = new Set<string>(["claudeAgent", "codex", "antigravity"]);

function normalizeSummaryModelSelection(
  selection: ModelSelection,
  entry: ProviderInstanceEntry | undefined,
): ModelSelection {
  if (entry?.driverKind !== "antigravity") {
    return createModelSelection(selection.instanceId, selection.model, selection.options);
  }
  const split = splitAntigravityModel(selection.model);
  const existingEffort = getModelSelectionStringOptionValue(selection, "effort");
  const otherOptions = (selection.options ?? []).filter((option) => option.id !== "effort");
  const modelRecord = entry.models.find((candidate) => candidate.slug === split.model);
  const effortDescriptor = findEffortOptionDescriptor(modelRecord?.capabilities);
  if (effortDescriptor !== undefined) {
    const supportedValues = new Set(effortDescriptor.options.map((option) => option.id));
    const preferred = existingEffort ?? split.effort ?? "low";
    const resolvedEffort = supportedValues.has(preferred)
      ? preferred
      : (effortDescriptor.options[0]?.id ??
        effortDescriptor.options.find((option) => option.isDefault)?.id);
    return createModelSelection(
      selection.instanceId,
      split.model,
      resolvedEffort !== undefined
        ? [...otherOptions, { id: "effort", value: resolvedEffort }]
        : otherOptions,
    );
  }
  if (modelRecord !== undefined) {
    return createModelSelection(selection.instanceId, split.model, otherOptions);
  }
  const explicitEffort = existingEffort ?? split.effort;
  return createModelSelection(
    selection.instanceId,
    split.model,
    explicitEffort !== undefined
      ? [...otherOptions, { id: "effort", value: explicitEffort }]
      : otherOptions,
  );
}

/**
 * Whether Spark shows long agent updates as short texts, and which model
 * writes them. Automatic picks a fast model from the agent's own provider.
 */
export function SparkSummarySettingsSection() {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const summaryProviders = serverProviders.filter(
    (provider) =>
      SUMMARY_DRIVERS.has(provider.driver) &&
      provider.runtimeCapabilities?.textGeneration !== false,
  );
  const instanceEntries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(deriveProviderInstanceEntries(summaryProviders), settings),
  );
  const entryByInstanceId = new Map(
    instanceEntries.map((entry) => [entry.instanceId, entry] as const),
  );
  const chosen = settings.sparkSummaryModelSelection;
  const fallbackEntry =
    instanceEntries.find(
      (entry) => entry.instanceId === settings.textGenerationModelSelection.instanceId,
    ) ?? instanceEntries[0];
  const defaultSelection =
    fallbackEntry === undefined
      ? null
      : normalizeSummaryModelSelection(
          fallbackEntry.instanceId === settings.textGenerationModelSelection.instanceId
            ? settings.textGenerationModelSelection
            : createModelSelection(
                fallbackEntry.instanceId,
                DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[fallbackEntry.driverKind] ??
                  fallbackEntry.models[0]?.slug ??
                  "",
              ),
          fallbackEntry,
        );
  const chosenDisplayModel =
    chosen === null
      ? null
      : (normalizeModelSlug(chosen.model, entryByInstanceId.get(chosen.instanceId)?.driverKind) ??
        chosen.model);
  const activeSelection = chosen ?? defaultSelection;
  const activeDisplayModel =
    activeSelection === null
      ? null
      : (normalizeModelSlug(
          activeSelection.model,
          entryByInstanceId.get(activeSelection.instanceId)?.driverKind,
        ) ?? activeSelection.model);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    summaryProviders,
    activeSelection?.instanceId ?? null,
    activeDisplayModel,
  );

  return (
    <SettingsSection title="Summaries" icon={<MessageSquareTextIcon className="size-4" />}>
      <SettingsRow
        title="Summarize agent updates"
        description="Long updates that are not replies to you (Agent mode follow-ups, scheduled tasks, messages between chats) show in Spark as a short text. Press and hold one in Spark to read the whole message. Replies to your texts always show in full."
        resetAction={
          settings.sparkSummariesEnabled !== DEFAULT_UNIFIED_SETTINGS.sparkSummariesEnabled ? (
            <SettingResetButton
              label="summarize agent updates"
              onClick={() =>
                updateSettings({
                  sparkSummariesEnabled: DEFAULT_UNIFIED_SETTINGS.sparkSummariesEnabled,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.sparkSummariesEnabled}
            onCheckedChange={(checked) =>
              updateSettings({ sparkSummariesEnabled: Boolean(checked) })
            }
            aria-label="Summarize agent updates in Spark"
          />
        }
      />
      {settings.sparkSummariesEnabled ? (
        <SettingsRow
          title="Summary length"
          description={`About ${settings.sparkSummaryMaxChars} characters: ${summaryLengthLabel(settings.sparkSummaryMaxChars).toLowerCase()}. Shorter reads more like a text. A new length applies to new updates.`}
          resetAction={
            settings.sparkSummaryMaxChars !== DEFAULT_UNIFIED_SETTINGS.sparkSummaryMaxChars ? (
              <SettingResetButton
                label="summary length"
                onClick={() =>
                  updateSettings({
                    sparkSummaryMaxChars: DEFAULT_UNIFIED_SETTINGS.sparkSummaryMaxChars,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="flex w-full items-center gap-3 sm:w-52">
              <output
                className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                htmlFor="spark-summary-length"
              >
                {settings.sparkSummaryMaxChars}
              </output>
              <input
                aria-label="Summary length"
                className="glass-opacity-slider min-w-0 flex-1"
                id="spark-summary-length"
                max={SPARK_SUMMARY_MAX_CHARS}
                min={SPARK_SUMMARY_MIN_CHARS}
                step={20}
                style={sliderStyle(settings.sparkSummaryMaxChars)}
                type="range"
                value={settings.sparkSummaryMaxChars}
                onChange={(event) => {
                  const value = Number(event.currentTarget.value);
                  if (
                    Number.isInteger(value) &&
                    value >= SPARK_SUMMARY_MIN_CHARS &&
                    value <= SPARK_SUMMARY_MAX_CHARS
                  ) {
                    updateSettings({ sparkSummaryMaxChars: value });
                  }
                }}
              />
            </div>
          }
        />
      ) : null}
      <SettingsRow
        title="Summary model"
        description={
          chosen === null
            ? "Automatic: a fast model from the agent's own provider. Your Utility AI model when it is from that provider, otherwise Claude Haiku for Claude agents, OpenAI's fast model for Codex agents, and Gemini 3.8 Flash (Low) for Antigravity agents. Turn on to choose one."
            : "Writes every Spark summary. Turn off to go back to Automatic."
        }
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {chosen !== null && chosenDisplayModel !== null ? (
              <ProviderModelPicker
                environmentId={primaryEnvironmentId ?? undefined}
                activeInstanceId={chosen.instanceId}
                model={chosenDisplayModel}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={modelOptionsByInstance}
                triggerVariant="outline"
                triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
                triggerAriaLabel="Summary model"
                onInstanceModelChange={(instanceId, model) =>
                  updateSettings({
                    sparkSummaryModelSelection: normalizeSummaryModelSelection(
                      createModelSelection(instanceId, model),
                      entryByInstanceId.get(instanceId),
                    ),
                  })
                }
              />
            ) : null}
            <Switch
              checked={chosen !== null}
              disabled={!settings.sparkSummariesEnabled || defaultSelection === null}
              onCheckedChange={(checked) =>
                updateSettings({
                  sparkSummaryModelSelection:
                    checked && defaultSelection !== null ? defaultSelection : null,
                })
              }
              aria-label="Choose the summary model"
            />
          </div>
        }
      />
    </SettingsSection>
  );
}
