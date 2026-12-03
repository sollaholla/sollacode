import {
  chatHistoryCleanupConfirmation,
  describeChatHistoryPreview,
  describeChatHistoryResult,
  parseChatHistoryDays,
} from "@t3tools/client-runtime/state/databaseStorage";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ChatHistoryCleanupPreview, EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { Alert, Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function ChatHistoryCleanupRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const previewCleanup = useAtomCommand(serverEnvironment.previewChatHistoryCleanup, {
    reportFailure: false,
  });
  const deleteHistory = useAtomCommand(serverEnvironment.deleteChatHistory, {
    reportFailure: false,
  });
  const [daysText, setDaysText] = useState("30");
  const [preview, setPreview] = useState<ChatHistoryCleanupPreview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"preview" | "delete" | null>(null);
  const days = parseChatHistoryDays(daysText);

  const runPreview = async () => {
    if (days === null || busy !== null) return;
    setPreview(null);
    setNotice(null);
    setBusy("preview");
    try {
      const result = await previewCleanup({ environmentId: props.environmentId, input: { days } });
      if (result._tag === "Success") {
        setPreview(result.value);
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setNotice(
          error instanceof Error ? error.message : "The cleanup preview could not be loaded.",
        );
      }
    } finally {
      setBusy(null);
    }
  };

  const remove = async (selected: ChatHistoryCleanupPreview) => {
    setPreview(null);
    setBusy("delete");
    try {
      const result = await deleteHistory({
        environmentId: props.environmentId,
        input: { previewId: selected.previewId },
      });
      if (result._tag === "Success") {
        setNotice(describeChatHistoryResult(result.value));
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setNotice(
          error instanceof Error
            ? error.message
            : "Could not confirm which chats were deleted. Preview again to see what remains.",
        );
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <View className="gap-2 border-t border-border p-4">
      <Text className="text-base text-foreground">Chat history</Text>
      <Text className="text-sm text-foreground-muted">
        Delete inactive chats by their last activity. Chats with active work, saved artifacts, or
        dependent side chats are kept.
      </Text>
      <View className="flex-row flex-wrap items-center gap-2">
        <Text className="text-sm text-foreground-muted">Older than</Text>
        <TextInput
          accessibilityLabel="Chat history age in days"
          value={daysText}
          maxLength={4}
          keyboardType="number-pad"
          editable={busy === null}
          className="min-w-14 rounded-md border border-border px-2 py-1 text-foreground"
          onChangeText={(value) => {
            setDaysText(value);
            setPreview(null);
            setNotice(null);
          }}
        />
        <Text className="text-sm text-foreground-muted">days</Text>
        <Pressable
          accessibilityRole="button"
          className="rounded-full px-2 py-2 disabled:opacity-40"
          disabled={busy !== null || days === null}
          onPress={() => void runPreview()}
        >
          <Text className="font-t3-medium text-primary">
            {busy === "preview" ? "Estimating…" : "Preview cleanup"}
          </Text>
        </Pressable>
      </View>
      {preview !== null || notice !== null || busy === "delete" ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {preview !== null ? describeChatHistoryPreview(preview) : (notice ?? "Deleting chats…")}
        </Text>
      ) : null}
      {preview !== null && preview.chatCount > 0 ? (
        <Pressable
          accessibilityRole="button"
          className="self-start rounded-full py-2"
          onPress={() =>
            Alert.alert(
              `Delete chat history on ${props.label}?`,
              chatHistoryCleanupConfirmation(preview),
              [
                { text: "Cancel", style: "cancel" },
                { text: "Delete chats", style: "destructive", onPress: () => void remove(preview) },
              ],
            )
          }
        >
          <Text className="font-t3-medium text-danger-foreground">Delete chats…</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
