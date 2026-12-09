import {
  bulkSelection,
  bulkSelectionState,
  matchesBulkQuery,
  pruneBulkSelection,
  setBulkRows,
  toggleBulkRow,
  type BulkSelection,
  type BulkSelectionState,
} from "@t3tools/client-runtime/state/bulk-selection";
import type { SwitchCandidateStatus } from "@t3tools/client-runtime/state/thread-activity";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { describeBulkSwitchEffect } from "@t3tools/client-runtime/state/thread-provider-assignments";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { relativeTime } from "../../lib/time";
import { useProjects } from "../../state/entities";

export interface MobileUsageLockedThreadChoice {
  readonly id: string;
  readonly title: string;
  readonly currentModelLabel?: string | null;
  readonly status?: SwitchCandidateStatus;
  readonly projectId?: string;
  readonly environmentId?: string;
  readonly environmentLabel?: string | null;
  readonly updatedAt?: string;
}

type StatusFilter = "all" | SwitchCandidateStatus;

const STATUS_LABEL: Record<SwitchCandidateStatus, string> = {
  paused: "Paused",
  working: "Working",
  idle: "Idle",
};

const STATUS_BADGE: Record<SwitchCandidateStatus, string> = {
  paused: "rounded-full bg-amber-500/12 px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-400",
  working:
    "rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] text-emerald-800 dark:text-emerald-400",
  idle: "rounded-full bg-card-alt px-2 py-0.5 text-[11px] text-foreground-muted",
};

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

function CheckMark(props: { readonly state: BulkSelectionState }) {
  return (
    <View
      className={
        props.state === "none"
          ? "h-5 w-5 items-center justify-center rounded-md border border-border bg-card"
          : "h-5 w-5 items-center justify-center rounded-md bg-primary"
      }
    >
      {props.state === "none" ? null : (
        <Text className="font-t3-bold text-xs text-primary-foreground">
          {props.state === "all" ? "✓" : "–"}
        </Text>
      )}
    </View>
  );
}

/**
 * Asked before a switch when other chats could move with it: chats paused on a
 * usage limit, or every chat on the same provider and model class. Search,
 * state filters, select all and per-project groups make picking a few out of
 * many quick; paused chats start ticked, working and idle ones do not.
 */
