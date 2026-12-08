import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/AppText";

export interface MobileUsageLockedThreadChoice {
  readonly id: string;
  readonly title: string;
  readonly currentModelLabel?: string | null;
}

/**
 * Asked when switching a chat's model while other chats are paused on a usage
 * or credit limit. Every listed chat starts selected so moving all of them is
 * one tap, while individual chats can still be unchecked.
 */
export function SwitchUsageLockedThreadsModal(props: {
  readonly visible: boolean;
  readonly targetModelName: string;
  readonly threads: ReadonlyArray<MobileUsageLockedThreadChoice>;
  readonly mode: "before-switch" | "after-switch";
  readonly onConfirm: (threadIds: ReadonlyArray<string>) => void;
  readonly onClose: () => void;
}) {
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (props.visible) setUnticked(new Set());
  }, [props.visible]);

  if (!props.visible || props.threads.length === 0) return null;

  const chosen = props.threads.filter((thread) => !unticked.has(thread.id));
  const primaryCount = props.mode === "before-switch" ? chosen.length + 1 : chosen.length;
  const primaryLabel =
    props.mode === "before-switch"
      ? `Switch ${primaryCount} chats`
      : primaryCount === 1
        ? "Switch 1 chat"
        : `Switch ${primaryCount} chats`;

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={props.onClose}
    >
      <View className="flex-1 items-center justify-center bg-backdrop px-5">
        <View className="max-h-[82%] w-full max-w-md rounded-[24px] border border-border bg-card p-5">
          <View className="gap-3">
            <View className="gap-1">
              <Text className="font-t3-bold text-lg text-foreground">
                Switch other usage-locked chats too?
              </Text>
              <Text className="text-sm leading-normal text-foreground-muted">
                {props.threads.length === 1
                  ? "1 other chat is paused on a usage limit."
                  : `${props.threads.length} other chats are paused on a usage limit.`}{" "}
                Selected chats will switch to {props.targetModelName} and resume one at a time,
                stopping if the provider refuses again.
              </Text>
            </View>

            <ScrollView
              className="max-h-64"
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              <View className="gap-1.5">
                {props.threads.map((thread) => {
                  const checked = !unticked.has(thread.id);
                  return (
                    <Pressable
                      key={thread.id}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      onPress={() =>
                        setUnticked((current) => {
                          const next = new Set(current);
                          if (checked) next.add(thread.id);
                          else next.delete(thread.id);
                          return next;
                        })
                      }
                      className="min-h-11 flex-row items-center gap-3 rounded-xl border border-border bg-card-alt px-3 py-2"
                    >
                      <View
                        className={
                          checked
                            ? "h-5 w-5 items-center justify-center rounded-md bg-primary"
                            : "h-5 w-5 items-center justify-center rounded-md border border-border bg-card"
                        }
                      >
                        {checked ? (
                          <Text className="font-t3-bold text-xs text-primary-foreground">✓</Text>
                        ) : null}
                      </View>
                      <View className="min-w-0 flex-1">
                        <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
                          {notificationDisplayText(thread.title)}
                        </Text>
                        {thread.currentModelLabel ? (
                          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                            {notificationDisplayText(thread.currentModelLabel)}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>

            <View className="flex-row gap-2 pt-1">
              <Pressable
                accessibilityRole="button"
                className="min-h-11 flex-1 items-center justify-center rounded-xl border border-border px-3"
                onPress={() =>
                  props.mode === "before-switch" ? props.onConfirm([]) : props.onClose()
                }
              >
                <Text className="font-t3-bold text-sm text-foreground" numberOfLines={1}>
                  {props.mode === "before-switch" ? "Only this chat" : "Not now"}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={chosen.length === 0}
                className="min-h-11 flex-1 items-center justify-center rounded-xl bg-primary px-3 disabled:opacity-50"
                onPress={() => props.onConfirm(chosen.map((thread) => thread.id))}
              >
                <Text className="font-t3-bold text-sm text-primary-foreground" numberOfLines={1}>
                  {primaryLabel}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}
