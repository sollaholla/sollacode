import {
  classifyThreadPause,
  describeThreadPause,
} from "@t3tools/client-runtime/state/thread-activity";
import type { ThreadPauseDraftView } from "@t3tools/client-runtime/state/thread-pause-choices";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/AppText";

type Field = "provider" | "model" | "effort";

function UsageLeft(props: { readonly percentLeft: number | null }) {
  if (props.percentLeft === null) return null;
  return (
    <Text
      className={
        props.percentLeft === 0
          ? "text-xs text-danger-foreground"
          : "text-xs tabular-nums text-foreground-muted"
      }
    >
      {props.percentLeft === 0 ? "Out of usage" : `${props.percentLeft}% left`}
    </Text>
  );
}

/**
 * One staged choice: a caption over the current value. A changed field is
 * marked, so the person sees what Resume will change before pressing it.
 */
function StagedField(props: {
  readonly caption: string;
  readonly value: string;
  readonly changed: boolean;
  readonly open: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.caption}: ${props.value}${props.changed ? ", changed" : ""}`}
      accessibilityState={{ expanded: props.open, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.open
          ? "min-h-11 min-w-0 flex-1 justify-center rounded-lg border border-foreground/40 bg-screen px-2.5 py-1.5"
          : props.changed
            ? "min-h-11 min-w-0 flex-1 justify-center rounded-lg border border-primary/60 px-2.5 py-1.5 active:opacity-70"
            : "min-h-11 min-w-0 flex-1 justify-center rounded-lg border border-border px-2.5 py-1.5 active:opacity-70"
      }
    >
      <Text className="text-[11px] text-foreground-muted" numberOfLines={1}>
        {props.caption}
        {props.changed ? <Text className="text-[11px] text-primary"> · changed</Text> : null}
      </Text>
      <Text className="font-t3-semibold text-sm text-foreground" numberOfLines={1}>
        {props.value}
      </Text>
    </Pressable>
  );
}

function OptionRow(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly trailing?: ReactNode;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-11 flex-row items-center gap-2 border-b border-border/50 px-1 active:opacity-70"
    >
      <Text
        className={
          props.selected
            ? "min-w-0 flex-1 font-t3-semibold text-sm text-foreground"
            : "min-w-0 flex-1 text-sm text-foreground"
        }
        numberOfLines={1}
      >
        {props.label}
      </Text>
      {props.trailing}
      <Text className="w-4 text-center text-sm text-primary">{props.selected ? "✓" : ""}</Text>
    </Pressable>
  );
}

/**
 * What a thread shows when its provider stopped. Nothing was lost and nothing
 * moves on its own: Provider, Model and Effort only stage a choice (the
 * composer draft), and Resume is the one action that applies it. With a
 * changed choice, Resume first offers the chats on the same provider and
 * model class.
 */
export function ThreadPausedCard(props: {
  readonly lastError: string;
  readonly providerLabel: string;
  readonly draft: ThreadPauseDraftView;
  readonly resuming: boolean;
  readonly disabled: boolean;
  readonly onStageProvider: (instanceId: string) => void;
  readonly onStageModel: (model: string) => void;
  readonly onStageEffort: (effort: string) => void;
  readonly onUndoStaged: () => void;
  readonly onResetSession?: () => void;
  /** Other chats stopped on this model, which Resume brings back with this one. */
  readonly otherPausedCount: number;
  readonly onResume: () => void;
}) {
  const navigation = useNavigation();
  const [openField, setOpenField] = useState<Field | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  useEffect(() => {
    setOpenField(null);
    setDetailsOpen(false);
  }, [props.lastError]);

  if (dismissedError !== null && dismissedError === props.lastError) {
    return null;
  }

  const { draft } = props;
  const blocked = props.disabled || props.resuming;
  const title = describeThreadPause(classifyThreadPause(props.lastError), props.providerLabel);
  const toggle = (field: Field) => setOpenField((open) => (open === field ? null : field));
  const pick = (stage: () => void) => {
    stage();
    setOpenField(null);
  };
  const resumeLabel = props.resuming
    ? "Resuming…"
    : draft.changed.any
      ? "Switch & resume"
      : props.otherPausedCount > 0
        ? `Resume ${props.otherPausedCount + 1} chats`
        : "Resume";

  return (
    <View
      accessibilityLabel="Chat paused"
      className="mx-4 mb-3 gap-2.5 rounded-xl border border-border bg-card p-3"
    >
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

      <View accessibilityLabel="Resume with" className="flex-row gap-1.5">
        <StagedField
          caption="Provider"
          value={draft.provider?.label ?? "Choose"}
          changed={draft.changed.provider}
          open={openField === "provider"}
          disabled={props.disabled || draft.providers.length === 0}
          onPress={() => toggle("provider")}
        />
        <StagedField
          caption="Model"
          value={draft.model?.name ?? "Choose"}
          changed={draft.changed.model}
          open={openField === "model"}
          disabled={props.disabled || draft.models.length === 0}
          onPress={() => toggle("model")}
        />
        <StagedField
          caption="Effort"
          value={draft.efforts.length === 0 ? "Default" : (draft.effort?.label ?? "Default")}
          changed={draft.changed.effort}
          open={openField === "effort"}
          disabled={props.disabled || draft.efforts.length === 0}
          onPress={() => toggle("effort")}
        />
      </View>

      {openField !== null ? (
        <ScrollView
          accessibilityRole="radiogroup"
          className="max-h-60 rounded-lg border border-border/70 bg-screen px-2"
          keyboardShouldPersistTaps="handled"
        >
          {openField === "provider" ? (
            <>
              {draft.providers.map((provider) => (
                <OptionRow
                  key={provider.instanceId}
                  label={provider.paused ? `${provider.label} (paused)` : provider.label}
                  selected={provider.instanceId === draft.provider?.instanceId}
                  disabled={props.disabled}
                  trailing={<UsageLeft percentLeft={provider.percentLeft} />}
                  onPress={() => pick(() => props.onStageProvider(provider.instanceId))}
                />
              ))}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Sign in to another account"
                disabled={props.disabled}
                onPress={() => {
                  setOpenField(null);
                  navigation.navigate("SettingsSheet", { screen: "Settings" });
                }}
                className="min-h-11 justify-center px-1 active:opacity-70"
              >
                <Text className="text-sm text-foreground-muted">Sign in to another account…</Text>
              </Pressable>
            </>
          ) : null}
          {openField === "model"
            ? draft.models.map((model) => (
                <OptionRow
                  key={model.model}
                  label={model.name}
                  selected={model.model === draft.model?.model}
                  disabled={props.disabled}
                  trailing={<UsageLeft percentLeft={model.percentLeft} />}
                  onPress={() => pick(() => props.onStageModel(model.model))}
                />
              ))
            : null}
          {openField === "effort"
            ? draft.efforts.map((effort) => (
                <OptionRow
                  key={effort.id}
                  label={effort.label}
                  selected={effort.id === draft.effort?.id}
                  disabled={props.disabled}
                  onPress={() => pick(() => props.onStageEffort(effort.id))}
                />
              ))
            : null}
        </ScrollView>
      ) : null}

      <View className="flex-row items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: detailsOpen }}
          hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
          onPress={() => setDetailsOpen((open) => !open)}
          className="py-1 active:opacity-70"
        >
          <Text className="font-t3-medium text-xs text-foreground-muted">
            {detailsOpen ? "Hide details" : "Details"}
          </Text>
        </Pressable>
        <View className="flex-1" />
        {draft.changed.any ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Undo the staged change"
            disabled={blocked}
            onPress={() => {
              setOpenField(null);
              props.onUndoStaged();
            }}
            className="min-h-11 items-center justify-center rounded-lg border border-border px-3 active:opacity-70"
          >
            <Text className="font-t3-semibold text-sm text-foreground">Undo</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={resumeLabel}
          disabled={blocked}
          onPress={() => {
            setOpenField(null);
            props.onResume();
          }}
          className="min-h-11 items-center justify-center rounded-lg bg-primary px-4 active:opacity-80 disabled:opacity-50"
        >
          <Text className="font-t3-bold text-sm text-primary-foreground" numberOfLines={1}>
            {resumeLabel}
          </Text>
        </Pressable>
      </View>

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
