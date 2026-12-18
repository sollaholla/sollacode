import { useEffect, useReducer, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Modal, Pressable, ScrollView, Switch, View } from "react-native";
import {
  DEFAULT_MODEL_ACCESS_POLICY,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { initialModelPolicyModalState, reduceModelPolicyModalState } from "./modelPolicyModalState";

export function ModelPolicyModal(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  parentThreadId?: ThreadId | null;
  visible: boolean;
  onClose: () => void;
}) {
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId)) ??
    DEFAULT_SERVER_SETTINGS;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const threadPolicy = settings.threadModelPolicies[props.threadId] ?? DEFAULT_MODEL_ACCESS_POLICY;
  const [state, dispatch] = useReducer(
    reduceModelPolicyModalState,
    threadPolicy,
    initialModelPolicyModalState,
  );
  const { parent, draft, search, notice } = state;
  const target = parent && props.parentThreadId ? props.parentThreadId : props.threadId;
  const policy = settings.threadModelPolicies[target] ?? DEFAULT_MODEL_ACCESS_POLICY;
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const prevVisibleRef = useRef(props.visible);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  useEffect(() => {
    const justOpened = props.visible && !prevVisibleRef.current;
    prevVisibleRef.current = props.visible;
    if (justOpened) {
      dispatch({ _tag: "ResetForOpen", policy: threadPolicy });
    }
  }, [props.visible, threadPolicy]);

  useEffect(() => {
    if (!props.visible) return;
    dispatch({ _tag: "SyncServerPolicy", policy });
  }, [policy, props.visible]);

  const catalog = providers.flatMap((provider) =>
    provider.models.map((model) => ({
      instanceId: provider.instanceId,
      model: model.slug,
      label: `${model.name} · ${provider.displayName ?? provider.instanceId}`,
    })),
  );
  for (const entry of draft.models)
    if (!catalog.some((row) => row.instanceId === entry.instanceId && row.model === entry.model))
      catalog.push({ ...entry, label: `${entry.model} · ${entry.instanceId} (unavailable)` });
  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      <View className="flex-1 bg-sheet px-5 pt-8">
        <View className="mb-4 flex-row items-center justify-between">
          <Text className="text-xl font-t3-semibold">Model restrictions</Text>
          <Pressable accessibilityRole="button" onPress={props.onClose} className="p-3">
            <Text>Done</Text>
          </Pressable>
        </View>
        <ScrollView contentContainerClassName="gap-4 pb-12" keyboardShouldPersistTaps="handled">
          <Text>
            Applies to this chat and its side chats. Parent agent restrictions also apply.
          </Text>
          {props.parentThreadId && (
            <View className="flex-row items-center justify-between">
              <Text className="flex-1">Apply to parent agent or chat and all its side chats</Text>
              <Switch
                accessibilityLabel="Apply to parent agent or chat and all its side chats"
                value={parent}
                disabled={saving}
                onValueChange={(nextParent) => {
                  const nextTarget =
                    nextParent && props.parentThreadId ? props.parentThreadId : props.threadId;
                  dispatch({
                    _tag: "SetParent",
                    parent: nextParent,
                    policy: settings.threadModelPolicies[nextTarget] ?? DEFAULT_MODEL_ACCESS_POLICY,
                  });
                }}
              />
            </View>
          )}
          {(
            [
              ["all", "Allow all models"],
              ["block", "Block selected models"],
              ["allow", "Allow only selected models"],
            ] as const
          ).map(([mode, title]) => (
            <Pressable
              key={mode}
              accessibilityRole="radio"
              accessibilityState={{ checked: draft.mode === mode, disabled: saving }}
              disabled={saving}
              className="rounded-lg border border-border p-3"
              onPress={() => {
                dispatch({ _tag: "EditDraft", draft: { ...draft, mode } });
              }}
            >
              <Text>
                {draft.mode === mode ? "● " : "○ "}
                {title}
              </Text>
            </Pressable>
          ))}
          {draft.mode !== "all" && (
            <>
              <TextInput
                accessibilityLabel="Search models for restrictions"
                placeholder="Search models…"
                value={search}
                onChangeText={(nextSearch) => dispatch({ _tag: "SetSearch", search: nextSearch })}
                className="min-h-11 rounded-lg border border-input-border bg-input p-3 text-foreground"
              />
              {catalog
                .filter((row) => row.label.toLowerCase().includes(search.toLowerCase()))
                .map((row) => (
                  <View
                    key={`${row.instanceId}:${row.model}`}
                    className="flex-row items-center gap-3"
                  >
                    <Text className="flex-1">{row.label}</Text>
                    <Switch
                      accessibilityLabel={row.label}
                      disabled={saving}
                      value={draft.models.some(
                        (entry) => entry.instanceId === row.instanceId && entry.model === row.model,
                      )}
                      onValueChange={(checked) => {
                        dispatch({
                          _tag: "EditDraft",
                          draft: {
                            ...draft,
                            models: checked
                              ? [...draft.models, { instanceId: row.instanceId, model: row.model }]
                              : draft.models.filter(
                                  (entry) =>
                                    !(
                                      entry.instanceId === row.instanceId &&
                                      entry.model === row.model
                                    ),
                                ),
                          },
                        });
                      }}
                    />
                  </View>
                ))}
              {draft.mode === "allow" && draft.models.length === 0 && (
                <Text>No models are allowed. Work will wait until you allow one.</Text>
              )}
            </>
          )}
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            className="rounded-lg bg-primary p-4 disabled:opacity-50"
            onPress={async () => {
              if (savingRef.current) return;
              savingRef.current = true;
              setSaving(true);
              dispatch({ _tag: "SaveStarted" });
              try {
                const result = await update({
                  environmentId: props.environmentId,
                  input: {
                    patch: { threadModelPolicies: { [target]: draft } },
                  },
                });
                if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                dispatch({ _tag: "SaveSucceeded" });
              } catch (error) {
                dispatch({
                  _tag: "SaveFailed",
                  message:
                    error instanceof Error
                      ? redactSensitiveTextInline(error.message)
                      : "Could not save restrictions.",
                });
              } finally {
                savingRef.current = false;
                setSaving(false);
              }
            }}
          >
            <Text className="text-center font-t3-bold text-primary-foreground">
              {saving ? "Saving…" : "Save restrictions"}
            </Text>
          </Pressable>
          {notice && <Text accessibilityRole="alert">{notice}</Text>}
        </ScrollView>
      </View>
    </Modal>
  );
}
