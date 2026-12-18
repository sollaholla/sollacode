import { useAtomValue } from "@effect/atom-react";
import {
  describeProjectStorageCleanup,
  PROJECT_STORAGE_CLEANUP_LABEL,
} from "@t3tools/client-runtime/operations/storage-cleanup";
import { CommandId, type EnvironmentId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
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

export function BackupWorktreesDirRow(props: { environmentId: EnvironmentId; label: string }) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const current = settings?.backupWorktreesDir ?? "";
  const [draft, setDraft] = useState(current);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(current);
  }, [current]);

  const trimmed = draft.trim();
  const dirty = trimmed !== current;

  const commit = async (next: string) => {
    if (saving || !settings) return;
    setSaving(true);
    try {
      await update({
        environmentId: props.environmentId,
        input: { patch: { backupWorktreesDir: next } },
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <View className="gap-2 border-t border-border p-4">
      <Text className="text-base text-foreground">Backup worktrees ({props.label})</Text>
      <Text className="text-sm text-foreground-muted">
        Optional folder on another mounted drive (APFS, ext4, or NTFS — not ExFAT/FAT32) used for
        new Vibe worktrees when primary disk headroom is low.
      </Text>
      <View className="flex-row items-center gap-2">
        <TextInput
          accessibilityLabel={`Backup worktrees folder for ${props.label}`}
          value={draft}
          editable={Boolean(settings) && !saving}
          placeholder="/Volumes/ExternalSSD/solla-worktrees"
          autoCapitalize="none"
          autoCorrect={false}
          className="flex-1 rounded-md border border-border px-2.5 py-1.5 text-sm text-foreground"
          onChangeText={setDraft}
          onSubmitEditing={() => {
            if (dirty) void commit(trimmed);
          }}
        />
        {dirty ? (
          <Pressable
            accessibilityRole="button"
            className="rounded-full px-2.5 py-1.5 disabled:opacity-40"
            disabled={saving || !settings}
            hitSlop={8}
            onPress={() => void commit(trimmed)}
          >
            <Text className="font-t3-medium text-primary">{saving ? "Saving…" : "Save"}</Text>
          </Pressable>
        ) : current.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            className="rounded-full px-2.5 py-1.5 disabled:opacity-40"
            disabled={saving || !settings}
            hitSlop={8}
            onPress={() => void commit("")}
          >
            <Text className="font-t3-medium text-foreground-muted">Clear</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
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
