import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import { LoaderIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Result from "effect/Result";
import { useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";
import {
  deriveProviderUsageReports,
  deriveProviderUsageSummaries,
} from "../../chat/ProviderUsageBar";
import {
  usePrimaryServerSettingsHydrated,
  applyClientSettingsPatch,
  getClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "../../../hooks/useSettings";
import { resolveAppModelSelectionState } from "../../../modelSelection";
import { primaryServerProvidersAtom, serverEnvironment } from "../../../state/server";
import { usePrimaryEnvironment } from "../../../state/environments";
import { getRelativeTimeState } from "../../../timestampFormat";
import { Button } from "../../ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../../ui/number-field";
import { Switch } from "../../ui/switch";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { AddProviderInstanceDialog } from "../AddProviderInstanceDialog";
import {
  canOneClickUpdateProviderCandidate,
  collectProviderUpdateCandidates,
  hasOneClickUpdateProviderCandidate,
  isProviderInstallActive,
  isProviderUninstallActive,
  isProviderUpdateActive,
} from "../../ProviderUpdateLaunchNotification.logic";
import { CodexResetFeedStatus } from "../CodexResetFeedStatus";
import { ProviderInstanceCard } from "../ProviderInstanceCard";
import { SettingsClaudeAccountsProvider } from "../ProviderSettingsSignIn";
import { useProviderMaintenanceRequests } from "../useProviderMaintenanceRequests";
import { ProviderApiKeyAccountsSettings } from "../ProviderApiKeyAccounts";
import {
  IDLE_PROVIDER_USAGE_REFRESH_STATE,
  ProviderSettingsUsage,
  ProviderUsageBadge,
  shouldShowProviderSettingsUsage,
  type ProviderUsageRefreshState,
} from "../ProviderSettingsUsage";
import {
  createProviderUsageRefreshCoordinator,
  isProviderUsageRefreshEligible,
  ProviderUsageRefreshBackoffError,
} from "../providerUsageRefresh";
import { DRIVER_OPTIONS, getDriverOption } from "../providerDriverMeta";
import {
  buildProviderInstanceUpdatePatch,
  resolveDefaultProviderInstance,
} from "../SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useRelativeTimeTick,
} from "../settingsLayout";
import { ThreadProviderAssignments } from "../ThreadProviderAssignments";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useUiStateStore } from "../../../uiStateStore";
import { useProviderUsageStore } from "../../../providerUsageStore";
import {
  backgroundActivityOverrideSettings,
  durationToSeconds,
  normalizeIntervalSeconds,
  PolicyTooltip,
  PROVIDER_HEALTH_INTERVAL_STEP_SECONDS,
} from "./backgroundActivitySettings";
import { GeneralSettingsSections } from "./GeneralSettingsPanel";
import { GlobalStandingRulesSection } from "./GlobalStandingRulesSection";

function withoutProviderInstanceKey<V>(
  record: Readonly<Record<ProviderInstanceId, V>> | undefined,
  key: ProviderInstanceId,
): Record<ProviderInstanceId, V> {
  const next = { ...record } as Record<ProviderInstanceId, V>;
  delete next[key];
  return next;
}

function withoutProviderInstanceFavorites(
  favorites: ReadonlyArray<{ readonly provider: ProviderInstanceId; readonly model: string }>,
  instanceId: ProviderInstanceId,
) {
  return favorites.filter((favorite) => favorite.provider !== instanceId);
}

const PROVIDER_SETTINGS = DRIVER_OPTIONS.map((definition) => ({
  provider: definition.value,
}));

function ProviderLastChecked({ lastCheckedAt }: { lastCheckedAt: string | null }) {
  useRelativeTimeTick();
  const lastCheckedRelative = getRelativeTimeState(lastCheckedAt);

  if (lastCheckedRelative.status === "missing") {
    return null;
  }

  if (lastCheckedRelative.status === "invalid") {
    return <span className="text-caption text-muted-foreground">Checked unavailable</span>;
  }

  return (
    <span className="text-caption text-muted-foreground">
      {lastCheckedRelative.suffix ? (
        <>
          Checked <span className="font-mono tabular-nums">{lastCheckedRelative.value}</span>{" "}
          {lastCheckedRelative.suffix}
        </>
      ) : (
        <>Checked {lastCheckedRelative.value}</>
      )}
    </span>
  );
}

export function ProviderSettingsPanel() {
  const settings = usePrimarySettings();
  const serverSettingsHydrated = usePrimaryServerSettingsHydrated();
  const updateSettings = useUpdatePrimarySettings();
  const showProviderUsageBar = useUiStateStore((state) => state.showProviderUsageBar);
  const setShowProviderUsageBar = useUiStateStore((state) => state.setShowProviderUsageBar);
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const primaryEnvironment = usePrimaryEnvironment();
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const consumeProviderUsageReset = useAtomCommand(serverEnvironment.consumeProviderUsageReset, {
    reportFailure: false,
  });
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [isAddInstanceDialogOpen, setIsAddInstanceDialogOpen] = useState(false);
  const { pendingDrivers: updatingProviderDrivers, run: runMaintenanceRequest } =
    useProviderMaintenanceRequests();
  const [openInstanceDetails, setOpenInstanceDetails] = useState<Record<string, boolean>>({});
  const [providerUsageRefreshStates, setProviderUsageRefreshStates] = useState<
    Readonly<Record<string, ProviderUsageRefreshState>>
  >({});
  const refreshingRef = useRef(false);
  const persistedProviderUsage = useProviderUsageStore((state) => state.byAccountKey);
  const recordProviderUsage = useProviderUsageStore((state) => state.record);
  const providerUsageRefreshRpcRef = useRef<(instanceId: ProviderInstanceId) => Promise<void>>(
    async () => undefined,
  );
  const providerUsageRefreshCoordinatorRef = useRef(
    createProviderUsageRefreshCoordinator({
      refresh: (instanceId) => providerUsageRefreshRpcRef.current(instanceId),
    }),
  );
  const previouslyRefreshableProviderIdsRef = useRef<ReadonlySet<ProviderInstanceId> | null>(null);

  useIsomorphicLayoutEffect(() => {
    providerUsageRefreshRpcRef.current = async (instanceId) => {
      if (!primaryEnvironment) {
        throw new Error("The provider environment is not connected.");
      }
      const result = await refreshServerProviders({
        environmentId: primaryEnvironment.environmentId,
        input: { instanceId },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) {
          throw new Error("Provider usage refresh was interrupted.");
        }
        throw squashAtomCommandFailure(result);
      }
      for (const report of Object.values(
        deriveProviderUsageReports(result.value.providers, [], primaryEnvironment.environmentId),
      )) {
        recordProviderUsage(report);
      }
    };
  });

  const requestProviderUsageRefresh = useCallback(
    (
      provider: (typeof serverProviders)[number],
      options?: { readonly ignoreFailureBackoff?: boolean },
    ) => {
      const request = providerUsageRefreshCoordinatorRef.current.request(provider, options);
      if (request === null) return;
      const instanceKey = String(provider.instanceId);
      setProviderUsageRefreshStates((previous) => ({
        ...previous,
        [instanceKey]: { status: "loading", error: null },
      }));
      void request.then(
        () =>
          setProviderUsageRefreshStates((previous) => ({
            ...previous,
            [instanceKey]: IDLE_PROVIDER_USAGE_REFRESH_STATE,
          })),
        (error: unknown) =>
          setProviderUsageRefreshStates((previous) => ({
            ...previous,
            [instanceKey]: {
              status: "error",
              error:
                error instanceof ProviderUsageRefreshBackoffError
                  ? "Refresh paused briefly after the previous provider request failed."
                  : error instanceof Error
                    ? error.message
                    : "Provider usage could not be refreshed.",
            },
          })),
      );
    },
    [],
  );

  const redeemProviderUsageReset = useCallback(
    async (provider: ServerProvider, creditId: string | undefined, idempotencyKey: string) => {
      if (!primaryEnvironment) {
        throw new Error("The provider environment is not connected.");
      }
      const result = await consumeProviderUsageReset({
        environmentId: primaryEnvironment.environmentId,
        input: {
          instanceId: provider.instanceId,
          idempotencyKey,
          ...(creditId ? { creditId } : {}),
        },
      });
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
      for (const report of Object.values(
        deriveProviderUsageReports(result.value.providers, [], primaryEnvironment.environmentId),
      )) {
        recordProviderUsage(report);
      }
      return result.value.outcome;
    },
    [consumeProviderUsageReset, primaryEnvironment, recordProviderUsage],
  );

  const providerUsageReports = useMemo(
    () =>
      primaryEnvironment
        ? deriveProviderUsageReports(serverProviders, [], primaryEnvironment.environmentId)
        : {},
    [primaryEnvironment, serverProviders],
  );
  useEffect(() => {
    for (const report of Object.values(providerUsageReports)) {
      recordProviderUsage(report);
    }
  }, [providerUsageReports, recordProviderUsage]);
  const providerUsageSummaries = deriveProviderUsageSummaries(
    serverProviders,
    [],
    persistedProviderUsage,
    Date.now(),
    primaryEnvironment?.environmentId,
  );
  const providerUsageSummaryByInstanceId = new Map(
    providerUsageSummaries.map((summary) => [summary.provider.instanceId, summary]),
  );

  useEffect(() => {
    const refreshableProviders = serverProviders.filter((provider) =>
      isProviderUsageRefreshEligible(provider),
    );
    const nextIds = new Set(refreshableProviders.map((provider) => provider.instanceId));
    const previousIds = previouslyRefreshableProviderIdsRef.current;

    for (const provider of refreshableProviders) {
      if (previousIds === null || !previousIds.has(provider.instanceId)) {
        requestProviderUsageRefresh(provider, {
          // Enabling a provider is an explicit user transition and should not
          // inherit a failure delay from its previously disabled state.
          ignoreFailureBackoff: previousIds !== null,
        });
      }
    }
    previouslyRefreshableProviderIdsRef.current = nextIds;
  }, [requestProviderUsageRefresh, serverProviders]);

  const providerUpdateCandidates = useMemo(
    () => collectProviderUpdateCandidates(serverProviders),
    [serverProviders],
  );
  const providerUpdateCandidateByInstanceId = useMemo(
    () => new Map(providerUpdateCandidates.map((candidate) => [candidate.instanceId, candidate])),
    [providerUpdateCandidates],
  );
  const visibleProviderSettings = PROVIDER_SETTINGS.filter(
    (providerSettings) =>
      providerSettings.provider !== "cursor" ||
      serverProviders.some(
        (provider) =>
          provider.instanceId === defaultInstanceIdForDriver(ProviderDriverKind.make("cursor")),
      ),
  );
  const textGenerationModelSelection = resolveAppModelSelectionState(settings, serverProviders);
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const providerHealthPreset = getBackgroundActivityPresetSettings(
    resolvedBackgroundActivity.profile,
  ).providerHealthRefreshInterval;
  const providerHealthRefreshIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.providerHealthRefreshInterval,
  );
  const defaultProviderHealthRefreshIntervalSeconds = durationToSeconds(providerHealthPreset);
  const lastCheckedAt =
    serverProviders.length > 0
      ? serverProviders.reduce(
          (latest, provider) => (provider.checkedAt > latest ? provider.checkedAt : latest),
          serverProviders[0]!.checkedAt,
        )
      : null;

  const refreshProviders = useCallback(() => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshingProviders(true);
    if (!primaryEnvironment) {
      refreshingRef.current = false;
      setIsRefreshingProviders(false);
      return;
    }
    void (async () => {
      const result = await refreshServerProviders({
        environmentId: primaryEnvironment.environmentId,
        input: {},
      });
      refreshingRef.current = false;
      setIsRefreshingProviders(false);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        console.warn("Failed to refresh providers", {
          operation: "refresh-providers",
          environmentId: primaryEnvironment.environmentId,
          ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
        });
      }
    })();
  }, [primaryEnvironment, refreshServerProviders]);

  const runProviderUpdate = useCallback(
    async (
      // Only the identity is used, and install targets a provider that is not
      // an update candidate by construction (it has no version to compare).
      candidate: Pick<ServerProvider, "driver" | "instanceId">,
      action: "update" | "install" | "uninstall" = "update",
    ) => {
      if (!primaryEnvironment) return;
      await runMaintenanceRequest(candidate.driver, async () => {
        const result = await updateProvider({
          environmentId: primaryEnvironment.environmentId,
          input: {
            provider: candidate.driver,
            instanceId: candidate.instanceId,
            action,
          },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: `Could not ${action} ${PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver}`,
              description:
                error instanceof Error
                  ? error.message
                  : `The provider ${action} command could not be started.`,
            }),
          );
        }
      });
    },
    [primaryEnvironment, runMaintenanceRequest, updateProvider],
  );

  interface InstanceRow {
    readonly instanceId: ProviderInstanceId;
    readonly instance: ProviderInstanceConfig;
    readonly driver: ProviderDriverKind;
    readonly isDefault: boolean;
    readonly isDirty?: boolean;
  }

  const instancesByDriver = new Map<
    ProviderDriverKind,
    Array<[ProviderInstanceId, ProviderInstanceConfig]>
  >();
  for (const [rawId, instance] of Object.entries(settings.providerInstances ?? {})) {
    const driver = instance.driver;
    const list = instancesByDriver.get(driver) ?? [];
    list.push([rawId as ProviderInstanceId, instance]);
    instancesByDriver.set(driver, list);
  }

  const defaultSlotIdsBySource = new Set<string>(
    visibleProviderSettings.map((providerSettings) =>
      String(defaultInstanceIdForDriver(providerSettings.provider)),
    ),
  );

  const rows: InstanceRow[] = [];
  const visibleDriverKinds = new Set<ProviderDriverKind>(
    visibleProviderSettings.map((providerSettings) => providerSettings.provider),
  );

  for (const providerSettings of visibleProviderSettings) {
    type LegacyProviderSettings = (typeof settings.providers)[keyof typeof settings.providers];
    const legacyProviders = settings.providers as Record<
      string,
      LegacyProviderSettings | undefined
    >;
    const defaultLegacyProviders = DEFAULT_UNIFIED_SETTINGS.providers as Record<
      string,
      LegacyProviderSettings | undefined
    >;
    const driver = providerSettings.provider;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    const explicitInstance = settings.providerInstances?.[defaultInstanceId];
    const { instance: effectiveInstance, isDirty } = resolveDefaultProviderInstance({
      driver,
      explicitInstance,
      legacyConfig: legacyProviders[providerSettings.provider],
      defaultLegacyConfig: defaultLegacyProviders[providerSettings.provider],
    });
    rows.push({
      instanceId: defaultInstanceId,
      instance: effectiveInstance,
      driver,
      isDefault: true,
      isDirty,
    });
    for (const [id, instance] of instancesByDriver.get(providerSettings.provider) ?? []) {
      if (id === defaultInstanceId) continue;
      rows.push({ instanceId: id, instance, driver: instance.driver, isDefault: false });
    }
  }
  for (const [driver, list] of instancesByDriver) {
    if (visibleDriverKinds.has(driver)) continue;
    for (const [id, instance] of list) {
      rows.push({
        instanceId: id,
        instance,
        driver: instance.driver,
        isDefault: defaultSlotIdsBySource.has(String(id)),
      });
    }
  }

  const driverInstalledSet = new Set<ProviderDriverKind>(
    serverProviders.filter((provider) => provider.installed).map((provider) => provider.driver),
  );
  const instanceCountByDriver = new Map<ProviderDriverKind, number>();
  for (const row of rows) {
    instanceCountByDriver.set(row.driver, (instanceCountByDriver.get(row.driver) ?? 0) + 1);
  }

  const updateProviderInstance = (
    row: InstanceRow,
    next: ProviderInstanceConfig,
    options?: {
      readonly textGenerationModelSelection?: Parameters<
        typeof buildProviderInstanceUpdatePatch
      >[0]["textGenerationModelSelection"];
    },
  ) => {
    updateSettings(
      buildProviderInstanceUpdatePatch({
        instanceId: row.instanceId,
        instance: next,
        driver: row.driver,
        isDefault: row.isDefault,
        textGenerationModelSelection: options?.textGenerationModelSelection,
      }),
    );
  };

  const clearLocalProviderPreferences = (id: ProviderInstanceId) => {
    const current = getClientSettings();
    applyClientSettingsPatch({
      providerModelPreferences: withoutProviderInstanceKey(current.providerModelPreferences, id),
      favorites: withoutProviderInstanceFavorites(current.favorites ?? [], id),
    });
  };

  const deleteProviderInstance = async (id: ProviderInstanceId) => {
    if (await updateSettings({ providerInstanceChanges: { [id]: null } })) {
      clearLocalProviderPreferences(id);
    }
  };

  const updateProviderModelPreferences = (
    instanceId: ProviderInstanceId,
    next: {
      readonly hiddenModels: ReadonlyArray<string>;
      readonly modelOrder: ReadonlyArray<string>;
    },
  ) => {
    const hiddenModels = [...new Set(next.hiddenModels.filter((slug) => slug.trim().length > 0))];
    const modelOrder = [...new Set(next.modelOrder.filter((slug) => slug.trim().length > 0))];
    const rest = withoutProviderInstanceKey(settings.providerModelPreferences, instanceId);
    updateSettings({
      providerModelPreferences:
        hiddenModels.length === 0 && modelOrder.length === 0
          ? rest
          : {
              ...rest,
              [instanceId]: {
                hiddenModels,
                modelOrder,
              },
            },
    });
  };

  const updateProviderFavoriteModels = (
    instanceId: ProviderInstanceId,
    nextFavoriteModels: ReadonlyArray<string>,
  ) => {
    const favoriteModels = [
      ...new Set(
        Arr.filterMap(nextFavoriteModels, (slug) => {
          const trimmedSlug = slug.trim();
          return trimmedSlug.length > 0 ? Result.succeed(trimmedSlug) : Result.failVoid;
        }),
      ),
    ];
    updateSettings({
      favorites: [
        ...withoutProviderInstanceFavorites(settings.favorites ?? [], instanceId),
        ...favoriteModels.map((model) => ({ provider: instanceId, model })),
      ],
    });
  };

  const resetDefaultInstance = async (driverKind: ProviderDriverKind) => {
    type LegacyProviderSettings = (typeof settings.providers)[keyof typeof settings.providers];
    const defaultLegacyProviders = DEFAULT_UNIFIED_SETTINGS.providers as Record<
      string,
      LegacyProviderSettings | undefined
    >;
    const defaultInstanceId = defaultInstanceIdForDriver(driverKind);
    const defaultLegacyProvider = defaultLegacyProviders[driverKind];
    const saved = await updateSettings({
      ...(defaultLegacyProvider !== undefined
        ? {
            providers: {
              [driverKind]: defaultLegacyProvider,
            } as typeof settings.providers,
          }
        : {}),
      providerInstanceChanges: { [defaultInstanceId]: null },
    });
    if (saved) clearLocalProviderPreferences(defaultInstanceId);
  };

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="setting-providers"
        title="Configured providers"
        headerAction={
          <div className="flex items-center gap-3 md:gap-2">
            <ProviderLastChecked lastCheckedAt={lastCheckedAt} />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="size-6 rounded-sm p-0 text-muted-foreground hover:text-foreground pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11"
                    // Without an environment the refresh has nothing to ask;
                    // it used to look live and silently do nothing.
                    disabled={isRefreshingProviders || !primaryEnvironment}
                    onClick={() => void refreshProviders()}
                    aria-label="Refresh provider status"
                  >
                    {isRefreshingProviders ? (
                      <LoaderIcon className="size-3.5 animate-spin" />
                    ) : (
                      <RefreshCwIcon className="size-3.5" />
                    )}
                  </Button>
                }
              />
              <TooltipPopup side="top">
                {primaryEnvironment
                  ? "Refresh provider status"
                  : "Connect an environment to refresh provider status"}
              </TooltipPopup>
            </Tooltip>
            {/*
             * Adding an instance is the section's one creative action, so it
             * gets a labelled button. As a 20px ghost glyph it was
             * indistinguishable from the refresh icon beside it, and nothing
             * on the page said a provider can be configured more than once.
             */}
            <Button
              size="sm"
              variant="outline"
              className="h-7 gap-1.5 px-2.5 pointer-coarse:after:min-h-11"
              onClick={() => setIsAddInstanceDialogOpen(true)}
              aria-label="Add provider instance"
            >
              <PlusIcon className="size-3.5" />
              Add provider
            </Button>
          </div>
        }
      >
        <p className="mb-3 max-w-2xl px-1 text-body leading-relaxed text-muted-foreground">
          Connect an AI account to start coding. Install a provider if needed, then sign in with
          your existing account. Solla Code does not require a separate account.
        </p>
        <div
          className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border bg-card"
          aria-busy={primaryEnvironment !== null && !serverSettingsHydrated}
        >
          {(() => {
            const listContent =
              primaryEnvironment !== null && !serverSettingsHydrated
                ? rows.map((row) => (
                    <div
                      key={row.instanceId}
                      className="flex min-h-[72px] items-center justify-between gap-4 px-3 py-3 sm:px-4"
                    >
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="h-3.5 w-28 rounded bg-muted/60" />
                        <div className="h-3 w-48 max-w-full rounded bg-muted/40" />
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <div className="h-7 w-20 rounded-md bg-muted/40" />
                        <div className="h-5 w-9 rounded-full bg-muted/50" />
                      </div>
                    </div>
                  ))
                : rows.map((row) => {
                    const driverOption = getDriverOption(row.driver);
                    const liveProvider = serverProviders.find(
                      (candidate) => candidate.instanceId === row.instanceId,
                    );
                    const updateCandidate = liveProvider
                      ? providerUpdateCandidateByInstanceId.get(liveProvider.instanceId)
                      : undefined;
                    const isDriverUpdateRunning =
                      updateCandidate !== undefined &&
                      (updatingProviderDrivers.has(updateCandidate.driver) ||
                        serverProviders.some(
                          (provider) =>
                            provider.driver === updateCandidate.driver &&
                            isProviderUpdateActive(provider),
                        ));
                    const showInlineUpdateButton =
                      updateCandidate !== undefined &&
                      hasOneClickUpdateProviderCandidate(updateCandidate, serverProviders);
                    const canRunInlineUpdate =
                      updateCandidate !== undefined &&
                      canOneClickUpdateProviderCandidate(updateCandidate, serverProviders) &&
                      !updatingProviderDrivers.has(updateCandidate.driver);
                    const modelPreferences = settings.providerModelPreferences?.[
                      row.instanceId
                    ] ?? {
                      hiddenModels: [],
                      modelOrder: [],
                    };
                    const favoriteModels = Arr.filterMap(settings.favorites ?? [], (favorite) =>
                      favorite.provider === row.instanceId
                        ? Result.succeed(favorite.model)
                        : Result.failVoid,
                    );
                    const resetLabel = driverOption?.label ?? String(row.driver);
                    const headerAction =
                      row.isDefault && row.isDirty ? (
                        <SettingResetButton
                          label={`${resetLabel} provider settings`}
                          onClick={() => resetDefaultInstance(row.driver)}
                        />
                      ) : null;
                    const providerUsageSummary = providerUsageSummaryByInstanceId.get(
                      row.instanceId,
                    );
                    const providerUsageRefreshState =
                      providerUsageRefreshStates[String(row.instanceId)] ??
                      IDLE_PROVIDER_USAGE_REFRESH_STATE;
                    const providerDisplayName =
                      row.instance.displayName?.trim() ||
                      driverOption?.label ||
                      liveProvider?.displayName?.trim() ||
                      String(row.driver);
                    return (
                      <ProviderInstanceCard
                        key={row.instanceId}
                        instanceId={row.instanceId}
                        instance={row.instance}
                        apiKeyAccounts={
                          row.driver === "deepcode" && primaryEnvironment ? (
                            <ProviderApiKeyAccountsSettings
                              environmentId={primaryEnvironment.environmentId}
                              instanceId={row.instanceId}
                            />
                          ) : undefined
                        }
                        resetFeedStatus={
                          row.driver === "codex" ? (
                            <CodexResetFeedStatus
                              providerEnabled={row.instance.enabled ?? true}
                              config={row.instance.config}
                              environmentId={primaryEnvironment?.environmentId ?? null}
                            />
                          ) : undefined
                        }
                        driverOption={driverOption}
                        liveProvider={liveProvider}
                        isExpanded={openInstanceDetails[row.instanceId] ?? false}
                        onExpandedChange={(open) =>
                          setOpenInstanceDetails((existing) => ({
                            ...existing,
                            [row.instanceId]: open,
                          }))
                        }
                        onSelectClaudeAccount={(instanceId) =>
                          setOpenInstanceDetails((existing) => ({
                            ...existing,
                            [row.instanceId]: false,
                            [instanceId]: true,
                          }))
                        }
                        onUpdate={(next) => {
                          const wasEnabled = row.instance.enabled ?? true;
                          const isDisabling = next.enabled === false && wasEnabled;
                          const shouldClearTextGen =
                            isDisabling && textGenInstanceId === row.instanceId;
                          if (shouldClearTextGen) {
                            updateProviderInstance(row, next, {
                              textGenerationModelSelection:
                                DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
                            });
                          } else {
                            updateProviderInstance(row, next);
                          }
                        }}
                        onDelete={
                          row.isDefault ? undefined : () => deleteProviderInstance(row.instanceId)
                        }
                        headerAction={headerAction}
                        hiddenModels={modelPreferences.hiddenModels}
                        favoriteModels={favoriteModels}
                        modelOrder={modelPreferences.modelOrder}
                        onHiddenModelsChange={(hiddenModels) =>
                          updateProviderModelPreferences(row.instanceId, {
                            ...modelPreferences,
                            hiddenModels,
                          })
                        }
                        onFavoriteModelsChange={(favoriteModels) =>
                          updateProviderFavoriteModels(row.instanceId, favoriteModels)
                        }
                        onModelOrderChange={(modelOrder) =>
                          updateProviderModelPreferences(row.instanceId, {
                            ...modelPreferences,
                            modelOrder,
                          })
                        }
                        onRunUpdate={
                          showInlineUpdateButton && updateCandidate
                            ? () => {
                                if (!canRunInlineUpdate) {
                                  return;
                                }
                                void runProviderUpdate(updateCandidate);
                              }
                            : undefined
                        }
                        isUpdating={showInlineUpdateButton ? isDriverUpdateRunning : undefined}
                        onRunInstall={
                          liveProvider &&
                          !liveProvider.installed &&
                          !driverInstalledSet.has(row.driver)
                            ? () => {
                                if (updatingProviderDrivers.has(row.driver)) return;
                                void runProviderUpdate(
                                  { driver: row.driver, instanceId: row.instanceId },
                                  "install",
                                );
                              }
                            : undefined
                        }
                        isInstalling={
                          updatingProviderDrivers.has(row.driver) ||
                          isProviderInstallActive(liveProvider)
                        }
                        onRunUninstall={
                          liveProvider?.installed
                            ? () => {
                                if (updatingProviderDrivers.has(row.driver)) return;
                                void runProviderUpdate(
                                  { driver: row.driver, instanceId: row.instanceId },
                                  "uninstall",
                                );
                              }
                            : undefined
                        }
                        isUninstalling={
                          updatingProviderDrivers.has(row.driver) ||
                          isProviderUninstallActive(liveProvider)
                        }
                        hostLabel={primaryEnvironment?.label ?? null}
                        driverInstalled={driverInstalledSet.has(row.driver)}
                        sharedAccountCount={instanceCountByDriver.get(row.driver) ?? 1}
                        usageBadge={<ProviderUsageBadge summary={providerUsageSummary} />}
                        usage={
                          row.instance.enabled !== false &&
                          shouldShowProviderSettingsUsage(row.driver, providerUsageSummary) ? (
                            <>
                              <ProviderSettingsUsage
                                displayName={providerDisplayName}
                                driverKind={row.driver}
                                provider={liveProvider}
                                summary={providerUsageSummary}
                                refreshState={providerUsageRefreshState}
                                onRefresh={
                                  liveProvider
                                    ? () => requestProviderUsageRefresh(liveProvider)
                                    : undefined
                                }
                                {...(liveProvider
                                  ? {
                                      onUseReset: (
                                        creditId: string | undefined,
                                        idempotencyKey: string,
                                      ) =>
                                        redeemProviderUsageReset(
                                          liveProvider,
                                          creditId,
                                          idempotencyKey,
                                        ),
                                    }
                                  : {})}
                              />
                            </>
                          ) : undefined
                        }
                      />
                    );
                  });
            if (!primaryEnvironment) return listContent;
            return (
              <SettingsClaudeAccountsProvider
                environmentId={primaryEnvironment.environmentId}
                environmentLabel={primaryEnvironment.label}
                onSelectAccount={(fromId, toId) =>
                  setOpenInstanceDetails((existing) => ({
                    ...existing,
                    ...(fromId ? { [fromId]: false } : {}),
                    [toId]: true,
                  }))
                }
              >
                {listContent}
              </SettingsClaudeAccountsProvider>
            );
          })()}
        </div>
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-1.5">
              Health check interval
              <PolicyTooltip>
                This interval is configured here, then the shared Background activity policy decides
                whether provider probes may run when the timer fires. Custom intervals appear as
                Advanced in General settings.
              </PolicyTooltip>
            </span>
          }
          description="Refresh provider availability, versions, auth state, and model metadata in the background. Set this to 0 seconds to rely on manual refreshes."
          resetAction={
            providerHealthRefreshIntervalSeconds !== defaultProviderHealthRefreshIntervalSeconds ? (
              <SettingResetButton
                label="provider health check interval"
                onClick={() =>
                  updateSettings(
                    backgroundActivityOverrideSettings(
                      settings.backgroundActivity,
                      resolvedBackgroundActivity,
                      {
                        providerHealthRefreshInterval: undefined,
                      },
                    ),
                  )
                }
              />
            ) : null
          }
          control={
            <div className="flex shrink-0 items-center gap-2">
              <NumberField
                value={providerHealthRefreshIntervalSeconds}
                min={0}
                step={PROVIDER_HEALTH_INTERVAL_STEP_SECONDS}
                size="sm"
                className="w-32"
                onValueChange={(value) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(
                      settings.backgroundActivity,
                      resolvedBackgroundActivity,
                      {
                        providerHealthRefreshInterval: Duration.seconds(
                          normalizeIntervalSeconds(value),
                        ),
                      },
                    ),
                  )
                }
              >
                <NumberFieldGroup>
                  <NumberFieldDecrement aria-label="Decrease provider health check interval" />
                  <NumberFieldInput aria-label="Provider health check interval in seconds" />
                  <NumberFieldIncrement aria-label="Increase provider health check interval" />
                </NumberFieldGroup>
              </NumberField>
              <span className="text-xs text-muted-foreground">seconds</span>
            </div>
          }
        />
      </SettingsSection>
      <SettingsSection title="Provider preferences">
        <SettingsRow
          title="Provider usage bar"
          description="Show provider-reported usage windows and quotas at the bottom of chat. Unsupported or not-yet-reported usage stays labeled as unavailable."
          control={
            <Switch
              checked={showProviderUsageBar}
              onCheckedChange={(checked) => setShowProviderUsageBar(Boolean(checked))}
              aria-label="Show provider usage bar"
            />
          }
        />

        <SettingsRow
          title="Provider update checks"
          description="Check installed provider CLIs for newer available versions."
          resetAction={
            settings.enableProviderUpdateChecks !==
            DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks ? (
              <SettingResetButton
                label="provider update checks"
                onClick={() =>
                  updateSettings({
                    enableProviderUpdateChecks: DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.enableProviderUpdateChecks}
              onCheckedChange={(checked) =>
                updateSettings({ enableProviderUpdateChecks: Boolean(checked) })
              }
              aria-label="Check provider versions"
            />
          }
        />
      </SettingsSection>

      {isAddInstanceDialogOpen ? (
        <AddProviderInstanceDialog open onOpenChange={setIsAddInstanceDialogOpen} />
      ) : null}
      <GlobalStandingRulesSection />
      <GeneralSettingsSections view="models" />
      <ThreadProviderAssignments />
    </SettingsPageContainer>
  );
}
