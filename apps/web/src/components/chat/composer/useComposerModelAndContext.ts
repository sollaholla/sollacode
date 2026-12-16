import type {
  EnvironmentId,
  ModelSelection,
  ProviderInteractionMode,
  ProviderOptionSelection,
  RuntimeMode,
  ScopedThreadRef,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatSharedBackendAffectedChatsMessage,
  formatSharedBackendModelLabel,
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  isSharedBackendPoolThread,
  resolveSharedBackendModelSelection,
  sharedBackendSettingsForThread,
  selectInstanceSharedBackendSummary,
  selectSharedBackendAffectedChats,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  DEFAULT_SHARED_BACKEND_CONTEXT_ROTATION_TOKENS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  type ProviderInstanceId,
  type SharedBackendConcurrency,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  compactsBeforeNextMessage,
  latestIdleCompactionReading,
} from "@t3tools/shared/idleCompaction";
import { createModelSelection, normalizeModelSlug } from "@t3tools/shared/model";
import { useCallback, useMemo } from "react";
import {
  type ComposerThreadDraftState,
  type DraftId,
  useEffectiveComposerModelState,
} from "../../../composerDraftStore";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { useProviderUsageLedgerRecorder } from "../../../hooks/useProviderUsageLedgerRecorder";
import { useUpdateEnvironmentSettings } from "../../../hooks/useSettings";
import {
  deriveLatestContextWindowSnapshot,
  formatProviderDisplayName,
} from "../../../lib/contextWindow";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  NO_PROVIDER_MODEL_SELECTION,
  resolveProviderDriverKindForInstanceSelection,
  resolveSelectableProviderInstanceEntry,
  sortProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../../providerInstances";
import { getProviderDisplayName, getProviderInteractionModeToggle } from "../../../providerModels";
import type { Thread } from "../../../types";
import { readThreadShells } from "../../../state/entities";
import { useSharedBackendCommands, useSharedBackendSnapshot } from "../../../state/sharedBackend";
import { confirmInApp } from "../../ui/appConfirm";
import { describeComposerSettingsUpdate } from "../../ChatView.logic";
import {
  providerSupportsConfigurableAutoCompaction,
  type SharedBackendContextMeterInfo,
} from "../ContextWindowMeter";
import { canOpenModelPickerForSelection } from "../ProviderModelPicker";
import type { SharedBackendModelPickerConfig } from "../SharedBackendModelPickerView";
import type { SharedBackendTraitsScope } from "../TraitsPicker";
import { useThreadModelPolicy } from "../ThreadModelPolicyDialog";
import {
  getComposerPromptInjectionState,
  getComposerProviderState,
} from "../composerProviderState";
import { revertComposerSettingsToThread } from "../composerSettingsRevert";
import { useThreadModelSwitchSync } from "../useThreadModelSwitchSync";

export interface UseComposerModelAndContextParams {
  composerDraftTarget: ScopedThreadRef | DraftId;
  composerDraft: ComposerThreadDraftState;
  prompt: string;
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  activeThread: Thread | undefined;
  isServerThread: boolean;
  lockedProvider: ProviderDriverKind | null;
  providerStatuses: ServerProvider[];
  activeProjectDefaultModelSelection: ModelSelection | null | undefined;
  activeThreadModelSelection: ModelSelection | null | undefined;
  activeThreadActivities: Thread["activities"] | undefined;
  settings: UnifiedSettings;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  hasPendingImageDrops: boolean;
  pendingUserInputsCount: number;
  currentEditorPromptTooLong: boolean;
  sendDisabledReason: string | null;
  setComposerDraftModelSelection: (
    threadRef: ScopedThreadRef | DraftId,
    modelSelection: ModelSelection | null | undefined,
    opts?: { replaceOptions?: boolean },
  ) => void;
  setComposerDraftRuntimeMode: (
    threadRef: ScopedThreadRef | DraftId,
    runtimeMode: RuntimeMode | null | undefined,
  ) => void;
  setComposerDraftInteractionMode: (
    threadRef: ScopedThreadRef | DraftId,
    interactionMode: ProviderInteractionMode | null | undefined,
  ) => void;
  scheduleComposerFocus: () => void;
  onOpenSharedBackendSettings?: (() => void) | undefined;
}

