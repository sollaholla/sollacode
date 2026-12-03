import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  deferredHostApprovalsAtom,
  hostApprovalKey,
  hostApprovalKindLabel,
  reviewDeferredHostApprovalAtom,
} from "@t3tools/client-runtime/state/host-approval";
import {
  combineInboxAttention,
  countUnloadedInboxItems,
  getThreadNotifications,
  loadOlderInboxItems,
  notificationDisplayText,
  type InboxPages,
  type ThreadNotification,
} from "@t3tools/client-runtime/state/thread-notifications";
import { VmAgentNotificationId } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo, useRef, useState } from "react";
import { Alert, FlatList, Modal, Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { NotificationPreview } from "../../components/NotificationPreview";
import { useThemeColor } from "../../lib/useThemeColor";
import type { Preferences } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import {
  mobileInboxAttentionAtom,
  mobileInboxNotificationsAtom,
} from "../../state/threadNotifications";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";

const ICONS = {
  approval: "checkmark.shield",
  input: "questionmark.bubble",
  blocker: "questionmark.bubble",
  usage: "pause.circle",
  "agent-alert": "bell",
} as const;

function NotificationSeparator() {
  return <View className="h-px bg-border" />;
}

export function NotificationCenter({
  onOpenNotification,
}: {
  readonly onOpenNotification: (entry: ThreadNotification) => void;
}) {
  const liveEntries = useAtomValue(mobileInboxNotificationsAtom);
  const pendingApprovals = useAtomValue(deferredHostApprovalsAtom);
  const reviewApproval = useAtomSet(reviewDeferredHostApprovalAtom);
  const reviewAfterDismiss = useRef<string | null>(null);
  const liveAttention = useAtomValue(mobileInboxAttentionAtom);
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const updatePreferences = useAtomSet(updateMobilePreferencesAtom);
  const dismissed = AsyncResult.getOrElse(
    preferences,
    (): Preferences => ({}),
  ).dismissedNotificationKeys;
  const [optimistic, setOptimistic] = useState<ReadonlySet<string>>(new Set());
  const archive = useAtomCommand(vmAgentEnvironment.updateNotification, { reportFailure: false });
  const archiveThrough = useAtomCommand(vmAgentEnvironment.dismissAllNotifications, {
    reportFailure: false,
  });
  const readInboxPage = useAtomCommand(vmAgentEnvironment.inboxPage, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [older, setOlder] = useState<InboxPages>(new Map());
  const [loadingOlder, setLoadingOlder] = useState(false);
  const pagingGeneration = useRef(0);
  const insets = useSafeAreaInsets();
  const icon = useThemeColor("--color-icon");
  const attention = useMemo(
    () => combineInboxAttention(liveAttention, older),
    [liveAttention, older],
  );
  const entries = useMemo(
    () => (older.size > 0 ? getThreadNotifications(threads, attention) : liveEntries),
    [attention, liveEntries, older.size, threads],
  );
  const remaining = countUnloadedInboxItems(liveAttention, attention);
  const visibleEntries = useMemo(() => {
    const hidden = new Set(dismissed);
    return entries.filter((entry) => !hidden.has(entry.key) && !optimistic.has(entry.key));
  }, [dismissed, entries, optimistic]);

  function dismiss(targets: ReadonlyArray<ThreadNotification>, all = false) {
    const localKeys = targets
      .filter((entry) => entry.kind !== "agent-alert")
      .map((entry) => entry.key);
    const keys = targets.map((entry) => entry.key);
    setOptimistic((previous) => new Set([...new Set([...previous, ...keys])].slice(-2_048)));
    if (localKeys.length > 0) {
      updatePreferences({
        dismissedNotificationKeys: [...new Set([...(dismissed ?? []), ...localKeys])].slice(-2_048),
      });
    }
    const grouped = new Map<string, Extract<ThreadNotification, { kind: "agent-alert" }>[]>();
    for (const entry of targets) {
      if (entry.kind !== "agent-alert") continue;
      const groupKey = `${entry.environmentId}:${entry.attention.vmAgentId}`;
      const group = grouped.get(groupKey) ?? [];
      group.push(entry);
      grouped.set(groupKey, group);
    }
    for (const group of grouped.values()) {
      const first = group[0];
      if (!first) continue;
      const result = all
        ? archiveThrough({
            environmentId: first.environmentId,
            input: { vmAgentId: first.attention.vmAgentId, through: first.occurredAt },
          })
        : archive({
            environmentId: first.environmentId,
            input: {
              vmAgentId: first.attention.vmAgentId,
              notificationId: VmAgentNotificationId.make(first.attention.id),
              archived: true,
            },
          });
      void result.then((receipt) => {
        if (receipt._tag === "Success") return;
        setOptimistic((previous) => {
          const next = new Set(previous);
          for (const entry of group) next.delete(entry.key);
          return next;
        });
        Alert.alert("Could not dismiss notifications");
      });
    }
  }

  function close() {
    pagingGeneration.current += 1;
    setOpen(false);
    setExpanded(false);
    setOlder(new Map());
    setLoadingOlder(false);
  }

  async function showMore() {
    if (loadingOlder) return;
    setLoadingOlder(true);
    const generation = pagingGeneration.current;
    const result = await loadOlderInboxItems(
      liveAttention,
      attention,
      older,
      async (environmentId, input) => {
        const receipt = await readInboxPage({ environmentId, input });
        if (receipt._tag !== "Success") throw new Error("Older notifications could not load.");
        return receipt.value;
      },
    );
    if (generation !== pagingGeneration.current) return;
    setOlder(result.pages);
    setLoadingOlder(false);
    if (result.failed) Alert.alert("Some older notifications could not load");
  }

  const notificationCount = visibleEntries.length + remaining;
  const count = notificationCount + pendingApprovals.length;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Notifications, ${count} ${count === 1 ? "item" : "items"}`}
        className="min-h-11 min-w-11 flex-row items-center justify-center gap-1 rounded-full px-1.5 active:bg-subtle"
        onPress={() => {
          setExpanded(false);
          setOpen(true);
        }}
      >
        <SymbolView name="bell" size={18} tintColor={icon} type="monochrome" />
        {count > 0 ? (
          <Text className="overflow-hidden rounded-full bg-primary px-1.5 text-[11px] font-t3-bold text-primary-foreground">
            {count > 999 ? "999+" : count}
          </Text>
        ) : null}
      </Pressable>
      <Modal
        animationType="slide"
        onRequestClose={close}
        onDismiss={() => {
          if (reviewAfterDismiss.current === null) return;
          reviewApproval(reviewAfterDismiss.current);
          reviewAfterDismiss.current = null;
        }}
        presentationStyle="pageSheet"
        visible={open}
      >
        <View
          className="flex-1 bg-sheet px-4"
          style={{ paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 }}
        >
          <View className="flex-row items-center gap-3 border-b border-border pb-2">
            <Text
              accessibilityRole="header"
              className="flex-1 text-xl font-t3-bold text-foreground"
            >
              Notifications
            </Text>
            {visibleEntries.length > 0 && remaining === 0 ? (
              <Pressable
                accessibilityRole="button"
                className="min-h-11 justify-center"
                onPress={() => dismiss(visibleEntries, true)}
              >
                <Text className="text-sm text-foreground-muted">Dismiss all</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close notifications"
              className="size-11 items-center justify-center rounded-full active:bg-subtle"
              onPress={close}
            >
              <SymbolView name="xmark" size={17} tintColor={icon} type="monochrome" />
            </Pressable>
          </View>
          <FlatList
            className="flex-1"
            data={expanded ? visibleEntries : visibleEntries.slice(0, 8)}
            keyExtractor={(entry) => entry.key}
            ItemSeparatorComponent={NotificationSeparator}
            ListHeaderComponent={
              pendingApprovals.length > 0 ? (
                <View className="gap-1 pt-3 pb-2">
                  <Text
                    accessibilityRole="header"
                    className="px-2 text-xs font-t3-medium text-foreground-muted"
                  >
                    Pending approvals
                  </Text>
                  {pendingApprovals.map((entry) => (
                    <Pressable
                      key={hostApprovalKey(entry)}
                      accessibilityRole="button"
                      className="min-h-14 flex-row items-center gap-3 rounded-xl px-2 py-2 active:bg-subtle"
                      onPress={() => {
                        const key = hostApprovalKey(entry);
                        if (Platform.OS === "ios") reviewAfterDismiss.current = key;
                        close();
                        if (Platform.OS !== "ios") reviewApproval(key);
                      }}
                    >
                      <View className="size-9 items-center justify-center rounded-xl bg-subtle">
                        <SymbolView
                          name={ICONS.approval}
                          size={18}
                          tintColor={icon}
                          type="monochrome"
                        />
                      </View>
                      <View className="min-w-0 flex-1">
                        <Text numberOfLines={1} className="text-sm font-t3-medium text-foreground">
                          {notificationDisplayText(entry.prompt.title)}
                        </Text>
                        <Text numberOfLines={1} className="text-xs text-foreground-muted">
                          {hostApprovalKindLabel(
                            entry.prompt.kind,
                            entry.prompt.macosPrivacyPrompt,
                          )}{" "}
                          · {notificationDisplayText(entry.environmentLabel)}
                        </Text>
                      </View>
                    </Pressable>
                  ))}
                </View>
              ) : null
            }
            ListEmptyComponent={
              pendingApprovals.length === 0 ? (
                <Text className="py-10 text-center text-sm text-foreground-muted">
                  No notifications
                </Text>
              ) : null
            }
            ListFooterComponent={
              expanded ? (
                remaining > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={loadingOlder}
                    onPress={() => void showMore()}
                    className="min-h-12 items-center justify-center rounded-xl active:bg-subtle"
                  >
                    <Text className="text-sm font-t3-bold text-primary">
                      {loadingOlder ? "Loading notifications…" : "Show more"}
                    </Text>
                  </Pressable>
                ) : null
              ) : notificationCount > 8 ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setExpanded(true)}
                  className="min-h-12 items-center justify-center rounded-xl active:bg-subtle"
                >
                  <Text className="text-sm font-t3-bold text-primary">View all notifications</Text>
                </Pressable>
              ) : null
            }
            renderItem={({ item }) => (
              <View className="flex-row items-start rounded-xl">
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    close();
                    onOpenNotification(item);
                  }}
                  className="min-h-14 min-w-0 flex-1 flex-row items-start gap-3 rounded-xl py-3 pr-1 pl-2 active:opacity-70"
                >
                  <View className="size-9 items-center justify-center rounded-xl bg-subtle">
                    <SymbolView
                      name={ICONS[item.kind]}
                      size={18}
                      tintColor={icon}
                      type="monochrome"
                    />
                  </View>
                  <View className="min-w-0 flex-1">
                    <Text numberOfLines={1} className="font-t3-bold text-foreground">
                      {notificationDisplayText(item.title)}
                    </Text>
                    <Text numberOfLines={1} className="text-xs text-foreground-muted">
                      {notificationDisplayText(item.chatTitle)}
                    </Text>
                    {item.preview ? <NotificationPreview text={item.preview} /> : null}
                  </View>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Dismiss ${notificationDisplayText(item.title)}`}
                  onPress={() => dismiss([item])}
                  className="size-11 items-center justify-center rounded-full active:bg-subtle"
                >
                  <SymbolView name="xmark" size={13} tintColor={icon} type="monochrome" />
                </Pressable>
              </View>
            )}
          />
        </View>
      </Modal>
    </>
  );
}
