import { useAtomValue } from "@effect/atom-react";
import type { ClaudeIdleCompactionMode, EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";

const LABELS: Record<ClaudeIdleCompactionMode, string> = {
  onReturn: "When I return",
  beforeCacheExpires: "Before cache expires",
  off: "Never",
};
const NEXT: Record<ClaudeIdleCompactionMode, ClaudeIdleCompactionMode> = {
  onReturn: "beforeCacheExpires",
  beforeCacheExpires: "off",
  off: "onReturn",
};

/**
 * What one computer does with a large Claude chat whose cached copy has
 * expired. A tap moves to the next choice; the value shown is the current one.
 */
export function IdleCompactionRow(props: { environmentId: EnvironmentId; label: string }) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  const mode = settings?.claudeIdleCompaction ?? "onReturn";
  return (
    <SettingsRow
      icon="archivebox.fill"
      label={props.label}
      value={LABELS[mode]}
      disabled={!settings || saving}
      onPress={async () => {
        if (!settings || saving) return;
        setSaving(true);
        try {
          await update({
            environmentId: props.environmentId,
            input: { patch: { claudeIdleCompaction: NEXT[mode] } },
          });
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}