export interface UseComposerModelAndContextResult {
  modelPolicy: ReturnType<typeof useThreadModelPolicy>;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  lockedContinuationGroupKey: string | null;
  selectedInstanceId: ProviderInstanceId;
  selectedProviderEntry: ProviderInstanceEntry | undefined;
  noProviderAvailable: boolean;
  canOpenProviderModelPicker: boolean;
  selectedProvider: ProviderDriverKind;
  composerModelOptions: Partial<Record<string, ReadonlyArray<ProviderOptionSelection>>> | null;
  selectedModel: string;
  selectedProviderStatus: ServerProvider | null;
  selectedProviderModels: ReadonlyArray<ServerProvider["models"][number]>;
  composerProviderState: ReturnType<typeof getComposerProviderState>;
  selectedPromptEffort: string | null;
  selectedModelOptionsForDispatch: ReadonlyArray<ProviderOptionSelection> | undefined;
  composerProviderControls: {
    showInteractionModeToggle: boolean;
  };
  selectedModelSelection: ModelSelection;
  selectedModelBlockedReason: string | null;
  effectiveSendDisabledReason: string | null;
  isSendDisabled: boolean;
  settingsUpdateLabel: string | null;
  revertSettingsToThread: () => void;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  selectedModelForPickerWithCustomFallback: string;
  activeContextWindow: ReturnType<typeof deriveLatestContextWindowSnapshot>;
  activeThreadProviderDisplayName: string | null;
  idleCompactionTokens: number | null;
  idleCompactionKept: boolean;
  setIdleCompactionKept: (keep: boolean) => void;
  activeThreadSupportsConfigurableAutoCompaction: boolean;
  onAutoCompactionThresholdChange: (
    value: UnifiedSettings["autoCompactionThresholdPercentage"],
  ) => void;
  sharedBackendPickerConfig: SharedBackendModelPickerConfig | undefined;
  sharedBackendTraitsScope: SharedBackendTraitsScope | undefined;
  sharedBackendContext: SharedBackendContextMeterInfo | null;
  sharedBackendCompactLabel: string | null;
}

