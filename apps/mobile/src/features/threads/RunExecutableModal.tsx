import { useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, View } from "react-native";
import type { EnvironmentId, ExecutableInspection } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";

export function RunExecutableModal({
  executable,
  environmentId,
  onClose,
}: {
  executable: Exclude<ExecutableInspection, { kind: "ordinary" }>;
  environmentId: EnvironmentId;
  onClose: () => void;
}) {
  const run = useAtomCommand(shellEnvironment.runExecutable, { reportFailure: false });
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const submitted = useRef(false);
  const runnable = executable.kind === "runnable";
  const canRun = runnable && !running && name === executable.fileName;

  async function submit() {
    if (!canRun || executable.kind !== "runnable" || submitted.current) return;
    submitted.current = true;
    setRunning(true);
    setError(null);
    try {
      const result = await run({
        environmentId,
        input: { confirmationId: executable.confirmationId, fileName: name },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The host could not launch the file.");
      setRunning(false);
      submitted.current = false;
    }
  }

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (!running) onClose();
      }}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1 justify-end bg-black/45"
      >
        <View className="gap-3 rounded-t-3xl bg-sheet px-4 pb-8 pt-4">
          <Text accessibilityRole="header" className="font-t3-semibold text-base text-foreground">
            {runnable ? "Run on host machine?" : "Executable unavailable"}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {runnable
              ? "Type or paste the exact filename to launch it."
              : "The host could not find a runnable file for its operating system at this path."}
          </Text>
          <Text
            selectable
            className="rounded-lg bg-screen px-3 py-2 font-mono text-sm text-foreground"
          >
            {executable.fileName}
          </Text>
          {runnable && (
            <TextInput
              accessibilityLabel="Executable filename"
              value={name}
              onChangeText={setName}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!running}
              className="min-h-11 rounded-xl border-border bg-input px-3 text-foreground"
            />
          )}
          {error && (
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {error}
            </Text>
          )}
          <View className="flex-row justify-end gap-2">
            <Pressable
              accessibilityRole="button"
              disabled={running}
              onPress={onClose}
              className="min-h-11 justify-center px-3"
            >
              <Text className="font-t3-medium text-foreground">
                {runnable ? "Cancel" : "Close"}
              </Text>
            </Pressable>
            {runnable && (
              <Pressable
                accessibilityRole="button"
                disabled={!canRun}
                onPress={() => void submit()}
                className="min-h-11 justify-center rounded-xl bg-amber-500 px-3"
                style={{ opacity: canRun ? 1 : 0.45 }}
              >
                <Text className="font-t3-medium text-neutral-950">
                  {running ? "Launching…" : "Run on host"}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
