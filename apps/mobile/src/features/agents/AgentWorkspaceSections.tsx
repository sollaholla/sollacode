import {
  type EnvironmentId,
  type VmAgentArtifact,
  type VmAgentId,
  type VmAgentTask,
  type VmAgentTaskSchedule,
} from "@t3tools/contracts";
import { buildWorkspaceHtmlDocument } from "@t3tools/shared/workspaceHtmlArtifact";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, useColorScheme, View } from "react-native";
import { WebView } from "react-native-webview";

import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { useThemeColor } from "../../lib/useThemeColor";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";

function formatTaskSchedule(schedule: VmAgentTaskSchedule | null): string {
  if (schedule === null) return "Manual";
  if (schedule.kind === "once") {
    const at = new Date(schedule.runAt);
    return Number.isNaN(at.getTime())
      ? `Once · ${schedule.runAt}`
      : `Once · ${at.toLocaleString()}`;
  }
  const minutes = schedule.everyMinutes;
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? "Every day" : `Every ${days} days`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  return minutes === 1 ? "Every minute" : `Every ${minutes} min`;
}

function isAllowedSandboxedDashboardUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return trimmed === "about:blank" || trimmed.startsWith("about:srcdoc");
}

export function AgentTasksSection(props: {
  readonly environmentId: EnvironmentId;
  readonly vmAgentId: VmAgentId;
  readonly tasks: ReadonlyArray<VmAgentTask>;
  readonly agentStopped: boolean;
}) {
  const runTaskNow = useAtomCommand(vmAgentEnvironment.runTaskNow, { reportFailure: false });
  const updateTask = useAtomCommand(vmAgentEnvironment.updateTask, { reportFailure: false });
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);

  const handleRunNow = async (task: VmAgentTask) => {
    if (busyTaskId !== null) return;
    setBusyTaskId(String(task.taskId));
    setTaskError(null);
    const outcome = await runTaskNow({
      environmentId: props.environmentId,
      input: { vmAgentId: props.vmAgentId, taskId: task.taskId },
    });
    if (outcome._tag === "Failure") {
      setTaskError(`Could not queue "${task.title}" to run.`);
    }
    setBusyTaskId(null);
  };

  const handleToggleStatus = async (task: VmAgentTask) => {
    if (busyTaskId !== null) return;
    const nextStatus = task.status === "active" ? "paused" : "active";
    setBusyTaskId(String(task.taskId));
    setTaskError(null);
    const outcome = await updateTask({
      environmentId: props.environmentId,
      input: {
        vmAgentId: props.vmAgentId,
        taskId: task.taskId,
        status: nextStatus,
        ...(nextStatus === "active" && task.approvalState !== "approved"
          ? { approvalState: "approved" as const }
          : {}),
      },
    });
    if (outcome._tag === "Failure") {
      setTaskError(`Could not update "${task.title}".`);
    }
    setBusyTaskId(null);
  };

  if (props.tasks.length === 0) {
    return (
      <View className="rounded-2xl border border-border bg-sheet p-4">
        <Text className="text-sm text-foreground-muted">No scheduled or manual tasks yet.</Text>
      </View>
    );
  }

  return (
    <View className="min-w-0 gap-3">
      {taskError ? (
        <Text className="px-1 text-sm text-red-600 dark:text-red-300">{taskError}</Text>
      ) : null}
      {props.tasks.map((task) => {
        const isBusy = busyTaskId === String(task.taskId);
        const toggleLabel =
          task.status === "active"
            ? "Pause"
            : task.status === "draft" && task.approvalState === "pending"
              ? "Approve & start"
              : "Resume";
        return (
          <View
            key={task.taskId}
            className="min-w-0 gap-2.5 rounded-2xl border border-border bg-sheet p-4"
          >
            <View className="min-w-0 flex-row items-start justify-between gap-2">
              <Text className="min-w-0 flex-1 text-base font-t3-bold text-foreground">
                {task.title}
              </Text>
              <View className="rounded-full border border-border bg-subtle px-2.5 py-0.5">
                <Text className="text-xs font-t3-medium text-foreground-muted">{task.status}</Text>
              </View>
            </View>
            <Text className="text-xs text-foreground-muted">
              {formatTaskSchedule(task.schedule)}
            </Text>
            <Text className="text-sm leading-5 text-foreground-muted" numberOfLines={3}>
              {task.prompt}
            </Text>
            <View className="min-w-0 flex-row flex-wrap gap-2 pt-1">
              <Pressable
                accessibilityLabel={`Run ${task.title} now`}
                accessibilityRole="button"
                className="min-h-11 items-center justify-center rounded-xl bg-primary px-4 disabled:opacity-50"
                disabled={busyTaskId !== null || props.agentStopped}
                onPress={() => void handleRunNow(task)}
              >
                <Text className="font-t3-bold text-primary-foreground">
                  {isBusy ? "Working…" : "Run now"}
                </Text>
              </Pressable>
              {task.status !== "completed" ? (
                <Pressable
                  accessibilityLabel={`${toggleLabel} ${task.title}`}
                  accessibilityRole="button"
                  className="min-h-11 items-center justify-center rounded-xl border border-border px-4 disabled:opacity-50"
                  disabled={busyTaskId !== null}
                  onPress={() => void handleToggleStatus(task)}
                >
                  <Text className="font-t3-bold text-foreground">{toggleLabel}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function AgentDashboardSection(props: { readonly artifact: VmAgentArtifact }) {
  const { artifact } = props;
  const { definition } = artifact;
  const [navBlocked, setNavBlocked] = useState(false);
  const checkedTintColor = useColorScheme() === "dark" ? "#34d399" : "#047857";
  const uncheckedTintColor = String(useThemeColor("--color-icon-muted"));

  const htmlDocument = useMemo(() => {
    if (definition.kind !== "html") return null;
    return buildWorkspaceHtmlDocument({ html: definition.html, css: definition.css });
  }, [definition]);

  if (definition.kind === "html" && htmlDocument !== null) {
    return (
      <View className="min-w-0 overflow-hidden rounded-2xl border border-border bg-sheet">
        <View className="border-b border-border px-4 py-2.5">
          <Text className="text-sm font-t3-bold text-foreground">{artifact.title}</Text>
        </View>
        {navBlocked ? (
          <View className="border-b border-border bg-subtle px-4 py-2">
            <Text className="text-xs text-foreground-muted">
              External navigation inside agent dashboards is blocked for safety.
            </Text>
          </View>
        ) : null}
        <View style={{ height: 360 }}>
          <WebView
            source={{ html: htmlDocument }}
            accessibilityLabel={`${artifact.title} dashboard`}
            originWhitelist={["about:*"]}
            incognito
            domStorageEnabled={false}
            sharedCookiesEnabled={false}
            thirdPartyCookiesEnabled={false}
            allowFileAccess={false}
            mixedContentMode="never"
            javaScriptCanOpenWindowsAutomatically={false}
            setSupportMultipleWindows={false}
            allowsBackForwardNavigationGestures={false}
            onShouldStartLoadWithRequest={(request) => {
              if (isAllowedSandboxedDashboardUrl(request.url)) return true;
              setNavBlocked(true);
              return false;
            }}
          />
        </View>
      </View>
    );
  }

  return (
    <View className="min-w-0 gap-3 rounded-2xl border border-border bg-sheet p-4">
      <Text className="text-base font-t3-bold text-foreground">{artifact.title}</Text>
      {definition.kind === "schedule" ? (
        <Text className="text-sm leading-5 text-foreground-muted">
          {definition.description ?? "Scheduled work overview."}
        </Text>
      ) : definition.kind === "metrics" ? (
        <View className="min-w-0 flex-row flex-wrap gap-2.5">
          {definition.metrics.map((metric) => (
            <View
              key={`${metric.label}:${metric.value}`}
              className="min-w-[130px] flex-1 rounded-xl border border-border bg-screen p-3"
            >
              <Text className="text-xs text-foreground-muted">{metric.label}</Text>
              <Text className="mt-1 text-lg font-t3-bold text-foreground">{metric.value}</Text>
            </View>
          ))}
        </View>
      ) : definition.kind === "checklist" ? (
        <View className="min-w-0 gap-2">
          {definition.items.map((item) => (
            <View key={item.label} className="min-w-0 flex-row items-center gap-2.5">
              <SymbolView
                name={item.checked ? "checkmark.circle.fill" : "circle"}
                size={16}
                tintColor={item.checked ? checkedTintColor : uncheckedTintColor}
              />
              <Text className="min-w-0 flex-1 text-sm text-foreground">{item.label}</Text>
            </View>
          ))}
        </View>
      ) : definition.kind === "cards" ? (
        <View className="min-w-0 gap-2.5">
          {definition.cards.map((card) => (
            <View key={card.title} className="rounded-xl border border-border bg-screen p-3">
              <Text className="text-sm font-t3-bold text-foreground">{card.title}</Text>
              <Text className="mt-1 text-sm leading-5 text-foreground-muted">{card.body}</Text>
            </View>
          ))}
        </View>
      ) : definition.kind === "timeline" ? (
        <View className="min-w-0 gap-2.5">
          {definition.items.map((item) => (
            <View key={`${item.at ?? ""}:${item.title}`} className="border-l-2 border-border pl-3">
              <Text className="text-sm font-t3-bold text-foreground">{item.title}</Text>
              {item.detail ? (
                <Text className="mt-0.5 text-xs text-foreground-muted">{item.detail}</Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : definition.kind === "table" ? (
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View className="min-w-full gap-1">
            <View className="flex-row gap-3 border-b border-border pb-1.5">
              {definition.columns.map((column) => (
                <Text
                  key={column}
                  className="min-w-[100px] text-xs font-t3-bold uppercase text-foreground-muted"
                >
                  {column}
                </Text>
              ))}
            </View>
            {(() => {
              const seenRows = new Map<string, number>();
              return definition.rows.map((row) => {
                const rowSig = row.join("\u0000");
                const rowCount = (seenRows.get(rowSig) ?? 0) + 1;
                seenRows.set(rowSig, rowCount);
                const rowKey = `${rowSig}#${rowCount}`;
                const seenCols = new Map<string, number>();
                return (
                  <View key={rowKey} className="flex-row gap-3 border-b border-border/50 py-1.5">
                    {row.map((cell, pos) => {
                      const colName = definition.columns[pos] ?? "col";
                      const cellSig = `${colName}:${cell}`;
                      const cellCount = (seenCols.get(cellSig) ?? 0) + 1;
                      seenCols.set(cellSig, cellCount);
                      return (
                        <Text
                          key={`${rowKey}:${cellSig}#${cellCount}`}
                          className="min-w-[100px] text-xs text-foreground"
                        >
                          {cell}
                        </Text>
                      );
                    })}
                  </View>
                );
              });
            })()}
          </View>
        </ScrollView>
      ) : null}
    </View>
  );
}
