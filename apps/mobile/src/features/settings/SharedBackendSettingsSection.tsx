import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { selectModelWithHighEffort } from "@t3tools/client-runtime/state/model-selection";
import { formatAssignmentProviderName } from "@t3tools/client-runtime/state/thread-provider-assignments";
import { describeSharedBackendPooledRuntimeModes } from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  DEFAULT_SERVER_SETTINGS,
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type ChatMode,
  type EnvironmentId,
  type ModelSelection,
  type ServerConfig,
  type ServerProvider,
  type SharedBackendConcurrency,
} from "@t3tools/contracts";
import { containsInlineSensitiveText } from "@t3tools/shared/sensitiveTextRedaction";
import * as Haptics from "expo-haptics";
import { useMemo, useState } from "react";
import { Alert, Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { ProviderIcon } from "../../components/ProviderIcon";
import { RedactedSensitiveText } from "../../components/RedactedSensitiveText";
import { cn } from "../../lib/cn";
import { providerDisplayLabel } from "../../lib/modelOptions";
import {
  applyProviderOptionMenuEvent,
  buildProviderOptionMenuActions,
  providerOptionsConfigurationLabel,
  resolveProviderOptionDescriptors,
} from "../../lib/providerOptions";
import { useThemeColor } from "../../lib/useThemeColor";
import { serverEnvironment } from "../../state/server";
import { sharedBackendEnvironment } from "../../state/sharedBackend";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import {
  buildSharedBackendEnvironmentSettingsView,
  clampSharedBackendConcurrencyStep,
  formatCacheHitRateLabel,
  formatContextUsageLabel,
  formatSharedBackendPoolError,
  groupDedicatedProvidersByReason,
  SHARED_BACKEND_CONCURRENCY_PRESETS,
  type SharedBackendProviderSettingsRow,
} from "./sharedBackendSettingsModel";

function badgeToneClasses(
  poolState: SharedBackendProviderSettingsRow["summary"]["poolState"],
  queuedCount: number,
  activeCount: number,
): { readonly bg: string; readonly text: string } {
  if (poolState === "error") {
    return { bg: "bg-danger/15", text: "text-danger" };
  }
  if (queuedCount > 0 || poolState === "draining") {
    return { bg: "bg-amber-500/18", text: "text-amber-800 dark:text-amber-200" };
  }
  if (activeCount > 0 || poolState === "rotating" || poolState === "starting") {
    return { bg: "bg-primary/15", text: "text-primary" };
  }
  return { bg: "bg-subtle-strong", text: "text-foreground-muted" };
}

function SafeAccountOrHostLabel(props: {
  readonly value: string;
  readonly fallback: string;
  readonly accessibilityLabel: string;
  readonly className?: string;
}) {
  if (containsInlineSensitiveText(props.value)) {
    return (
      <RedactedSensitiveText
        value={props.value}
        accessibilityLabel={props.accessibilityLabel}
        className={props.className}
      />
    );
  }
  return (
    <Text
      numberOfLines={1}
      className={props.className ?? "text-sm font-t3-semibold text-foreground"}
    >
      {props.value || props.fallback}
    </Text>
  );
}

/**
 * Environment-scoped Shared Backend Chat Mode configuration card for Mobile Settings.
 * Supports switching Standard <-> Shared Backend, live concurrency (1..32),
 * per-provider shared model & effort configuration, live pool status, and pool rotation.
 */
export function SharedBackendSettingsSection(props: {
  readonly configs: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly labelFor: (environmentId: EnvironmentId) => string;
}) {
  const entries = [...props.configs.entries()];
  if (entries.length === 0) {
    return null;
  }

  return (
    <SettingsSection title="Chat Mode" card>
      {entries.map(([environmentId, config], index) => (
        <SharedBackendEnvironmentCard
          key={environmentId}
          environmentId={environmentId}
          config={config}
          environmentLabel={props.labelFor(environmentId)}
          showEnvironmentHeader={entries.length > 1}
          first={index === 0}
        />
      ))}
    </SettingsSection>
  );
}

function SharedBackendEnvironmentCard(props: {
  readonly environmentId: EnvironmentId;
  readonly config: ServerConfig;
  readonly environmentLabel: string;
  readonly showEnvironmentHeader: boolean;
  readonly first: boolean;
}) {
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId)) ??
    props.config.settings ??
    DEFAULT_SERVER_SETTINGS;
  const sharedBackendState = useAtomValue(
    sharedBackendEnvironment.stateValueAtom(props.environmentId),
  );
  const setChatModeCommand = useAtomCommand(sharedBackendEnvironment.setChatMode, {
    reportFailure: false,
  });
  const setConcurrencyCommand = useAtomCommand(
    sharedBackendEnvironment.setSharedBackendConcurrency,
    { reportFailure: false },
  );
  const setInstanceModelCommand = useAtomCommand(
    sharedBackendEnvironment.setSharedBackendInstanceModel,
    { reportFailure: false },
  );
  const rotatePoolCommand = useAtomCommand(sharedBackendEnvironment.rotateSharedBackendPool, {
    reportFailure: false,
  });

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly text: string;
    readonly isError?: boolean;
  } | null>(null);
  const iconColor = useThemeColor("--color-icon");

  const view = useMemo(
    () =>
      buildSharedBackendEnvironmentSettingsView({
        settings,
        providers: props.config.providers,
        snapshot: sharedBackendState.snapshot,
      }),
    [props.config.providers, settings, sharedBackendState.snapshot],
  );

  const isUnsupported = sharedBackendState.support === "unsupported";
  const showSharedDetails = view.sharedBackendEnabled || view.hasLivePools;

  async function handleSelectChatMode(nextMode: ChatMode) {
    if (nextMode === view.chatMode || busyAction !== null) return;
    void Haptics.selectionAsync();
    setBusyAction("chat-mode");
    setFeedback(null);
    try {
      const result = await setChatModeCommand({
        environmentId: props.environmentId,
        input: { mode: nextMode },
      });
      if (result._tag === "Failure") {
        setFeedback({ text: "Could not update Chat Mode.", isError: true });
      } else if (nextMode === "standard" && view.totalActiveThreads > 0) {
        setFeedback({
          text: "Switched to Standard. Active shared turns will finish draining safely.",
        });
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSetConcurrency(nextValue: SharedBackendConcurrency) {
    if (nextValue === view.globalConcurrency || busyAction !== null || isUnsupported) return;
    void Haptics.selectionAsync();
    setBusyAction("concurrency");
    setFeedback(null);
    try {
      const result = await setConcurrencyCommand({
        environmentId: props.environmentId,
        input: { maxActiveThreads: nextValue },
      });
      if (result._tag === "Failure") {
        setFeedback({ text: "Could not update backend concurrency.", isError: true });
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpdateInstanceModel(
    provider: ServerProvider,
    nextSelection: ModelSelection,
  ) {
    if (busyAction !== null) return;
    setBusyAction(`model:${provider.instanceId}`);
    setFeedback(null);
    try {
      const result = await setInstanceModelCommand({
        environmentId: props.environmentId,
        input: {
          instanceId: provider.instanceId,
          modelSelection: nextSelection,
        },
      });
      if (result._tag === "Failure") {
        setFeedback({ text: "Could not update shared provider model.", isError: true });
      } else {
        setFeedback({
          text: `Updated ${formatAssignmentProviderName(provider.driver)} shared model for all chats.`,
        });
      }
    } finally {
      setBusyAction(null);
    }
  }

  function handleRotatePool(row: SharedBackendProviderSettingsRow) {
    if (busyAction !== null || isUnsupported) return;
    const providerTitle = formatAssignmentProviderName(row.provider.driver);
    const runRotate = async () => {
      void Haptics.selectionAsync();
      setBusyAction(`rotate:${row.provider.instanceId}`);
      setFeedback(null);
      try {
        const result = await rotatePoolCommand({
          environmentId: props.environmentId,
          input: {
            instanceId: row.provider.instanceId,
            reason: "manual-mobile-settings",
          },
        });
        if (result._tag === "Failure") {
          setFeedback({ text: `Could not rotate ${providerTitle} pool.`, isError: true });
        } else {
          setFeedback({
            text:
              row.summary.activeThreadCount > 0
                ? `Rotating ${providerTitle} pool. Active turns will drain safely.`
                : `Rotated ${providerTitle} pool.`,
          });
        }
      } finally {
        setBusyAction(null);
      }
    };

    if (row.summary.activeThreadCount > 0) {
      Alert.alert(
        `Rotate ${providerTitle} pool?`,
        `${row.summary.activeThreadCount} active ${row.summary.activeThreadCount === 1 ? "turn" : "turns"} will finish safely on the current session while queued and new turns move to a fresh session.`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Rotate pool", onPress: () => void runRotate() },
        ],
      );
      return;
    }

    void runRotate();
  }

  const concurrencyMenuActions: MenuAction[] = useMemo(
    () =>
      Array.from(
        { length: MAX_SHARED_BACKEND_CONCURRENCY - MIN_SHARED_BACKEND_CONCURRENCY + 1 },
        (_, idx) => {
          const value = MIN_SHARED_BACKEND_CONCURRENCY + idx;
          return {
            id: `concurrency:${value}`,
            title: `${value} ${value === 1 ? "active chat" : "active chats"}`,
            state: value === view.globalConcurrency ? ("on" as const) : undefined,
          };
        },
      ),
    [view.globalConcurrency],
  );

  const cacheHitLabel = formatCacheHitRateLabel(view.aggregateCacheHitRate);

  return (
    <View className={cn("gap-3 p-4", !props.first && "border-t border-border")}>
      {props.showEnvironmentHeader ? (
        <View className="flex-row items-center justify-between gap-2">
          <SafeAccountOrHostLabel
            value={props.environmentLabel}
            fallback="Connected computer"
            accessibilityLabel="Environment name"
            className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted"
          />
          {sharedBackendState.stale ? (
            <Text className="text-[11px] text-foreground-muted">Syncing…</Text>
          ) : null}
        </View>
      ) : sharedBackendState.stale ? (
        <View className="flex-row justify-end">
          <Text className="text-[11px] text-foreground-muted">Syncing…</Text>
        </View>
      ) : null}

      {/* Mode segmented selector */}
      {/* The container stays non-accessible so iOS exposes each radio on its own. */}
      <View
        accessibilityRole="radiogroup"
        accessible={false}
        className="flex-row rounded-xl border border-border bg-subtle p-1"
      >
        {(
          [
            { id: "standard", label: "Standard" },
            { id: "shared-backend", label: "Shared Backend" },
          ] as const
        ).map((option) => {
          const selected = view.chatMode === option.id;
          return (
            <Pressable
              key={option.id}
              accessibilityRole="radio"
              accessibilityLabel={`${option.label} chat mode`}
              accessibilityState={{
                selected,
                checked: selected,
                disabled: busyAction !== null || (option.id === "shared-backend" && isUnsupported),
              }}
              hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
              disabled={busyAction !== null || (option.id === "shared-backend" && isUnsupported)}
              onPress={() => void handleSelectChatMode(option.id)}
              className={cn(
                "flex-1 items-center justify-center rounded-lg px-3 py-1.5 active:opacity-80",
                selected ? "bg-card shadow-xs" : "bg-transparent",
                option.id === "shared-backend" && isUnsupported && "opacity-45",
              )}
            >
              <Text
                className={cn(
                  "text-xs font-t3-semibold",
                  selected ? "text-foreground" : "text-foreground-muted",
                )}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text className="text-xs leading-relaxed text-foreground-muted">
        {isUnsupported
          ? `Update Solla Code on ${containsInlineSensitiveText(props.environmentLabel) ? "this computer" : props.environmentLabel} to use Shared Backend Chat Mode.`
          : view.sharedBackendEnabled
            ? "Eligible chats and worktrees share warm provider sessions to maximize prompt-cache reuse. Switching back to Standard drains active turns safely."
            : "Each chat runs on its own dedicated provider session. Switch to Shared Backend to pool prompt cache across concurrent chats and Git worktrees."}
      </Text>

      {showSharedDetails && !isUnsupported ? (
        <View className="gap-3 pt-1">
          {/* Live summary strip */}
          <View className="flex-row flex-wrap items-center gap-2 rounded-xl border border-border bg-subtle/60 px-3 py-2">
            <Text className="text-xs font-t3-semibold text-foreground">
              {view.totalActiveThreads}/{view.globalConcurrency} active
            </Text>
            {view.totalQueuedThreads > 0 ? (
              <Text className="text-xs font-t3-medium text-amber-800 dark:text-amber-200">
                · {view.totalQueuedThreads} queued
              </Text>
            ) : null}
            {view.totalDrainingThreads > 0 ? (
              <Text className="text-xs text-foreground-muted">
                · {view.totalDrainingThreads} draining
              </Text>
            ) : null}
            {view.totalActiveWorktrees > 0 ? (
              <Text className="text-xs text-foreground-muted">
                · {view.totalActiveWorktrees}{" "}
                {view.totalActiveWorktrees === 1 ? "worktree" : "worktrees"}
              </Text>
            ) : null}
            {cacheHitLabel ? (
              <Text className="text-xs font-t3-medium text-primary">· {cacheHitLabel}</Text>
            ) : null}
          </View>

          {/* Backend concurrency stepper & quick selector */}
          {view.sharedBackendEnabled ? (
            <View className="gap-2 rounded-xl border border-border bg-card p-3">
              <View className="flex-row items-center justify-between gap-2">
                <View className="min-w-0 flex-1">
                  <Text className="text-sm font-t3-semibold text-foreground">
                    Backend concurrency
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    Max active chats per pool ({MIN_SHARED_BACKEND_CONCURRENCY}–
                    {MAX_SHARED_BACKEND_CONCURRENCY})
                  </Text>
                </View>
                <View className="flex-row items-center gap-1.5">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Decrease backend concurrency"
                    disabled={
                      busyAction !== null ||
                      view.globalConcurrency <= MIN_SHARED_BACKEND_CONCURRENCY
                    }
                    hitSlop={{ top: 8, bottom: 8, left: 6, right: 4 }}
                    onPress={() =>
                      void handleSetConcurrency(
                        clampSharedBackendConcurrencyStep(view.globalConcurrency, -1),
                      )
                    }
                    className="h-7 w-7 items-center justify-center rounded-full border border-border bg-subtle active:opacity-70 disabled:opacity-40"
                  >
                    <Text className="text-sm font-t3-bold text-foreground">−</Text>
                  </Pressable>
                  <ControlPillMenu
                    title="Backend concurrency"
                    actions={concurrencyMenuActions}
                    onPressAction={({ nativeEvent }) => {
                      const parsed = Number.parseInt(
                        nativeEvent.event.replace("concurrency:", ""),
                        10,
                      );
                      if (Number.isFinite(parsed)) {
                        void handleSetConcurrency(clampSharedBackendConcurrencyStep(parsed, 0));
                      }
                    }}
                  >
                    <View
                      accessibilityRole="button"
                      accessibilityLabel={`Backend concurrency: ${view.globalConcurrency}`}
                      className="h-7 min-w-10 flex-row items-center justify-center gap-1 rounded-full border border-border bg-subtle px-2.5"
                    >
                      <Text className="text-xs font-t3-bold text-foreground">
                        {view.globalConcurrency}
                      </Text>
                      <SymbolView
                        name="chevron.down"
                        size={9}
                        tintColor={iconColor}
                        type="monochrome"
                      />
                    </View>
                  </ControlPillMenu>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Increase backend concurrency"
                    disabled={
                      busyAction !== null ||
                      view.globalConcurrency >= MAX_SHARED_BACKEND_CONCURRENCY
                    }
                    hitSlop={{ top: 8, bottom: 8, left: 4, right: 6 }}
                    onPress={() =>
                      void handleSetConcurrency(
                        clampSharedBackendConcurrencyStep(view.globalConcurrency, 1),
                      )
                    }
                    className="h-7 w-7 items-center justify-center rounded-full border border-border bg-subtle active:opacity-70 disabled:opacity-40"
                  >
                    <Text className="text-sm font-t3-bold text-foreground">+</Text>
                  </Pressable>
                </View>
              </View>

              <View className="flex-row flex-wrap gap-1.5">
                {SHARED_BACKEND_CONCURRENCY_PRESETS.map((preset) => {
                  const active = view.globalConcurrency === preset;
                  return (
                    <Pressable
                      key={preset}
                      accessibilityRole="button"
                      accessibilityLabel={`Set backend concurrency to ${preset}`}
                      accessibilityState={{ selected: active, disabled: busyAction !== null }}
                      disabled={busyAction !== null}
                      hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
                      onPress={() => void handleSetConcurrency(preset)}
                      className={cn(
                        "rounded-full border px-2.5 py-1 active:opacity-75",
                        active ? "border-primary/40 bg-primary/15" : "border-border bg-subtle",
                      )}
                    >
                      <Text
                        className={cn(
                          "text-xs font-t3-semibold",
                          active ? "text-primary" : "text-foreground-muted",
                        )}
                      >
                        {preset}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Per-provider shared model & pool controls */}
          {view.supportingProviders.length > 0 ? (
            <View className="gap-2.5">
              {view.supportingProviders.map((row) => (
                <SharedBackendProviderCard
                  key={row.provider.instanceId}
                  row={row}
                  busy={busyAction !== null}
                  rotating={busyAction === `rotate:${row.provider.instanceId}`}
                  onUpdateModel={(selection) =>
                    void handleUpdateInstanceModel(row.provider, selection)
                  }
                  onRotatePool={() => handleRotatePool(row)}
                />
              ))}
            </View>
          ) : (
            <Text className="text-xs text-foreground-muted">
              No enabled providers currently support Shared Backend pools on this computer. Chats
              will continue using dedicated sessions automatically.
            </Text>
          )}

          {view.dedicatedProviders.length > 0 ? (
            <View className="gap-0.5">
              <Text className="text-xs font-t3-semibold text-foreground-muted">
                Dedicated sessions only
              </Text>
              {groupDedicatedProvidersByReason(view.dedicatedProviders).map((group) => (
                <Text key={group.reason} className="text-xs text-foreground-muted">
                  {group.names.join(", ")}. {group.reason}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {feedback ? (
        <Text
          accessibilityLiveRegion="polite"
          className={cn("text-xs", feedback.isError ? "text-danger" : "text-foreground-muted")}
        >
          {feedback.text}
        </Text>
      ) : null}
    </View>
  );
}

function SharedBackendProviderCard(props: {
  readonly row: SharedBackendProviderSettingsRow;
  readonly busy: boolean;
  readonly rotating: boolean;
  readonly onUpdateModel: (selection: ModelSelection) => void;
  readonly onRotatePool: () => void;
}) {
  const { provider, summary, policyConflicts } = props.row;
  const iconColor = useThemeColor("--color-icon");
  const modelSelection = summary.modelSelection;
  const currentModel =
    provider.models.find((entry) => entry.slug === modelSelection?.model) ??
    provider.models.find((entry) => entry.isDefault) ??
    provider.models[0] ??
    null;

  const optionDescriptors = useMemo(
    () =>
      resolveProviderOptionDescriptors({
        capabilities: currentModel?.capabilities,
        selections: modelSelection?.options,
      }),
    [currentModel?.capabilities, modelSelection?.options],
  );
  const optionMenuActions = useMemo(
    () => [...buildProviderOptionMenuActions(optionDescriptors)],
    [optionDescriptors],
  );
  const optionLabel = useMemo(
    () => providerOptionsConfigurationLabel(optionDescriptors),
    [optionDescriptors],
  );
  const modelMenuActions: MenuAction[] = useMemo(
    () =>
      provider.models.map((model) => ({
        id: model.slug,
        title: model.name,
        state: model.slug === currentModel?.slug ? ("on" as const) : undefined,
      })),
    [currentModel?.slug, provider.models],
  );

  const tone = badgeToneClasses(
    summary.poolState,
    summary.queuedThreadCount,
    summary.activeThreadCount,
  );
  const displayName = providerDisplayLabel(provider);
  const driverName = formatAssignmentProviderName(provider.driver);
  const hasDistinctDisplayName =
    provider.displayName !== undefined &&
    provider.displayName.trim().length > 0 &&
    provider.displayName.trim() !== driverName;
  const cacheLabel = formatCacheHitRateLabel(summary.cacheHitRate);
  const contextLabel = formatContextUsageLabel(summary.contextTokens, summary.contextLimitTokens);
  const poolError = formatSharedBackendPoolError(summary.lastError);

  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3">
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <ProviderIcon provider={provider.driver} size={18} />
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="text-sm font-t3-semibold text-foreground">
              {driverName}
            </Text>
            {hasDistinctDisplayName ? (
              <SafeAccountOrHostLabel
                value={displayName}
                fallback={driverName}
                accessibilityLabel={`${driverName} account`}
                className="text-xs text-foreground-muted"
              />
            ) : provider.auth.email ? (
              <RedactedSensitiveText
                value={provider.auth.email}
                accessibilityLabel={`${driverName} account email`}
                className="text-xs text-foreground-muted"
              />
            ) : null}
          </View>
        </View>
        <View className={cn("shrink-0 rounded-full px-2 py-0.5", tone.bg)}>
          <Text className={cn("text-[11px] font-t3-semibold", tone.text)}>{summary.badgeText}</Text>
        </View>
      </View>

      {/* Live pool telemetry */}
      <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
        <Text className="text-xs text-foreground-muted">
          {summary.activeThreadCount}/{summary.maxActiveThreads} active
        </Text>
        {summary.queuedThreadCount > 0 ? (
          <Text className="text-xs text-amber-800 dark:text-amber-200">
            · {summary.queuedThreadCount} queued
          </Text>
        ) : null}
        {summary.activeWorktreeCount > 0 ? (
          <Text className="text-xs text-foreground-muted">
            · {summary.activeWorktreeCount}{" "}
            {summary.activeWorktreeCount === 1 ? "worktree" : "worktrees"}
          </Text>
        ) : null}
        {cacheLabel ? <Text className="text-xs text-primary">· {cacheLabel}</Text> : null}
        {contextLabel ? (
          <Text className="text-xs text-foreground-muted">· {contextLabel}</Text>
        ) : null}
      </View>

      {/* Compact shared model, effort, and rotate controls */}
      <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
        <ControlPillMenu
          title={`${driverName} shared model`}
          actions={props.busy ? [] : modelMenuActions}
          onPressAction={({ nativeEvent }) => {
            const chosen = provider.models.find((entry) => entry.slug === nativeEvent.event);
            if (!chosen) return;
            const next = selectModelWithHighEffort(
              modelSelection,
              { instanceId: provider.instanceId, model: chosen.slug },
              chosen.capabilities,
            );
            props.onUpdateModel(next);
          }}
        >
          <View
            accessibilityRole="button"
            accessibilityLabel={`${driverName} shared model: ${currentModel?.name ?? modelSelection?.model ?? "Default model"}`}
            className="flex-row items-center gap-1.5 rounded-full border border-border bg-subtle px-2.5 py-1"
          >
            <Text numberOfLines={1} className="max-w-44 text-xs font-t3-semibold text-foreground">
              {currentModel?.name ?? modelSelection?.model ?? "Default model"}
            </Text>
            <SymbolView name="chevron.down" size={10} tintColor={iconColor} type="monochrome" />
          </View>
        </ControlPillMenu>

        {optionMenuActions.length > 0 && modelSelection ? (
          <ControlPillMenu
            title={`${driverName} shared configuration`}
            actions={props.busy ? [] : optionMenuActions}
            onPressAction={({ nativeEvent }) => {
              const nextOptions = applyProviderOptionMenuEvent(
                optionDescriptors,
                nativeEvent.event,
              );
              if (nextOptions) {
                props.onUpdateModel({
                  ...modelSelection,
                  options: nextOptions,
                });
              }
            }}
          >
            <View
              accessibilityRole="button"
              accessibilityLabel={`${driverName} shared configuration: ${optionLabel}`}
              className="flex-row items-center gap-1.5 rounded-full border border-border bg-subtle px-2.5 py-1"
            >
              <Text numberOfLines={1} className="text-xs font-t3-semibold text-foreground">
                {optionLabel}
              </Text>
              <SymbolView name="chevron.down" size={10} tintColor={iconColor} type="monochrome" />
            </View>
          </ControlPillMenu>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Rotate ${driverName} pool`}
          disabled={props.busy}
          hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
          onPress={props.onRotatePool}
          className="flex-row items-center gap-1 rounded-full border border-border bg-subtle px-2.5 py-1 active:opacity-70 disabled:opacity-45"
        >
          <SymbolView name="arrow.clockwise" size={11} tintColor={iconColor} type="monochrome" />
          <Text className="text-xs font-t3-semibold text-foreground">
            {props.rotating ? "Rotating…" : "Rotate pool"}
          </Text>
        </Pressable>
      </View>

      <Text className="text-xs text-foreground-muted">
        {describeSharedBackendPooledRuntimeModes(provider)}
      </Text>

      {policyConflicts.length > 0 ? (
        <Text accessibilityRole="alert" className="text-xs text-amber-800 dark:text-amber-200">
          {policyConflicts.length} {policyConflicts.length === 1 ? "chat has" : "chats have"} model
          restrictions that block {currentModel?.name ?? modelSelection?.model}.
        </Text>
      ) : null}

      {poolError ? (
        <Text accessibilityRole="alert" numberOfLines={2} className="text-xs text-danger">
          {poolError}
        </Text>
      ) : null}
    </View>
  );
}
