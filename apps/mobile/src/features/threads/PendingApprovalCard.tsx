import type { ApprovalRequestId, ProviderApprovalDecision } from "@t3tools/contracts";
import { Pressable, ScrollView, useColorScheme, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import type { PendingApproval } from "../../lib/threadActivity";

export interface PendingApprovalCardProps {
  readonly approval: PendingApproval;
  readonly respondingApprovalId: ApprovalRequestId | null;
  readonly onRespond: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

function approvalMeta(requestKind: PendingApproval["requestKind"]) {
  switch (requestKind) {
    case "command":
      return {
        title: "Run command",
        detailLabel: "Command",
        icon: "terminal" as const,
      };
    case "file-read":
      return {
        title: "Read file",
        detailLabel: "File to read",
        icon: "doc.text" as const,
      };
    case "file-change":
      return {
        title: "Edit file",
        detailLabel: "File change",
        icon: "square.and.pencil" as const,
      };
  }
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const isResponding = props.respondingApprovalId === props.approval.requestId;
  const meta = approvalMeta(props.approval.requestKind);
  const amberIconTint = useColorScheme() === "dark" ? "#fbbf24" : "#b45309";
  // Opaque for the same reason as PendingUserInputCard: nothing blurs the feed
  // behind this card, so a translucent surface bleeds messages through it.
  return (
    <View className="gap-3 rounded-[20px] border border-neutral-200 bg-neutral-100 p-4 dark:border-white/10 dark:bg-neutral-900">
      <View className="flex-row items-center gap-3">
        <View className="h-9 w-9 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/12">
          <SymbolView name={meta.icon} size={16} tintColor={amberIconTint} type="monochrome" />
        </View>
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-amber-800 dark:text-amber-300">
            {isResponding ? "Resolving permission…" : "Permission needed"}
          </Text>
          <Text className="mt-0.5 font-t3-bold text-base text-neutral-950 dark:text-neutral-50">
            {meta.title}
          </Text>
        </View>
      </View>

      {props.approval.detail ? (
        <View className="overflow-hidden rounded-xl border border-neutral-200/80 bg-white dark:border-white/10 dark:bg-neutral-950">
          <View className="border-b border-neutral-200/70 bg-neutral-50 px-3 py-1.5 dark:border-white/8 dark:bg-neutral-900/70">
            <Text className="font-t3-medium text-2xs text-foreground-muted">
              {meta.detailLabel}
            </Text>
          </View>
          <ScrollView
            nestedScrollEnabled
            className="max-h-36 px-3 py-2.5"
            showsVerticalScrollIndicator
          >
            <Text className="font-mono text-xs leading-relaxed text-neutral-900 dark:text-neutral-100">
              {props.approval.detail}
            </Text>
          </ScrollView>
        </View>
      ) : null}

      <View className="gap-2">
        <View className="flex-row gap-2">
          <Pressable
            accessibilityRole="button"
            className="min-h-11 flex-1 items-center justify-center rounded-xl bg-blue-600 px-3 py-2.5 active:opacity-85 disabled:opacity-50"
            disabled={isResponding}
            onPress={() => void props.onRespond(props.approval.requestId, "accept")}
          >
            <Text className="font-t3-bold text-sm text-white">Approve once</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            className="min-h-11 flex-1 items-center justify-center rounded-xl border border-neutral-300/80 bg-white px-3 py-2.5 active:opacity-80 disabled:opacity-50 dark:border-white/10 dark:bg-neutral-800"
            disabled={isResponding}
            onPress={() => void props.onRespond(props.approval.requestId, "acceptForSession")}
          >
            <Text className="font-t3-semibold text-sm text-neutral-900 dark:text-neutral-100">
              Allow session
            </Text>
          </Pressable>
        </View>
        <View className="flex-row gap-2">
          <Pressable
            accessibilityRole="button"
            className="min-h-10 flex-1 items-center justify-center rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 active:opacity-80 disabled:opacity-50"
            disabled={isResponding}
            onPress={() => void props.onRespond(props.approval.requestId, "decline")}
          >
            <Text className="font-t3-semibold text-sm text-rose-700 dark:text-rose-300">
              Decline
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            className="min-h-10 flex-1 items-center justify-center rounded-xl px-3 py-2 active:opacity-75 disabled:opacity-50"
            disabled={isResponding}
            onPress={() => void props.onRespond(props.approval.requestId, "cancel")}
          >
            <Text className="font-t3-medium text-sm text-neutral-600 dark:text-neutral-400">
              Cancel turn
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