export function SwitchUsageLockedThreadsModal(props: {
  readonly visible: boolean;
  readonly kind?: "usage-locked" | "similar-config";
  readonly targetModelName: string;
  /** What the listed chats share, such as "Claude · Opus 5.5". */
  readonly sourceLabel?: string | null;
  readonly threads: ReadonlyArray<MobileUsageLockedThreadChoice>;
  readonly mode: "before-switch" | "after-switch";
  readonly onConfirm: (threadIds: ReadonlyArray<string>) => void;
  readonly onClose: () => void;
}) {
  const similar = props.kind === "similar-config";
  const projects = useProjects();
  const projectTitle = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const project of projects) {
      byKey.set(`${project.environmentId}:${project.id}`, project.title);
    }
    return (thread: MobileUsageLockedThreadChoice) =>
      thread.projectId === undefined
        ? null
        : (byKey.get(`${thread.environmentId ?? ""}:${thread.projectId}`) ?? null);
  }, [projects]);

  const defaultSelected = useMemo(
    () =>
      props.threads
        .filter((thread) => !similar || (thread.status ?? "paused") === "paused")
        .map((thread) => thread.id),
    [props.threads, similar],
  );
  const [selection, setSelection] = useState<BulkSelection>(() => bulkSelection(defaultSelected));
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  // Start fresh each time it opens; later list changes are pruned below.
  const wasVisibleRef = useRef(false);
  useEffect(() => {
    if (props.visible && !wasVisibleRef.current) {
      setSelection(bulkSelection(defaultSelected));
      setQuery("");
      setStatusFilter("all");
    }
    wasVisibleRef.current = props.visible;
  }, [defaultSelected, props.visible]);

  const allIds = useMemo(() => props.threads.map((thread) => thread.id), [props.threads]);
  useEffect(() => {
    setSelection((current) => pruneBulkSelection(current, allIds));
  }, [allIds]);

  const statusCounts = useMemo(() => {
    const counts: Record<SwitchCandidateStatus, number> = { paused: 0, working: 0, idle: 0 };
    for (const thread of props.threads) counts[thread.status ?? "paused"] += 1;
    return counts;
  }, [props.threads]);
  const showStatus = similar && Object.values(statusCounts).filter((count) => count > 0).length > 1;

  const visible = useMemo(
    () =>
      props.threads.filter(
        (thread) =>
          (statusFilter === "all" || (thread.status ?? "paused") === statusFilter) &&
          matchesBulkQuery(query, [
            notificationDisplayText(thread.title),
            projectTitle(thread),
            thread.currentModelLabel,
            thread.environmentLabel,
          ]),
      ),
    [projectTitle, props.threads, query, statusFilter],
  );
  const visibleIds = useMemo(() => visible.map((thread) => thread.id), [visible]);

  const groups = useMemo(() => {
    const byProject = new Map<
      string,
      { label: string; threads: MobileUsageLockedThreadChoice[] }
    >();
    for (const thread of visible) {
      const key = `${thread.environmentId ?? ""}:${thread.projectId ?? ""}`;
      const group = byProject.get(key) ?? {
        label: projectTitle(thread) ?? "Other chats",
        threads: [],
      };
      group.threads.push(thread);
      byProject.set(key, group);
    }
    return [...byProject.entries()].map(([key, group]) => ({ key, ...group }));
  }, [projectTitle, visible]);
  const grouped = groups.length > 1;

  if (!props.visible || props.threads.length === 0) return null;

  const chosen = props.threads.filter((thread) => selection.selected.has(thread.id));
  const visibleState = bulkSelectionState(selection, visibleIds);
  const primaryCount = props.mode === "before-switch" ? chosen.length + 1 : chosen.length;
  const primaryLabel =
    props.mode === "before-switch"
      ? chosen.length === 0
        ? "Switch this chat"
        : `Switch ${primaryCount} chats`
      : `Switch ${plural(primaryCount, "chat", "chats")}`;
  const title = similar ? "Switch similar chats too?" : "Switch other usage-locked chats too?";
  const description = similar
    ? `${plural(props.threads.length, "other chat uses", "other chats use")} ${
        props.sourceLabel ?? "the same provider and model"
      }. Ticked chats switch to ${props.targetModelName} with this one.`
    : `${plural(props.threads.length, "other chat is", "other chats are")} paused on a usage limit. Ticked chats switch to ${props.targetModelName} and resume one at a time, stopping if the provider refuses again.`;

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={props.onClose}
    >
      <View className="flex-1 items-center justify-center bg-backdrop px-4">
        <View className="max-h-[86%] w-full max-w-md gap-3 rounded-[24px] border border-border bg-card p-4">
          <View className="gap-1">
            <Text className="font-t3-bold text-lg text-foreground">{title}</Text>
            <Text className="text-sm leading-normal text-foreground-muted">{description}</Text>
          </View>

          {props.threads.length > 5 ? (
            <TextInput
              accessibilityLabel="Filter chats"
              placeholder="Filter by chat, project or model"
              value={query}
              onChangeText={setQuery}
              autoCorrect={false}
              autoCapitalize="none"
              clearButtonMode="while-editing"
              className="min-h-10 rounded-xl border border-border bg-screen px-3 text-sm text-foreground"
              placeholderTextColorClassName="accent-placeholder"
            />
          ) : null}

          <View className="flex-row flex-wrap items-center gap-x-3 gap-y-2">
            <Pressable
              accessibilityRole="checkbox"
              accessibilityLabel={
                visibleState === "all" ? "Clear shown chats" : "Select shown chats"
              }
              accessibilityState={{
                checked: visibleState === "some" ? "mixed" : visibleState === "all",
                disabled: visibleIds.length === 0,
              }}
              disabled={visibleIds.length === 0}
              hitSlop={{ top: 6, bottom: 6 }}
              onPress={() =>
                setSelection((current) => setBulkRows(current, visibleIds, visibleState !== "all"))
              }
              className="min-h-9 flex-row items-center gap-2 active:opacity-70"
            >
              <CheckMark state={visibleState} />
              <Text className="text-sm tabular-nums text-foreground-muted">
                {chosen.length} of {props.threads.length} selected
              </Text>
            </Pressable>
            {showStatus ? (
              <View
                accessibilityLabel="Show chats by state"
                className="ml-auto flex-row gap-1 rounded-lg bg-card-alt p-0.5"
              >
                {(["all", "paused", "working", "idle"] as const)
                  .filter((status) => status === "all" || statusCounts[status] > 0)
                  .map((status) => (
                    <Pressable
                      key={status}
                      accessibilityRole="button"
                      accessibilityState={{ selected: statusFilter === status }}
                      onPress={() => setStatusFilter(status)}
                      className={
                        statusFilter === status
                          ? "min-h-8 justify-center rounded-md bg-card px-2"
                          : "min-h-8 justify-center rounded-md px-2 active:opacity-70"
                      }
                    >
                      <Text
                        className={
                          statusFilter === status
                            ? "text-xs tabular-nums text-foreground"
                            : "text-xs tabular-nums text-foreground-muted"
                        }
                      >
                        {status === "all" ? "All" : STATUS_LABEL[status]}{" "}
                        {status === "all" ? props.threads.length : statusCounts[status]}
                      </Text>
                    </Pressable>
                  ))}
              </View>
            ) : null}
          </View>

          <ScrollView
            className="max-h-80 rounded-xl border border-border/70"
            keyboardShouldPersistTaps="handled"
            stickyHeaderIndices={grouped ? groups.flatMap((_, index) => [index * 2]) : undefined}
          >
            {visible.length === 0 ? (
              <Text className="px-3 py-6 text-center text-sm text-foreground-muted">
                No chats match.
              </Text>
            ) : (
              groups.flatMap((group) => {
                const ids = group.threads.map((thread) => thread.id);
                const state = bulkSelectionState(selection, ids);
                const header = grouped ? (
                  <Pressable
                    key={`${group.key}:header`}
                    accessibilityRole="checkbox"
                    accessibilityLabel={`Select all in ${group.label}`}
                    accessibilityState={{ checked: state === "some" ? "mixed" : state === "all" }}
                    onPress={() =>
                      setSelection((current) => setBulkRows(current, ids, state !== "all"))
                    }
                    className="min-h-9 flex-row items-center gap-2 border-b border-border/60 bg-card px-3"
                  >
                    <CheckMark state={state} />
                    <Text
                      className="min-w-0 flex-1 font-t3-medium text-xs text-foreground-muted"
                      numberOfLines={1}
                    >
                      {group.label}
                    </Text>
                    <Text className="text-xs tabular-nums text-foreground-muted">
                      {group.threads.length}
                    </Text>
                  </Pressable>
                ) : (
                  <View key={`${group.key}:header`} />
                );
                const rows = (
                  <View key={`${group.key}:rows`}>
                    {group.threads.map((thread) => {
                      const checked = selection.selected.has(thread.id);
                      const status = thread.status ?? "paused";
                      const meta = [
                        thread.currentModelLabel
                          ? notificationDisplayText(thread.currentModelLabel)
                          : null,
                        thread.updatedAt ? relativeTime(thread.updatedAt) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ");
                      return (
                        <Pressable
                          key={thread.id}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked }}
                          onPress={() =>
                            setSelection((current) => toggleBulkRow(current, thread.id, !checked))
                          }
                          className="min-h-12 flex-row items-center gap-3 border-b border-border/40 px-3 py-1.5 active:bg-card-alt"
                        >
                          <CheckMark state={checked ? "all" : "none"} />
                          <View className="min-w-0 flex-1">
                            <Text className="text-sm text-foreground" numberOfLines={1}>
                              {notificationDisplayText(thread.title)}
                            </Text>
                            {meta ? (
                              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                                {meta}
                              </Text>
                            ) : null}
                          </View>
                          {similar ? (
                            <Text className={STATUS_BADGE[status]}>{STATUS_LABEL[status]}</Text>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                );
                return [header, rows];
              })
            )}
          </ScrollView>

          {similar ? (
            <Text className="text-xs text-foreground-muted">
              {describeBulkSwitchEffect(chosen)}
            </Text>
          ) : null}

          <View className="flex-row gap-2">
            <Pressable
              accessibilityRole="button"
              className="min-h-11 flex-1 items-center justify-center rounded-xl border border-border px-3 active:opacity-70"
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
              disabled={props.mode === "after-switch" && chosen.length === 0}
              className="min-h-11 flex-1 items-center justify-center rounded-xl bg-primary px-3 active:opacity-80 disabled:opacity-50"
              onPress={() => props.onConfirm(chosen.map((thread) => thread.id))}
            >
              <Text className="font-t3-bold text-sm text-primary-foreground" numberOfLines={1}>
                {primaryLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}
