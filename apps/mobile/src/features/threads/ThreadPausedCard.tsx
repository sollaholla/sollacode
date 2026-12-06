import {
  classifyThreadPause,
  describeThreadPause,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  pauseAccountChoices,
  pauseModelChoices,
} from "@t3tools/client-runtime/state/thread-pause-choices";
import type { ModelSelection, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/AppText";

function Choice(props: {
  readonly label: string;
  readonly primary?: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.primary === true
          ? "min-h-11 flex-1 items-center justify-center rounded-lg bg-primary px-3"
          : "min-h-11 flex-1 items-center justify-center rounded-lg border border-border px-3"
      }
    >
      <Text
        className={
          props.primary === true
            ? "font-t3-bold text-sm text-primary-foreground"
            : "font-t3-bold text-sm text-foreground"
        }
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/**
 * What a thread shows when its provider stopped. Nothing was lost and nothing
 * moves on its own: the person resumes, picks another model or account,
 * inspects the provider error details, resets the session, or dismisses.
 */
export function ThreadPausedCard(props: {
  readonly lastError: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly currentInstanceId: ProviderInstanceId | null;
  readonly currentModel: string | null;
  readonly resuming: boolean;
  readonly disabled: boolean;
  readonly onResume: (modelSelection?: ModelSelection) => void;
  readonly onSwitchModel?: (modelSelection: ModelSelection) => void;
  readonly onResetSession?: () => void;
  /** Other chats stopped on this model, which Resume all brings back with this one. */
  readonly otherPausedCount: number;
  readonly onResumeAll: () => void;
}) {
  const navigation = useNavigation();
  const [activePicker, setActivePicker] = useState<"none" | "model" | "account">("none");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  useEffect(() => {
    setActivePicker("none");
    setDetailsOpen(false);
  }, [props.lastError]);

  const current = props.providers.find((entry) => entry.instanceId === props.currentInstanceId);
  const title = describeThreadPause(
    classifyThreadPause(props.lastError),
    current?.displayName ?? "The provider",
  );
  const labelOf = (provider: ServerProvider) => provider.displayName ?? provider.driver;
  const modelGroups = useMemo(
    () =>
      pauseModelChoices({
        providers: props.providers,
        summaries: [],
        currentInstanceId: props.currentInstanceId,
        currentModel: props.currentModel,
        labelOf,
        nowMs: Date.now(),
      }),
    [props.currentInstanceId, props.currentModel, props.providers],
  );
  const accountChoices = useMemo(
    () =>
      pauseAccountChoices({
        providers: props.providers,
        summaries: [],
        current,
        currentModel: props.currentModel,
        labelOf,
        nowMs: Date.now(),
      }),
    [current, props.currentModel, props.providers],
  );

  if (dismissedError !== null && dismissedError === props.lastError) {
    return null;
  }

  const blocked = props.disabled || props.resuming;
  const applySelection = (selection: ModelSelection) => {
    setActivePicker("none");
    if (props.onSwitchModel) props.onSwitchModel(selection);
    else props.onResume(selection);
  };

  return (
    <View className="mx-4 mb-3 gap-2 rounded-xl border border-border bg-card p-3">
      <View className="flex-row items-start justify-between gap-2">
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-sm text-foreground">{title}</Text>
          <Text className="text-xs text-foreground-muted">
            This chat is paused. Nothing was lost.
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss paused notice"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          onPress={() => setDismissedError(props.lastError)}
          className="min-h-8 min-w-8 items-center justify-center rounded-md active:opacity-70"
        >
          <Text className="font-t3-bold text-sm text-foreground-muted">✕</Text>
        </Pressable>
      </View>

      {activePicker === "model" ? (
        <ScrollView className="max-h-56" keyboardShouldPersistTaps="handled">
          {modelGroups.map((group) => (
            <View key={group.instanceId} className="pb-2">
              <Text className="pb-1 text-xs text-foreground-muted">{group.label}</Text>
              {group.models.map((choice) => (
                <Pressable
                  key={choice.model}
                  accessibilityRole="button"
                  accessibilityLabel={`Resume on ${choice.name}`}
                  disabled={blocked}
                  className="min-h-11 justify-center"
                  onPress={() =>
                    applySelection({ instanceId: choice.instanceId, model: choice.model })
                  }
                >
                  <Text className="text-sm text-foreground">{choice.name}</Text>
                </Pressable>
              ))}
            </View>
          ))}
        </ScrollView>
      ) : null}

      {activePicker === "account" ? (
        <ScrollView className="max-h-56" keyboardShouldPersistTaps="handled">
          {accountChoices.map((choice) => (
            <Pressable
              key={choice.instanceId}
              accessibilityRole="button"
              accessibilityLabel={`Switch to ${choice.label}`}
              disabled={blocked}
              className="min-h-11 justify-center"
              onPress={() => applySelection({ instanceId: choice.instanceId, model: choice.model })}
            >
              <Text className="text-sm text-foreground">{choice.label}</Text>
            </Pressable>
          ))}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Manage accounts in Settings"
            disabled={props.disabled}
            className="min-h-11 justify-center border-t border-border/60"
            onPress={() => {
              setActivePicker("none");
              navigation.navigate("SettingsSheet", { screen: "Settings" });
            }}
          >
            <Text className="text-sm text-foreground-muted">Sign in to another account…</Text>
          </Pressable>
        </ScrollView>
      ) : null}

      <View className="flex-row gap-2">
        <Choice
          label={activePicker === "model" ? "Cancel" : "Switch model"}
          disabled={props.disabled || modelGroups.length === 0}
          onPress={() =>
            setActivePicker((currentPicker) => (currentPicker === "model" ? "none" : "model"))
          }
        />
        <Choice
          label={activePicker === "account" ? "Cancel" : "Switch account"}
          disabled={props.disabled}
          onPress={() => {
            if (accountChoices.length > 0) {
              setActivePicker((currentPicker) =>
                currentPicker === "account" ? "none" : "account",
              );
              return;
            }
            navigation.navigate("SettingsSheet", { screen: "Settings" });
          }}
        />
        <Choice
          label={props.resuming ? "Resuming…" : "Resume"}
          primary
          disabled={blocked}
          onPress={() => props.onResumeAll()}
        />
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: detailsOpen }}
        hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
        onPress={() => setDetailsOpen((open) => !open)}
        className="self-start py-1 active:opacity-70"
      >
        <Text className="text-xs font-t3-medium text-foreground-muted">
          {detailsOpen ? "Hide details" : "Details"}
        </Text>
      </Pressable>

      {detailsOpen ? (
        <View className="gap-2 rounded-lg border border-border/70 bg-screen p-2.5">
          <Text selectable className="text-xs leading-relaxed text-foreground-muted">
            {props.lastError || "No provider error details were reported."}
          </Text>
          {props.onResetSession ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Reset session"
              disabled={blocked}
              onPress={() => props.onResetSession?.()}
              className="min-h-11 self-start justify-center rounded-lg border border-border px-3 active:opacity-70"
            >
              <Text className="font-t3-semibold text-xs text-foreground">Reset session</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
