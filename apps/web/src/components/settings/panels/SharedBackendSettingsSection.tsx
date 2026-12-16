import { useAtomValue } from "@effect/atom-react";
import { selectModelWithHighEffort } from "@t3tools/client-runtime/state/model-selection";
import {
  describeSharedBackendPooledRuntimeModes,
  describeSharedBackendUnsupportedReason,
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  resolveSharedBackendConcurrency,
  resolveSharedBackendModelSelection,
  selectInstanceSharedBackendSummary,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  DEFAULT_CHAT_MODE,
  DEFAULT_SHARED_BACKEND_CONCURRENCY,
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type ChatMode,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type SharedBackendConcurrency,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import {
  GitBranchIcon,
  LayersIcon,
  MinusIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareIcon,
} from "lucide-react";
import { useMemo, useState } from "react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import { formatContextWindowTokens } from "../../../lib/contextWindow";
import {
  formatSharedBackendCacheHitRate,
  formatSharedBackendWorktreeCount,
  summarizeSharedBackendSnapshot,
} from "../../../lib/sharedBackendPresentation";
import { usePrimaryEnvironmentId } from "../../../state/environments";
import { primaryServerProvidersAtom } from "../../../state/server";
import { useSharedBackendCommands, useSharedBackendSnapshot } from "../../../state/sharedBackend";
import { cn } from "~/lib/utils";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { SharedBackendPoolError } from "../../chat/SharedBackendPoolError";
import { TraitsPicker } from "../../chat/TraitsPicker";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { RedactedSensitiveText } from "../RedactedSensitiveText";
import { SettingResetButton, SettingsRow } from "../settingsLayout";

const CHAT_MODE_LABELS: Record<ChatMode, string> = {
  standard: "Standard (Dedicated sessions)",
  "shared-backend": "Shared Backend (Shared model pool)",
};

const CONCURRENCY_OVERRIDE_PRESETS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32] as const;

function resolveProviderDisplayName(provider: ServerProvider): string {
  return provider.displayName?.trim() || String(provider.instanceId);
}

/**
 * Reusable Chat Mode selector row rendered in Settings → General (Threads).
 * Never hides or disables worktree creation; links directly to pool controls
 * when Shared Backend is active.
 */
