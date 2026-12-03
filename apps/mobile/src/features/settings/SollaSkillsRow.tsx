import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";

/** Whether one computer gives its Claude chats the Solla skills. A tap flips it. */
export function SollaSkillsRow(props: { environmentId: EnvironmentId; label: string }) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  const enabled = settings?.sollaSkills ?? true;
  return (
    <SettingsRow
      icon="checkmark.seal.fill"
      label={props.label}
      value={enabled ? "On" : "Off"}
      disabled={!settings || saving}
      onPress={async () => {
        if (!settings || saving) return;
        setSaving(true);
        try {
          await update({
            environmentId: props.environmentId,
            input: { patch: { sollaSkills: !enabled } },
          });
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}
