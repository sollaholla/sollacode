import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, VmAgentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/AppText";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vmAgentEnvironment } from "../../../state/vmAgents";

type AgentRulesRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly agentId: string;
}>;

export function AgentRulesRouteScreen({ route }: AgentRulesRouteProps) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const vmAgentId = VmAgentId.make(route.params.agentId);
  const rulesAtom = useMemo(
    () => vmAgentEnvironment.rules({ environmentId, input: { vmAgentId } }),
    [environmentId, vmAgentId],
  );
  const result = useAtomValue(rulesAtom);
  const rules = Option.getOrNull(AsyncResult.value(result));
  const updateRules = useAtomCommand(vmAgentEnvironment.updateRules, { reportFailure: false });
  const [baseline, setBaseline] = useState("");
  const [draft, setDraft] = useState("");
  const [initializedFor, setInitializedFor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (rules === null || initializedFor === rules.vmAgentId) return;
    setBaseline(rules.content);
    setDraft(rules.content);
    setInitializedFor(rules.vmAgentId);
  }, [initializedFor, rules]);

  const loadError =
    result._tag === "Failure"
      ? (() => {
          const error = Cause.squash(result.cause);
          return error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "Could not load this agent's rules.";
        })()
      : null;
  const dirty = draft !== baseline;

  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    const saved = await updateRules({
      environmentId,
      input: { vmAgentId, content: draft },
    });
    if (saved._tag === "Success") {
      setBaseline(saved.value.content);
      setDraft(saved.value.content);
    } else {
      const error = Cause.squash(saved.cause);
      setSaveError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Could not save this agent's rules.",
      );
    }
    setSaving(false);
  };

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="min-w-0 gap-4 px-4 py-5"
    >
      <View className="min-w-0 gap-1">
        <Text className="text-xl font-t3-bold text-foreground">Rules</Text>
        <Text className="text-sm leading-5 text-foreground-muted">
          Edit AGENTS.md for this agent's isolated working directory. CLAUDE.md points to it, so new
          turns read one source of truth automatically.
        </Text>
      </View>
      <View className="min-w-0 overflow-hidden rounded-2xl border border-border bg-sheet">
        <View className="min-w-0 flex-row items-center justify-between gap-3 border-b border-border px-4 py-3">
          <Text className="font-t3-bold text-foreground">AGENTS.md</Text>
          <Text className="text-xs text-foreground-muted">
            {draft.length.toLocaleString()} / 100,000
          </Text>
        </View>
        <TextInput
          accessibilityLabel="Agent rules"
          className="min-h-96 rounded-none border-0 bg-transparent font-mono text-sm leading-5"
          editable={loadError === null && rules !== null && !saving}
          multiline
          placeholder={
            rules === null && loadError === null
              ? "Loading rules…"
              : "Add durable agent instructions…"
          }
          textAlignVertical="top"
          value={draft}
          onChangeText={setDraft}
        />
      </View>
      {loadError ? (
        <Text className="text-sm text-red-600 dark:text-red-300">{loadError}</Text>
      ) : null}
      {saveError ? (
        <Text className="text-sm text-red-600 dark:text-red-300">{saveError}</Text>
      ) : null}
      <View className="min-w-0 flex-row gap-2">
        <Pressable
          accessibilityRole="button"
          className="min-h-12 flex-1 items-center justify-center rounded-xl border border-border px-4 disabled:opacity-50"
          disabled={!dirty || saving}
          onPress={() => setDraft(baseline)}
        >
          <Text className="font-t3-bold text-foreground">Reset</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          className="min-h-12 flex-1 items-center justify-center rounded-xl bg-primary px-4 disabled:opacity-50"
          disabled={!dirty || saving}
          onPress={() => void save()}
        >
          <Text className="font-t3-bold text-primary-foreground">
            {saving ? "Saving…" : "Save"}
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