export function GeneralChatModeRow() {
  const settings = usePrimarySettings();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const commands = useSharedBackendCommands(primaryEnvironmentId);
  const updateSettings = useUpdatePrimarySettings();
  const isSharedBackend = isSharedBackendChatMode(settings);
  const snapshot = useSharedBackendSnapshot(primaryEnvironmentId, isSharedBackend);
  const aggregate = useMemo(() => summarizeSharedBackendSnapshot(snapshot), [snapshot]);
  const concurrency = resolveSharedBackendConcurrency(settings);
  const worktreeSummary =
    aggregate.activeWorktreeCount > 1
      ? formatSharedBackendWorktreeCount(aggregate.activeWorktreeCount)
      : null;

  const handleModeChange = (value: string | null) => {
    if (value !== "standard" && value !== "shared-backend") return;
    if (primaryEnvironmentId !== null) {
      void commands.setChatMode(value);
      return;
    }
    updateSettings({ chatMode: value });
  };

  return (
    <SettingsRow
      id="setting-general-chat-mode"
      title="Chat Mode"
      description={
        isSharedBackend
          ? `Shared Backend shares one warm provider session across chats (including multi-worktree chats) for higher prompt-cache reuse. Currently ${aggregate.activeThreads}/${concurrency} active${aggregate.queuedThreads > 0 ? `, ${aggregate.queuedThreads} queued` : ""}${worktreeSummary ? ` across ${worktreeSummary}` : ""}.`
          : "Standard runs each chat in its own dedicated session. Shared Backend shares warm provider model pools across chats to maximize prompt-cache savings, queuing turns when all concurrency slots are busy."
      }
      resetAction={
        settings.chatMode !== DEFAULT_CHAT_MODE ? (
          <SettingResetButton
            label="Chat Mode"
            onClick={() => handleModeChange(DEFAULT_CHAT_MODE)}
          />
        ) : null
      }
      control={
        <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
          <Select value={settings.chatMode} onValueChange={handleModeChange}>
            <SelectTrigger className="w-full min-w-0 sm:w-64" aria-label="Chat Mode">
              <SelectValue className="min-w-0">{CHAT_MODE_LABELS[settings.chatMode]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="standard">
                {CHAT_MODE_LABELS.standard}
              </SelectItem>
              <SelectItem hideIndicator value="shared-backend">
                {CHAT_MODE_LABELS["shared-backend"]}
              </SelectItem>
            </SelectPopup>
          </Select>
          {isSharedBackend ? (
            <Button
              render={<Link to="/settings/providers" hash="setting-chat-mode" />}
              size="xs"
              variant="outline"
            >
              Configure pools
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

/**
 * Full app-wide Shared Backend controls rendered inside Settings → Providers → Models.
 * Parameterized by optional `environmentId` (defaulting to the primary environment).
 */
export function SharedBackendModelsSettings(props: {
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = props.environmentId ?? primaryEnvironmentId;
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const isSharedBackend = isSharedBackendChatMode(settings);
  const snapshot = useSharedBackendSnapshot(environmentId, isSharedBackend);
  const commands = useSharedBackendCommands(environmentId);

  const [busyKey, setBusyKey] = useState<string | null>(null);

  const globalConcurrency = resolveSharedBackendConcurrency(settings);
  const aggregate = useMemo(() => summarizeSharedBackendSnapshot(snapshot), [snapshot]);
  const aggregateWorktrees =
    aggregate.activeWorktreeCount > 1
      ? formatSharedBackendWorktreeCount(aggregate.activeWorktreeCount)
      : null;

  const isSharedBackendConfigDirty = !Equal.equals(
    settings.sharedBackend,
    DEFAULT_UNIFIED_SETTINGS.sharedBackend,
  );

  const enabledProviders = useMemo(
    () =>
      providers
        .filter((provider) => provider.enabled)
        .toSorted((left, right) => {
          const leftSupported = Number(isProviderSharedBackendSupported(left));
          const rightSupported = Number(isProviderSharedBackendSupported(right));
          if (leftSupported !== rightSupported) return rightSupported - leftSupported;
          return resolveProviderDisplayName(left).localeCompare(resolveProviderDisplayName(right));
        }),
    [providers],
  );

  const handleChatModeChange = (value: string | null) => {
    if (value !== "standard" && value !== "shared-backend") return;
    if (environmentId !== null) {
      void commands.setChatMode(value);
      return;
    }
    updateSettings({ chatMode: value });
  };

  const handleGlobalConcurrencyChange = async (next: number) => {
    const clamped = Math.min(
      MAX_SHARED_BACKEND_CONCURRENCY,
      Math.max(MIN_SHARED_BACKEND_CONCURRENCY, Math.trunc(next)),
    ) as SharedBackendConcurrency;
    if (clamped === globalConcurrency) return;
    setBusyKey("global-concurrency");
    try {
      if (environmentId !== null) {
        await commands.setConcurrency({ maxActiveThreads: clamped });
      } else {
        updateSettings({ sharedBackend: { maxActiveThreads: clamped } });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstanceConcurrencyChange = async (
    instanceId: ProviderInstanceId,
    next: SharedBackendConcurrency | null,
  ) => {
    setBusyKey(`concurrency:${instanceId}`);
    try {
      if (environmentId !== null) {
        await commands.setConcurrency({ instanceId, maxActiveThreads: next });
      } else {
        updateSettings({
          sharedBackend: {
            instances: {
              [instanceId]: { maxActiveThreads: next },
            },
          },
        });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleRotateProvider = async (instanceId: ProviderInstanceId) => {
    if (environmentId === null) return;
    setBusyKey(`rotate:${instanceId}`);
    try {
      await commands.rotatePool({ instanceId });
    } finally {
      setBusyKey(null);
    }
  };

  const handleStopProvider = async (instanceId: ProviderInstanceId) => {
    if (environmentId === null) return;
    setBusyKey(`stop:${instanceId}`);
    try {
      await commands.stopPool({ instanceId });
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <>
      <SettingsRow
        id="setting-chat-mode"
        title="Chat Mode"
        description="Standard runs each chat in its own dedicated session. Shared Backend shares a single warm model pool per supporting provider across your main chats, even in different worktrees, for higher prompt-cache reuse, queuing excess turns when slots are full. Side chats, delegated workers and Vibe chats keep dedicated sessions."
        resetAction={
          settings.chatMode !== DEFAULT_CHAT_MODE ? (
            <SettingResetButton
              label="Chat Mode"
              onClick={() => handleChatModeChange(DEFAULT_CHAT_MODE)}
            />
          ) : null
        }
        control={
          <Select value={settings.chatMode} onValueChange={handleChatModeChange}>
            <SelectTrigger
              className="w-full sm:w-64"
              aria-label="Chat Mode"
              data-settings-chat-mode-select="true"
            >
              <SelectValue>{CHAT_MODE_LABELS[settings.chatMode]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="standard">
                {CHAT_MODE_LABELS.standard}
              </SelectItem>
              <SelectItem hideIndicator value="shared-backend">
                {CHAT_MODE_LABELS["shared-backend"]}
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />

      {isSharedBackend ? (
        <>
          <SettingsRow
            id="setting-shared-backend-concurrency"
            className="bg-muted/20"
            title="Backend concurrency"
            description="Maximum concurrent active turns per shared backend pool (1–32). Raising concurrency admits queued turns immediately; lowering lets in-flight turns finish and drains gracefully."
            resetAction={
              globalConcurrency !== DEFAULT_SHARED_BACKEND_CONCURRENCY ? (
                <SettingResetButton
                  label="backend concurrency"
                  onClick={() =>
                    void handleGlobalConcurrencyChange(DEFAULT_SHARED_BACKEND_CONCURRENCY)
                  }
                />
              ) : null
            }
            control={
              <div className="flex items-center gap-2">
                <div
                  className="inline-flex items-center rounded-md border border-border bg-background"
                  role="group"
                  aria-label="Backend concurrency"
                >
                  <button
                    type="button"
                    aria-label="Decrease backend concurrency"
                    disabled={
                      busyKey !== null || globalConcurrency <= MIN_SHARED_BACKEND_CONCURRENCY
                    }
                    onClick={() => void handleGlobalConcurrencyChange(globalConcurrency - 1)}
                    className="relative inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-l-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
                  >
                    <MinusIcon className="size-3.5" aria-hidden="true" />
                  </button>
                  <span
                    data-settings-shared-backend-concurrency="true"
                    className="min-w-9 px-2 text-center font-mono text-xs font-semibold tabular-nums text-foreground"
                  >
                    {globalConcurrency}
                  </span>
                  <button
                    type="button"
                    aria-label="Increase backend concurrency"
                    disabled={
                      busyKey !== null || globalConcurrency >= MAX_SHARED_BACKEND_CONCURRENCY
                    }
                    onClick={() => void handleGlobalConcurrencyChange(globalConcurrency + 1)}
                    className="relative inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-r-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
                  >
                    <PlusIcon className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            }
          />

          <div
            id="setting-shared-backend-providers"
            data-settings-shared-backend-providers="true"
            className="flex flex-col gap-3 border-t border-border/60 bg-muted/15 px-4 py-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 font-medium text-foreground text-sm">
                  <LayersIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                  <span>Shared Backend providers</span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Choose one shared model and effort per supporting provider. Pools manage multiple
                  git worktrees concurrently while keeping each thread’s branch, diffs, and
                  checkpoints separate.
                  {aggregateWorktrees ? ` Currently serving ${aggregateWorktrees}.` : ""}
                </p>
              </div>
              {isSharedBackendConfigDirty ? (
                <SettingResetButton
                  label="Shared Backend configuration"
                  onClick={() =>
                    updateSettings({ sharedBackend: DEFAULT_UNIFIED_SETTINGS.sharedBackend })
                  }
                />
              ) : null}
            </div>

            {enabledProviders.length === 0 ? (
              <p className="text-xs text-muted-foreground">No enabled providers configured yet.</p>
            ) : (
              <div className="flex flex-col gap-2">
                {enabledProviders.map((provider) => {
                  const supported = isProviderSharedBackendSupported(provider);
                  const displayName = resolveProviderDisplayName(provider);
                  const summary = selectInstanceSharedBackendSummary(snapshot, settings, provider);
                  const resolvedSelection = supported
                    ? resolveSharedBackendModelSelection(settings, providers, provider.instanceId)
                    : null;
                  const instanceOverride =
                    settings.sharedBackend?.instances?.[provider.instanceId]?.maxActiveThreads ??
                    null;
                  const cacheHitLabel = formatSharedBackendCacheHitRate(summary.cacheHitRate);
                  const worktreeLabel =
                    summary.activeWorktreeCount > 1
                      ? formatSharedBackendWorktreeCount(summary.activeWorktreeCount)
                      : null;
                  const contextSummary =
                    summary.contextTokens !== null
                      ? summary.contextLimitTokens !== null
                        ? `${formatContextWindowTokens(summary.contextTokens)}/${formatContextWindowTokens(summary.contextLimitTokens)}`
                        : `${formatContextWindowTokens(summary.contextTokens)} tok`
                      : null;
                  const accountIdentity =
                    provider.auth.status === "authenticated"
                      ? (provider.auth.email?.trim() ?? provider.auth.label?.trim() ?? null)
                      : null;

                  return (
                    <div
                      key={provider.instanceId}
                      data-settings-shared-backend-provider={provider.instanceId}
                      data-shared-backend-supported={supported ? "true" : "false"}
                      className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-card/80 px-3.5 py-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 items-start gap-2.5">
                          <ProviderInstanceIcon
                            driverKind={provider.driver}
                            displayName={displayName}
                            className="mt-0.5 size-4 shrink-0"
                            iconClassName="size-4"
                          />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium text-foreground text-sm">
                                {displayName}
                              </span>
                              <Badge
                                variant="outline"
                                className={cn(
                                  "h-4 px-1.5 py-0 text-[10px] font-medium leading-none",
                                  supported
                                    ? summary.poolState === "error"
                                      ? "border-destructive/40 bg-destructive/10 text-destructive"
                                      : summary.activeThreadCount > 0 ||
                                          summary.queuedThreadCount > 0
                                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                                        : "border-primary/30 bg-primary/10 text-primary"
                                    : "border-border/70 bg-muted/60 text-muted-foreground",
                                )}
                              >
                                {supported ? summary.badgeText : "Dedicated sessions only"}
                              </Badge>
                            </div>
                            {accountIdentity ? (
                              <div className="mt-0.5">
                                <RedactedSensitiveText
                                  value={accountIdentity}
                                  ariaLabel={`Reveal ${displayName} account identity`}
                                  revealTooltip="Reveal account identity"
                                  hideTooltip="Hide account identity"
                                />
                              </div>
                            ) : null}
                            {supported ? (
                              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                                <span>
                                  {summary.activeThreadCount}/{summary.maxActiveThreads} active
                                  {summary.queuedThreadCount > 0
                                    ? ` · ${summary.queuedThreadCount} queued`
                                    : ""}
                                </span>
                                {contextSummary ? <span>Context {contextSummary}</span> : null}
                                {cacheHitLabel ? <span>{cacheHitLabel} cache hit</span> : null}
                                {worktreeLabel ? (
                                  <span className="inline-flex items-center gap-1">
                                    <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
                                    {worktreeLabel}
                                  </span>
                                ) : null}
                              </div>
                            ) : (
                              <p className="mt-0.5 text-xs text-muted-foreground">
                                {describeSharedBackendUnsupportedReason(provider)}
                              </p>
                            )}
                            <SharedBackendPoolError error={summary.lastError} className="text-xs" />
                          </div>
                        </div>

                        {supported ? (
                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={
                                busyKey !== null ||
                                environmentId === null ||
                                summary.poolState === "rotating"
                              }
                              onClick={() => void handleRotateProvider(provider.instanceId)}
                              aria-label={`Rotate ${displayName} shared pool`}
                              className="gap-1"
                            >
                              <RefreshCwIcon className="size-3" aria-hidden="true" />
                              Rotate
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={
                                busyKey !== null ||
                                environmentId === null ||
                                (summary.poolCount === 0 &&
                                  summary.activeThreadCount === 0 &&
                                  summary.queuedThreadCount === 0)
                              }
                              onClick={() => void handleStopProvider(provider.instanceId)}
                              aria-label={`Drain and stop ${displayName} shared pool`}
                              className="gap-1"
                            >
                              <SquareIcon className="size-3" aria-hidden="true" />
                              Drain &amp; Stop
                            </Button>
                          </div>
                        ) : null}
                      </div>

                      {supported ? (
                        <div className="flex flex-wrap items-center gap-2 border-t border-border/50 pt-2.5">
                          <div className="min-w-44 flex-1 sm:max-w-64">
                            <Select
                              value={resolvedSelection?.model ?? ""}
                              disabled={provider.models.length === 0 || busyKey !== null}
                              onValueChange={(nextModelSlug) => {
                                if (!nextModelSlug) return;
                                const modelMeta = provider.models.find(
                                  (entry) => entry.slug === nextModelSlug,
                                );
                                const nextSelection = selectModelWithHighEffort(
                                  resolvedSelection,
                                  { instanceId: provider.instanceId, model: nextModelSlug },
                                  modelMeta?.capabilities,
                                );
                                if (environmentId !== null) {
                                  void commands.setInstanceModel({
                                    instanceId: provider.instanceId,
                                    modelSelection: nextSelection,
                                  });
                                } else {
                                  updateSettings({
                                    sharedBackend: {
                                      instances: {
                                        [provider.instanceId]: { modelSelection: nextSelection },
                                      },
                                    },
                                  });
                                }
                              }}
                            >
                              <SelectTrigger
                                size="sm"
                                aria-label={`Shared model for ${displayName}`}
                                className="w-full text-xs"
                              >
                                <SelectValue>
                                  {provider.models.find(
                                    (entry) => entry.slug === resolvedSelection?.model,
                                  )?.name ??
                                    resolvedSelection?.model ??
                                    "Select model"}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectPopup align="start" alignItemWithTrigger={false}>
                                {provider.models.map((entry) => (
                                  <SelectItem key={entry.slug} value={entry.slug} hideIndicator>
                                    {entry.name}
                                  </SelectItem>
                                ))}
                              </SelectPopup>
                            </Select>
                          </div>

                          {resolvedSelection ? (
                            <TraitsPicker
                              provider={provider.driver}
                              instanceId={provider.instanceId}
                              models={provider.models}
                              model={resolvedSelection.model}
                              prompt=""
                              onPromptChange={() => {}}
                              modelOptions={resolvedSelection.options}
                              allowPromptInjectedEffort={false}
                              triggerVariant="outline"
                              triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
                              onModelOptionsChange={(nextOptions) => {
                                const nextSelection = createModelSelection(
                                  provider.instanceId,
                                  resolvedSelection.model,
                                  nextOptions,
                                );
                                if (environmentId !== null) {
                                  void commands.setInstanceModel({
                                    instanceId: provider.instanceId,
                                    modelSelection: nextSelection,
                                  });
                                } else {
                                  updateSettings({
                                    sharedBackend: {
                                      instances: {
                                        [provider.instanceId]: { modelSelection: nextSelection },
                                      },
                                    },
                                  });
                                }
                              }}
                            />
                          ) : null}

                          <div className="w-40 shrink-0">
                            <Select
                              value={
                                instanceOverride !== null ? String(instanceOverride) : "default"
                              }
                              disabled={busyKey !== null}
                              onValueChange={(value) => {
                                if (!value || value === "default") {
                                  void handleInstanceConcurrencyChange(provider.instanceId, null);
                                  return;
                                }
                                const parsed = Number(value);
                                if (Number.isInteger(parsed)) {
                                  void handleInstanceConcurrencyChange(
                                    provider.instanceId,
                                    parsed as SharedBackendConcurrency,
                                  );
                                }
                              }}
                            >
                              <SelectTrigger
                                size="sm"
                                aria-label={`Concurrency override for ${displayName}`}
                                className="w-full text-xs"
                              >
                                <SelectValue>
                                  {instanceOverride !== null
                                    ? `Limit: ${instanceOverride} slots`
                                    : `Default (${globalConcurrency} slots)`}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectPopup align="end" alignItemWithTrigger={false}>
                                <SelectItem value="default" hideIndicator>
                                  Default ({globalConcurrency} slots)
                                </SelectItem>
                                {CONCURRENCY_OVERRIDE_PRESETS.map((preset) => (
                                  <SelectItem key={preset} value={String(preset)} hideIndicator>
                                    {preset} {preset === 1 ? "slot" : "slots"}
                                  </SelectItem>
                                ))}
                              </SelectPopup>
                            </Select>
                          </div>
                          <p className="basis-full text-[11px] text-muted-foreground">
                            {describeSharedBackendPooledRuntimeModes(provider)}
                          </p>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      ) : null}
    </>
  );
}
