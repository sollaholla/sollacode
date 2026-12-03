import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";

/** Whether connected devices can approve Windows UAC, macOS sudo, and keychain prompts on one computer. */
export function RemoteElevationApprovalRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  const enabled = settings?.remoteElevationApproval ?? false;
  return (
    <SettingsRow
      icon="checkmark.shield"
      label={props.label}
      value={enabled ? "On" : "Off"}
      disabled={!settings || saving}
      onPress={async () => {
        if (!settings || saving) return;
        setSaving(true);
        try {
          await update({
            environmentId: props.environmentId,
            input: { patch: { remoteElevationApproval: !enabled } },
          });
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}

/** Whether Solla-held browser passkeys pause for in-app approval before signing on one computer. */
export function PasskeyApprovalRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  const enabled = settings?.passkeyApprovalRequired ?? false;
  return (
    <SettingsRow
      icon="touchid"
      label={props.label}
      value={enabled ? "On" : "Off"}
      disabled={!settings || saving}
      onPress={async () => {
        if (!settings || saving) return;
        setSaving(true);
        try {
          await update({
            environmentId: props.environmentId,
            input: { patch: { passkeyApprovalRequired: !enabled } },
          });
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}