export function useComposerModelAndContext(
  params: UseComposerModelAndContextParams,
): UseComposerModelAndContextResult {
  const {
    composerDraftTarget,
    composerDraft,
    prompt,
    environmentId,
    activeThreadId,
    activeThread,
    isServerThread,
    lockedProvider,
    providerStatuses,
    activeProjectDefaultModelSelection,
    activeThreadModelSelection,
    activeThreadActivities,
    settings,
    runtimeMode,
    interactionMode,
    hasPendingImageDrops,
    pendingUserInputsCount,
    currentEditorPromptTooLong,
    sendDisabledReason,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    scheduleComposerFocus,
    onOpenSharedBackendSettings,
  } = params;

  const modelPolicy = useThreadModelPolicy(environmentId, isServerThread ? activeThreadId : null);
  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const environmentSharedBackendMode = isSharedBackendChatMode(settings);
  // The chat's kind and access mode decide whether its turns can pool (a draft
  // is a main chat). Side chats, agents, Vibe chats and chats outside the
  // provider's pooled access modes keep their own model.
  const poolThreadKind = useMemo(
    () => ({
      id: activeThread?.id ?? activeThreadId ?? "",
      projectId: activeThread?.projectId,
      isSideChat: activeThread?.isSideChat,
      runtimeMode,
    }),
    [
      activeThread?.id,
      activeThread?.projectId,
      activeThread?.isSideChat,
      activeThreadId,
      runtimeMode,
    ],
  );
  const sharedBackendSnapshot = useSharedBackendSnapshot(
    environmentId,
    environmentSharedBackendMode && isSharedBackendPoolThread(poolThreadKind),
  );
  const sharedBackendCommands = useSharedBackendCommands(environmentId);
  const onAutoCompactionThresholdChange = useCallback(
    (value: UnifiedSettings["autoCompactionThresholdPercentage"]) => {
      updateEnvironmentSettings({ autoCompactionThresholdPercentage: value });
    },
    [updateEnvironmentSettings],
  );

  // ------------------------------------------------------------------
  // Model state
  // ------------------------------------------------------------------
  // Instance-aware projection of the wire provider list. One entry per
  // configured instance (default built-in + any custom `providerInstances.*`),
  // sorted default-first per driver kind for a stable picker order.
  const providerInstanceEntries = useMemo<ReadonlyArray<ProviderInstanceEntry>>(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(deriveProviderInstanceEntries(providerStatuses), settings),
      ),
    [providerStatuses, settings],
  );
  const selectedProviderByThreadId = composerDraft.activeProvider ?? null;
  const threadProvider =
    activeThreadModelSelection?.instanceId ??
    activeThread?.session?.providerInstanceId ??
    activeProjectDefaultModelSelection?.instanceId ??
    null;
  const explicitSelectedInstanceId = selectedProviderByThreadId ?? threadProvider;

  const unlockedSelectedProvider =
    resolveProviderDriverKindForInstanceSelection(
      providerInstanceEntries,
      providerStatuses,
      explicitSelectedInstanceId,
    ) ??
    providerInstanceEntries[0]?.driverKind ??
    ProviderDriverKind.make("unconfigured");
  const requestedDriverKind: ProviderDriverKind = lockedProvider ?? unlockedSelectedProvider;
  const lockedContinuationGroupKey = useMemo((): string | null => {
    if (!lockedProvider || !activeThread) return null;
    const lockedInstanceId =
      activeThread.session?.providerInstanceId ?? activeThreadModelSelection?.instanceId;
    if (!lockedInstanceId) return null;
    return (
      providerInstanceEntries.find((entry) => entry.instanceId === lockedInstanceId)
        ?.continuationGroupKey ?? null
    );
  }, [
    activeThread,
    activeThreadModelSelection?.instanceId,
    lockedProvider,
    providerInstanceEntries,
  ]);

  // Resolve which configured instance the composer is currently targeting.
  // Priority:
  //   1. The composer draft's `activeProvider` — the user's unsaved pick
  //      from the model picker (must win, otherwise the UI appears to
  //      ignore picker selections).
  //   2. Thread's persisted instance id (server-side saved selection).
  //   3. Project default's instance id.
  //   4. First enabled entry matching the current driver kind.
  //   5. First enabled entry overall / default instance for the kind.
  //
  const selectedInstanceId = useMemo<ProviderInstanceId>(() => {
    const authoritativeInstanceId =
      activeThreadModelSelection?.instanceId ?? activeThread?.session?.providerInstanceId ?? null;
    const localOverride =
      composerDraft.activeProvider !== authoritativeInstanceId
        ? composerDraft.activeProvider
        : null;
    for (const candidate of [localOverride, authoritativeInstanceId]) {
      if (!candidate) continue;
      const match = providerInstanceEntries.find(
        (entry) => entry.instanceId === candidate && entry.enabled && entry.isAvailable,
      );
      if (match) {
        // When locked to a specific driver kind, ignore persisted instance
        // ids from a different kind or continuation group.
        if (lockedProvider && match.driverKind !== lockedProvider) continue;
        if (
          lockedContinuationGroupKey &&
          match.continuationGroupKey !== lockedContinuationGroupKey
        ) {
          continue;
        }
        return match.instanceId;
      }
    }
    // A server-backed thread's provider is host-authoritative. Preserve that
    // identity even when the host no longer exposes the provider so every
    // client shows the same unavailable state instead of silently selecting a
    // different local provider and presenting a bogus "Apply changes" action.
    // A local draft only carries a preference from its source thread. It has
    // no provider session to preserve and must remain selectable if that
    // preferred account was disabled or removed.
    if (isServerThread && authoritativeInstanceId) {
      return authoritativeInstanceId;
    }
    const projectDefaultEntry = providerInstanceEntries.find(
      (entry) =>
        entry.instanceId === activeProjectDefaultModelSelection?.instanceId &&
        entry.enabled &&
        entry.isAvailable,
    );
    if (projectDefaultEntry) {
      return projectDefaultEntry.instanceId;
    }
    const compatibleEntries = providerInstanceEntries.filter(
      (entry) =>
        (!lockedProvider || entry.driverKind === lockedProvider) &&
        (!lockedContinuationGroupKey || entry.continuationGroupKey === lockedContinuationGroupKey),
    );
    const requestedDriverEntries = compatibleEntries.filter(
      (entry) => entry.driverKind === requestedDriverKind,
    );
    return (
      resolveSelectableProviderInstanceEntry(requestedDriverEntries, undefined)?.instanceId ??
      resolveSelectableProviderInstanceEntry(compatibleEntries, undefined)?.instanceId ??
      NO_PROVIDER_MODEL_SELECTION.instanceId
    );
  }, [
    isServerThread,
    activeProjectDefaultModelSelection?.instanceId,
    activeThread?.session?.providerInstanceId,
    activeThreadModelSelection?.instanceId,
    composerDraft.activeProvider,
    lockedContinuationGroupKey,
    lockedProvider,
    providerInstanceEntries,
    requestedDriverKind,
  ]);

  // Resolve the active instance's snapshot by `instanceId` so a custom
  // instance gets its own slash commands, skills, and model list — not
  // the first snapshot for the same driver kind.
  const selectedProviderEntry = useMemo(
    () => providerInstanceEntries.find((entry) => entry.instanceId === selectedInstanceId),
    [providerInstanceEntries, selectedInstanceId],
  );
  const noProviderAvailable =
    selectedProviderEntry === undefined ||
    !selectedProviderEntry.enabled ||
    !selectedProviderEntry.isAvailable;
  const canOpenProviderModelPicker = useMemo(
    () =>
      canOpenModelPickerForSelection({
        activeInstanceId: selectedInstanceId,
        activeProviderAvailable: !noProviderAvailable,
        instanceEntries: providerInstanceEntries,
        lockedProvider,
        lockedContinuationGroupKey,
      }),
    [
      lockedContinuationGroupKey,
      lockedProvider,
      noProviderAvailable,
      providerInstanceEntries,
      selectedInstanceId,
    ],
  );
  // The driver kind follows the instance that will actually run the turn,
  // which can differ from the persisted selection when that selection is
  // disabled.
  const selectedProvider: ProviderDriverKind =
    selectedProviderEntry?.driverKind ?? requestedDriverKind;
  // Token and cost figures for the Providers usage view come from what this
  // client observes turn by turn; attribute them to the thread's provider.
  useProviderUsageLedgerRecorder(selectedProvider, activeThreadActivities);
  // Another chat moved this one to a different model (set_thread_model):
  // take it into the draft so the next message does not send the old one back.
  const adoptSwitchedModelSelection = useCallback(
    (modelSelection: ModelSelection) =>
      setComposerDraftModelSelection(composerDraftTarget, modelSelection, {
        replaceOptions: true,
      }),
    [composerDraftTarget, setComposerDraftModelSelection],
  );
  useThreadModelSwitchSync({
    activities: activeThreadActivities,
    threadModelSelection: activeThreadModelSelection,
    adopt: adoptSwitchedModelSelection,
  });

  const selectedProviderStatus = useMemo(
    () => selectedProviderEntry?.snapshot ?? null,
    [selectedProviderEntry],
  );
  const threadPools = isSharedBackendPoolThread(poolThreadKind, selectedProviderStatus);
  const isSharedBackendMode = environmentSharedBackendMode && threadPools;
  const modelSettings = useMemo(
    () => sharedBackendSettingsForThread(settings, poolThreadKind, selectedProviderStatus),
    [settings, poolThreadKind, selectedProviderStatus],
  );

  const { modelOptions: draftComposerModelOptions, selectedModel: draftSelectedModel } =
    useEffectiveComposerModelState({
      threadRef: composerDraftTarget,
      providers: providerStatuses,
      selectedProvider,
      selectedInstanceId,
      threadModelSelection: activeThreadModelSelection,
      projectModelSelection: activeProjectDefaultModelSelection,
      settings: modelSettings,
    });
  const activeProviderSupportsSharedBackend =
    isSharedBackendMode && isProviderSharedBackendSupported(selectedProviderStatus);
  const activeSharedBackendSelection = useMemo(() => {
    if (!activeProviderSupportsSharedBackend) return null;
    return resolveSharedBackendModelSelection(settings, providerStatuses, selectedInstanceId);
  }, [activeProviderSupportsSharedBackend, providerStatuses, selectedInstanceId, settings]);
  const selectedModel = activeSharedBackendSelection?.model ?? draftSelectedModel;
  const composerModelOptions = useMemo(() => {
    if (!activeSharedBackendSelection) return draftComposerModelOptions;
    return {
      ...draftComposerModelOptions,
      [selectedInstanceId]: activeSharedBackendSelection.options,
    };
  }, [activeSharedBackendSelection, draftComposerModelOptions, selectedInstanceId]);
  const selectedProviderModels = useMemo<ReadonlyArray<ServerProvider["models"][number]>>(
    () => selectedProviderEntry?.models ?? [],
    [selectedProviderEntry],
  );

  const activeSharedBackendSummary = useMemo(() => {
    if (!isSharedBackendMode || !selectedProviderStatus) return null;
    return selectInstanceSharedBackendSummary(
      sharedBackendSnapshot,
      settings,
      selectedProviderStatus,
    );
  }, [isSharedBackendMode, selectedProviderStatus, settings, sharedBackendSnapshot]);

  // Read on demand (not subscribed): a shared model change reaches every chat on
  // the pool, so it is confirmed with the affected count before it is written.
  const previewSharedBackendAffectedChats = useCallback(
    (instanceId: ProviderInstanceId, modelSelection: ModelSelection | null) =>
      selectSharedBackendAffectedChats({
        threads: readThreadShells(),
        snapshot: sharedBackendSnapshot,
        settings,
        providers: providerStatuses,
        instanceId,
        modelSelection,
        environmentId,
      }),
    [environmentId, providerStatuses, settings, sharedBackendSnapshot],
  );

  const sharedBackendPickerConfig = useMemo<SharedBackendModelPickerConfig | undefined>(() => {
    if (!isSharedBackendMode) return undefined;
    return {
      environmentId,
      settings,
      snapshot: sharedBackendSnapshot,
      onUpdateInstanceModel: (instanceId, modelSelection) =>
        sharedBackendCommands.setInstanceModel({ instanceId, modelSelection }),
      onSetConcurrency: (maxActiveThreads: SharedBackendConcurrency) =>
        sharedBackendCommands.setConcurrency({ maxActiveThreads }),
      previewAffectedChats: previewSharedBackendAffectedChats,
      ...(onOpenSharedBackendSettings ? { onOpenSettings: onOpenSharedBackendSettings } : {}),
    };
  }, [
    environmentId,
    isSharedBackendMode,
    onOpenSharedBackendSettings,
    previewSharedBackendAffectedChats,
    settings,
    sharedBackendCommands,
    sharedBackendSnapshot,
  ]);

  const sharedBackendTraitsScope = useMemo<SharedBackendTraitsScope | undefined>(() => {
    if (!activeProviderSupportsSharedBackend || !selectedProviderEntry) return undefined;
    return {
      providerDisplayName: selectedProviderEntry.displayName,
      onUpdateSharedOptions: async (nextOptions) => {
        const modelSelection = createModelSelection(selectedInstanceId, selectedModel, nextOptions);
        const confirmed = await confirmInApp(
          formatSharedBackendAffectedChatsMessage(
            previewSharedBackendAffectedChats(selectedInstanceId, modelSelection),
            {
              kind: "model",
              targetLabel: formatSharedBackendModelLabel(selectedProviderStatus, modelSelection),
            },
          ),
          { confirmLabel: "Apply" },
        );
        if (!confirmed) return null;
        return sharedBackendCommands.setInstanceModel({
          instanceId: selectedInstanceId,
          modelSelection,
        });
      },
    };
  }, [
    activeProviderSupportsSharedBackend,
    previewSharedBackendAffectedChats,
    selectedInstanceId,
    selectedModel,
    selectedProviderEntry,
    selectedProviderStatus,
    sharedBackendCommands,
  ]);

  const sharedBackendContext = useMemo<SharedBackendContextMeterInfo | null>(() => {
    if (!activeProviderSupportsSharedBackend || !activeSharedBackendSummary) {
      return null;
    }
    return {
      contextTokens: activeSharedBackendSummary.contextTokens,
      contextLimitTokens: activeSharedBackendSummary.contextLimitTokens,
      rotationThresholdTokens:
        settings.sharedBackend?.contextRotationTokens ??
        DEFAULT_SHARED_BACKEND_CONTEXT_ROTATION_TOKENS,
      poolState: activeSharedBackendSummary.poolState,
      activeWorktreeCount: activeSharedBackendSummary.activeWorktreeCount,
      cacheHitRate: activeSharedBackendSummary.cacheHitRate,
      onRotatePool: () =>
        sharedBackendCommands.rotatePool({
          instanceId: selectedInstanceId,
        }),
    };
  }, [
    activeProviderSupportsSharedBackend,
    activeSharedBackendSummary,
    selectedInstanceId,
    settings.sharedBackend?.contextRotationTokens,
    sharedBackendCommands,
  ]);

  const sharedBackendCompactLabel = activeSharedBackendSummary
    ? activeSharedBackendSummary.supported
      ? `Shared Backend · ${activeSharedBackendSummary.badgeText}`
      : "Shared Backend · Dedicated session"
    : environmentSharedBackendMode && !threadPools
      ? "Shared Backend · Dedicated session"
      : null;

  const composerPromptInjectionState = useMemo(
    () => getComposerPromptInjectionState(prompt),
    [prompt],
  );
  const composerProviderState = useMemo(
    () =>
      getComposerProviderState({
        provider: selectedProvider,
        model: selectedModel,
        models: selectedProviderModels,
        promptInjectionState: composerPromptInjectionState,
        modelOptions: composerModelOptions?.[selectedInstanceId],
      }),
    [
      composerModelOptions,
      composerPromptInjectionState,
      selectedInstanceId,
      selectedModel,
      selectedProvider,
      selectedProviderModels,
    ],
  );

  const selectedPromptEffort = composerProviderState.promptEffort;
  const selectedModelOptionsForDispatch = composerProviderState.modelOptionsForDispatch;
  const composerProviderControls = useMemo(
    () => ({
      showInteractionModeToggle: getProviderInteractionModeToggle(
        providerStatuses,
        selectedProvider,
      ),
    }),
    [providerStatuses, selectedProvider],
  );
  const selectedModelSelection = useMemo<ModelSelection>(
    () => createModelSelection(selectedInstanceId, selectedModel, selectedModelOptionsForDispatch),
    [selectedInstanceId, selectedModel, selectedModelOptionsForDispatch],
  );
  const selectedModelBlockedReason = modelPolicy.disabledReason(selectedInstanceId, selectedModel);
  // Prefer the caller's reason (sign-in, catch-up); otherwise explain the
  // length, so a disabled send button always says why it is disabled instead
  // of the turn failing later inside the provider.
  const effectiveSendDisabledReason =
    selectedModelBlockedReason ??
    (hasPendingImageDrops && pendingUserInputsCount === 0 ? "Images are still attaching" : null) ??
    (currentEditorPromptTooLong
      ? (sendDisabledReason ??
        `Message is over the ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString()} character limit`)
      : sendDisabledReason);
  const isSendDisabled = effectiveSendDisabledReason !== null;

  const settingsUpdateLabel = useMemo(() => {
    if (!activeThread || !isServerThread) return null;
    return describeComposerSettingsUpdate({
      thread: activeThread,
      modelSelection: composerDraft.modelSelectionByProvider[selectedInstanceId],
      runtimeMode,
      interactionMode,
    });
  }, [
    isServerThread,
    activeThread,
    composerDraft.modelSelectionByProvider,
    selectedInstanceId,
    interactionMode,
    runtimeMode,
  ]);
  const revertSettingsToThread = useCallback(() => {
    if (!activeThread || !isServerThread) return;
    revertComposerSettingsToThread({
      composerTarget: composerDraftTarget,
      thread: activeThread,
      setModelSelection: setComposerDraftModelSelection,
      setRuntimeMode: setComposerDraftRuntimeMode,
      setInteractionMode: setComposerDraftInteractionMode,
    });
    scheduleComposerFocus();
  }, [
    isServerThread,
    activeThread,
    composerDraftTarget,
    scheduleComposerFocus,
    setComposerDraftInteractionMode,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
  ]);
  const selectedModelForPicker = selectedModel;
  // Instance-keyed option list so the picker can show each configured
  // instance (built-in + custom) as a first-class sidebar entry. The
  // options are server-reported models plus that exact instance's
  // configured custom models; selected slugs are not injected into lists.
  const modelOptionsByInstance = useMemo<
    ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>
  >(() => {
    const out = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>();
    for (const entry of providerInstanceEntries) {
      out.set(entry.instanceId, getAppModelOptionsForInstance(settings, entry));
    }
    return out;
  }, [providerInstanceEntries, settings]);
  const selectedModelForPickerWithCustomFallback = useMemo(() => {
    const currentOptions = modelOptionsByInstance.get(selectedInstanceId) ?? [];
    return currentOptions.some((option) => option.slug === selectedModelForPicker)
      ? selectedModelForPicker
      : (normalizeModelSlug(selectedModelForPicker, selectedProvider) ?? selectedModelForPicker);
  }, [modelOptionsByInstance, selectedInstanceId, selectedModelForPicker, selectedProvider]);

  // ------------------------------------------------------------------
  // Context window
  // ------------------------------------------------------------------
  const activeContextWindow = useMemo(
    () => deriveLatestContextWindowSnapshot(activeThreadActivities ?? []),
    [activeThreadActivities],
  );
  const activeThreadProviderDisplayName = useMemo(() => {
    if (!activeThreadModelSelection) return null;
    const entry = providerStatuses.find(
      (p) => p.instanceId === activeThreadModelSelection.instanceId,
    );
    if (entry) {
      return getProviderDisplayName(providerStatuses, entry.driver);
    }
    return formatProviderDisplayName(activeThreadModelSelection.instanceId);
  }, [providerStatuses, activeThreadModelSelection]);
  // The next message to this chat compacts its history first when the server
  // would decide so; the chip shows that, and lets this chat opt out. Judged
  // without the opt-out, so the chip stays visible to press again.
  const nowMinute = useNowMinute();
  const idleCompactionTokens = useMemo(() => {
    if (
      activeProviderSupportsSharedBackend ||
      !isServerThread ||
      activeThreadId === null ||
      !activeThreadModelSelection
    ) {
      return null;
    }
    const reading = latestIdleCompactionReading(activeThreadActivities ?? []);
    return compactsBeforeNextMessage({
      driver: providerStatuses.find(
        (provider) => provider.instanceId === activeThreadModelSelection.instanceId,
      )?.driver,
      mode: settings.claudeIdleCompaction,
      exempt: false,
      reading,
      nowMs: Date.parse(`${nowMinute}:00.000Z`),
    })
      ? (reading?.usedTokens ?? null)
      : null;
  }, [
    activeProviderSupportsSharedBackend,
    activeThreadActivities,
    activeThreadId,
    activeThreadModelSelection,
    isServerThread,
    nowMinute,
    providerStatuses,
    settings.claudeIdleCompaction,
  ]);
  const idleCompactionKept =
    activeThreadId !== null &&
    settings.claudeIdleCompactionKeptThreadIds.includes(String(activeThreadId));
  const setIdleCompactionKept = useCallback(
    (keep: boolean) => {
      if (activeThreadId === null) return;
      const id = String(activeThreadId);
      const kept = settings.claudeIdleCompactionKeptThreadIds.filter((entry) => entry !== id);
      updateEnvironmentSettings({
        claudeIdleCompactionKeptThreadIds: keep ? [...kept, id] : kept,
      });
    },
    [activeThreadId, settings.claudeIdleCompactionKeptThreadIds, updateEnvironmentSettings],
  );
  const activeThreadSupportsConfigurableAutoCompaction = useMemo(() => {
    if (activeProviderSupportsSharedBackend || !activeThreadModelSelection) return false;
    return providerSupportsConfigurableAutoCompaction(
      providerStatuses.find(
        (provider) => provider.instanceId === activeThreadModelSelection.instanceId,
      )?.driver,
    );
  }, [activeProviderSupportsSharedBackend, providerStatuses, activeThreadModelSelection]);

  return {
    modelPolicy,
    providerInstanceEntries,
    lockedContinuationGroupKey,
    selectedInstanceId,
    selectedProviderEntry,
    noProviderAvailable,
    canOpenProviderModelPicker,
    selectedProvider,
    composerModelOptions,
    selectedModel,
    selectedProviderStatus,
    selectedProviderModels,
    composerProviderState,
    selectedPromptEffort,
    selectedModelOptionsForDispatch,
    composerProviderControls,
    selectedModelSelection,
    selectedModelBlockedReason,
    effectiveSendDisabledReason,
    isSendDisabled,
    settingsUpdateLabel,
    revertSettingsToThread,
    modelOptionsByInstance,
    selectedModelForPickerWithCustomFallback,
    activeContextWindow,
    activeThreadProviderDisplayName,
    idleCompactionTokens,
    idleCompactionKept,
    setIdleCompactionKept,
    activeThreadSupportsConfigurableAutoCompaction,
    onAutoCompactionThresholdChange,
    sharedBackendPickerConfig,
    sharedBackendTraitsScope,
    sharedBackendContext,
    sharedBackendCompactLabel,
  };
}
