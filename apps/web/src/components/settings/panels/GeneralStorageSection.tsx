import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_ATTACHMENT_RETENTION_HOURS,
  MIN_ATTACHMENT_RETENTION_HOURS,
} from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Equal from "effect/Equal";
import { SettingsIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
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
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { DatabaseStorageSettingsSection } from "../DatabaseStorageSettings";
import { resolveBackgroundActivityProfileOption } from "../SettingsPanels.logic";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settingsLayout";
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

export function GeneralStorageSection() {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const [backgroundActivityDialogOpen, setBackgroundActivityDialogOpen] = useState(false);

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
                <SelectTrigger className="w-full sm:w-40" aria-label="Background activity profile">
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
          title="Keep Vibe worktrees by default"
          description="Keep checkouts after completion or deletion. Projects remember your last choice in New item. Existing items stay unchanged."
          control={
            <Switch
              checked={settings.keepVibeWorktrees}
              onCheckedChange={(checked) => updateSettings({ keepVibeWorktrees: checked })}
              aria-label="Keep Vibe worktrees by default"
            />
          }
        />

        <SettingsRow
          title="Backup worktrees folder"
          description="Optional folder on another mounted drive (APFS, ext4, or NTFS — not ExFAT/FAT32) used for new Vibe worktrees when primary disk headroom is low. Projects with their own worktree folder never use it. Leave empty to use only the default folder."
          resetAction={
            settings.backupWorktreesDir !== DEFAULT_UNIFIED_SETTINGS.backupWorktreesDir ? (
              <SettingResetButton
                label="backup worktrees folder"
                onClick={() =>
                  updateSettings({
                    backupWorktreesDir: DEFAULT_UNIFIED_SETTINGS.backupWorktreesDir,
                  })
                }
              />
            ) : null
          }
          control={
            <DraftInput
              className="w-full sm:w-72"
              value={settings.backupWorktreesDir}
              onCommit={(next) => updateSettings({ backupWorktreesDir: next })}
              placeholder="/Volumes/ExternalSSD/solla-worktrees"
              spellCheck={false}
              aria-label="Backup worktrees folder"
            />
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
