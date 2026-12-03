import type { SidebarThreadViewMode } from "@t3tools/client-runtime/state/sidebar-inbox-grouping";
import { useEffect, useState } from "react";

import {
  useClientSettings,
  useSidebarV2Enabled,
  useUpdateClientSettings,
} from "../../hooks/useSettings";
import { useUiStateStore } from "../../uiStateStore";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const AUTO_SETTLE_MIN_DAYS = 1;
const AUTO_SETTLE_MAX_DAYS = 90;
const AUTO_SETTLE_DEFAULT_DAYS = 3;

function AutoSettleDaysInput({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (days: number) => void;
}) {
  // Local draft so the field can be emptied mid-edit; the setting only moves
  // on valid input and snaps back to the persisted value on blur.
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  return (
    <Input
      type="number"
      min={AUTO_SETTLE_MIN_DAYS}
      max={AUTO_SETTLE_MAX_DAYS}
      className="w-full sm:w-24"
      value={draft}
      onChange={(event) => {
        setDraft(event.target.value);
        // Number(), not parseInt: "3.5" must be rejected (not truncated to a
        // committed 3 while the field shows 3.5) — commit only when the
        // persisted value matches the displayed one.
        const parsed = Number(event.target.value);
        if (
          Number.isInteger(parsed) &&
          parsed >= AUTO_SETTLE_MIN_DAYS &&
          parsed <= AUTO_SETTLE_MAX_DAYS
        ) {
          onCommit(parsed);
        }
      }}
      onBlur={() => setDraft(String(value))}
      aria-label="Days of inactivity before auto-settle"
    />
  );
}

/**
 * Thread-list presentation settings.
 *
 * Graduated out of the Beta section once the flat list and auto-settle had
 * been running as the default long enough to be ordinary behaviour.
 */
const SIDEBAR_VIEW_MODE_LABELS: Record<SidebarThreadViewMode, string> = {
  simple: "Simple",
  grouped: "Grouped",
};

export function ThreadListSettingsSection() {
  const sidebarV2Enabled = useSidebarV2Enabled();
  const sidebarAutoSettleAfterDays = useClientSettings(
    (settings) => settings.sidebarAutoSettleAfterDays,
  );
  const sidebarV2ViewMode = useUiStateStore((state) => state.sidebarV2ViewMode);
  const setSidebarV2ViewMode = useUiStateStore((state) => state.setSidebarV2ViewMode);
  const updateSettings = useUpdateClientSettings();

  return (
    <SettingsSection title="Thread list">
      <SettingsRow
        title="Flat thread list"
        description="One flat list in creation order. Active work renders as rich cards; settled threads collapse to compact rows. Settling requires an up-to-date server — on older servers threads simply stay active. Switch back any time."
        control={
          <Switch
            checked={sidebarV2Enabled}
            // Touching the switch pins the choice, so a nightly build that
            // defaults it on does not flip it back after the user opts out.
            onCheckedChange={(checked) =>
              updateSettings({
                sidebarV2Enabled: Boolean(checked),
                sidebarV2ConfiguredByUser: true,
              })
            }
            aria-label="Use the flat thread list"
          />
        }
      />
      {sidebarV2Enabled ? (
        <>
          <SettingsRow
            title="Thread view"
            description="Simple keeps one chronological list. Grouped separates active chats into Working, Finished, and Idle dropdowns."
            control={
              <Select<SidebarThreadViewMode>
                value={sidebarV2ViewMode}
                onValueChange={(value) => {
                  if (value === "simple" || value === "grouped") {
                    setSidebarV2ViewMode(value);
                  }
                }}
              >
                <SelectTrigger className="w-full sm:w-36" aria-label="Sidebar thread view mode">
                  <SelectValue>{SIDEBAR_VIEW_MODE_LABELS[sidebarV2ViewMode]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="simple">Simple</SelectItem>
                  <SelectItem value="grouped">Grouped</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            title="Auto-settle inactive threads"
            description="Threads with no activity for this long settle automatically. Threads on merged or closed PRs always settle."
            control={
              <Switch
                checked={sidebarAutoSettleAfterDays !== null}
                onCheckedChange={(checked) =>
                  updateSettings({
                    sidebarAutoSettleAfterDays: checked ? AUTO_SETTLE_DEFAULT_DAYS : null,
                  })
                }
                aria-label="Auto-settle inactive threads"
              />
            }
          />
          {sidebarAutoSettleAfterDays !== null ? (
            <SettingsRow
              title="Days of inactivity before auto-settle"
              description="Any new activity un-settles a thread automatically."
              control={
                <AutoSettleDaysInput
                  value={sidebarAutoSettleAfterDays}
                  onCommit={(days) => updateSettings({ sidebarAutoSettleAfterDays: days })}
                />
              }
            />
          ) : null}
        </>
      ) : null}
    </SettingsSection>
  );
}
