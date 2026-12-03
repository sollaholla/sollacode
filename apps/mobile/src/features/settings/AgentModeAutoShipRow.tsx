import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";

/** Whether Agent mode auto-approves Ship it deploy actions on one computer. A tap flips it. */
export function AgentModeAutoShipRow(props: { environmentId: EnvironmentId; label: string }) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  const enabled = settings?.agentModeAutoShip ?? true;
  return (
    <SettingsRow
      icon="bolt.circle"
      label={props.label}
      value={enabled ? "On" : "Off"}
      disabled={!settings || saving}
      onPress={async () => {
        if (!settings || saving) return;
        setSaving(true);
        try {
          await update({
            environmentId: props.environmentId,
            input: { patch: { agentModeAutoShip: !enabled } },
          });
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}
