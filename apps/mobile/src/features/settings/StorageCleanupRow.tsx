import { useAtomValue } from "@effect/atom-react";
import {
  describeProjectStorageCleanup,
  PROJECT_STORAGE_CLEANUP_LABEL,
} from "@t3tools/client-runtime/operations/storage-cleanup";
import { CommandId, type EnvironmentId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { AppText as Text } from "../../components/AppText";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentConnectionState } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function StorageCleanupRow(props: { environmentId: EnvironmentId; label: string }) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  return (
    <SettingsSwitchRow
      icon="internaldrive"
      label={props.label}
      disabled={!settings || saving}
      value={settings?.automaticStorageCleanupEnabled ?? true}
      onValueChange={async (enabled) => {
        setSaving(true);
        try {
          await update({
            environmentId: props.environmentId,
            input: { patch: { automaticStorageCleanupEnabled: enabled } },
          });
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}

export function AskProjectChatsToCleanUp({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const connection = useEnvironmentConnectionState(environmentId);
  const ask = useAtomCommand(serverEnvironment.askChatsToCleanStorage, { reportFailure: false });
  const commandId = useRef<CommandId | null>(null);
  const inFlight = useRef(false);
  const [status, setStatus] = useState<string | null>(null);
  const [retry, setRetry] = useState(false);
  const canAsk = connection.data?.phase === "connected";

  const submit = async () => {
    if (inFlight.current || !canAsk) return;
    inFlight.current = true;
    commandId.current ??= CommandId.make(uuidv4());
    setStatus("Asking chats…");
    try {
      const receipt = await ask({ environmentId, input: { commandId: commandId.current } });
      if (receipt._tag !== "Success") {
        setStatus("The host didn’t confirm the requests.");
        setRetry(true);
        return;
      }
      setStatus(describeProjectStorageCleanup(receipt.value));
      setRetry(receipt.value.failed > 0);
      if (receipt.value.failed === 0) commandId.current = null;
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <>
      <SettingsRow
        icon="internaldrive"
        label={retry ? "Retry cleanup requests" : PROJECT_STORAGE_CLEANUP_LABEL}
        value={label}
        disabled={!canAsk || inFlight.current}
        onPress={() => void submit()}
      />
      {status ? (
        <Text
          accessibilityLiveRegion="polite"
          className="mx-4 mb-3 self-start rounded-full bg-subtle px-2.5 py-1 text-xs text-foreground-muted"
        >
          {status}
        </Text>
      ) : null}
    </>
  );
}
