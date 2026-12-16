import { useAtomValue } from "@effect/atom-react";
import { selectModelWithHighEffort } from "@t3tools/client-runtime/state/model-selection";
import {
  applySharedBackendDraft,
  buildSharedBackendDraftPatch,
  discardSharedBackendInstanceDraft,
  EMPTY_SHARED_BACKEND_DRAFT,
  formatSharedBackendModelLabel,
  describeSharedBackendPooledRuntimeModes,
  describeSharedBackendUnsupportedReason,
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  resolveSharedBackendConcurrency,
  resolveSharedBackendModelSelection,
  selectInstanceSharedBackendSummary,
  selectSharedBackendAffectedChats,
  selectSharedBackendDraftChanges,
  stageSharedBackendDefaults,
  stageSharedBackendInstanceDraft,
  type InstanceSharedBackendSummary,
  type SharedBackendAffectedChats,
  type SharedBackendChangeKind,
  type SharedBackendInstanceDraft,
  type SharedBackendInstanceDraftChange,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  DEFAULT_CHAT_MODE,
  DEFAULT_SHARED_BACKEND_CONCURRENCY,
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type ChatMode,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type SharedBackendConcurrency,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { Link, useBlocker, type ShouldBlockFn } from "@tanstack/react-router";
import {
  GitBranchIcon,
  LayersIcon,
  MinusIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareIcon,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import { formatContextWindowTokens } from "../../../lib/contextWindow";
import {
  formatSharedBackendCacheHitRate,
  formatSharedBackendWorktreeCount,
  summarizeSharedBackendSnapshot,
} from "../../../lib/sharedBackendPresentation";
import { useThreadShellsWhen } from "../../../state/entities";
import { usePrimaryEnvironmentId } from "../../../state/environments";
import { primaryServerProvidersAtom } from "../../../state/server";
import { useSharedBackendCommands, useSharedBackendSnapshot } from "../../../state/sharedBackend";
import { useSharedBackendDraft } from "../../../state/sharedBackendDraft";
import { cn } from "~/lib/utils";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { SharedBackendPoolError } from "../../chat/SharedBackendPoolError";
import { TraitsPicker } from "../../chat/TraitsPicker";
import { Badge } from "../../ui/badge";
import { chooseInApp } from "../../ui/appConfirm";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { RedactedSensitiveText } from "../RedactedSensitiveText";
import {
  SharedBackendAffectedChatsPreview,
  SharedBackendPoolActionDialog,
} from "../SharedBackendAffectedChats";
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

const UNAPPLIED_CHANGES_PROMPT =
  "You have Shared Backend provider changes that are not applied yet. Apply them, discard them, or keep editing.";

/**
 * Asks before leaving Settings with staged Shared Backend edits, so they are
 * never silently lost or silently applied. Uses the in-app chooser; the
 * browser's own unload prompt stays off because it is a native dialog.
 */
function useUnappliedSharedBackendChangesGuard(input: {
  readonly hasChanges: boolean;
  readonly apply: () => Promise<boolean>;
  readonly discard: () => void;
}) {
  const { hasChanges, apply, discard } = input;
  // Memoized: the router re-registers its blocker whenever this function changes.
  const shouldBlockFn = useCallback<ShouldBlockFn>(
    async ({ current, next }) => {
      if (!hasChanges || current.pathname === next.pathname) return false;
      const choice = await chooseInApp(UNAPPLIED_CHANGES_PROMPT, {
        confirmLabel: "Apply changes",
        alternateLabel: "Discard changes",
        cancelLabel: "Keep editing",
      });
      if (choice === "confirm") return !(await apply());
      if (choice === "alternate") {
        discard();
        return false;
      }
      return true;
    },
    [apply, discard, hasChanges],
  );
  useBlocker({ disabled: !hasChanges, enableBeforeUnload: false, shouldBlockFn });
}

function describeDraftChange(
  provider: ServerProvider,
  change: SharedBackendInstanceDraftChange,
): SharedBackendChangeKind {
  return change.modelChanged
    ? {
        kind: "model",
        targetLabel: formatSharedBackendModelLabel(provider, change.nextModelSelection),
        slots: change.slotsChanged ? change.nextMaxActiveThreads : null,
      }
    : { kind: "slots", slots: change.nextMaxActiveThreads };
}

type PoolAction = {
  readonly kind: "rotate" | "stop";
  readonly provider: ServerProvider;
};

/**
 * Full app-wide Shared Backend controls rendered inside Settings → Providers → Models.
 * Parameterized by optional `environmentId` (defaulting to the primary environment).
 *
 * Per-provider model, effort and slot edits are staged and only written by
 * Apply, as one settings update. Backend concurrency and Chat Mode stay
 * immediate; Rotate and Drain & Stop act immediately after an in-app confirm.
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
  // Settings are read and written through the primary environment, so the
  // draft is keyed to it too; `environmentId` only scopes live pool status.
  const [draft, setDraft] = useSharedBackendDraft(primaryEnvironmentId);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [poolAction, setPoolAction] = useState<PoolAction | null>(null);

  const globalConcurrency = resolveSharedBackendConcurrency(settings);
  const aggregate = useMemo(() => summarizeSharedBackendSnapshot(snapshot), [snapshot]);
  const aggregateWorktrees =
    aggregate.activeWorktreeCount > 1
      ? formatSharedBackendWorktreeCount(aggregate.activeWorktreeCount)
      : null;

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
  const sharedInstanceIds = useMemo(
    () =>
      enabledProviders
        .filter((provider) => isProviderSharedBackendSupported(provider))
        .map((provider) => provider.instanceId),
    [enabledProviders],
  );

  const stagedSettings = useMemo(() => applySharedBackendDraft(settings, draft), [draft, settings]);
  const draftChanges = useMemo(
    () => (isSharedBackend ? selectSharedBackendDraftChanges(settings, providers, draft) : []),
    [draft, isSharedBackend, providers, settings],
  );
  const changeByInstance = useMemo(
    () => new Map(draftChanges.map((change) => [change.instanceId, change] as const)),
    [draftChanges],
  );
  const hasDraftChanges = draftChanges.length > 0;
  const canStageDefaults = useMemo(
    () =>
      selectSharedBackendDraftChanges(
        stagedSettings,
        providers,
        stageSharedBackendDefaults(EMPTY_SHARED_BACKEND_DRAFT, providers, sharedInstanceIds),
      ).length > 0,
    [providers, sharedInstanceIds, stagedSettings],
  );

  // Every chat's activity changes the shell list, so subscribe only while a
  // preview is on screen.
  const threadShells = useThreadShellsWhen(
    isSharedBackend && (hasDraftChanges || poolAction !== null),
  );
  const affectedFor = useCallback(
    (instanceId: ProviderInstanceId, modelSelection: ModelSelection | null) =>
      selectSharedBackendAffectedChats({
        threads: threadShells,
        snapshot,
        settings,
        providers,
        instanceId,
        modelSelection,
        environmentId,
      }),
    [environmentId, providers, settings, snapshot, threadShells],
  );
  const affectedByInstance = useMemo(
    () =>
      new Map(
        draftChanges.map((change) => [
          change.instanceId,
          affectedFor(change.instanceId, change.nextModelSelection),
        ]),
      ),
    [affectedFor, draftChanges],
  );

  const stage = useCallback(
    (instanceId: ProviderInstanceId, change: SharedBackendInstanceDraft) => {
      setApplyError(null);
      setDraft((current) => stageSharedBackendInstanceDraft(current, instanceId, change));
    },
    [setDraft],
  );
  const discardDraft = useCallback(() => {
    setApplyError(null);
    setDraft(EMPTY_SHARED_BACKEND_DRAFT);
  }, [setDraft]);
  const applyDraft = useCallback(async (): Promise<boolean> => {
    const patch = buildSharedBackendDraftPatch(settings, providers, draft);
    if (patch === null) {
      setDraft(EMPTY_SHARED_BACKEND_DRAFT);
      return true;
    }
    setBusyKey("apply");
    try {
      const applied = await updateSettings({ sharedBackend: patch });
      if (applied) {
        setApplyError(null);
        setDraft(EMPTY_SHARED_BACKEND_DRAFT);
      } else {
        setApplyError("Could not apply the changes. They are still staged; try again.");
      }
      return applied;
    } finally {
      setBusyKey(null);
    }
  }, [draft, providers, setDraft, settings, updateSettings]);

  useUnappliedSharedBackendChangesGuard({
    hasChanges: hasDraftChanges,
    apply: applyDraft,
    discard: discardDraft,
  });

  const handleChatModeChange = async (value: string | null) => {
    if (value !== "standard" && value !== "shared-backend") return;
    // Standard mode hides the provider cards, so settle staged edits first
    // rather than leaving them out of sight.
    if (value === "standard" && hasDraftChanges) {
      const choice = await chooseInApp(
        "Switching to Standard hides the Shared Backend providers. Apply or discard their unapplied changes first.",
        { confirmLabel: "Apply changes", alternateLabel: "Discard changes", cancelLabel: "Cancel" },
      );
      if (choice === "cancel") return;
      if (choice === "confirm" && !(await applyDraft())) return;
      if (choice === "alternate") discardDraft();
    }
    if (environmentId !== null) {
      void commands.setChatMode(value);
      return;
    }
    void updateSettings({ chatMode: value });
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
        await updateSettings({ sharedBackend: { maxActiveThreads: clamped } });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const runPoolAction = async (action: PoolAction) => {
    if (environmentId === null) return;
    const instanceId = action.provider.instanceId;
    setBusyKey(`${action.kind}:${instanceId}`);
    try {
      if (action.kind === "rotate") {
        await commands.rotatePool({ instanceId });
      } else {
        await commands.stopPool({ instanceId });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const changedProviderNames = draftChanges
    .map((change) => enabledProviders.find((entry) => entry.instanceId === change.instanceId))
    .filter((provider): provider is ServerProvider => provider !== undefined)
    .map(resolveProviderDisplayName);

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
              onClick={() => void handleChatModeChange(DEFAULT_CHAT_MODE)}
            />
          ) : null
        }
        control={
          <Select
            value={settings.chatMode}
            onValueChange={(value) => void handleChatModeChange(value)}
          >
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
            description="Maximum concurrent active turns per shared backend pool (1–32). Applies immediately: raising it admits queued turns, lowering it lets in-flight turns finish and drains gracefully."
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
                  checkpoints separate. Changes take effect when you apply them.
                  {aggregateWorktrees ? ` Currently serving ${aggregateWorktrees}.` : ""}
                </p>
              </div>
              {canStageDefaults ? (
                <SettingResetButton
                  label="Shared Backend providers"
                  onClick={() =>
                    setDraft((current) =>
                      stageSharedBackendDefaults(current, providers, sharedInstanceIds),
                    )
                  }
                />
              ) : null}
            </div>

            {enabledProviders.length === 0 ? (
              <p className="text-xs text-muted-foreground">No enabled providers configured yet.</p>
            ) : (
              <div className="flex flex-col gap-2">
                {enabledProviders.map((provider) => {
                  const change = changeByInstance.get(provider.instanceId) ?? null;
                  return (
                    <SharedBackendProviderCard
                      key={provider.instanceId}
                      provider={provider}
                      providers={providers}
                      environmentId={environmentId}
                      summary={selectInstanceSharedBackendSummary(snapshot, settings, provider)}
                      stagedSettings={stagedSettings}
                      globalConcurrency={globalConcurrency}
                      busy={busyKey !== null}
                      change={change}
                      affected={
                        change !== null
                          ? (affectedByInstance.get(provider.instanceId) ?? null)
                          : null
                      }
                      onStage={(next) => stage(provider.instanceId, next)}
                      onDiscard={() =>
                        setDraft((current) =>
                          discardSharedBackendInstanceDraft(current, provider.instanceId),
                        )
                      }
                      onPoolAction={(kind) => setPoolAction({ kind, provider })}
                    />
                  );
                })}
              </div>
            )}

            {hasDraftChanges ? (
              <div
                data-settings-shared-backend-apply-bar="true"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2"
              >
                <p className="min-w-0 text-xs text-foreground" role="status">
                  <span className="font-medium">Unapplied changes</span>
                  {changedProviderNames.length > 0 ? ` to ${changedProviderNames.join(", ")}` : ""}.
                  Nothing changes until you apply.
                  {applyError ? (
                    <span className="mt-0.5 block text-destructive">{applyError}</span>
                  ) : null}
                </p>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busyKey !== null}
                    onClick={discardDraft}
                  >
                    Discard
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={busyKey !== null}
                    onClick={() => void applyDraft()}
                    data-settings-shared-backend-apply="true"
                  >
                    {busyKey === "apply" ? "Applying…" : "Apply"}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>

          {poolAction ? (
            <SharedBackendPoolActionDialog
              open
              onOpenChange={(open) => {
                if (!open) setPoolAction(null);
              }}
              title={
                poolAction.kind === "rotate"
                  ? `Rotate the ${resolveProviderDisplayName(poolAction.provider)} pool?`
                  : `Drain and stop the ${resolveProviderDisplayName(poolAction.provider)} pool?`
              }
              confirmLabel={poolAction.kind === "rotate" ? "Rotate" : "Drain & Stop"}
              destructive={poolAction.kind === "stop"}
              environmentId={environmentId}
              affected={affectedFor(
                poolAction.provider.instanceId,
                resolveSharedBackendModelSelection(
                  settings,
                  providers,
                  poolAction.provider.instanceId,
                ),
              )}
              change={{ kind: poolAction.kind }}
              onConfirm={() => void runPoolAction(poolAction)}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}

function SharedBackendProviderCard(props: {
  readonly provider: ServerProvider;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly environmentId: EnvironmentId | null;
  readonly summary: InstanceSharedBackendSummary;
  /** Saved settings with the draft overlaid; the controls show staged values. */
  readonly stagedSettings: ServerSettings;
  readonly globalConcurrency: SharedBackendConcurrency;
  readonly busy: boolean;
  readonly change: SharedBackendInstanceDraftChange | null;
  readonly affected: SharedBackendAffectedChats | null;
  readonly onStage: (change: SharedBackendInstanceDraft) => void;
  readonly onDiscard: () => void;
  readonly onPoolAction: (kind: PoolAction["kind"]) => void;
}) {
  const { provider, summary, change } = props;
  const supported = isProviderSharedBackendSupported(provider);
  const displayName = resolveProviderDisplayName(provider);
  const resolvedSelection = supported
    ? resolveSharedBackendModelSelection(props.stagedSettings, props.providers, provider.instanceId)
    : null;
  const instanceOverride =
    props.stagedSettings.sharedBackend.instances[provider.instanceId]?.maxActiveThreads ?? null;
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
  const changedControlClass = "ring-1 ring-primary/50";

  return (
    <div
      data-settings-shared-backend-provider={provider.instanceId}
      data-shared-backend-supported={supported ? "true" : "false"}
      data-shared-backend-unapplied={change !== null ? "true" : undefined}
      className={cn(
        "flex flex-col gap-2.5 rounded-xl border bg-card/80 px-3.5 py-3",
        change !== null ? "border-primary/40" : "border-border/70",
      )}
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
              <span className="truncate font-medium text-foreground text-sm">{displayName}</span>
              <Badge
                variant="outline"
                className={cn(
                  "h-4 px-1.5 py-0 text-[10px] font-medium leading-none",
                  supported
                    ? summary.poolState === "error"
                      ? "border-destructive/40 bg-destructive/10 text-destructive"
                      : summary.activeThreadCount > 0 || summary.queuedThreadCount > 0
                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "border-primary/30 bg-primary/10 text-primary"
                    : "border-border/70 bg-muted/60 text-muted-foreground",
                )}
              >
                {supported ? summary.badgeText : "Dedicated sessions only"}
              </Badge>
              {change !== null ? (
                <Badge
                  variant="outline"
                  className="h-4 border-amber-500/40 bg-amber-500/10 px-1.5 py-0 text-[10px] font-medium leading-none text-amber-800 dark:text-amber-200"
                >
                  Unapplied
                </Badge>
              ) : null}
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
                  {summary.queuedThreadCount > 0 ? ` · ${summary.queuedThreadCount} queued` : ""}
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
                props.busy || props.environmentId === null || summary.poolState === "rotating"
              }
              onClick={() => props.onPoolAction("rotate")}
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
                props.busy ||
                props.environmentId === null ||
                (summary.poolCount === 0 &&
                  summary.activeThreadCount === 0 &&
                  summary.queuedThreadCount === 0)
              }
              onClick={() => props.onPoolAction("stop")}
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
              disabled={provider.models.length === 0 || props.busy}
              onValueChange={(nextModelSlug) => {
                if (!nextModelSlug) return;
                const modelMeta = provider.models.find((entry) => entry.slug === nextModelSlug);
                props.onStage({
                  modelSelection: selectModelWithHighEffort(
                    resolvedSelection,
                    { instanceId: provider.instanceId, model: nextModelSlug },
                    modelMeta?.capabilities,
                  ),
                });
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={`Shared model for ${displayName}`}
                className={cn("w-full text-xs", change?.modelChanged && changedControlClass)}
              >
                <SelectValue>
                  {provider.models.find((entry) => entry.slug === resolvedSelection?.model)?.name ??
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
              triggerClassName={cn(
                "min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground",
                change?.modelChanged && changedControlClass,
              )}
              onModelOptionsChange={(nextOptions) =>
                props.onStage({
                  modelSelection: createModelSelection(
                    provider.instanceId,
                    resolvedSelection.model,
                    nextOptions,
                  ),
                })
              }
            />
          ) : null}

          <div className="w-40 shrink-0">
            <Select
              value={instanceOverride !== null ? String(instanceOverride) : "default"}
              disabled={props.busy}
              onValueChange={(value) => {
                if (!value || value === "default") {
                  props.onStage({ maxActiveThreads: null });
                  return;
                }
                const parsed = Number(value);
                if (Number.isInteger(parsed)) {
                  props.onStage({ maxActiveThreads: parsed as SharedBackendConcurrency });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={`Concurrency override for ${displayName}`}
                className={cn("w-full text-xs", change?.slotsChanged && changedControlClass)}
              >
                <SelectValue>
                  {instanceOverride !== null
                    ? `Limit: ${instanceOverride} slots`
                    : `Default (${props.globalConcurrency} slots)`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="default" hideIndicator>
                  Default ({props.globalConcurrency} slots)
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

      {change !== null && props.affected !== null ? (
        <div
          className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 px-3 py-2"
          data-settings-shared-backend-preview={provider.instanceId}
        >
          <SharedBackendAffectedChatsPreview
            environmentId={props.environmentId}
            affected={props.affected}
            change={describeDraftChange(provider, change)}
            dialogTitle={`Chats on the ${displayName} pool`}
          />
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="self-end px-1.5"
            disabled={props.busy}
            onClick={props.onDiscard}
          >
            Discard {displayName} changes
          </Button>
        </div>
      ) : null}
    </div>
  );
}
